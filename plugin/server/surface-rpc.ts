import { supervisorIndex } from "./requirements.ts";
import { releaseProgress } from "./release-progress.ts";
import { saveSkillPack, deleteSkillPack } from './core/skill-packs.ts';
import { recentSeatModels } from "./seat-model-history.ts";
import { readPeerHandover } from "./peer-handoff.ts";
import { parseHandoffFile } from "./handoff-text.ts";
import { readHandoffProgress, laneRef } from "./handoff-progress.ts";
import type { GateQueueAheadEntryView, GateQueueEntryView, GateQueueView, LastReleaseView, OsSandboxStatus, OverviewLatestGate, OverviewProjectEntry, OverviewStoreReleaseEntry, PanelGateQueueEntry, PanelView, ProjectHelperMcpView, ReleaseOriginView, ReleaseSettingsView, RepoSkillView, ScopedLaneRef, StoreReleaseRunnerStatus, StoreReleaseView, TaskView } from "../shared/view.ts";
import type { HandoffProgress, HandoffAction, HandoffRequest, HandoffReply } from "../shared/handoff.ts";
import { HELPER_MCP_NAME_MAX_CHARS, clearReleaseRequest, clearStoreReleaseRequest, readProjectSettings, readReleaseRequest, readReleaseSettings, readStoreReleaseRequest, readStoreReleaseSettings, resetProjectHelperMcps, resetProjectSkillPacks, setProjectHelperMcps, setProjectReleaseSettings, setProjectSkillPacks, setProjectStoreReleaseSettings, setRepoMcpTrust, writeProjectSettings } from "./core/project-settings.ts";
import type { ProjectReleaseMode, ProjectSettings, ProjectStoreReleaseMode } from "./core/project-settings.ts";
import { appendSetupAudit, classifySetupActionScope, clearSetupAudit, clearSetupProposal, formatSetupActionLabel, recoverInterruptedSetupProposal, writeSetupProposal } from "./core/factory-setup.ts";
import type { SetupProposalRecord } from "./core/factory-setup.ts";
import { SUPERVISOR_STORE_RELEASE_BOUNDARY } from "./core/roles-contract.ts";
import { applySetupProposalSteps } from "./factory-setup-runner.ts";
import type { FactorySetupRunnerDeps } from "./factory-setup-runner.ts";
import { discoverRepoMcps } from "./core/repo-capabilities.ts";
import { normalizeMcpName, safeId } from "./core/safe-id.ts";
import { detectMobilePlatforms, inspectStoreAssetsStatus, readLatestStoreReleaseRun, reconcileStoreReleaseRunStatus } from "./core/store-release-probe.ts";
import { readReleaseLabProjectSettings, writeReleaseLabProjectExecutionTarget, type StoreExecutionTarget } from "./core/release-lab-settings.ts";
import { resolveStoreReleaseCapability } from "./core/store-release-capability.ts";
import { screenshotDecision } from "./screenshot-decision.ts";
import { hasActiveStoreReleaseForProject, resolveReleaseLabWithDaemon, resolveStoreReleaseRunnerBin } from "./store-release.ts";
import { linkedPreviewBundle } from "./core/open-design/preview-bundle.ts";
import { serveDesignStudio } from "./core/open-design/preview-server.ts";
import { openDesignBundleReady } from "./core/open-design/open-design-link-state.ts";
import { discoverOpenDesignProjects, exportOpenDesignProject, syncOpenDesignLink, readOpenDesignLink, unlinkOpenDesign, prepareOpenDesignDispatch } from "./core/open-design/open-design-link.ts";
import { BRAND_STYLE_ARCHETYPES, defaultBrandStyleProfile, extractBrandStyleFromDesignDir, readBrandStyle, readDesignState, writeBrandStyle, writeDesignState, type BrandStyleArchetypeId, type BrandStyleProfile } from "./core/design-studio/brand-style.ts";
import { commitDesignStudioFilesOnRoot } from "./core/workspace.ts";
import type { HelperMcpConfigUpdate, HelperMcpServerEntry } from "./core/helper-mcp-sync.ts";
import { classifyRepoMcps, clearHelperMcpAuth, detectProjectHelperMcps, discoverHelperMcps, helperMcpRoster, resolveProjectHelperMcpRoster, setHelperMcpEnabled, setHelperMcpStaticToken, syncHelperMcps } from "./core/helper-mcp-sync.ts";
import { getFactoryOAuthSession, startFactoryOAuthFlow } from "./core/helper-mcp-oauth-flow.ts";
import { provisionAgyPlugin } from "./core/agy-home.ts";
import { provisionPiAgentHome } from "./core/pi-home.ts";
import { expandHome, pluginDirFor } from "./paths.ts";
import { liveSeatCandidates, seatCandidates } from "./seats.ts";
import { checkProjectResetRepository, removeProjectStateDirectory, resetProjectRepository } from "./project-reset.ts";
import { cancelProjectGates, gateItemBelongsToProject, resolveGateProjectTarget } from "./gate-queue.ts";
import type { GateQueue } from "./gate-queue.ts";
import { GATE_QUEUE_FILENAME, readPersistedGateQueue, snapshotFromGateQueueFile } from "./core/gate-queue-status.ts";
import type { GateQueueItem, GateQueueSnapshot } from "./core/gate-queue-status.ts";
import {
  importCurrentCodexAccount,
  listCodexAccounts,
  readCodexAuthMetadata,
  registerCodexAccountSlot,
  removeCodexAccount,
} from "./core/account-pool.ts";
import {
  QUOTA_FALLBACK_ROLES,
  evaluateStepHealth,
  hasConfiguredQuotaFallback,
  isAntigravityLaneProvider,
  isCodexLaneProvider,
  isCopilotLaneProvider,
  pruneExpiredCooldowns,
  readProjectQuotaFallback,
  readQuotaRuntimeState,
  saveProjectQuotaFallback,
  selectQuotaFallbackStep,
} from "./core/quota-routing.ts";
import type { ProjectQuotaFallbackConfig, QuotaFallbackRole, QuotaStepSnapshot } from "./core/quota-routing.ts";
import { createQuotaReader } from "./quota-reader.ts";
import type { QuotaReader } from "./quota-reader.ts";
import { attemptEvidenceName } from "./core/factory.ts";
import { boundTaskPeers } from "./task-peers.ts";
import { peerHandoffsInProgress, projectOwnAndTaskEventsOf, projectPeersInFlight } from "./peer-in-flight.ts";
import { recoverIntegration } from "./integration.ts";
import { agentSwitchView, changeAgentSwitch, linkedProfileId, type AgentSwitchCommand } from "./agent-switch.ts";
import { withProjectIngressLock } from "./core/project-ingress-lock.ts";
import { projectTask } from "./core/task-state.ts";
import { upgradeFactory } from "./core/history-upgrade.ts";
import type { UpgradeInput } from "./core/history-upgrade.ts";
import { sweepSettledTaskArtifacts } from "./commands.ts";
export { acceptanceSummary, archiveAcceptedTaskWorkspace } from "./commands.ts";
/**
 * The Factory surface's in-process single-writer handlers (v0.0.13, ADR
 * 0009 §2/§4, the amendment to ADR 0004): every `factory.*` RPC runs inside
 * the plugin server process that owns the one Factory instance, so Owner
 * acts from the UI — Lane config, the seat bridges — invoke `saveLanes` and
 * the seat helpers directly, never through the spool. The daemon half rides the PaseoApi each `handle` call
 * receives (`context.paseo`), reduced to the structural slice below — SDK
 * types stay out by the timeline.ts precedent.
 *
 * v0.0.14 (ADR 0010 §1–§3/§6): the Supervisor and Lead seats are
 * per-Project agents standing at `cwd = <project-root>` with labels
 * `{seat, project: <slug>}` — `supervisorEnsure`/`leadEnsure` find or create
 * them under their lane (additive role injection lives in roles.ts; nothing
 * under the project root is ever written), `leadRotate` retires a Lead so
 * the next dispatch starts fresh. The two
 * daemon acts the in-process API lacks (a live agent's model sync,
 * cancelling a running agent) ride the CLI bridge in daemon-cli.ts.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { CorrelationRegistry } from "./core/correlations.ts";
import { FactoryError } from "./core/errors.ts";
import type { Factory } from "./core/factory.ts";
import { enqueueLeadMail as appendMailQueued, readLeadMailbox, type LeadMailFrom, type LeadMailKind, type MailRecipient } from "./core/mailbox.ts";
import { atomicJson } from "./core/json-store.ts";
import { taskWorktreePath } from "./core/workspace.ts";
import { peerWatchdogPath, readAllPeerWatchdogStates, readPeerWatchdogState, type PeerWatchdogRuntime } from "./peer-watchdog.ts";
import { buildSeatKickoffPacket } from "./core/preflight.ts";
import { DISPOSITION_LANE_KEYS, LANE_NAMES, findCatalogModel, findCatalogProviderEntry, laneError, loadLanes, migrateLegacyZcodeLane, normalizeDispositionLanesWithProviders, normalizeLaneWithProviders, normalizeLanesWithProviders, parseLane, saveDispositionLanes, saveLanes, projectLanesPath, listLaneProfiles, getLaneProfile, readLaneProfilesFile, saveLaneProfile, deleteLaneProfile, applyLaneProfile, saveLanesBatch, resetProjectLanes, validatedProfileLanes } from "./core/lanes.ts";
import type { DispositionLaneKey, DispositionLanes, LaneProfile } from "./core/lanes.ts";
import { listProjectRegistrations, projectNotebookPath, projectStateDir, readProjectRegistration, resolveOrBootstrapProject, resolveProject } from "./core/project.ts";
import type { ProjectRegistration, ProjectResolution } from "./core/project.ts";
import { findProductByProject, listProductRegistrations, productHandoffPath, productLanesPath, productMailboxPath, readProductRegistration, resolveProductRegistration, writeProductRegistration } from "./core/products.ts";
import {
  beginInFlightRevive,
  clearLeadAutoReviveGuard,
  clearRevivablePeer,
  clearRevivableSeat,
  endInFlightRevive,
  isReviveInFlight,
  listRevivablePeers,
  readLeadAutoReviveGuard,
  readRevivablePeer,
  readRevivableSeat,
  writeLeadAutoReviveGuard,
  type ReviveAgentOverrides,
  type ReviveDaemonBridge,
  type RevivableFetchedAgent,
  type RevivableSeatKind,
  type RevivableSeatRecord,
  type RevivableSeatTarget,
} from "./core/revivable-seats.ts";
import type { ProductRegistration } from "./core/products.ts";
import { buildKickoffProductTopology } from "./core/product-contracts.ts";
import { buildProductPanelContext, buildProductSummaryView } from "./product-service.ts";
import type { ProductService } from "./product-service.ts";
import { handleProjectDeleteProductCoordination, handleProjectResetProductCoordination } from "./project-reset.ts";
import { builtinVaultRunner, buildVaultPath, hydrateVaultDirect, importVaultSecrets, inspectProjectVaultSecrets, isLocalCompanionGitSource, loadVaultConfig, parseGithubSlugFromRemoteUrl, probeCompanionGitAccess, probeGhAuth, probeGhOwners, pullVault, pushVault, readVaultStoreReadiness, saveVaultConfig, scanTrackedSensitiveFiles, syncVault } from "./core/vault.ts";
import type { ImportVaultSecretsInput, SyncVaultOptions, VaultConfig, VaultRunner } from "./core/vault.ts";
import { materializeVaultSkillsFromRuntime, resolveVaultUserHome } from "./core/vault-materialization.ts";
import {
  checkCompanionToolsUpdates,
  CORE_FACTORY_SKILLS,
  ensureProviderSkillSymlinks,
  inspectFactorySkillPack,
  installOrUpdateFactorySkillPack,
  installOrUpdateExpoSkillPack, importHostSkillOrPack, detectProjectSkillPacks,
} from "./core/companion-tools.ts";
import type { CompanionToolRunner, CompanionToolUpdateStatus } from "./core/companion-tools.ts";
import { basename, dirname, join, resolve } from "node:path";
import { foldProjectHelperMcps, foldTasks } from "./view.ts";
import { foldPanel, inspectGitReadiness, probeOpenDesign } from "./panel.ts";
import { handoffMarkTokens } from "./handoff-limits.ts";
import { readLeadContextTokens } from "./context-tokens.ts";
import type { UsagePaths } from "./core/usage-extractor.ts";
import type { LedgerEvent } from "./core/events.ts";
import { setAgentModelViaCli, setAgentThinkingViaCli, stopAgentViaCli } from "./daemon-cli.ts";
import { createSelfUpdate, type RemoteTagsReply } from "./self-update.ts";
import type { OsNetworkSandboxProbeResult } from "./core/os-sandbox.ts";
import { checkDaemonPluginUpdates, cleanupDaemonWorkspacesAndProjectsViaWs, getCachedPluginUpdateStatus, installDaemonPlugin, isPaseoWorkspaceArchivedOnDisk, listDaemonPlugins, manageDaemonPlugin, prunePaseoProjectRegistry, readPaseoWorkspaceCwdOnDisk, reloadDaemonConfigViaWs, restoreDaemonWorkspaceViaWs } from "./daemon-cli.ts";
import type { DaemonPluginAction, DaemonPluginItem, DaemonPluginSourceStatus, DaemonPluginUpdateRow, DaemonReply } from "./daemon-cli.ts";
import { createSnapshotCache } from "./snapshot-cache.ts";
import type { StateHub } from "./state-hub.ts";
import { clearDocsAlignmentState, docsAlignmentWorktreeDir, inspectProjectDocsAlignment } from "./core/docs-alignment.ts";
import type { DesignLeadRunner } from "./design-lead-runner.ts";
import { docsAlignmentInspectionToView, type DocsAlignmentRunner } from "./docs-alignment-runner.ts";
import { effectiveLanesForReconcile, reconcilePaseoRoleProviders } from "./core/role-providers.ts";
import { FACTORY_SEAT_PROVIDER_IDS, SEAT_TITLES, inferRoleFromProviderId, isPiSeat, isSupervisorCandidate, resolveEffectiveProviderFamily, resolveEffectiveSupervisorStoreReleaseCapability } from "./roles.ts";
import type { SeatName } from "./roles.ts";
import { ensureProjectRegistered, isProjectSeat, registerLaneSlug, resolveTargetProject, seatCannotRegisterMessage } from "./projects.ts";
import {
  clearProductMemberSupervisors,
  resolveSupervisorBinding,
  selfHealProjectSupervisorIfStale,
  writeNormalizedProjectRegistration,
} from "./seat-binding.ts";
import type { FactoryRegistry } from "./projects.ts";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { COMPANION_CATALOG, COMPANION_TOOLS_CATALOG, CORE_PLUGIN_ENTRY, MANAGEABLE_PLUGIN_IDS, MANAGEABLE_TOOL_IDS } from "../shared/companions.ts";
import type { CompanionCatalogEntry, CompanionToolCatalogEntry, ManageablePluginId } from "../shared/companions.ts";
import type { SpoolLeadDispatchRequest, SpoolSupervisorReportRequest, SpoolReply } from "./spool.ts";
import {
  openDesignCatalog, openDesignExport, openDesignStatus, openDesignSync, openDesignUnlink, openDesignPreview,
  designStudioStatus, designStudioSetStyle, designStudioAdoptOpenDesign, designStudioPrep, designLeadOpen,
  lanesSet,
  lanesReset,
  lanesSetBatch,
  lanesSetDisposition,
  leadDispatch,
  leadEnsure,
  seatReopen,
  handoffStart, handoffReplaceNow, handoffCancel, handoffRetry, handoffHandover,
  peerResume, peerHandBack,
  helperMcpsSyncAndProbe,
  helperMcpsSetEnabled,
  helperMcpsSetToken,
  helperMcpsClearAuth,
  helperMcpsStartOAuth,
  helperMcpsOAuthStatus,
  helperMcpsSetProject,
  helperMcpsResetProject,
  helperMcpsApproveRepo,
  pluginsCheckUpdates,
  skillsImport, skillsTogglePack, skillsPackSave, skillsPackDelete, skillsPackReset,
  releaseSettingsRead, releaseSettingsWrite,
  storeReleaseRead, storeReleaseWrite, storeReleaseStudioOpen, storeReleaseAssetsPrep,
  setupProposalApprove, setupProposalDecline, setupProposalDismiss,
  githubPublishPreflight, githubPublish,
  pluginsInstall,
  pluginsManage,
  selfUpdateApply,
  selfUpdateStatus,
  profilesApply,
  profilesDelete,
  profilesSave,
  onboardingBrowse,
  onboardingCommit,
  onboardingInspect,
  onboardingStart,
  onboardingStatus,
  docsAlignmentInspect,
  docsAlignmentRun,
  overview,
  gateQueueCancel,
  gateQueueConcurrency,
  integrationRetry,
  gateQueuePause,
  gateQueueResume,
  projectDelete,
  projectReset,
  projectRotate,
  productList,
  productCreate,
  productAddMember,
  productRemoveMember,
  productSetMemberContract,
  productSetPrimary,
  productDelete,
  productCancelDispatch,
  seatsDirectory,
  snapshot,
  supervisorAdopt,
  supervisorEnsure,
  supervisorRevoke,
  supervisorStart,
  vaultConfigure,
  vaultHydrate,
  vaultImport,
  vaultInspectProjects,
  vaultPull,
  historyUpgrade,
  historyImport,
  historyImports,
  vaultPush,
  vaultSync,
  accountsAgentSwitch,
  accountsImportCodex,
  accountsLoginCodex,
  accountsTestCodex,
  accountsRemoveCodex,
  quotaFallbackSet,
  quotaFallbackRefresh,
} from "../shared/rpc.ts";
import type { OnboardingPhase, OnboardingPhaseId, OnboardingRun, OnboardingRunResult } from "../shared/rpc.ts";
import type { CodexAccountView, CompanionPluginView, AgentView, LaneName, LaneProfileView, Lanes, ProjectDirectoryEntry, ProjectQuotaFallbackView, ProjectView, SeatDirectoryEntry, VaultStatusView } from "../shared/view.ts";
import type { UsageRuntime } from "./usage-rollup.ts";
import type { TurnTimelineSource } from "./turn-timeline.ts";

// ---- the daemon slice ---------------------------------------------------------------------

/** The agent snapshot fields the surface reads — plain data, no SDK types. */
export interface SurfaceAgentSnapshot {
  id: string;
  provider: string;
  title: string | null;
  status: string;
  model: string | null;
  thinkingOptionId?: string | null;
  lastError?: string | null;
  labels: Record<string, string>;
  metadata?: Record<string, unknown>;
  archivedAt: string | null;
  requiresAttention: boolean;
  attentionReason: string | null;
  createdAt?: string | null;
  updatedAt: string;
  cwd: string;
  /**
   * The live usage slice the Lead-mark (160k) sensor reads (v0.0.20, ADR 0013 §5) —
   * the SDK's `AgentUsage` subset, present when the daemon reports usage.
   * The token/cost fields are the usage extractor's last-resort fallback
   * (v0.0.87, ADR 0043 §2) when no native session store exists on disk yet.
   */
  lastUsage?: {
    contextWindowUsedTokens?: number;
    contextWindowMaxTokens?: number;
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
    totalCostUsd?: number;
  } | null;
  /**
   * The persistence slice naming the provider-native session handle — the Pi
   * `.jsonl` fallback's path across daemon restarts (v0.0.20, ADR 0013 §5),
   * and since v0.0.87 (ADR 0043 §2) the multi-provider extractor's session
   * ids (`sessionId`, `metadata`) for every harness's own store.
   */
  persistence?: { nativeHandle?: string; sessionId?: string; provider?: string; metadata?: unknown } | null;
  /** The runtime session pointer (v0.0.87, ADR 0043 §2) — the extractor's last session-id source. */
  runtimeInfo?: { provider?: unknown; sessionId?: unknown; model?: unknown } | null;
  /** The agent's create-time config slice — the model fallback when no store names one. */
  config?: { model?: unknown } | null;
  /**
   * The Paseo Workspace the agent's session lives in (v0.0.31, ADR 0017 §5)
   * — carried on the daemon's own agent row, so `ensureSeat` can co-locate
   * Lead inside the Supervisor's main Workspace. Null/absent when the daemon
   * reports none.
   */
  workspaceId?: string | null;
  /**
   * The agent's Paseo parent link (v0.6.1, ADR 0057 §4). New Leads are created
   * without one; a pre-v0.6.1 Lead still parented to its Supervisor is read
   * here, so replacing that Supervisor releases it instead of archiving (a
   * Paseo archive would cascade onto the child). Null/absent when unparented.
   */
  parentAgentId?: string | null;
  /**
   * Timestamp of the last user message delivered to this session (`null` when
   * no turn has ever been sent to this seat yet, ADR 0031).
   */
  lastUserMessageAt?: string | null;
  /**
   * Shells and monitors the agent left running after its turn (`@getpaseo/plugin` >=0.16.0).
   * Absent on <0.16.0 daemons or when unreported.
   */
  backgroundWork?: { readonly count?: number | null } | null;
}

/** One provider entry resolved from the daemon's provider & model catalog. */
export interface ProviderEntry {
  provider: string;
  id?: string;
  available: boolean;
  models: {
    id: string;
    label: string | null;
    thinkingOptions?: { id: string; label: string | null }[] | null;
    defaultThinkingOptionId?: string | null;
  }[] | null;
}

/**
 * Normalizes legacy `<provider>/<base>-<tier>` lanes against live catalog
 * `thinkingOptions` (ADR 0067) and strips any unsupported `:thinking` variant
 * when the provider catalog explicitly advertises `thinkingOptions: []` or
 * does not include the requested thinking option (v0.0.24, ADR 0015 §1).
 */
export function sanitizeLaneWithProviders(laneValue: string, providers: readonly ProviderEntry[]): string {
  const normalized = normalizeLaneWithProviders(laneValue, providers);
  const parsed = parseLane(normalized);
  if (parsed === undefined) return normalized;
  const { provider, model, thinking } = parsed;
  const found = findCatalogProviderEntry(provider, providers);
  if (found === undefined || !Array.isArray(found.entry.models)) return normalized;
  const meta = findCatalogModel(found.catalogProvider, model, found.entry.models);
  if (meta !== undefined && Array.isArray(meta.thinkingOptions)) {
    if (
      meta.thinkingOptions.length === 0 ||
      (thinking !== undefined && !meta.thinkingOptions.some((o) => o.id === thinking))
    ) {
      return `${provider}/${model}`;
    }
  }
  return normalized;
}

/**
 * The structural slice of PaseoApi the handlers call. The real object from
 * `context.paseo` satisfies it (methods return more; extra fields are
 * harmless), tests pass a fake shaped exactly like it — the choke's
 * `PaseoResponderApi` precedent.
 */
export interface SurfaceDaemonApi {
  agents: {
    list(options?: {
      includeBackground?: boolean;
      filter?: { labels?: Record<string, string>; includeArchived?: boolean; includeBackground?: boolean };
    }): Promise<{ entries: { agent: SurfaceAgentSnapshot }[] }>;
    create(options: {
      config: { provider: string; thinkingOptionId?: string };
      cwd: string;
      title: string;
      labels: Record<string, string>;
      prompt?: string;
      parent?: string;
    }): Promise<{ id: string }>;
    ref(id: string): {
      send(text: string): Promise<void>;
      archive(): Promise<{ archivedAt: string }>;
      /**
       * Best-effort agent update (v0.6.1, ADR 0057 §5 adopt/auto-bind step
       * "label the agent") — optional: a daemon without an agent-update API
       * skips the label write, and the registration binding alone carries the
       * seat. Failures are logged, never a failed adopt.
       */
      update?(input: { labels?: Record<string, string>; title?: string }): Promise<unknown>;
      timeline: TurnTimelineSource;
    };
  };
  workspaces?: {
    open(options: { cwd: string }): Promise<{ id: string; projectId?: string | null }>;
    create(options: {
      title: string;
      source: { kind: "directory"; path: string; projectId?: string };
    }): Promise<{ id: string; projectId?: string | null }>;
    archive(workspaceId: string): Promise<unknown>;
    ref(workspaceId: string): {
      agents: {
        create(options: {
          config: { provider: string; thinkingOptionId?: string };
          title: string;
          labels: Record<string, string>;
          prompt?: string;
          parent?: string;
        }): Promise<{ id: string }>;
      };
    };
  };
  providers: {
    listAvailable(): Promise<{ providers: { provider: string; available: boolean }[] }>;
    listModels(provider: string): Promise<{
      models: {
        id: string;
        label?: string | null;
        thinkingOptions?: { id: string; label?: string | null }[] | null;
        defaultThinkingOptionId?: string | null;
      }[];
    }>;
  };
}

/** What each `server.handle` call passes besides the parsed input. */
export interface SurfaceCallContext {
  paseo?: unknown;
}

// ---- the handlers -------------------------------------------------------------------------

export interface SurfaceDeps {
  factory: Factory;
  /**
   * The Per-Project Factory registry (v0.0.89, ADR 0045 §1): when wired,
   * every Project-scoped RPC — snapshot, taskDetail, accept, project
   * reset/delete — resolves its target Project through the context-first
   * order and runs on that Project's own Factory (its isolated ledger,
   * reports and gate logs under `<stateDir>/projects/<slug>/`).
   * The `factory` above remains the root fallback for unbound machine-level
   * acts (upgrade, machine lanes); unwired, it handles everything as before.
   */
  registry?: FactoryRegistry;
  stateDir: string;
  /** The paseo home — the daemon the seat bridges and CLI fallbacks target. */
  home: string;
  /** Provider-native store locations, shared with the runtime sensor. */
  usagePaths?: UsagePaths;
  /** The resolved plugin directory, when installed from a directory — gives the seat bootstrap an exact factory.mjs path. */
  pluginDir?: string;
  /** The daemon to call when the RPC call carries no `context.paseo` (tests). */
  daemon: SurfaceDaemonApi | (() => SurfaceDaemonApi);
  /** Live agent model sync override (tests) — the CLI bridge by default. */
  setAgentModel?: (agentId: string, model: string, home?: string) => Promise<DaemonReply>;
  /** Live agent thinking sync override (tests) — the CLI bridge by default. */
  setAgentThinking?: (agentId: string, thinkingOptionId: string, home?: string) => Promise<DaemonReply>;
  /** Agent cancel override (tests) — the CLI bridge by default. */
  stopAgent?: (agentId: string, home?: string) => Promise<DaemonReply>;
  /**
   * Daemon plugin lifecycle overrides (v0.0.17, ADR 0012 §4; tests) — the
   * daemon WebSocket bridge by default. Every call targets `home` first, so
   * trial and production plugin state never cross-contaminate.
   */
  listPlugins?: typeof listDaemonPlugins;
  installPlugin?: typeof installDaemonPlugin;
  managePlugin?: typeof manageDaemonPlugin;
  checkPluginUpdates?: typeof checkDaemonPluginUpdates;
  /** Optional `factory-release-lab` runner install probe override (tests). */
  storeReleaseRunnerProbe?: () => Promise<StoreReleaseRunnerStatus>;
  /** Optional Store Asset Studio launcher override (tests). */
  storeReleaseStudioLauncher?: (input: {
    binPath: string;
    projectRoot: string;
    projectSlug?: string;
    managedBy?: string;
    runId?: string;
    tab?: "brand" | "screenshots";
    paseoHome: string;
  }) => Promise<
    | { ok: true; url: string; urls: string[]; commandHint?: string; stop?: () => void }
    | { ok: false; code: string; error: string }
  >;
  /** The self-update door's `git ls-remote --tags` override (tests) — the real git by default. */
  listRemoteTags?: (remote: string) => Promise<RemoteTagsReply>;
  /** Optional host home override and runner override for companion tools (`factory-skills-pack`; ADR 0040). */
  userHome?: string;
  companionToolRunner?: CompanionToolRunner;
  /**
   * The daemon worktree-record sweep override (v0.0.27, ADR 0017 §4; tests) —
   * the WebSocket bridge by default, the same law the plugin lifecycle
   * overrides carry: tests drive the delete requests from in-memory
   * fixtures, zero daemon.
   */
  cleanupDaemonWorkspaces?: typeof cleanupDaemonWorkspacesAndProjectsViaWs;
  /**
   * The Lead-mailbox rotation settle (v0.0.20, ADR 0013 §4's last arm):
   * `retireSeat` fires it right after a Project's Lead is archived, so any
   * un-acked in-flight delivery of that Project's `mailbox.jsonl` returns to
   * `queued` as `mail_requeued` (`reason: "lead-rotated"`) — the
   * Lead-mailbox runtime's `settleLeadRotation` is the implementation. A
   * thrown settle is logged, never a failed rotation (startup recovery
   * remains the net).
   */
  handoff?: (input: HandoffRequest) => Promise<HandoffReply>;
  handoffPending?: (slug: string) => boolean;
  onLeadRetired?: (input: { slug: string; agentId: string }) => void;
  /**
   * The lost-Lead guard (v0.6.1, ADR 0057 §4): the surface marks every agent
   * id it is ABOUT to archive through its own doors (seat retire, project
   * reset/delete) BEFORE the archive call flies, so the daemon's
   * `agent.archive.after` for that id is recognised as a plugin archive and
   * never triggers lost-Lead recovery. The Lead-mailbox runtime's
   * `markPluginArchive` is the implementation.
   */
  markPluginArchive?: (input: { agentId: string }) => void;
  /**
   * The failed-archive unmark (v0.6.1 review fix, ADR 0057 §4): when one of
   * the surface's own archive calls FAILS, the marker `markPluginArchive` set
   * for that id must go — the plugin did not archive it after all, and a
   * stale marker would swallow a later genuine outside archive of the same
   * id. The Lead-mailbox runtime's `clearPluginArchive` is the implementation.
   */
  clearPluginArchive?: (input: { agentId: string }) => void;
  /** Optional daemon WS revive/fetch bridge for lossless seat/Peer revive (ADR 0090). */
  reviveBridge?: ReviveDaemonBridge;
  /** Reopen a Closed · Revivable Supervisor or Lead seat (Lead-mailbox runtime implementation). */
  reopenSeat?: (input: {
    projectRoot?: string;
    project?: string;
    product?: string;
    seat: "supervisor" | "lead";
  }) => Promise<
    | { ok: true; seat: "supervisor" | "lead"; agentId: string; revived: boolean; summary: string }
    | { ok: false; code: string; error: string }
  >;
  /** Optional lazy Lead revive door (for unit tests overriding reopenOrReviveLeadIfNeeded directly). */
  reopenOrReviveLeadIfNeeded?: (
    slug: string,
  ) => Promise<{ ok: true; agentId: string; revived: boolean; created: boolean } | undefined>;
  /** Notify LeadMailRuntime when ensureSeat dispatches an explicit initial message to a seat (v0.0.28, ADR 0018 §2). */
  onSeatKickoffSent?: (input: { slug: string; seat: "supervisor" | "lead"; agentId: string }) => void;
  /** Whether a seat has already received its initial user/kickoff turn. */
  isSeatStarted?: (agent: { id: string; lastUserMessageAt?: string | null }) => boolean;
  /** Reset in-memory mailbox state for a project on Owner-only Project reset (v0.0.24). */
  resetProjectMailbox?: (slug: string) => void;
  /**
   * The UI's quick-dispatch door (v0.0.20, ADR 0013 §4): the `leadDispatch`
   * handler routes through the Lead-mailbox runtime's `dispatchLead` — the
   * same `enqueueLeadMail` + `pumpProjectLead` pipeline the spool's
   * `lead_dispatch` rides. Without it the RPC refuses by name (the spool's
   * `lead-dispatch-unavailable` precedent).
   */
  leadDispatch?: (request: SpoolLeadDispatchRequest, options?: { existingDesignSnapshot: true }) => Promise<SpoolReply>;
  supervisorReport?: (request: SpoolSupervisorReportRequest) => Promise<SpoolReply>;
  enqueueLeadMail?: (
    slug: string,
    mail: { requestId?: string; to?: MailRecipient; from: LeadMailFrom; kind: LeadMailKind; task?: string; storeRelease?: boolean; text: string },
  ) => Promise<{ mailId: string }>;
  pumpProjectLead?: (slug: string) => Promise<void>;
  peerWatchdog?: PeerWatchdogRuntime | (() => PeerWatchdogRuntime | undefined);
  /**
   * The Supervisor-mailbox pump door (v0.6.1, ADR 0057 §5): the Lead-mailbox
   * runtime's `pumpProjectSupervisor` is the implementation — the bind paths
   * (auto-bind on session open, `factory.supervisor.adopt`) call it so a newly
   * bound Supervisor receives its Seat kickoff packet plus every held report in
   * one first turn, through the same drain the mailbox owns.
   */
  pumpSupervisorMailbox?: (slug: string) => Promise<void>;
  /**
   * The vault transport seam (v0.0.21, ADR 0014 §2; tests): every external
   * CLI call the four `factory.vault.*` handlers make — `gh api`,
   * `git clone/pull/add/commit/push` — rides this injectable `VaultRunner`
   * instead of the vendored core's default (real children with
   * `GIT_TERMINAL_PROMPT: "0"`), the same law `listPlugins`/`installPlugin`/
   * `managePlugin` carry: tests drive both transports from in-memory
   * fixtures, zero network.
   */
  vaultRunner?: VaultRunner;
  /** Optional quota fallback reader (created internally when omitted). */
  quotaReader?: QuotaReader;
  /** Optional per-Project usage rollup runtime (v0.0.87, ADR 0043 §4–§5): the
   * snapshot's `projectUsage` gather, the retiring seat flushes, and the
   * reset/delete hygiene all ride it. Optional so unwired tests degrade to a
   * null usage half, never a failed snapshot.
   */
  usage?: UsageRuntime;
  /**
   * Rotate seats (ADR 0060): the Lead-mailbox runtime's own clear — supersedes
   * the Project's in-flight seat jobs, drops its mail and Lead/Supervisor
   * handover records and cancels in-flight seat handoffs. Without it the act
   * is refused `project-rotate-unavailable`.
   */
  rotateProjectMailbox?: (slug: string) => void;
  /** Rotate shared Product Supervisor mailbox + handoff records (ADR 0085). */
  rotateProductSupervisorMailbox?: (productSlug: string) => void;
  /** Multi-Repo Product service (ADR 0085). */
  productService?: ProductService;
  /** Pump shared Product Supervisor mailbox (ADR 0085). */
  pumpProductSupervisorMailbox?: (productSlug: string) => Promise<void>;
  /** Daemon-wide Gate queue whose Project Gates are cancelled before reset/delete enters exclusive maintenance. */
  gateQueue?: GateQueue | (() => GateQueue | undefined);
  /** Optional hook notified after a non-read surface handler completes. */
  onStateChange?: (event: { handler: string; projectSlug?: string; projectRoot?: string }) => void;
  /** Shared in-flight setup proposal runs map (for single-flight lock + crash recovery). */
  activeSetupProposalRuns?: Map<string, string>;
  /** Optional Supervisor mailbox wakeup door fired after Setup Proposal approve/fail/decline. */
  notifySupervisorSetup?: (projectSlug: string, requestId: string, text: string) => void | Promise<unknown>;
  /** Optional override for the `start-supervisor` watchdog timeout during async onboarding runs (defaults to 120s). */
  onboardingSupervisorTimeoutMs?: number;
  /** Optional OS network sandbox probe override for deterministic snapshot tests (ADR 0082). */
  probeOsSandbox?: () => OsSandboxStatus | OsNetworkSandboxProbeResult;
  /** Optional StateHub wired for immediate snapshot-cache invalidation and background backfill events. */
  stateHub?: StateHub;
  /** Server-side Project Docs Alignment runner (ADR 0100). */
  docsAlignmentRunner?: DocsAlignmentRunner;
  /** Persistent Design Lead runner (ADR 0102). */
  designLeadRunner?: DesignLeadRunner;
  onLog?: (message: string) => void;
}

function realpathSafe(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function codeOf(err: unknown): string {
  return err instanceof FactoryError ? err.code : "failed";
}

function accountSlotOf(agent: SurfaceAgentSnapshot): string | undefined {
  const fromLabel = typeof agent.labels?.factoryAccountSlot === "string" ? agent.labels.factoryAccountSlot.trim() : "";
  if (fromLabel !== "") return fromLabel;
  const fromMeta = typeof agent.metadata?.factoryAccountSlot === "string" ? agent.metadata.factoryAccountSlot.trim() : "";
  return fromMeta !== "" ? fromMeta : undefined;
}

/** Extracts a validated non-negative integer background-work count, or undefined when absent/invalid. */
function backgroundWorkCountOf(agent: SurfaceAgentSnapshot): number | undefined {
  const count = agent.backgroundWork?.count;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return undefined;
  return count === 0 ? 0 : count;
}

/** One companion install's sentence — the source actually used, the ref when one was given. */
function pluginsInstallSummary(input: { ids: readonly string[]; source: string; ref?: string; batch: boolean }): string {
  if (input.ids.length === 0) return "every companion is already installed — nothing to do";
  const ids = input.ids.join(", ");
  const from = input.batch ? "their canonical sources" : input.source;
  return `installed ${ids} from ${from}${input.ref === undefined ? "" : ` at ref ${input.ref}`}`;
}

/** One companion manage act's sentence — the per-action verb, house style (with honest update outcome in v0.0.25, ADR 0012 §4). */
function pluginsManageSummary(pluginId: string, action: DaemonPluginAction, update?: DaemonPluginUpdateRow): string {
  switch (action) {
    case "enable":
      return `enabled ${pluginId} on the daemon`;
    case "disable":
      return `disabled ${pluginId} on the daemon`;
    case "reload":
      return `reloaded ${pluginId} on the daemon`;
    case "update": {
      if (update?.updated === false) {
        const curr = update.currentCommit ? ` (${update.currentCommit.slice(0, 7)})` : "";
        return `${pluginId} is already up to date${curr}`;
      }
      if (update?.updated === true) {
        if (update.previousCommit && update.currentCommit) {
          return `updated ${pluginId} (${update.previousCommit.slice(0, 7)} → ${update.currentCommit.slice(0, 7)})`;
        }
        if (update.currentCommit) {
          return `updated ${pluginId} to ${update.currentCommit.slice(0, 7)}`;
        }
      }
      return `updated ${pluginId} to the latest revision`;
    }
    case "remove":
      return `removed ${pluginId} from the daemon`;
  }
}

export function createSurfaceHandlers(deps: SurfaceDeps) {
  const resolveDaemon = (context?: SurfaceCallContext): SurfaceDaemonApi => {
    const fromCall = context?.paseo;
    if (fromCall !== undefined) return fromCall as SurfaceDaemonApi;
    return typeof deps.daemon === "function" ? deps.daemon() : deps.daemon;
  };
  const log = deps.onLog ?? (() => {});
  const failure = <C extends string>(code: C, error: string) => ({ ok: false as const, code, error });
  let snapshotCache!: ReturnType<typeof createSnapshotCache>;
  const activeSetupProposalRuns = deps.activeSetupProposalRuns ?? new Map<string, string>();
  const activeStoreReleaseStudios = new Map<
    string,
    { url: string; urls: string[]; commandHint: string; runId?: string; stop: () => void }
  >();
  const inFlightStudioLaunches = new Map<
    string,
    Promise<
      | { ok: true; url: string; urls: string[]; commandHint: string }
      | { ok: false; code: string; error: string }
    >
  >();
  const DYNAMIC_TOOLS_LIST_CHANGED_PROVIDERS: ReadonlySet<string> = new Set(["opencode", "pi"]);
  const isWorkspaceOwnedByProject = (
    workspaceId: string,
    project: { slug: string; root: string },
  ): boolean => {
    const diskCwd = readPaseoWorkspaceCwdOnDisk(deps.home, workspaceId);
    if (diskCwd !== undefined) {
      return realpathSafe(diskCwd) === realpathSafe(project.root);
    }
    for (const prod of listProductRegistrations(deps.stateDir)) {
      if (prod.workspaceId === workspaceId) {
        return prod.primaryProject === project.slug;
      }
    }
    const selfReg = readProjectRegistration(deps.stateDir, project.slug);
    const selfProduct = findProductByProject(deps.stateDir, project.slug);
    const normSelfRoot = realpathSafe(project.root);
    for (const other of listProjectRegistrations(deps.stateDir)) {
      if (other.slug === project.slug || other.workspaceId !== workspaceId) continue;
      if (realpathSafe(other.root) === normSelfRoot) continue;
      if (
        (selfProduct !== undefined && selfProduct.primaryProject === other.slug) ||
        ((other.supervisor !== undefined || other.lead !== undefined) &&
          selfReg?.supervisor === undefined &&
          selfReg?.lead === undefined)
      ) {
        return false;
      }
    }
    return true;
  };
  const readRecoveredSetupProposal = (slug: string): SetupProposalRecord | null => {
    try {
      return recoverInterruptedSetupProposal(deps.stateDir, slug, activeSetupProposalRuns) ?? null;
    } catch (err) {
      log(`setup-proposal: could not read proposal for ${slug} (${messageOf(err)})`);
      return null;
    }
  };

  // ---- the Per-Project routing half (v0.0.89, ADR 0045 §1) -------------------------------
  //
  // With a registry wired, Project-scoped acts resolve their target Project
  // through the context-first order and run on that Project's own Factory —
  // its isolated ledger, reports and gate logs under
  // `<stateDir>/projects/<slug>/`. Unwired, the single root Factory stands
  // exactly as before.

  /** The Factory owning a Project slug — the registry's cached instance, else the root Factory. */
  const factoryForSlug = (slug: string): Factory => (deps.registry === undefined ? deps.factory : deps.registry.factoryForProject(slug));

  /**
   * The Contract for `task` as THIS Project's own stream sees it (v0.0.89):
   * the stream's Factory first, the legacy root bridge second. Unlike the
   * task-only `resolveTaskFactory` lookup, this never refuses on a Task id two
   * Projects share — the stream already names the Project, so each side of the
   * collision resolves its own Contract.
   */
  const contractInProject = (task: string, slug: string) => {
    let factory: Factory;
    try {
      factory = factoryForSlug(slug);
    } catch {
      return undefined; // an unopenable Project Ledger answers "no contract", never a failed snapshot
    }
    const contract = factory.contractFor(task);
    if (contract !== undefined) return contract;
    return factory === deps.factory ? undefined : deps.factory.contractFor(task);
  };

  /**
   * Resolves the Factory holding a task's Contract by task id (the unique-
   * Task-lookup arm). `ambiguous` names the by-name refusal a task id shared
   * by several Projects carries; `root` keeps the legacy single-Factory path
   * (and the root Factory's own `unknown-task` refusal names the miss).
   */
  const resolveTaskFactory = (task: string): { ok: true; factory: Factory; slug?: string } | { ok: false; code: string; error: string } => {
    if (deps.registry === undefined) return { ok: true, factory: deps.factory };
    const target = resolveTargetProject(deps.registry, { task });
    if (target.ok) {
      const factory = deps.registry.factoryForProject(target.slug);
      // The legacy root bridge (the spool router's precedent): a task the
      // Project's Factory does not own but the root Factory still does — a
      // root-ledger upgrade flow, or un-migrated bytes — reads and mutates on
      // the root, never a wrong-Project unknown-task.
      if (factory.contractFor(task) === undefined && deps.factory.contractFor(task) !== undefined) {
        return { ok: true, factory: deps.factory };
      }
      return { ok: true, factory, slug: target.slug };
    }
    if (target.code === "ambiguous-task-project") return { ok: false, code: target.code, error: target.message };
    return { ok: true, factory: deps.factory };
  };

  /**
   * The Project an Owner act (`projectReset`, `projectRotate`) targets: an
   * explicit root (a git repo, or a registered root), else a registered slug,
   * else the single registered Project. Refusals are `unknown-project` /
   * `ambiguous-project`; `verb` words the ambiguity hint.
   */
  const resolveActTarget = (
    input: { projectRoot?: string; project?: string },
    verb: string,
  ): { ok: true; project: { slug: string; root: string } } | ReturnType<typeof failure> => {
    if (input.projectRoot !== undefined && input.projectRoot.trim() !== "") {
      const rawRoot = input.projectRoot.trim();
      const resolved = resolveProject(rawRoot);
      if (resolved.ok) return { ok: true, project: { slug: resolved.slug, root: resolved.root } };
      const byRoot = listProjectRegistrations(deps.stateDir).find((reg) => reg.root === rawRoot);
      if (byRoot !== undefined) return { ok: true, project: { slug: byRoot.slug, root: byRoot.root } };
      return failure("unknown-project", `project root ${rawRoot} does not resolve to a git repository — ${resolved.reason}`);
    }
    if (input.project !== undefined && input.project.trim() !== "") {
      const slug = input.project.trim();
      const reg = readProjectRegistration(deps.stateDir, slug);
      if (reg !== undefined) return { ok: true, project: { slug: reg.slug, root: reg.root } };
      return failure("unknown-project", `project "${slug}" is not registered — pass projectRoot or a known project slug`);
    }
    const registrations = listProjectRegistrations(deps.stateDir);
    if (registrations.length === 1) return { ok: true, project: { slug: registrations[0]!.slug, root: registrations[0]!.root } };
    if (registrations.length === 0) return failure("unknown-project", "no project specified and no project is registered");
    return failure(
      "ambiguous-project",
      `more than one project is registered (${registrations.map((r) => r.slug).join(", ")}) — pass projectRoot or project to name the one to ${verb}`,
    );
  };

  /** The maintenance lane a project reset/delete runs on — the target Project's own Factory. */
  const factoryForResetTarget = (
    input: { projectRoot?: string; project?: string; projectSlug?: string; workspace?: string } | undefined,
  ): Factory => {
    if (deps.registry === undefined || input === undefined) return deps.factory;
    const target = resolveTargetProject(deps.registry, {
      project: input.project !== undefined && input.project.trim() !== "" ? input.project : input.projectSlug,
      workspace: input.projectRoot !== undefined && input.projectRoot.trim() !== "" ? input.projectRoot : input.workspace,
    });
    return target.ok ? deps.registry.factoryForProject(target.slug) : deps.factory;
  };

  const resolveDeleteTarget = (
    input: { projectRoot?: string; projectSlug?: string; project?: string } = {},
  ): { ok: true; project: { slug: string; root: string; name: string } } | ReturnType<typeof failure> => {
    const rawRoot = (input.projectRoot ?? "").trim();
    const rawSlug = (input.projectSlug ?? input.project ?? "").trim();
    if (rawRoot !== "") {
      const resolved = resolveProject(rawRoot);
      if (resolved.ok) {
        return { ok: true, project: { slug: resolved.slug, root: resolved.root, name: basename(resolved.root) || resolved.slug } };
      }
      const registrations = listProjectRegistrations(deps.stateDir);
      const byMatch = registrations.find(
        (reg) => reg.root === rawRoot || realpathSafe(reg.root) === realpathSafe(rawRoot) || reg.slug === rawRoot,
      );
      if (byMatch !== undefined) {
        return { ok: true, project: { slug: byMatch.slug, root: byMatch.root, name: basename(byMatch.root) || byMatch.slug } };
      }
      if (rawSlug !== "") {
        const bySlug = readProjectRegistration(deps.stateDir, rawSlug);
        if (bySlug !== undefined) {
          return { ok: true, project: { slug: bySlug.slug, root: bySlug.root, name: basename(bySlug.root) || bySlug.slug } };
        }
        return { ok: true, project: { slug: rawSlug, root: rawRoot, name: basename(rawRoot) || rawSlug } };
      }
      return failure("unknown-project", `project root ${rawRoot} does not resolve to a registered project or git repository — ${resolved.reason}`);
    }
    if (rawSlug !== "") {
      const reg = readProjectRegistration(deps.stateDir, rawSlug);
      if (reg !== undefined) {
        return { ok: true, project: { slug: reg.slug, root: reg.root, name: basename(reg.root) || reg.slug } };
      }
      return failure("unknown-project", `project "${rawSlug}" is not registered — pass projectRoot or a known projectSlug`);
    }
    const registrations = listProjectRegistrations(deps.stateDir);
    if (registrations.length === 1) {
      const only = registrations[0]!;
      return { ok: true, project: { slug: only.slug, root: only.root, name: basename(only.root) || only.slug } };
    }
    if (registrations.length === 0) {
      return failure("unknown-project", "no project specified and no project is registered");
    }
    return failure(
      "ambiguous-project",
      `more than one project is registered (${registrations.map((r) => r.slug).join(", ")}) — pass projectRoot or projectSlug to name the one to delete`,
    );
  };

  const resolveGateQueue = (): GateQueue | undefined =>
    typeof deps.gateQueue === "function" ? deps.gateQueue() : deps.gateQueue;

  const currentGateQueueSnapshot = (): GateQueueSnapshot => {
    const live = resolveGateQueue();
    if (live !== undefined) return live.snapshot();
    const persisted = readPersistedGateQueue(join(deps.stateDir, GATE_QUEUE_FILENAME), 1);
    return persisted !== undefined
      ? snapshotFromGateQueueFile(persisted)
      : { paused: false, concurrency: 1, running: [], queued: [] };
  };

  const projectDisplayName = (slug: string, reg?: ProjectRegistration): string =>
    reg?.name ?? (reg !== undefined ? basename(reg.root) || slug : slug);

  const resolveQueueLogPath = (item: GateQueueItem): string | null => {
    if (typeof item.logPath === "string" && item.logPath.trim() !== "") return item.logPath;
    const baseDir = item.useRootFactory === true ? deps.stateDir : projectStateDir(deps.stateDir, item.projectSlug);
    const contract = contractInProject(item.task, item.projectSlug);
    return join(baseDir, `gate-${attemptEvidenceName(item.task, item.attempt, contract)}.log`);
  };

  const buildGateQueueView = (
    snap: GateQueueSnapshot,
    regBySlug: ReadonlyMap<string, ProjectRegistration>,
    workspaceBySlug?: ReadonlyMap<string, string | null>,
    now = Date.now(),
  ): GateQueueView => {
    const ordered = [...snap.running, ...snap.queued];
    const aheadMeta: GateQueueAheadEntryView[] = [];
    const running: GateQueueEntryView[] = [];
    const queued: GateQueueEntryView[] = [];

    for (let idx = 0; idx < ordered.length; idx += 1) {
      const item = ordered[idx]!;
      const reg = regBySlug.get(item.projectSlug);
      const projectName = projectDisplayName(item.projectSlug, reg);
      const projectRoot = reg?.root ?? null;
      const workspaceId = workspaceBySlug?.get(item.projectSlug) ?? reg?.workspaceId ?? null;
      const logPath = resolveQueueLogPath(item);
      const logExists = logPath !== null && existsSync(logPath);
      const enqueuedMs = Date.parse(item.enqueuedAt);
      const startedMs = item.startedAt !== undefined ? Date.parse(item.startedAt) : Number.NaN;
      const waitMs = item.status === "running"
        ? (Number.isFinite(startedMs) && Number.isFinite(enqueuedMs) ? Math.max(0, startedMs - enqueuedMs) : 0)
        : (Number.isFinite(enqueuedMs) ? Math.max(0, now - enqueuedMs) : 0);
      const elapsedMs = item.status === "running"
        ? (Number.isFinite(startedMs) ? Math.max(0, now - startedMs) : 0)
        : null;
      const ahead = aheadMeta.map((a) => ({ ...a }));
      const entry: GateQueueEntryView = {
        id: item.id,
        projectSlug: item.projectSlug,
        projectName,
        projectRoot,
        workspaceId,
        task: item.task,
        attempt: item.attempt,
        status: item.status,
        ...(item.stage ? {stage:item.stage} : {}),
        queuedAt: item.enqueuedAt,
        startedAt: item.startedAt ?? null,
        waitMs,
        elapsedMs,
        timeoutMs: item.timeoutMs,
        position: idx + 1,
        aheadCount: ahead.length,
        ahead,
        logPath,
        logExists,
        ...(item.mechanical === undefined ? {} : { mechanical: item.mechanical }),
        ...(item.agent === undefined ? {} : { agentId: item.agent }),
      };
      if (item.status === "running") running.push(entry);
      else queued.push(entry);
      aheadMeta.push({
        id: item.id,
        projectSlug: item.projectSlug,
        projectName,
        task: item.task,
        attempt: item.attempt,
        status: item.status,
      });
    }

    return {
      paused: snap.paused,
      pausedAt: snap.pausedAt ?? null,
      concurrency: snap.concurrency,
      running,
      queued,
    };
  };

  const panelGateQueueEntries = (
    snap: GateQueueSnapshot,
    slug: string,
    root: string,
    regBySlug: ReadonlyMap<string, ProjectRegistration>,
    now = Date.now(),
  ): PanelGateQueueEntry[] => {
    const view = buildGateQueueView(snap, regBySlug, undefined, now);
    const ordered = [...view.running, ...view.queued];
    const originalById = new Map([...snap.running, ...snap.queued].map((item) => [item.id, item]));
    const entries: PanelGateQueueEntry[] = [];
    for (const entry of ordered) {
      const raw = originalById.get(entry.id);
      if (raw === undefined || !gateItemBelongsToProject(deps.stateDir, slug, root, raw)) continue;
      const headAhead = entry.ahead[0];
      entries.push({
        id: entry.id,
        task: entry.task,
        attempt: entry.attempt,
        status: entry.status,
        position: entry.position,
        aheadCount: entry.aheadCount,
        aheadLabel: headAhead === undefined ? null : `${headAhead.projectName} · ${headAhead.task}`,
        ...(entry.ahead.length === 0 ? {} : { ahead: entry.ahead }),
        paused: snap.paused,
        ...(entry.stage ? {stage:entry.stage} : {}),
        queuedAt: entry.queuedAt,
        startedAt: entry.startedAt,
        ...(entry.mechanical === undefined ? {} : { mechanical: entry.mechanical }),
      });
    }
    return entries;
  };

  const latestGateOf = (
    events: readonly LedgerEvent[],
    projectQueueEntries: readonly GateQueueEntryView[],
  ): OverviewLatestGate | null => {
    const active = projectQueueEntries.find((entry) => entry.status === "running") ?? projectQueueEntries[0];
    if (active !== undefined) {
      return {
        state: active.status,
        verdict: null,
        task: active.task,
        attempt: active.attempt,
        ts: active.startedAt ?? active.queuedAt,
        note: null,
      };
    }
    const latestFinished = events.findLast(
      (evt): evt is Extract<LedgerEvent, { event: "gate_finished" }> => evt.event === "gate_finished",
    );
    if (latestFinished !== undefined) {
      return {
        state: latestFinished.verdict,
        verdict: latestFinished.verdict,
        task: latestFinished.task,
        attempt: latestFinished.attempt,
        ts: latestFinished.ts,
        note: latestFinished.note.trim() === "" ? null : latestFinished.note,
      };
    }
    return null;
  };

  const cancelGatesBeforeProjectMaintenance = async (
    kind: "projectReset" | "projectDelete",
    rawInput: unknown,
    rawContext: unknown,
  ): Promise<void> => {
    const queue = resolveGateQueue();
    if (queue === undefined) return;
    const input = (rawInput !== null && typeof rawInput === "object" ? rawInput : {}) as {
      projectRoot?: string;
      projectSlug?: string;
      project?: string;
      keepSeats?: boolean;
      seat?: string;
    };
    const context = (rawContext !== null && typeof rawContext === "object" ? rawContext : undefined) as
      | (SurfaceCallContext & { seat?: string })
      | undefined;
    if (kind === "projectDelete") {
      const callerSeat =
        typeof input.seat === "string" && input.seat.trim() !== ""
          ? input.seat.trim()
          : typeof context?.seat === "string" && context.seat.trim() !== ""
            ? context.seat.trim()
            : "";
      if (isProjectSeat(callerSeat)) return;
      const target = resolveDeleteTarget(input);
      if (!target.ok) return;
      await cancelProjectGates({
        gateQueue: queue,
        stateDir: deps.stateDir,
        slug: target.project.slug,
        root: target.project.root,
        note: "cancelled-by-project-delete",
      });
      return;
    }
    const target = resolveActTarget(input, "reset");
    if (!target.ok) return;
    const protectedPluginDir = deps.pluginDir ?? pluginDirFor(deps.home);
    if (input.keepSeats !== true) {
      try {
        checkProjectResetRepository(target.project.root, protectedPluginDir);
      } catch {
        return;
      }
    }
    await cancelProjectGates({
      gateQueue: queue,
      stateDir: deps.stateDir,
      slug: target.project.slug,
      root: target.project.root,
      note: "cancelled-by-project-reset",
    });
  };
  let localUpdateSnapshot: { statuses: ReadonlyMap<string, DaemonPluginSourceStatus>; checkedAt: string } | null = null;
  let localToolUpdateSnapshot: Record<"factory-skills-pack", CompanionToolUpdateStatus> | null = null;

  /**
   * The vault half's gather (v0.0.21, ADR 0014 §4; v0.0.22 guided `gh` probe):
   * the vendored core's filesystem probe over `deps.home` — config fields, the
   * `<home>/vault/.git` clone probe, and the shared-secret readiness pills,
   * plus a cached `probeGhAuth` check when unconfigured so the Header Vault
   * Bar can greet `@<ghUser>` with `<ghUser>/factory-vault`. The core folds a
   * damaged config into `error`; a probe that still throws degrades the same
   * way (the daemon-half law: never a failed snapshot).
   */
  const vaultStatusOf = (options?: { refresh?: boolean }): Promise<VaultStatusView> => {
    if (options?.refresh) snapshotCache.invalidateVaultStatus();
    return snapshotCache.getVaultStatus();
  };

  /** The transport handlers' shared runner leg — the injected seam, else the core's default children. */
  const vaultRunnerOptions = (): { runner?: VaultRunner } => (deps.vaultRunner === undefined ? {} : { runner: deps.vaultRunner });

  const runTextOrNull = async (
    runner: VaultRunner,
    command: string,
    args: readonly string[],
    cwd?: string,
  ): Promise<string | null> => {
    try {
      const buf = await runner({ command, args, ...(cwd === undefined ? {} : { cwd }) });
      const text = buf.toString("utf8").trim();
      return text === "" ? null : text;
    } catch {
      return null;
    }
  };

  const callerSeatOf = (input?: { seat?: string }, context?: { seat?: string }): string =>
    typeof input?.seat === "string" && input.seat.trim() !== ""
      ? input.seat.trim()
      : typeof context?.seat === "string" && context.seat.trim() !== ""
        ? context.seat.trim()
        : "";

  const readReleaseSettingsViewForProject = async (project: { slug: string; root: string }): Promise<ReleaseSettingsView> => {
    const runner = deps.vaultRunner ?? builtinVaultRunner;
    const stored = readReleaseSettings(deps.stateDir, project.slug);
    const pending = readReleaseRequest(deps.stateDir, project.slug);
    const ghAuth = await probeGhAuth(deps.vaultRunner);

    const remoteUrl = await runTextOrNull(runner, "git", ["remote", "get-url", "origin"], project.root);
    let checkedOutBranch = await runTextOrNull(runner, "git", ["symbolic-ref", "--short", "HEAD"], project.root);
    if (checkedOutBranch === null) {
      const rev = await runTextOrNull(runner, "git", ["rev-parse", "--abbrev-ref", "HEAD"], project.root);
      checkedOutBranch = rev !== null && rev !== "HEAD" ? rev : null;
    }

    let origin: ReleaseOriginView | null = null;
    let defaultBranch: string | null = checkedOutBranch;
    const candidates = new Set<string>();

    if (remoteUrl !== null) {
      let slug = parseGithubSlugFromRemoteUrl(remoteUrl);
      let visibility: "private" | "public" | null = null;
      let ghDefaultBranch: string | null = null;

      if (ghAuth.ghAuthenticated) {
        const viewArgs = slug !== null
          ? ["repo", "view", slug, "--json", "nameWithOwner,isPrivate,defaultBranchRef"]
          : ["repo", "view", "--json", "nameWithOwner,isPrivate,defaultBranchRef"];
        const rawView = await runTextOrNull(runner, "gh", viewArgs, project.root);
        if (rawView !== null) {
          try {
            const parsed = JSON.parse(rawView) as {
              nameWithOwner?: unknown;
              isPrivate?: unknown;
              defaultBranchRef?: { name?: unknown } | null;
            };
            if (typeof parsed.nameWithOwner === "string" && parsed.nameWithOwner.trim() !== "") {
              slug = parsed.nameWithOwner.trim();
            }
            if (typeof parsed.isPrivate === "boolean") {
              visibility = parsed.isPrivate ? "private" : "public";
            }
            if (typeof parsed.defaultBranchRef?.name === "string" && parsed.defaultBranchRef.name.trim() !== "") {
              ghDefaultBranch = parsed.defaultBranchRef.name.trim();
            }
          } catch {
            // ignore malformed gh repo view JSON
          }
        }
      }

      if (ghDefaultBranch === null) {
        const originHead = await runTextOrNull(runner, "git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], project.root);
        if (originHead !== null) {
          ghDefaultBranch = originHead.startsWith("origin/") ? originHead.slice("origin/".length) : originHead;
        }
      }

      defaultBranch = ghDefaultBranch ?? checkedOutBranch;
      origin = {
        remoteUrl,
        slug,
        visibility,
        defaultBranch,
      };

      if (defaultBranch !== null) candidates.add(defaultBranch);
      if (checkedOutBranch !== null) candidates.add(checkedOutBranch);
      if (stored.branch !== undefined) candidates.add(stored.branch);

      const trackingRefs = await runTextOrNull(runner, "git", ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"], project.root);
      if (trackingRefs !== null) {
        for (const line of trackingRefs.split(/\r?\n/)) {
          const ref = line.trim();
          if (ref === "" || ref === "origin/HEAD" || ref === "HEAD") continue;
          candidates.add(ref.startsWith("origin/") ? ref.slice("origin/".length) : ref);
        }
      }
      const isLocalRemote = !remoteUrl.includes("://") && !/^[^/]+@[^:]+:/.test(remoteUrl);
      if (isLocalRemote || ghAuth.ghAuthenticated) {
        const lsHeads = await runTextOrNull(runner, "git", ["ls-remote", "--heads", "origin"], project.root);
        if (lsHeads !== null) {
          for (const line of lsHeads.split(/\r?\n/)) {
            const match = /\srefs\/heads\/(.+)$/.exec(line.trim());
            if (match?.[1]) candidates.add(match[1].trim());
          }
        }
      }
    }

    const projectFactory =
      deps.registry !== undefined && readProjectRegistration(deps.stateDir, project.slug) !== undefined
        ? deps.registry.factoryForProject(project.slug)
        : deps.factory;
    const ledgerEvents = projectFactory.ledger.events;
    const resetIdx = ledgerEvents.findLastIndex((evt) => (evt as { event: string }).event === "project_reset");
    const lastEvt = [...ledgerEvents.slice(resetIdx + 1)]
      .reverse()
      .find((evt) => (evt as { event: string }).event === "release_published") as
      | {
          version: string;
          tag: string;
          commit: string;
          branch: string;
          url?: string | null;
          mode: ProjectReleaseMode;
          ts: string;
        }
      | undefined;

    const lastRelease: LastReleaseView | null = lastEvt === undefined
      ? null
      : {
          version: lastEvt.version,
          tag: lastEvt.tag,
          commit: lastEvt.commit,
          branch: lastEvt.branch,
          url: lastEvt.url ?? null,
          mode: lastEvt.mode,
          ts: lastEvt.ts,
        };

    return {
      project: project.slug,
      projectRoot: project.root,
      mode: stored.mode,
      branch: stored.branch ?? null,
      resolvedBranch: stored.branch ?? defaultBranch,
      defaultBranch,
      branchCandidates: [...candidates],
      updatedAt: stored.updatedAt ?? null,
      pendingRequest: pending === undefined
        ? null
        : {
            ...(pending.version !== undefined ? { version: pending.version } : {}),
            requestedAt: pending.requestedAt,
          },
      origin,
      gh: {
        installed: ghAuth.ghInstalled,
        authenticated: ghAuth.ghAuthenticated,
        user: ghAuth.ghUser,
      },
      lastRelease,
    };
  };

  const resolveStoreReleaseRunnerStatus = async (): Promise<StoreReleaseRunnerStatus> => {
    if (deps.storeReleaseRunnerProbe !== undefined) {
      return deps.storeReleaseRunnerProbe();
    }
    const install = await resolveReleaseLabWithDaemon(deps.home, deps.listPlugins ?? listDaemonPlugins);
    return {
      installed: install.installed,
      enabled: install.enabled,
      status: install.status,
      path: install.path,
      binPath: install.binPath,
    };
  };

  const readReconciledStoreReleaseForProject = (
    project: { slug: string; root: string },
    events: readonly LedgerEvent[],
    now = Date.now(),
  ) => {
    const raw = readLatestStoreReleaseRun(deps.home, project);
    return reconcileStoreReleaseRunStatus({
      lastRun: raw.lastRun,
      activeHole: raw.activeHole,
      ledgerEvents: events,
      isLiveInProcess: hasActiveStoreReleaseForProject(project.slug),
      now,
    });
  };

  const readLatestDirectiveForProject = (
    slug: string,
  ): { text: string; ts: string; resolvedByReport: boolean } | null =>
    snapshotCache.getLatestDirectiveForProject(slug);

  const readStoreReleaseViewForProject = async (project: { slug: string; root: string }): Promise<StoreReleaseView> => {
    const stored = readStoreReleaseSettings(deps.stateDir, project.slug);
    const pending = readStoreReleaseRequest(deps.stateDir, project.slug);
    const baseVault = readVaultStoreReadiness(deps.home);
    const platforms = detectMobilePlatforms(project.root);
    let vault = { ...baseVault } as StoreReleaseView["vault"];
    if (platforms.includes("android") || platforms.includes("expo")) {
      try {
        const inspected = inspectProjectVaultSecrets(deps.home, project.root, project.slug);
        vault = {
          ...baseVault,
          androidKeystore: inspected.androidKeystoreState,
          appKey: inspected.appKey,
        };
      } catch {
        // leave base vault readiness when project root cannot be inspected
      }
    }
    const runner = await resolveStoreReleaseRunnerStatus();
    let projectEvents: readonly LedgerEvent[] = [];
    try {
      projectEvents = factoryForSlug(project.slug).ledger.events;
    } catch {
      projectEvents = [];
    }
    const { lastRun, activeHole } = readReconciledStoreReleaseForProject(project, projectEvents);
    const rlSettings = readReleaseLabProjectSettings(deps.home, project.slug);
    return {
      project: project.slug,
      projectRoot: project.root,
      mode: stored.mode,
      executionTarget: rlSettings.executionTarget,
      remoteDispatchRepo: rlSettings.remoteDispatchRepo,
      updatedAt: stored.updatedAt ?? null,
      pendingRequest: pending === undefined
        ? null
        : {
            target: pending.target,
            ...(pending.platforms !== undefined ? { platforms: pending.platforms } : {}),
            ...(pending.executionTarget !== undefined ? { executionTarget: pending.executionTarget } : {}),
            ...(pending.resumeRunId !== undefined ? { resumeRunId: pending.resumeRunId } : {}),
            requestedAt: pending.requestedAt,
          },
      vault,
      platforms,
      isMobile: platforms.length > 0,
      ...(platforms.length > 0 ? { assetsStatus: inspectStoreAssetsStatus(project.root) } : {}),
      runner,
      lastRun,
      activeHole,
    };
  };

  /**
   * Resolves a projectRoot RPC input — the one door every seats-only act
   * enters through (F8's five-fold stanza folded). The failure arm IS the
   * handlers' refusal reply (code + sentence, tests key on the reason), so
   * call sites return it verbatim; snapshot stays on raw `resolveProject`
   * because it degrades to the global view instead of refusing.
   */
  const projectOrRefusal = (
    projectRoot: string,
  ): Extract<ProjectResolution, { ok: true }> | { ok: false; code: "unknown-project"; error: string } => {
    const project = resolveProject(projectRoot);
    return project.ok
      ? project
      : { ok: false, code: "unknown-project" as const, error: `project root ${projectRoot} does not resolve to a git repository — ${project.reason}` };
  };

  const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
  const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

  const validateHelperMcpNameForSurface = (
    rawName: unknown,
  ): { ok: true; name: string } | { ok: false; error: string } => {
    if (typeof rawName !== "string" || ASCII_CONTROL_RE.test(rawName)) {
      return { ok: false, error: "Helper MCP name must be a string without control characters" };
    }
    const normalized = normalizeMcpName(rawName);
    if (normalized === null) {
      return { ok: false, error: `Helper MCP name must be a safe identifier (1..${HELPER_MCP_NAME_MAX_CHARS} chars)` };
    }
    return { ok: true, name: normalized };
  };

  const projectHelperMcpProjection = (project: {
    slug: string;
    root: string;
  }): { projectHelperMcps: ProjectHelperMcpView[]; projectHelperMcpsExplicit: boolean } => {
    let projectSettings: ProjectSettings = { schemaVersion: 1, revision: 0 };
    try {
      projectSettings = readProjectSettings(deps.stateDir, project.slug);
    } catch {
      projectSettings = { schemaVersion: 1, revision: 0 };
    }
    const catalogServers = discoverHelperMcps({ stateDir: deps.stateDir, userHome: resolveSurfaceUserHome() }).servers;
    const classifiedRepoMcps = classifyRepoMcps({
      stateDir: deps.stateDir,
      projectSlug: project.slug,
      projectRoot: project.root,
      projectSettings,
    });
    return foldProjectHelperMcps({
      project: { slug: project.slug, root: project.root, name: project.slug, supervisorId: null, leadId: null },
      catalogServers,
      projectSettings,
      classifiedRepoMcps,
    });
  };

  /**
   * The ADR 0017 §2 identity fallback (the lead-mailbox `liveSeatAgentByIdentity`
   * precedent): a seat started from Paseo's native New Chat picker carries no
   * `labels.seat` — the Project's `project.json` binding and the role-provider
   * id name it instead. Only the registration's bound agent id or a
   * role-provider agent pinned to this Project by label or cwd is accepted, so
   * a neighbor Project's seat is never grabbed.
   */
  const seatAgentByIdentity = (
    agents: SurfaceAgentSnapshot[],
    slug: string,
    seat: "supervisor" | "lead",
  ): SurfaceAgentSnapshot | undefined => {
    return seatCandidates(agents, deps.stateDir, seat, slug)[0];
  };

  const seatCandidatesForScope = (
    agents: SurfaceAgentSnapshot[],
    seat: "supervisor" | "lead",
    slug?: string,
  ): SurfaceAgentSnapshot[] => {
    if (seat === "supervisor" && slug !== undefined) {
      const product = findProductByProject(deps.stateDir, slug);
      if (product !== undefined) {
        const primarySlug = product.primaryProject;
        const primarySupervisor = resolveSupervisorBinding(deps.stateDir, primarySlug).supervisor;
        const primaryCandidates = seatCandidates(agents, deps.stateDir, "supervisor", primarySlug);
        const productReleased = new Set((product.releasedSupervisors ?? []).map((record) => record.agentId));
        const productBound = product.supervisor;
        const byProduct = agents.filter(
          (agent) =>
            agent.archivedAt === null &&
            !productReleased.has(agent.id) &&
            (agent.id === productBound || agent.labels?.product === product.slug),
        );
        const combined = [...new Map([...byProduct, ...primaryCandidates].map((agent) => [agent.id, agent])).values()];
        return combined
          .filter((agent) => !productReleased.has(agent.id))
          .sort(
            (a, b) =>
              Number(b.id === productBound) - Number(a.id === productBound) ||
              Number(b.id === primarySupervisor) - Number(a.id === primarySupervisor) ||
              b.updatedAt.localeCompare(a.updatedAt),
          );
      }
    }
    return seatCandidates(agents, deps.stateDir, seat, slug);
  };

  const resolveSupervisorAnchorProject = (
    slug: string,
    root: string,
  ): { slug: string; root: string; product?: ProductRegistration } => {
    const product = findProductByProject(deps.stateDir, slug);
    if (product === undefined) return { slug, root };
    const primaryReg = readProjectRegistration(deps.stateDir, product.primaryProject);
    if (primaryReg === undefined) return { slug, root, product };
    return { slug: primaryReg.slug, root: primaryReg.root, product };
  };

  const seatOf = async (daemon: SurfaceDaemonApi, seat: "supervisor" | "lead", projectSlug?: string): Promise<SurfaceAgentSnapshot | undefined> => {
    const page = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
    const agents = [...new Map(page.entries.map((entry) => [entry.agent.id, entry.agent])).values()];
    if (projectSlug !== undefined) return seatCandidatesForScope(agents, seat, projectSlug)[0];
    return (await liveSeatCandidates(daemon, deps.stateDir, seat, projectSlug))[0];
  };

  /**
   * The keep/active workspace-id sets the orphaned `local_checkout` sweep
   * keys on (v0.0.31, ADR 0017 §5): `keepWorkspaceIds` collects the Project's
   * live Supervisor/Lead workspace ids (the labeled seat agents first, the
   * `project.json` binding and registration fallback), `activeWorkspaceIds`
   * every workspace id a live non-archived agent resides in. Null when the
   * daemon cannot answer or reports no workspace ids at all — the sweep never
   * runs blind over a census it could not read.
   */
  const resolveSweepWorkspaceSets = async (
    daemon: SurfaceDaemonApi,
    project: { slug: string; root: string },
    extraKeepWorkspaceIds?: readonly string[],
  ): Promise<{ keepWorkspaceIds: string[]; activeWorkspaceIds: string[] } | null> => {
    let liveAgents: SurfaceAgentSnapshot[] = [];
    try {
      const page = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
      liveAgents = page.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null);
    } catch {
      return null; // no daemon answer — never sweep blind
    }
    const registration = readProjectRegistration(deps.stateDir, project.slug);
    const keep = new Set<string>();
    if (extraKeepWorkspaceIds !== undefined) {
      for (const id of extraKeepWorkspaceIds) {
        if (typeof id === "string" && id.trim() !== "") keep.add(id.trim());
      }
    }
    for (const seat of ["supervisor", "lead"] as const) {
      const seatAgent =
        liveAgents.find((agent) => agent.labels.seat === seat && agent.labels.project === project.slug) ??
        seatAgentByIdentity(liveAgents, project.slug, seat);
      if (typeof seatAgent?.workspaceId === "string" && seatAgent.workspaceId !== "") keep.add(seatAgent.workspaceId);
    }
    const normProjectRoot = realpathSafe(project.root);
    for (const agent of liveAgents) {
      if (typeof agent.workspaceId !== "string" || agent.workspaceId === "") continue;
      if (agent.labels.project === project.slug || realpathSafe(agent.cwd) === normProjectRoot) {
        keep.add(agent.workspaceId);
      }
    }
    if (typeof registration?.workspaceId === "string" && registration.workspaceId !== "") keep.add(registration.workspaceId);
    const active = new Set(
      liveAgents
        .map((agent) => agent.workspaceId)
        .filter((id): id is string => typeof id === "string" && id !== ""),
    );
    if (keep.size === 0 && active.size === 0) return null; // the daemon reports no workspace ids — never sweep blind
    return { keepWorkspaceIds: [...keep], activeWorkspaceIds: [...active] };
  };

  /**
   * The orphaned `local_checkout` sweep (v0.0.31, ADR 0017 §4–§5): archives
   * the Project's daemon workspace records whose root sits at the project
   * root and host zero live agents — never the active Supervisor/Lead
   * workspace, never a workspace with a live agent, and among worktree
   * records only directories already gone from disk. Best-effort by design:
   * a sweep that cannot land logs and returns, never a failed caller.
   */
  const sweepOrphanedLocalCheckoutWorkspaces = async (
    daemon: SurfaceDaemonApi,
    project: { slug: string; root: string },
    extraKeepWorkspaceIds?: readonly string[],
  ): Promise<void> => {
    const sets = await resolveSweepWorkspaceSets(daemon, project, extraKeepWorkspaceIds);
    if (sets === null) return;
    try {
      const swept = await (deps.cleanupDaemonWorkspaces ?? cleanupDaemonWorkspacesAndProjectsViaWs)(deps.home, {
        worktreesDir: join(projectStateDir(deps.stateDir, project.slug), "worktrees"),
        projectRoot: project.root,
        keepWorkspaceIds: sets.keepWorkspaceIds,
        activeWorkspaceIds: sets.activeWorkspaceIds,
      });
      if (swept.ok && swept.removedWorkspaceIds.length > 0) {
        log(`${project.slug}: swept ${swept.removedWorkspaceIds.length} orphaned daemon workspace(s) at ${project.root}`);
      }
    } catch (err) {
      log(`${project.slug}: the orphaned local_checkout sweep did not land — ${messageOf(err)}`);
    }
  };

  /** The agent → task binding: which live agent works which task, from the ledger's own names. */
  const agentTaskIndex = (events: readonly LedgerEvent[] = deps.factory.ledger.events): Map<string, string> => {
    const index = new Map<string, string>();
    for (const evt of events) {
      const agent =
        evt.event === "gate_queued" || evt.event === "claim_reported" || evt.event === "meter_written" || evt.event === "peer_asked"
          ? evt.agent
          : evt.event === "repoke_dispatched"
            ? evt.agent
            : undefined;
      if ("task" in evt && typeof evt.task === "string" && typeof agent === "string" && agent !== "") index.set(agent, evt.task);
    }
    return index;
  };

  /**
   * One task's contract workspace sits inside the Project root (equal or
   * nested). The Contract resolves through the Project's OWN stream when the
   * caller names its slug (v0.0.89 — a Task id two Projects share answers per
   * side, never the task-only lookup's ambiguity refusal); the task-only
   * lookup stands in for slug-less callers.
   */
  const taskInProject = (task: string, root: string, slug?: string): boolean => {
    const contract =
      slug !== undefined
        ? contractInProject(task, slug)
        : (() => {
            const routed = resolveTaskFactory(task);
            return routed.ok ? routed.factory.contractFor(task) : undefined;
          })();
    if (contract === undefined) return false;
    const normRoot = realpathSafe(resolve(root));
    const normWs = realpathSafe(resolve(contract.workspace));
    if (
      contract.workspace === root ||
      contract.workspace.startsWith(`${root}/`) ||
      normWs === normRoot ||
      normWs.startsWith(`${normRoot}/`)
    ) {
      return true;
    }
    if (slug !== undefined) {
      const integrationDir = join(projectStateDir(deps.stateDir, slug), "integration");
      if (normWs.startsWith(realpathSafe(integrationDir) + "/")) return true;
      const worktreesDir = join(projectStateDir(deps.stateDir, slug), "worktrees");
      if (contract.workspace === worktreesDir || contract.workspace.startsWith(`${worktreesDir}/`)) {
        return true;
      }
    }
    return false;
  };

  /** Scope is resolved for each role, so a Lead override never labels Worker as Project-owned. */
  const laneScope = (slug: string | undefined, role: "supervisor" | "lead" | "worker"): "project" | "machine" => {
    if (slug && role === "supervisor") {
      const product = findProductByProject(deps.stateDir, slug);
      if (product !== undefined) {
        try {
          const prodOverrides = JSON.parse(readFileSync(productLanesPath(deps.stateDir, product.slug), "utf8"));
          if (typeof prodOverrides?.supervisor === "string") return "project";
        } catch { /* Absent Product override inherits. */ }
        return "machine";
      }
    }
    if (slug) try {
      const overrides = JSON.parse(readFileSync(projectLanesPath(deps.stateDir, slug), "utf8"));
      if (typeof overrides?.[role] === "string") return "project";
    } catch { /* Absent Project override inherits the machine. */ }
    return "machine";
  };
  const seatLanesOf = (slug: string | undefined, lanes: Lanes): Record<"supervisor" | "lead" | "worker", ScopedLaneRef> => {
    const sharedSup = slug !== undefined && findProductByProject(deps.stateDir, slug) !== undefined;
    return {
      supervisor: {
        ...laneRef(lanes.supervisor),
        scope: laneScope(slug, "supervisor"),
        ...(sharedSup ? { sharedByProduct: true } : {}),
      },
      lead: { ...laneRef(lanes.lead), scope: laneScope(slug, "lead") },
      worker: { ...laneRef(lanes.worker), scope: laneScope(slug, "worker") },
    };
  };

  const handoffPanelFacts = (slug: string | undefined, tasks: readonly TaskView[], lanes: Lanes) => {
    const handoffs: Record<string, HandoffProgress> = {};
    const handovers: string[] = [];
    const peerWatchdogs: Record<string, { pausedByOwner: boolean; pausedAt: string | null; handedBackAt: string | null }> = {};
    if (!slug) return { handoffs, handovers };
    const product = findProductByProject(deps.stateDir, slug);
    const allWatchdogs = readAllPeerWatchdogStates(deps.stateDir, slug);
    for (const taskView of tasks) {
      if (taskView.status === "accepted" || taskView.status === "closed") continue;
      const wd = allWatchdogs[taskView.task];
      if (wd !== undefined && (wd.pausedByOwner || wd.handedBackAt !== null)) {
        peerWatchdogs[taskView.task] = {
          pausedByOwner: wd.pausedByOwner,
          pausedAt: wd.pausedAt,
          handedBackAt: wd.handedBackAt,
        };
      }
    }
    const seats = ["supervisor", "lead", ...tasks.filter(t => !["accepted", "closed"].includes(t.status)).map(t => `peer:${t.task}`)];
    for (const seat of seats) {
      const progress = readHandoffProgress(deps.stateDir, slug, seat);
      if (progress) handoffs[seat] = progress;
      if (seat.startsWith("peer:")) {
        if (readPeerHandover(deps.stateDir, slug, seat.slice(5)).text) handovers.push(seat);
      } else if (seat === "supervisor" && product !== undefined) {
        try {
          if (parseHandoffFile(readFileSync(productHandoffPath(deps.stateDir, product.slug), "utf8")).body.trim()) handovers.push(seat);
        } catch { /* No handover yet. */ }
      } else try {
        if (parseHandoffFile(readFileSync(join(projectStateDir(deps.stateDir, slug), `${seat}-handoff.md`), "utf8")).body.trim()) handovers.push(seat);
      } catch { /* No handover yet. */ }
    }
    const reg = readProjectRegistration(deps.stateDir, slug);
    if (!handoffs.lead && reg?.rotationState && reg.rotationState !== "normal") {
      const at = reg.handoffRequestedAt ?? new Date().toISOString();
      handoffs.lead = { seat: "lead", reason: "context-mark", state: reg.rotationState === "rotation_pending" ? "scheduled" : "handing-over", fromLane: laneRef(lanes.lead), toLane: laneRef(lanes.lead), startedAt: at, updatedAt: at, ...(reg.rotationState === "rotation_pending" ? { waitingPeers: tasks.filter(t => t.status === "running").length } : {}) };
    }
    return { handoffs, handovers, ...(Object.keys(peerWatchdogs).length > 0 ? { peerWatchdogs } : {}) };
  };

  /** One agent → AgentView. */
  const agentViewOf = (
    agent: SurfaceAgentSnapshot,
    task: string | null,
    seatOverride?: "supervisor" | "lead",
    projectSlug = agent.labels.project,
    providers: readonly ProviderEntry[] = [],
  ): AgentView => {
    const reading = readLeadContextTokens(agent, deps.usagePaths);
    const role = (agent.labels.seat ?? seatOverride) === "supervisor" ? "supervisor" : (agent.labels.seat ?? seatOverride) === "lead" ? "lead" : "peer";
    const taskId = task ?? agent.labels.task ?? null;
    const seat = role === "peer" ? taskId === null ? null : `peer:${taskId}` : role;
    const configured = projectSlug ? loadLanes(deps.stateDir, projectSlug) : loadLanes(deps.stateDir);
    const laneName = role === "peer" ? "worker" : role;
    const configuredLane = configured.ok
      ? laneRef(normalizeLaneWithProviders(configured.lanes[laneName], providers))
      : { provider: "", model: "" };
    let value = agent.provider;
    if ((Object.values(FACTORY_SEAT_PROVIDER_IDS) as string[]).includes(value)) value = `${configuredLane.provider}/${configuredLane.model}`;
    else if (!value.includes("/") && agent.model) value = `${value}/${agent.model}`;
    else if (agent.model) {
      const parsed = parseLane(value);
      if (parsed) value = `${parsed.provider}/${agent.model.includes("/") ? agent.model : parsed.model.slice(0, parsed.model.lastIndexOf("/") + 1) + agent.model}`;
    }
    const liveLane = { ...laneRef(value), ...(agent.thinkingOptionId ? { thinking: agent.thinkingOptionId } : {}) };
    const sharedSup = role === "supervisor" && projectSlug !== undefined && findProductByProject(deps.stateDir, projectSlug) !== undefined;
    const lane = {
      ...liveLane,
      scope: laneScope(projectSlug, laneName),
      ...(sharedSup ? { sharedByProduct: true } : {}),
    };
    const handoffProgress = projectSlug && seat ? readHandoffProgress(deps.stateDir, projectSlug, seat) : null;
    let handoverAvailable = false;
    const productForAgent = projectSlug ? findProductByProject(deps.stateDir, projectSlug) : undefined;
    if (projectSlug && seat) {
      if (role === "peer") handoverAvailable = !!readPeerHandover(deps.stateDir, projectSlug, taskId!).text;
      else if (role === "supervisor" && productForAgent !== undefined) {
        try { handoverAvailable = !!parseHandoffFile(readFileSync(productHandoffPath(deps.stateDir, productForAgent.slug), "utf8")).body.trim(); } catch { /* No handover yet. */ }
      }
      else try { handoverAvailable = !!parseHandoffFile(readFileSync(join(projectStateDir(deps.stateDir, projectSlug), `${role}-handoff.md`), "utf8")).body.trim(); } catch { /* No handover yet. */ }
      if (!(Object.values(FACTORY_SEAT_PROVIDER_IDS) as string[]).includes(agent.provider)) recentSeatModels(deps.stateDir, role, { lane: liveLane, usedAt: agent.updatedAt });
    }
    const registration = projectSlug ? readProjectRegistration(deps.stateDir, projectSlug) : undefined;
    let queuedMailCount = 0;
    if (projectSlug && role === "lead") {
      queuedMailCount = snapshotCache.getMailboxSummary(join(projectStateDir(deps.stateDir, projectSlug), "mailbox.jsonl")).queuedCount;
    }
    const backgroundWorkCount = backgroundWorkCountOf(agent);
    const accountSlot = accountSlotOf(agent);
    return {
      lane,
      pendingLane: handoffProgress?.reason === "provider-change" && handoffProgress.state === "scheduled" ? { ...handoffProgress.toLane, scope: lane.scope } : null,
      handoffProgress,
      handoverAvailable,
      ...(role === "lead" ? { rotationState: registration?.rotationState, queuedMailCount } : {}),
      contextUsedTokens: reading.usedTokens,
      contextMaxTokens: reading.maxTokens,
      markTokens: handoffMarkTokens(role, reading.maxTokens),
      id: agent.id,
      title: agent.title,
      status: agent.status,
      provider: agent.provider,
      model: agent.model,
      ...(agent.thinkingOptionId === undefined ? {} : { thinking: agent.thinkingOptionId }),
      // A native-picker seat carries no labels — its recognized seat rides anyway (ADR 0017 §2).
      seat: agent.labels.seat ?? seatOverride ?? null,
      task: task ?? agent.labels.task ?? null,
      requiresAttention: agent.requiresAttention,
      attentionReason: agent.attentionReason,
      ...(agent.lastError === undefined ? {} : { lastError: agent.lastError }),
      ...(backgroundWorkCount === undefined ? {} : { backgroundWorkCount }),
      ...(accountSlot === undefined ? {} : { accountSlot }),
      cwd: agent.cwd,
    };
  };

  /** Directory pills carry the same projected facts/actions as panel rows. */
  const directorySeatOf = (
    registration: { slug: string; workspaceId?: string },
    agent: SurfaceAgentSnapshot,
    row: NonNullable<PanelView["seats"]>["lead"] | NonNullable<PanelView["seats"]>["peers"][number],
    profiles: ReturnType<typeof laneProfilesGather>,
  ): SeatDirectoryEntry => {
    const role = row.role;
    const profile = profiles.profiles.find(p => p.id === profiles.activeProfileId);
    const candidates = [...(profile ? Object.values(profile.lanes).map(laneRef) : []), ...recentSeatModels(deps.stateDir, role)];
    // The seat's exact current model+thinking is never a switch target (v0.8.2: the pill offered a no-op
    // "Switch · <current>"); another thinking level of the same model still is.
    const isCurrent = (lane: { provider: string; model: string; thinking?: string }) =>
      lane.provider === agent.provider && lane.model === agent.model && (lane.thinking ?? "") === (agent.thinkingOptionId ?? "");
    const seen = new Set<string>();
    const quickSwitchModels = candidates.filter(lane => {
      const key = `${lane.provider}/${lane.model}`;
      if (!lane.model || isCurrent(lane) || seen.has(key)) return false;
      seen.add(key); return true;
    }).slice(0, 6);
    const backgroundWorkCount = row.backgroundWorkCount ?? backgroundWorkCountOf(agent);
    const productForSeat = role === "supervisor" ? findProductByProject(deps.stateDir, registration.slug) : undefined;
    return {
      slug: registration.slug, workspaceId: productForSeat?.workspaceId ?? agent.workspaceId ?? registration.workspaceId ?? null,
      agentId: agent.id, role, task: "task" in row ? row.task : null,
      provider: agent.provider, model: agent.model ?? null, thinking: agent.thinkingOptionId ?? null,
      lane: row.lane, pendingLane: row.pendingLane, context: row.context!, contextUsedTokens: row.context!.usedTokens,
      markTokens: row.markTokens, handoff: row.handoff, handoffState: row.handoff?.state ?? null,
      allowedActions: row.allowedActions, quickSwitchModels,
      ...(backgroundWorkCount === undefined ? {} : { backgroundWorkCount }),
    };
  };

  const PROVIDERS_TTL_MS = 5 * 60_000;
  const PROVIDERS_WAIT_MS = 2_000;
  let cachedProviderList: ProviderEntry[] | null = null;
  let cachedProvidersAt = 0;
  let cachedProvidersRefs: { listAvailable: unknown; listModels: unknown } | null = null;
  let inFlightProviders: Promise<ProviderEntry[]> | null = null;

  const refreshProviders = (daemon: SurfaceDaemonApi): Promise<ProviderEntry[]> => {
    if (inFlightProviders !== null) return inFlightProviders;
    const job = (async () => {
      const available = (await daemon.providers.listAvailable()).providers;
      const entries = await Promise.all(
        available.map(async (entry) => {
          if (!entry.available) return { provider: entry.provider, available: false, models: null };
          try {
            const listed = await daemon.providers.listModels(entry.provider);
            return {
              provider: entry.provider,
              available: true,
              models: listed.models.map((m) => ({
                id: m.id,
                label: m.label ?? null,
                ...(m.thinkingOptions !== undefined && m.thinkingOptions !== null
                  ? { thinkingOptions: m.thinkingOptions.map((o) => ({ id: o.id, label: o.label ?? null })) }
                  : {}),
                ...(m.defaultThinkingOptionId !== undefined ? { defaultThinkingOptionId: m.defaultThinkingOptionId } : {}),
              })),
            };
          } catch {
            return { provider: entry.provider, available: true, models: null };
          }
        }),
      );
      cachedProviderList = entries;
      cachedProvidersAt = Date.now();
      cachedProvidersRefs = { listAvailable: daemon.providers.listAvailable, listModels: daemon.providers.listModels };
      return entries;
    })().finally(() => {
      if (inFlightProviders === job) inFlightProviders = null;
    });
    inFlightProviders = job;
    return job;
  };

  const resolveProviders = async (daemon: SurfaceDaemonApi): Promise<ProviderEntry[]> => {
    if (
      cachedProvidersRefs !== null &&
      (cachedProvidersRefs.listAvailable !== daemon.providers.listAvailable || cachedProvidersRefs.listModels !== daemon.providers.listModels)
    ) {
      cachedProviderList = null;
      cachedProvidersAt = 0;
    }
    const now = Date.now();
    if (cachedProviderList !== null && now - cachedProvidersAt < PROVIDERS_TTL_MS) {
      return cachedProviderList;
    }
    const job = refreshProviders(daemon);
    if (cachedProviderList !== null) {
      job.catch(() => {});
      return cachedProviderList;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raced = await Promise.race([
        job,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), PROVIDERS_WAIT_MS);
        }),
      ]);
      return raced ?? cachedProviderList ?? [];
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  /** True while the first listing is in flight and nothing is cached: an empty `resolveProviders` result then means "not loaded yet". */
  const providersLoadingNow = (): boolean => inFlightProviders !== null && cachedProviderList === null;

  const isDaemonApi = (value: unknown): value is SurfaceDaemonApi =>
    typeof value === "object" && value !== null && "agents" in value;

  const bestEffortProviders = async (target?: SurfaceDaemonApi | SurfaceCallContext): Promise<ProviderEntry[]> => {
    try {
      const daemon = isDaemonApi(target) ? target : resolveDaemon(target);
      return await resolveProviders(daemon);
    } catch {
      return cachedProviderList ?? [];
    }
  };

  const sanitizeLane = async (laneValue: string, context?: SurfaceCallContext): Promise<string> => {
    return sanitizeLaneWithProviders(laneValue, await bestEffortProviders(context));
  };

  // ---- the seat bridges (v0.0.14, ADR 0010 §1–§2) ----------------------------------------

  /** Find-or-create one Project's standing seat agent at `cwd = <project-root>` under its lane. */
  const archiveSeatAgent = async (daemon: SurfaceDaemonApi, seat: SeatName, agent: SurfaceAgentSnapshot, slug?: string): Promise<void> => {
    // v0.6.1 (ADR 0057 §4): marked BEFORE the archive flies — the daemon's
    // `agent.archive.after` for this id is a plugin archive, never a lost Lead.
    deps.markPluginArchive?.({ agentId: agent.id });
    try {
      const stopped = await (deps.stopAgent ?? stopAgentViaCli)(agent.id, deps.home);
      if (!stopped.ok) log(`${seat}: cancel before retire failed — ${stopped.reason}`);
    } catch (err) { log(`${seat}: cancel before retire failed — ${messageOf(err)}`); }
    try {
      await daemon.agents.ref(agent.id).archive();
    } catch (err) {
      // v0.6.1 review fix: the archive never flew — the marker must not
      // outlive it, or a later genuine outside archive of this id is swallowed.
      deps.clearPluginArchive?.({ agentId: agent.id });
      throw err;
    }
    if (seat === "lead" && slug !== undefined) {
      try { deps.onLeadRetired?.({ slug, agentId: agent.id }); }
      catch (err) { log(`lead: mailbox settle failed — ${messageOf(err)}`); }
      await archiveReleasedSupervisorWaitingOnLead(daemon, slug, agent.id);
    }
  };

  /**
   * The release's settling act (v0.6.1, ADR 0057 §4): a Lead that just
   * archived settles every released-Supervisor record waiting on it — the
   * cascade risk died with the Lead, so the old Supervisor(s) archive now and
   * their records clear. Fires on the Lead handoff's retire step and the
   * manual rotate alike (the plugin's own Lead archives), and — through the
   * `settleReleasedSupervisor` door the Lead-mailbox runtime fires — when the
   * parented Lead is archived from OUTSIDE, so a released record always has a
   * settlement path. Idempotent (a settled record is removed by the first
   * settle).
   */
  const archiveReleasedSupervisorWaitingOnLead = async (daemon: SurfaceDaemonApi, slug: string, leadAgentId: string): Promise<void> => {
    const reg = readProjectRegistration(deps.stateDir, slug);
    const waiting = reg?.releasedSupervisors?.filter((record) => record.waitingOnLead === leadAgentId) ?? [];
    if (reg === undefined || waiting.length === 0) return;
    const settled: string[] = [];
    for (const released of waiting) {
      try {
        const stopped = await (deps.stopAgent ?? stopAgentViaCli)(released.agentId, deps.home);
        if (!stopped.ok) log(`supervisor: cancel before release-archive failed — ${stopped.reason}`);
      } catch (err) { log(`supervisor: cancel before release-archive failed — ${messageOf(err)}`); }
      deps.markPluginArchive?.({ agentId: released.agentId });
      try {
        await daemon.agents.ref(released.agentId).archive();
        settled.push(released.agentId);
        log(`${slug}: released supervisor ${released.agentId} archived — its parented Lead ${leadAgentId} was archived first`);
      } catch (err) {
        // v0.6.1 review fix: this archive never flew — drop its marker so a
        // later genuine outside archive of the same id is not swallowed.
        deps.clearPluginArchive?.({ agentId: released.agentId });
        log(`${slug}: released supervisor ${released.agentId} could not be archived yet (${messageOf(err)}) — the record stands for the next attempt`);
      }
    }
    if (settled.length > 0) {
      const settledIds = new Set(settled);
      writeNormalizedProjectRegistration(deps.stateDir, slug, {
        root: reg.root,
        releasedSupervisors: (reg.releasedSupervisors ?? []).filter((record) => !settledIds.has(record.agentId)),
      }, { onLog: log });
    }
  };

  const seatOperations = new Map<string, Promise<unknown>>();
  const serializeSeat = async <T>(key: string, operation: () => Promise<T>): Promise<T> => {
    const previous = seatOperations.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    seatOperations.set(key, pending);
    try { return await pending; }
    finally { if (seatOperations.get(key) === pending) seatOperations.delete(key); }
  };
  const ensureSeat = (
    seat: SeatName,
    input: { projectRoot: string; message?: string; accountSlot?: string; laneOverride?: string },
    context?: SurfaceCallContext,
  ) => {
    const project = projectOrRefusal(input.projectRoot);
    if (!project.ok) return Promise.resolve(project);
    if (seat === "supervisor") {
      const anchor = resolveSupervisorAnchorProject(project.slug, project.root);
      return serializeSeat(`${anchor.slug}:supervisor`, () => ensureSeatUnlocked(seat, { ...input, projectRoot: anchor.root }, context));
    }
    return serializeSeat(`${project.slug}:${seat}`, () => ensureSeatUnlocked(seat, input, context));
  };
  /**
   * The Supervisor seat start (v0.6.0 W6, ADR 0056 amending ADR 0017 §4) —
   * shared by the vacant Supervisor row's Start Supervisor and the onboarding
   * commit. It is `ensureSeatUnlocked` with two differences: it REFUSES while a
   * Supervisor is live (a start never adopts or retires an existing seat), and
   * it creates the agent through the `factory-supervisor` role provider — the
   * id Paseo's native picker launches — so `server.before("agent.create")`
   * recognises, fences and Lane-rewrites it exactly like a native Supervisor.
   * The directive, when non-blank, is the seat's first user message. Never a Lead.
   */
  const startSupervisor = (input: { projectRoot: string; directive?: string }, context?: SurfaceCallContext) => {
    const project = projectOrRefusal(input.projectRoot);
    if (!project.ok) return Promise.resolve(project);
    const anchor = resolveSupervisorAnchorProject(project.slug, project.root);
    return serializeSeat(`${anchor.slug}:supervisor`, async () => {
      let live: SurfaceAgentSnapshot | undefined;
      try {
        live = await seatOf(resolveDaemon(context), "supervisor", anchor.slug);
      } catch (err) {
        return failure("daemon-unavailable", `cannot read the daemon's agents: ${messageOf(err)}`);
      }
      if (live !== undefined) {
        return failure("supervisor-live", `a Supervisor is already live for this Project (${live.id}) — open it, or revoke it before starting another`);
      }
      const directive = input.directive?.trim();
      return ensureSeatUnlocked(
        "supervisor",
        { projectRoot: anchor.root, ...(directive !== undefined && directive !== "" ? { message: directive } : {}) },
        context,
        { roleProvider: true },
      );
    });
  };
  const retireSeat = (seat: SeatName, slug: string | undefined, root: string | undefined, context?: SurfaceCallContext) => {
    if (seat === "supervisor" && slug !== undefined && root !== undefined) {
      const anchor = resolveSupervisorAnchorProject(slug, root);
      return serializeSeat(`${anchor.slug}:supervisor`, () => retireSeatUnlocked(seat, anchor.slug, anchor.root, context));
    }
    return serializeSeat(`${slug}:${seat}`, () => retireSeatUnlocked(seat, slug, root, context));
  };

  /** The Project's own ledger stream for a seat kickoff packet — Project-own events plus workspace-owned tasks, never a wrong-Project's. */
  const projectLedgerEventsOf = (slug: string, root?: string): readonly LedgerEvent[] => {
    if (root !== undefined && root !== "") {
      return projectOwnAndTaskEventsOf({ factory: deps.factory, registry: deps.registry }, deps.stateDir, slug, root);
    }
    try {
      return factoryForSlug(slug).ledger.events;
    } catch {
      return deps.factory.ledger.events;
    }
  };

  // ---- Supervisor binding: the shared adopt body (v0.6.1, ADR 0057 §5) --------------------

  /**
   * The newly bound Supervisor's first turn (v0.6.1, ADR 0057 §5): when
   * Supervisor-addressed mail waits, the Lead-mailbox pump delivers the Seat
   * kickoff packet plus the whole held batch in ONE send (the drain's own
   * first-turn prepend). With nothing held, a chat that has not yet seen its
   * first turn gets the kickoff packet alone. A chat the Owner already typed
   * into keeps its history — its packet rides the next mail turn instead.
   */
  const kickoffSupervisorSeat = async (
    daemon: SurfaceDaemonApi,
    project: { slug: string; root: string },
    agent: SurfaceAgentSnapshot,
  ): Promise<void> => {
    const product = findProductByProject(deps.stateDir, project.slug);
    let held = 0;
    if (product !== undefined) {
      try {
        held = readLeadMailbox(productMailboxPath(deps.stateDir, product.slug)).supervisorQueued.length;
      } catch {
        held = 0;
      }
      if (held > 0) {
        if (deps.pumpProductSupervisorMailbox !== undefined) await deps.pumpProductSupervisorMailbox(product.slug);
        else if (deps.pumpSupervisorMailbox !== undefined) await deps.pumpSupervisorMailbox(project.slug);
        return;
      }
    } else {
      try {
        held = readLeadMailbox(join(projectStateDir(deps.stateDir, project.slug), "mailbox.jsonl")).supervisorQueued.length;
      } catch {
        held = 0;
      }
      if (held > 0) {
        if (deps.pumpSupervisorMailbox !== undefined) await deps.pumpSupervisorMailbox(project.slug);
        return; // no pump wired — the mail stays held, never dropped
      }
    }
    if (typeof agent.lastUserMessageAt === "string" && agent.lastUserMessageAt.trim() !== "") return;
    const loadedLanes = loadLanes(deps.stateDir, project.slug);
    const lanes = loadedLanes.ok ? normalizeLanesWithProviders(loadedLanes.lanes, await bestEffortProviders(daemon)) : undefined;
    const kickoffProduct = findProductByProject(deps.stateDir, project.slug);
    const productTopology = kickoffProduct !== undefined ? buildKickoffProductTopology(deps.stateDir, kickoffProduct.slug) : undefined;
    const kickoff = buildSeatKickoffPacket({
      role: "supervisor",
      projectSlug: project.slug,
      projectRoot: project.root,
      ledgerEvents: projectLedgerEventsOf(project.slug, project.root),
      helperMcps: resolveProjectHelperMcpRoster({
        stateDir: deps.stateDir,
        userHome: resolveSurfaceUserHome(),
        projectSlug: project.slug,
        projectRoot: project.root,
        includeApprovalRequiredRepoMcps: true,
      }),
      ...(lanes !== undefined ? { lanes } : {}),
      ...(productTopology !== undefined ? { productTopology } : {}),
      stateDir: deps.stateDir,
      omitSystemPromptDuplicates: true,
      ...(isPiSeat(agent.provider, "supervisor", deps.stateDir, project.slug)
        ? { includeDynamicStoreReleaseContract: true }
        : {}),
    });
    try {
      await daemon.agents.ref(agent.id).send(supervisorIndex(deps.stateDir,project.slug,kickoffProduct) + kickoff);
      deps.onSeatKickoffSent?.({ slug: project.slug, seat: "supervisor", agentId: agent.id });
    } catch (err) {
      log(`supervisor: the kickoff packet to ${agent.id} did not land (${messageOf(err)}) — the seat is bound either way`);
    }
  };

  /**
   * The Supervisor-binding body the session-open auto-bind and
   * `factory.supervisor.adopt` share (v0.6.1, ADR 0057 §5): label the agent
   * (best-effort daemon update — the binding is the durable act), write the
   * binding through the plugin's registration writer, then serve the first
   * turn through `kickoffSupervisorSeat`. The caller owns the trigger's laws:
   * auto-bind only when no live Supervisor exists; adopt releases the previous
   * one first.
   */
  const bindSupervisorCandidate = async (
    daemon: SurfaceDaemonApi,
    project: { slug: string; root: string },
    agent: SurfaceAgentSnapshot,
  ): Promise<void> => {
    const anchor = resolveSupervisorAnchorProject(project.slug, project.root);
    const product = anchor.product;
    try {
      await daemon.agents.ref(agent.id).update?.({
        labels: {
          ...agent.labels,
          seat: "supervisor",
          project: anchor.slug,
          ...(product !== undefined ? { product: product.slug } : {}),
        },
      });
    } catch (err) {
      log(`supervisor: labelling ${agent.id} as the seat did not land — the binding carries the seat (${messageOf(err)})`);
    }
    writeNormalizedProjectRegistration(deps.stateDir, anchor.slug, {
      root: anchor.root,
      supervisor: product !== undefined ? null : agent.id,
      ...(typeof agent.workspaceId === "string" && agent.workspaceId !== "" ? { workspaceId: agent.workspaceId } : {}),
    }, { onLog: log });
    if (product !== undefined) {
      const writtenProduct = writeProductRegistration(deps.stateDir, {
        ...product,
        supervisor: agent.id,
        ...(typeof agent.workspaceId === "string" && agent.workspaceId !== "" ? { workspaceId: agent.workspaceId } : {}),
        updatedAt: new Date().toISOString(),
      });
      clearProductMemberSupervisors(deps.stateDir, writtenProduct, { onLog: log });
      clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: product.slug });
    } else {
      clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: anchor.slug });
    }
    log(`supervisor: ${agent.id} bound as ${anchor.slug}'s Supervisor (candidate binding, ADR 0057 §5)`);
    await kickoffSupervisorSeat(daemon, anchor, agent);
  };

  /** The live daemon row for one agent id — undefined when it is absent or archived. */
  const liveAgentById = async (daemon: SurfaceDaemonApi, agentId: string): Promise<SurfaceAgentSnapshot | undefined> => {
    try {
      const page = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
      return page.entries.map((entry) => entry.agent).find((agent) => agent.id === agentId && agent.archivedAt === null);
    } catch {
      return undefined;
    }
  };

  /** Whether a live agent sits in the Project's workspace — cwd at/inside the root, or the Project's own workspace id. */
  const agentInProjectWorkspace = (
    agent: SurfaceAgentSnapshot,
    project: { slug: string; root: string },
    extraWorkspaceId?: string | null,
  ): boolean => {
    const normRoot = realpathSafe(project.root);
    const cwd = realpathSafe(typeof agent.cwd === "string" ? agent.cwd : "");
    if (cwd === normRoot || cwd.startsWith(`${normRoot}/`)) return true;
    const registration = readProjectRegistration(deps.stateDir, project.slug);
    const workspaceIds = [agent.workspaceId, typeof extraWorkspaceId === "string" ? extraWorkspaceId : undefined];
    return workspaceIds.some((id) => typeof id === "string" && id !== "" && id === registration?.workspaceId);
  };

  /**
   * The session-open auto-bind door (v0.6.1, ADR 0057 §5): the shell's
   * `agent.session_open` hook calls this for every non-history open. When the
   * Project's bound Supervisor is archived or missing, the first candidate to
   * open a session binds automatically — REPLACING the old "bind only if
   * empty" rule, so a stale binding no longer blocks recovery. A live
   * Supervisor is never displaced (the panel's Use-this-chat-as-Supervisor —
   * `factory.supervisor.adopt` — is the Owner's choice there), and a
   * non-candidate chat is ignored. Void by design: never the caller's failure.
   */
  const supervisorSessionOpenedUnlocked = async (
    input: { agentId: string; cwd: string; workspaceId?: string | null },
    context?: SurfaceCallContext,
  ): Promise<void> => {
    const agentId = typeof input.agentId === "string" ? input.agentId.trim() : "";
    const cwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
    if (agentId === "" || cwd === "") return;
    const resolved = resolveProject(cwd);
    if (!resolved.ok) return; // not inside a Project's repository — nothing to bind
    const anchor = resolveSupervisorAnchorProject(resolved.slug, resolved.root);
    const product = anchor.product;
    if (
      isReviveInFlight({
        stateDir: deps.stateDir,
        seat: product !== undefined ? "product-supervisor" : "supervisor",
        projectSlug: anchor.slug,
        ...(product !== undefined ? { productSlug: product.slug } : {}),
        agentId,
      }) ||
      isReviveInFlight({
        stateDir: deps.stateDir,
        seat: "supervisor",
        projectSlug: resolved.slug,
        ...(product !== undefined ? { productSlug: product.slug } : {}),
        agentId,
      })
    ) {
      return;
    }
    const handoff = readHandoffProgress(deps.stateDir, anchor.slug, "supervisor");
    if (handoff && handoff.state !== "done") return;
    const daemon = resolveDaemon(context);
    const agent = await liveAgentById(daemon, agentId);
    if (agent === undefined) return;
    if (typeof agent.labels?.factoryInternal === "string" && agent.labels.factoryInternal.trim() !== "") return;
    if (!agentInProjectWorkspace(agent, resolved, input.workspaceId)) return;
    selfHealProjectSupervisorIfStale(deps.stateDir, resolved.slug, { onLog: log });
    if (anchor.slug !== resolved.slug) {
      selfHealProjectSupervisorIfStale(deps.stateDir, anchor.slug, { onLog: log });
    }
    const registration = readProjectRegistration(deps.stateDir, anchor.slug);
    let current: SurfaceAgentSnapshot | undefined;
    try {
      current = await seatOf(daemon, "supervisor", anchor.slug);
    } catch {
      return; // no daemon answer — never bind blind
    }
    if (current !== undefined && current.id !== agentId) return; // a live Supervisor holds the seat
    const boundSupervisor = resolveSupervisorBinding(deps.stateDir, registration ?? anchor.slug).supervisor;
    if (current?.id === agentId && (product?.supervisor === agentId || boundSupervisor === agentId)) {
      if (product !== undefined) {
        clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: product.slug });
      } else {
        clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: anchor.slug });
      }
      // The bound live Supervisor reopening: held mail delivers, nothing rebinds.
      if (product !== undefined && deps.pumpProductSupervisorMailbox !== undefined) {
        await deps.pumpProductSupervisorMailbox(product.slug);
      } else if (deps.pumpSupervisorMailbox !== undefined) {
        await deps.pumpSupervisorMailbox(anchor.slug);
      }
      return;
    }
    if (product !== undefined && resolved.slug !== product.primaryProject) {
      return; // never auto-bind a non-Primary member chat as Product Supervisor while Primary holds/owns the seat
    }
    if (agentId === registration?.lead) return; // the Lead never becomes its own Supervisor
    if (!isSupervisorCandidate(agent, { stateDir: deps.stateDir, slug: anchor.slug, providers: await bestEffortProviders(daemon) })) return;
    await bindSupervisorCandidate(daemon, anchor, agent);
  };

  const attemptSeatReviveViaBridge = async (input: {
    daemon: SurfaceDaemonApi;
    record: RevivableSeatRecord;
    projectSlug: string;
    productSlug?: string;
    seatKind: RevivableSeatKind;
    root: string;
    targetLane: string;
    labels: Record<string, string>;
    cwdOverride?: string;
  }): Promise<{ ok: true; agent: RevivableFetchedAgent } | { ok: false; reason: string }> => {
    const bridge = deps.reviveBridge;
    if (bridge === undefined) return { ok: false, reason: "revive-bridge-unavailable" };
    const parsedTarget = parseLane(input.targetLane);
    const targetProvider = parsedTarget?.provider ?? input.targetLane;
    const targetModel = parsedTarget?.model ?? null;
    const targetThinking = parsedTarget?.thinking ?? null;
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
        cwd: input.cwdOverride ?? (input.record.cwd || input.root),
        ...(targetModel ? { model: targetModel } : input.record.model ? { model: input.record.model } : {}),
        ...(targetThinking ? { thinkingOptionId: targetThinking } : input.record.thinkingOptionId ? { thinkingOptionId: input.record.thinkingOptionId } : {}),
        ...(input.record.title ? { title: input.record.title } : {}),
      };
      let outcome: Awaited<ReturnType<NonNullable<ReviveDaemonBridge["resumeAgent"]>>> | undefined;
      if (bridge.resumeAgent !== undefined && input.record.persistence !== null) {
        outcome = await bridge.resumeAgent({ handle: input.record.persistence, overrides }).catch((err) => ({ ok: false as const, error: messageOf(err) }));
      }
      if ((outcome === undefined || !outcome.ok) && bridge.importAgent !== undefined && input.record.persistence?.sessionId) {
        const importOutcome = await bridge
          .importAgent({
            provider: targetProvider,
            providerId: input.record.provider,
            sessionId: input.record.persistence.sessionId,
            ...(input.record.persistence.nativeHandle ? { providerHandleId: input.record.persistence.nativeHandle } : {}),
            cwd: overrides.cwd ?? input.record.cwd,
            ...(input.record.workspaceId ? { workspaceId: input.record.workspaceId } : {}),
            labels: input.labels,
          })
          .catch((err) => ({ ok: false as const, error: messageOf(err) }));
        if (importOutcome.ok || outcome === undefined) outcome = importOutcome;
      }
      if (outcome === undefined || !outcome.ok) {
        return { ok: false, reason: outcome?.error ?? "no-persistence-handle" };
      }
      const revived = outcome.agent;
      if (targetModel !== null && targetModel !== "" && revived.model !== targetModel) {
        try {
          await (deps.setAgentModel ?? setAgentModelViaCli)(revived.id, targetModel, deps.home);
        } catch (err) {
          log(`${seatRole}: post-revive model switch failed for ${revived.id} (${messageOf(err)})`);
        }
      }
      if (targetThinking !== null && (revived.thinkingOptionId ?? null) !== targetThinking) {
        try {
          await (deps.setAgentThinking ?? setAgentThinkingViaCli)(revived.id, targetThinking, deps.home);
        } catch (err) {
          log(`${seatRole}: post-revive thinking switch failed for ${revived.id} (${messageOf(err)})`);
        }
      }
      try {
        await input.daemon.agents.ref(revived.id).update?.({ labels: input.labels });
      } catch (err) {
        log(`${seatRole}: post-revive label update failed for ${revived.id} (${messageOf(err)})`);
      }
      if (seatRole !== "peer" && deps.usage !== undefined && typeof deps.usage.registerRevivedSession === "function") {
        try {
          await deps.usage.registerRevivedSession({
            slug: input.projectSlug,
            seat: seatRole,
            priorAgentId: input.record.agentId,
            revivedAgentId: revived.id,
            sessionId: revived.persistence?.sessionId ?? input.record.persistence?.sessionId ?? revived.id,
            cwd: revived.cwd,
            title: revived.title,
            provider: revived.provider,
            model: revived.model,
            agentSnapshot: {
              id: revived.id,
              provider: revived.provider,
              ...(revived.model !== null ? { model: revived.model } : {}),
              cwd: revived.cwd,
              labels: input.labels,
              ...(revived.persistence !== null ? { persistence: revived.persistence } : {}),
            },
          });
        } catch (err) {
          log(`${seatRole}: registerRevivedSession failed for ${revived.id} (${messageOf(err)})`);
        }
      }
      if (seatRole !== "peer") {
        deps.onSeatKickoffSent?.({ slug: input.projectSlug, seat: seatRole, agentId: revived.id });
      }
      return { ok: true, agent: revived };
    } finally {
      endInFlightRevive(lockToken);
    }
  };

  const tryReviveLeadForEnsureUnlocked = async (
    daemon: SurfaceDaemonApi,
    project: { slug: string; root: string },
    targetLane: string,
  ): Promise<{ ok: true; agentId: string; created: boolean; projectRoot: string; slug: string } | undefined> => {
    const revivable = readRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: project.slug });
    if (revivable === undefined) return undefined;
    const reg = readProjectRegistration(deps.stateDir, project.slug);
    const rotation = reg?.rotationState ?? "normal";
    if (rotation !== "normal") {
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: project.slug });
      if (rotation === "rotation_pending") {
        writeNormalizedProjectRegistration(deps.stateDir, project.slug, { root: project.root, rotationState: null, handoffRequestedAt: null }, { onLog: log });
      }
      return undefined;
    }
    const guard = readLeadAutoReviveGuard(deps.stateDir, project.slug);
    if ((guard?.countSinceCompletedTurn ?? 0) >= 1) {
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: project.slug });
      return undefined;
    }
    const parsedTarget = parseLane(targetLane);
    const targetProvider = parsedTarget?.provider ?? targetLane;
    const targetFamily = resolveEffectiveProviderFamily(targetProvider, "lead", deps.stateDir, project.slug);
    if (targetFamily !== revivable.providerFamily) {
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: project.slug });
      return undefined;
    }
    if (deps.reopenOrReviveLeadIfNeeded !== undefined) {
      const revived = await deps.reopenOrReviveLeadIfNeeded(project.slug);
      if (revived !== undefined && revived.ok) {
        return { ok: true, agentId: revived.agentId, created: revived.created, projectRoot: project.root, slug: project.slug };
      }
      return undefined;
    }
    if (deps.reviveBridge !== undefined && revivable.persistence !== null) {
      writeLeadAutoReviveGuard(deps.stateDir, project.slug, {
        version: 1,
        countSinceCompletedTurn: (guard?.countSinceCompletedTurn ?? 0) + 1,
        lastAutoRevivedAt: new Date().toISOString(),
        lastRevivedAgentId: revivable.agentId,
        lastCompletedTurnAt: guard?.lastCompletedTurnAt ?? null,
      });
      const attempt = await attemptSeatReviveViaBridge({
        daemon,
        record: revivable,
        projectSlug: project.slug,
        seatKind: "lead",
        root: project.root,
        targetLane,
        labels: { ...revivable.labels, seat: "lead", project: project.slug },
      });
      if (attempt.ok) {
        writeNormalizedProjectRegistration(deps.stateDir, project.slug, { root: project.root, lead: attempt.agent.id }, { onLog: log });
        clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: project.slug });
        return { ok: true, agentId: attempt.agent.id, created: false, projectRoot: project.root, slug: project.slug };
      }
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: project.slug });
      return undefined;
    }
    if (deps.reopenSeat !== undefined) {
      const reopened = await deps.reopenSeat({ projectRoot: project.root, seat: "lead" });
      if (reopened.ok) {
        if (reopened.revived) {
          const latestGuard = readLeadAutoReviveGuard(deps.stateDir, project.slug);
          if ((latestGuard?.countSinceCompletedTurn ?? 0) < 1) {
            writeLeadAutoReviveGuard(deps.stateDir, project.slug, {
              version: 1,
              countSinceCompletedTurn: (latestGuard?.countSinceCompletedTurn ?? 0) + 1,
              lastAutoRevivedAt: new Date().toISOString(),
              lastRevivedAgentId: revivable.agentId,
              lastCompletedTurnAt: latestGuard?.lastCompletedTurnAt ?? null,
            });
          }
        }
        return { ok: true, agentId: reopened.agentId, created: !reopened.revived, projectRoot: project.root, slug: project.slug };
      }
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: project.slug });
      return undefined;
    }
    clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: project.slug });
    return undefined;
  };

  const reopenSeatFallback = async (
    input: { projectRoot?: string; project?: string; product?: string; seat: "supervisor" | "lead" },
    context?: SurfaceCallContext,
  ): Promise<{ ok: true; seat: "supervisor" | "lead"; agentId: string; revived: boolean; summary: string } | { ok: false; code: string; error: string }> => {
    const seat = input.seat;
    if (seat !== "supervisor" && seat !== "lead") {
      return failure("invalid-seat", `unknown seat "${String(seat)}"`);
    }
    let anchor: { slug: string; root: string; product?: ProductRegistration };
    const productQuery = typeof input.product === "string" ? input.product.trim() : "";
    if (seat === "supervisor" && productQuery !== "") {
      const prod = resolveProductRegistration(deps.stateDir, productQuery);
      if (prod === undefined) return failure("unknown-product", `product "${productQuery}" is not registered`);
      const primaryReg = readProjectRegistration(deps.stateDir, prod.primaryProject);
      if (primaryReg === undefined || primaryReg.root === "") {
        return failure("unknown-project", `product "${prod.slug}" primary project "${prod.primaryProject}" is not registered`);
      }
      anchor = { slug: prod.primaryProject, root: primaryReg.root, product: prod };
    } else {
      const target = resolveActTarget(input, "reopen seat");
      if (!target.ok) return target;
      anchor =
        seat === "supervisor"
          ? resolveSupervisorAnchorProject(target.project.slug, target.project.root)
          : { slug: target.project.slug, root: target.project.root };
    }
    const seatKind: "lead" | "supervisor" | "product-supervisor" =
      seat === "lead" ? "lead" : anchor.product !== undefined ? "product-supervisor" : "supervisor";
    const revivableTarget: RevivableSeatTarget =
      seat === "lead"
        ? { seatKind: "lead", projectSlug: anchor.slug }
        : anchor.product !== undefined
          ? { seatKind: "product-supervisor", productSlug: anchor.product.slug }
          : { seatKind: "supervisor", projectSlug: anchor.slug };
    return serializeSeat(`${anchor.slug}:${seat}`, async () => {
      const daemon = resolveDaemon(context);
      let existing: SurfaceAgentSnapshot | undefined;
      try {
        existing = await seatOf(daemon, seat, anchor.slug);
      } catch (err) {
        return failure("daemon-unavailable", `cannot read the daemon's agents: ${messageOf(err)}`);
      }
      if (existing !== undefined) {
        clearRevivableSeat(deps.stateDir, revivableTarget);
        if (seat === "lead") {
          await deps.pumpProjectLead?.(anchor.slug);
        } else if (anchor.product !== undefined) {
          await deps.pumpProductSupervisorMailbox?.(anchor.product.slug);
        } else {
          await deps.pumpSupervisorMailbox?.(anchor.slug);
        }
        return {
          ok: true as const,
          seat,
          agentId: existing.id,
          revived: false,
          summary: `${seat === "supervisor" ? "Supervisor" : "Lead"} is already live (${existing.id})`,
        };
      }
      const revivable = readRevivableSeat(deps.stateDir, revivableTarget);
      const lanes = loadLanes(deps.stateDir, anchor.slug);
      let providers: ProviderEntry[] = [];
      try {
        providers = await resolveProviders(daemon);
      } catch {
        // best-effort
      }
      const targetLane = lanes.ok ? sanitizeLaneWithProviders(lanes.lanes[seat], providers) : "";
      const parsedTarget = targetLane !== "" ? parseLane(targetLane) : undefined;
      const targetProvider = parsedTarget?.provider ?? (targetLane !== "" ? targetLane : undefined);
      const targetFamily = targetProvider !== undefined ? resolveEffectiveProviderFamily(targetProvider, seat, deps.stateDir, anchor.slug) : undefined;
      if (
        revivable !== undefined &&
        deps.reviveBridge !== undefined &&
        revivable.persistence !== null &&
        targetLane !== "" &&
        targetFamily !== undefined &&
        revivable.providerFamily === targetFamily
      ) {
        const labels: Record<string, string> = {
          ...revivable.labels,
          seat,
          project: anchor.slug,
          ...(anchor.product !== undefined ? { product: anchor.product.slug } : {}),
        };
        const attempt = await attemptSeatReviveViaBridge({
          daemon,
          record: revivable,
          projectSlug: anchor.slug,
          ...(anchor.product !== undefined ? { productSlug: anchor.product.slug } : {}),
          seatKind,
          root: anchor.root,
          targetLane,
          labels,
        });
        if (attempt.ok) {
          if (seat === "lead") {
            writeNormalizedProjectRegistration(deps.stateDir, anchor.slug, { root: anchor.root, lead: attempt.agent.id }, { onLog: log });
            clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: anchor.slug });
            clearLeadAutoReviveGuard(deps.stateDir, anchor.slug);
            await deps.pumpProjectLead?.(anchor.slug);
          } else if (anchor.product !== undefined) {
            const latestProd = readProductRegistration(deps.stateDir, anchor.product.slug) ?? anchor.product;
            const writtenProd = writeProductRegistration(deps.stateDir, {
              ...latestProd,
              supervisor: attempt.agent.id,
              updatedAt: new Date().toISOString(),
            });
            clearProductMemberSupervisors(deps.stateDir, writtenProd, { onLog: log });
            clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: anchor.product.slug });
            await deps.pumpProductSupervisorMailbox?.(anchor.product.slug);
          } else {
            writeNormalizedProjectRegistration(deps.stateDir, anchor.slug, { root: anchor.root, supervisor: attempt.agent.id }, { onLog: log });
            clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: anchor.slug });
            await deps.pumpSupervisorMailbox?.(anchor.slug);
          }
          if (revivable.wasRunningAtArchive) {
            try {
              await daemon.agents.ref(attempt.agent.id).send("[Session reopened after UI close]");
            } catch {
              // best-effort resume notice
            }
          }
          return {
            ok: true as const,
            seat,
            agentId: attempt.agent.id,
            revived: true,
            summary: `Reopened ${seat === "supervisor" ? "Supervisor" : "Lead"} (${attempt.agent.id})`,
          };
        }
      }
      clearRevivableSeat(deps.stateDir, revivableTarget);
      if (seat === "lead") clearLeadAutoReviveGuard(deps.stateDir, anchor.slug);
      const ensured = await ensureSeatUnlocked(seat, { projectRoot: anchor.root }, context);
      if (!ensured.ok) return ensured;
      if (seat === "supervisor" && ensured.created) {
        try {
          const createdAgent = await seatOf(daemon, "supervisor", anchor.slug);
          if (createdAgent !== undefined) {
            await kickoffSupervisorSeat(daemon, { slug: anchor.slug, root: anchor.root }, createdAgent);
          }
        } catch {
          // best-effort kickoff
        }
      } else if (seat === "lead" && ensured.created) {
        await deps.pumpProjectLead?.(anchor.slug);
      }
      return {
        ok: true as const,
        seat,
        agentId: ensured.agentId,
        revived: false,
        summary: `Started fresh ${seat === "supervisor" ? "Supervisor" : "Lead"} (${ensured.agentId})`,
      };
    });
  };

  const ensureSeatUnlocked = async (
    seat: SeatName,
    input: { projectRoot: string; message?: string; accountSlot?: string; laneOverride?: string },
    context?: SurfaceCallContext,
    options?: { roleProvider?: boolean },
  ): Promise<{ ok: true; agentId: string; created: boolean; projectRoot: string; slug: string } | { ok: false; code: string; error: string }> => {
    const project = projectOrRefusal(input.projectRoot);
    if (!project.ok) return project;
    selfHealProjectSupervisorIfStale(deps.stateDir, project.slug, { onLog: log });
    const daemon = resolveDaemon(context);
    const supervisorProgress = seat === "supervisor" ? readHandoffProgress(deps.stateDir, project.slug, "supervisor") : null;
    if (supervisorProgress && supervisorProgress.state !== "done") return failure("handoff-in-progress", "The Supervisor is handing off; wait for its successor");
    const lanes = loadLanes(deps.stateDir, project.slug);
    if (!lanes.ok) return failure("lanes-unreadable", lanes.reason);
    let providers: ProviderEntry[] = [];
    try {
      providers = await resolveProviders(daemon);
    } catch {
      // best-effort provider catalog lookup
    }
    const lane = sanitizeLaneWithProviders(input.laneOverride ?? lanes.lanes[seat], providers);
    const parsed = parseLane(lane);
    let agent: SurfaceAgentSnapshot | undefined;
    try {
      agent = await seatOf(daemon, seat, project.slug);
    } catch (err) {
      return failure("daemon-unavailable", `cannot read the daemon's agents: ${messageOf(err)}`);
    }
    if (agent !== undefined) {
      const targetProvider = parsed !== undefined ? `${parsed.provider}/${parsed.model}` : lane;
      // A `factory-*` role provider (ADR 0017 §2) fences under its lane's
      // harness family — `resolveEffectiveProviderFamily` resolves it through
      // Lane config, so a native `Supervisor (Factory)` chat is the same family
      // as the lane it runs on, never an unhealthy seat to retire.
      const effectiveFamily =
        parsed === undefined ? undefined : resolveEffectiveProviderFamily(agent.provider, seat, deps.stateDir, project.slug);
      const sameProviderFamily =
        parsed === undefined ||
        agent.provider === parsed.provider ||
        agent.provider === targetProvider ||
        agent.provider.startsWith(`${parsed.provider}/`) ||
        effectiveFamily === parsed.provider;
      const sameCwd =
        typeof agent.cwd !== "string" ||
        agent.cwd === "" ||
        agent.cwd === "/tmp" ||
        realpathSafe(agent.cwd) === realpathSafe(project.root);
      if (agent.status === "error" || !sameProviderFamily || !sameCwd) {
        return failure("handoff-required", `This ${seat === "supervisor" ? "Supervisor" : "Lead"} needs a successor; use factory.handoff.start or Replace now to preserve its history`);
      } else if (parsed !== undefined) {
        const sync = deps.setAgentModel ?? setAgentModelViaCli;
        const syncThinking = deps.setAgentThinking ?? setAgentThinkingViaCli;
        const currentModel =
          agent.model ?? (agent.provider.startsWith(`${parsed.provider}/`) ? agent.provider.slice(parsed.provider.length + 1) : null);
        const targetModelId = parsed.model;
        if (
          currentModel !== null &&
          currentModel !== targetModelId &&
          currentModel !== parsed.model &&
          currentModel !== `${parsed.provider}/${parsed.model}`
        ) {
          await sync(agent.id, targetModelId, deps.home);
        }
        const currentThinking = agent.thinkingOptionId ?? "";
        const targetThinking = parsed.thinking ?? "";
        if (currentThinking !== targetThinking) {
          await syncThinking(agent.id, targetThinking, deps.home);
        }
      }
    }
    let effectiveLane = lane;
    let effectiveParsed = parsed;
    let effectiveAccountSlot = input.accountSlot;
    if (agent === undefined && input.laneOverride === undefined) {
      const routingConfig = readProjectQuotaFallback(deps.stateDir, project.slug);
      if (
        routingConfig.mode !== "off" &&
        routingConfig.policy.applyOnSpawnAndHandoff &&
        routingConfig.roles[seat].chain.length > 0
      ) {
        try {
          const ev = await quotaReader.evaluateProjectRole(project.slug, seat, { commit: true });
          if (ev.selected !== null) {
            const routedLane = sanitizeLaneWithProviders(ev.selected.lane, providers);
            if (routedLane !== effectiveLane || ev.selected.account !== undefined) {
              log(
                `quota-routing: ${seat} spawn routed for ${project.slug} → ${routedLane}${ev.selected.account ? ` [${ev.selected.account}]` : ""}`,
              );
            }
            effectiveLane = routedLane;
            effectiveParsed = parseLane(effectiveLane);
            if (effectiveAccountSlot === undefined || effectiveAccountSlot === "") {
              effectiveAccountSlot = ev.selected.account;
            }
          }
        } catch (err) {
          log(`quota-routing: ${seat} routing fallback to configured lane — ${String(err)}`);
        }
      }
    }
    if (agent === undefined && seat === "lead") {
      const revivedLead = await tryReviveLeadForEnsureUnlocked(daemon, project, effectiveLane);
      if (revivedLead !== undefined) {
        const message = input.message?.trim();
        if (message !== undefined && message !== "") {
          try {
            await daemon.agents.ref(revivedLead.agentId).send(message);
          } catch (err) {
            return failure("send-failed", `the lead agent exists (${revivedLead.agentId}) but the dispatch failed: ${messageOf(err)}`);
          }
        }
        return revivedLead;
      }
    }
    // The co-located main Workspace (v0.0.31, ADR 0017 §5): before opening
    // anything, resolve the Project's EXISTING main workspace — the live
    // Supervisor agent's own workspaceId first (only for standalone Projects
    // or a Product's Primary Project, never a non-Primary Member Project whose
    // Product Supervisor sits in Primary's workspace), then `project.json` —
    // so a Lead ensure creates its agent inside its own Project's Workspace
    // without cross-project misbinding.
    const registration = readProjectRegistration(deps.stateDir, project.slug);
    const seatProduct = findProductByProject(deps.stateDir, project.slug);
    const canCoLocateWithSupervisor =
      seat === "supervisor" || seatProduct === undefined || seatProduct.primaryProject === project.slug;
    let supervisorSnapshot: SurfaceAgentSnapshot | undefined;
    if (seat === "supervisor") {
      supervisorSnapshot = agent;
    } else if (canCoLocateWithSupervisor) {
      try {
        supervisorSnapshot = await seatOf(daemon, "supervisor", project.slug);
      } catch {
        // best-effort — the registration's workspaceId is the fallback below
      }
    }
    const supervisorWorkspaceId =
      typeof supervisorSnapshot?.workspaceId === "string" &&
      supervisorSnapshot.workspaceId !== "" &&
      (typeof supervisorSnapshot.cwd !== "string" ||
        supervisorSnapshot.cwd === "" ||
        supervisorSnapshot.cwd === "/tmp" ||
        realpathSafe(supervisorSnapshot.cwd) === realpathSafe(project.root)) &&
      isWorkspaceOwnedByProject(supervisorSnapshot.workspaceId, project)
        ? supervisorSnapshot.workspaceId
        : undefined;
    if (
      supervisorWorkspaceId !== undefined &&
      isPaseoWorkspaceArchivedOnDisk(deps.home, supervisorWorkspaceId)
    ) {
      await restoreDaemonWorkspaceViaWs(deps.home, supervisorWorkspaceId);
    }
    const regWorkspaceId =
      typeof registration?.workspaceId === "string" &&
      registration.workspaceId !== "" &&
      isWorkspaceOwnedByProject(registration.workspaceId, project)
        ? registration.workspaceId
        : undefined;
    const candidateWorkspaceIds = [supervisorWorkspaceId, regWorkspaceId].filter(
      (id): id is string => typeof id === "string" && id !== "",
    );
    const resolvedWorkspaceId =
      candidateWorkspaceIds.find((id) => !isPaseoWorkspaceArchivedOnDisk(deps.home, id)) ??
      (agent === undefined ? candidateWorkspaceIds[0] : undefined);
    let workspaceId: string | undefined;
    let paseoProjectId: string | undefined;
    if (daemon.workspaces !== undefined) {
      if (resolvedWorkspaceId !== undefined) workspaceId = resolvedWorkspaceId;
      if (typeof registration?.paseoProjectId === "string" && registration.paseoProjectId !== "") paseoProjectId = registration.paseoProjectId;
      // `workspaces.open` only when nothing is known yet, or to backfill
      // `paseoProjectId` — an already-resolved workspaceId is never
      // overwritten by a fresh open (v0.0.31, ADR 0017 §5).
      if (workspaceId === undefined || paseoProjectId === undefined) {
        try {
          const opened = await daemon.workspaces.open({ cwd: project.root });
          if (workspaceId === undefined && typeof opened?.id === "string" && opened.id !== "") workspaceId = opened.id;
          if (typeof opened?.projectId === "string" && opened.projectId !== "") paseoProjectId = opened.projectId;
        } catch (err) {
          log(
            `${seat}: workspaces.open(${project.root}) did not resolve (${messageOf(err)})` +
              (workspaceId === undefined ? " — falling back to daemon.agents.create" : " — keeping the resolved workspace"),
          );
        }
      }
    }
    let created = false;
    if (agent === undefined) {
      // The bridge's create half (v0.0.14): the agent stands INSIDE the
      // project root — cwd carries the repository, the labels carry the
      // seat, the bootstrap prompt carries the orientation, and NOTHING
      // under <project-root> is written (the <home>-supervisor folder and
      // its AGENTS.md overwrite are retired; roles.ts owns the injection).
      const title = SEAT_TITLES[seat];
      // A role-provider start (ADR 0056) names the `factory-<seat>` id; the
      // before-create hook rewrites it onto this Project's own lane. The host
      // SDK (`@getpaseo/client` ≥ 0.15) refuses a bare id — `config.provider`
      // must be `provider/model` — so the role id carries the lane's model,
      // exactly the provider + model pair Paseo's native picker sends.
      const roleProviderId = FACTORY_SEAT_PROVIDER_IDS[seat === "supervisor" ? "supervisor" : "lead"];
      const config = options?.roleProvider === true
        ? effectiveParsed !== undefined
          ? { provider: `${roleProviderId}/${effectiveParsed.model}`, ...(effectiveParsed.thinking !== undefined ? { thinkingOptionId: effectiveParsed.thinking } : {}) }
          : { provider: roleProviderId }
        : effectiveParsed?.thinking !== undefined
          ? { provider: `${effectiveParsed.provider}/${effectiveParsed.model}`, thinkingOptionId: effectiveParsed.thinking }
          : { provider: effectiveLane };
      // v0.6.1 (ADR 0057 §4): the Lead is created WITHOUT a Paseo parent —
      // archiving any Supervisor can never cascade to it. Co-location in the
      // Supervisor's workspace (the resolution above) is the only link kept.
      const supervisorProduct = seat === "supervisor" ? findProductByProject(deps.stateDir, project.slug) : undefined;
      const createLabels: Record<string, string> = {
        seat,
        project: project.slug,
        ...(supervisorProduct !== undefined ? { product: supervisorProduct.slug } : {}),
        ...(effectiveAccountSlot !== undefined && effectiveAccountSlot !== "" ? { factoryAccountSlot: effectiveAccountSlot } : {}),
      };
      const createInWorkspace = async (targetWorkspaceId: string): Promise<{ id: string }> =>
        daemon.workspaces!.ref(targetWorkspaceId).agents.create({
          config,
          title,
          labels: createLabels,
        });
      try {
        let handle: { id: string } | undefined;
        if (workspaceId !== undefined && daemon.workspaces !== undefined) {
          try {
            handle = await createInWorkspace(workspaceId);
          } catch (wsErr) {
            log(`${seat}: workspaces.ref(${workspaceId}).agents.create failed (${messageOf(wsErr)}) — attempting workspace recovery`);
            const restored = await restoreDaemonWorkspaceViaWs(deps.home, workspaceId);
            if (restored.ok) {
              try {
                handle = await createInWorkspace(workspaceId);
              } catch {
                // fall through to alternate workspace recovery
              }
            }
            if (
              handle === undefined &&
              typeof registration?.workspaceId === "string" &&
              registration.workspaceId !== "" &&
              registration.workspaceId !== workspaceId &&
              isWorkspaceOwnedByProject(registration.workspaceId, project) &&
              !isPaseoWorkspaceArchivedOnDisk(deps.home, registration.workspaceId)
            ) {
              try {
                handle = await createInWorkspace(registration.workspaceId);
                workspaceId = registration.workspaceId;
              } catch {
                // fall through to workspaces.open
              }
            }
            if (handle === undefined && typeof daemon.workspaces.open === "function") {
              try {
                const reopened = await daemon.workspaces.open({ cwd: project.root });
                if (typeof reopened?.projectId === "string" && reopened.projectId !== "") {
                  paseoProjectId = reopened.projectId;
                }
                if (typeof reopened?.id === "string" && reopened.id !== "") {
                  handle = await createInWorkspace(reopened.id);
                  workspaceId = reopened.id;
                }
              } catch {
                // fall through to daemon.agents.create
              }
            }
            if (handle === undefined) {
              handle = await daemon.agents.create({
                config,
                cwd: project.root,
                title,
                labels: createLabels,
              });
              workspaceId = undefined;
            }
          }
        } else {
          handle = await daemon.agents.create({
            config,
            cwd: project.root,
            title,
            labels: createLabels,
          });
        }
        agent = {
          id: handle.id,
          provider: config.provider,
          title,
          status: "initializing",
          model: parsed?.model ?? null,
          ...(parsed?.thinking !== undefined ? { thinkingOptionId: parsed.thinking } : {}),
          labels: createLabels,
          archivedAt: null,
          requiresAttention: false,
          attentionReason: null,
          updatedAt: new Date().toISOString(),
          cwd: project.root,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
        };
        created = true;
        log(`${seat}: created agent ${handle.id} under ${lane} at ${project.root} (project ${project.slug})`);
      } catch (err) {
        const priorBound = registration?.[seat];
        if (readProjectRegistration(deps.stateDir, project.slug)?.[seat] !== priorBound) {
          writeNormalizedProjectRegistration(deps.stateDir, project.slug, { root: project.root, [seat]: priorBound ?? null }, { onLog: log });
        }
        return failure("create-failed", `creating the ${seat} agent failed: ${messageOf(err)}`);
      }
    }
    // The durable slug→root + seat-id binding: the Project Selector's
    // discovery and the session-open env injection both read it.
    const supervisorProduct = seat === "supervisor" ? findProductByProject(deps.stateDir, project.slug) : undefined;
    const ownedWorkspaceId =
      workspaceId !== undefined && isWorkspaceOwnedByProject(workspaceId, project) ? workspaceId : undefined;
    const clearPoisonedRegWorkspace =
      ownedWorkspaceId === undefined &&
      typeof registration?.workspaceId === "string" &&
      registration.workspaceId !== "" &&
      !isWorkspaceOwnedByProject(registration.workspaceId, project);
    writeNormalizedProjectRegistration(deps.stateDir, project.slug, {
      root: project.root,
      ...(seat === "supervisor"
        ? { supervisor: supervisorProduct !== undefined ? null : agent.id }
        : { lead: agent.id }),
      ...(ownedWorkspaceId !== undefined
        ? { workspaceId: ownedWorkspaceId }
        : clearPoisonedRegWorkspace
          ? { workspaceId: null }
          : {}),
      ...(paseoProjectId !== undefined ? { paseoProjectId } : {}),
    }, { onLog: log });
    if (seat === "supervisor") {
      if (supervisorProduct !== undefined) {
        const writtenProduct = writeProductRegistration(deps.stateDir, {
          ...supervisorProduct,
          supervisor: agent.id,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          updatedAt: new Date().toISOString(),
        });
        clearProductMemberSupervisors(deps.stateDir, writtenProduct, { onLog: log });
        clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: supervisorProduct.slug });
      } else {
        clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: project.slug });
      }
      const keepIds = [workspaceId, agent.workspaceId].filter((id): id is string => typeof id === "string" && id !== "");
      await sweepOrphanedLocalCheckoutWorkspaces(daemon, project, keepIds);
    } else {
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: project.slug });
    }
    for (const duplicate of await liveSeatCandidates(daemon, deps.stateDir, seat, project.slug)) {
      if (duplicate.id !== agent.id) await archiveSeatAgent(daemon, seat, duplicate, project.slug);
    }
    const message = input.message?.trim();
    if (message !== undefined && message !== "") {
      // v0.6.1 (ADR 0057 §5, story 16): Start Supervisor with a directive still
      // sends the full Seat kickoff packet — the packet leads and the directive
      // rides the SAME first turn, exactly like the mailbox drain's first-turn
      // prepend, so a directive-started Supervisor knows the Project as well as
      // one started without.
      const productTopology = supervisorProduct !== undefined ? buildKickoffProductTopology(deps.stateDir, supervisorProduct.slug) : undefined;
      const firstTurn =
        seat === "supervisor" && created
          ? `${buildSeatKickoffPacket({
              role: "supervisor",
              projectSlug: project.slug,
              projectRoot: project.root,
              ledgerEvents: projectLedgerEventsOf(project.slug, project.root),
              helperMcps: resolveProjectHelperMcpRoster({
                stateDir: deps.stateDir,
                userHome: resolveSurfaceUserHome(),
                projectSlug: project.slug,
                projectRoot: project.root,
                includeApprovalRequiredRepoMcps: true,
              }),
              lanes: normalizeLanesWithProviders(lanes.lanes, providers),
              ...(productTopology !== undefined ? { productTopology } : {}),
              stateDir: deps.stateDir,
              omitSystemPromptDuplicates: true,
              ...(isPiSeat(agent.provider, "supervisor", deps.stateDir, project.slug)
                ? { includeDynamicStoreReleaseContract: true }
                : {}),
            })}\n${message}`
          : message;
      try {
        await daemon.agents.ref(agent.id).send(firstTurn);
        deps.onSeatKickoffSent?.({ slug: project.slug, seat, agentId: agent.id });
        log(`${seat}: dispatched a message to ${agent.id}`);
      } catch (err) {
        return failure("send-failed", `the ${seat} agent exists (${agent.id}) but the dispatch failed: ${messageOf(err)}`);
      }
    }
    return { ok: true as const, agentId: agent.id, created, projectRoot: project.root, slug: project.slug };
  };

  /**
   * Cancel + archive one Project's live seat agent — the rotate/revoke
   * retirement. One exception (v0.6.1, ADR 0057 §4): a Supervisor whose live
   * Lead is still PARENTED to it (pre-v0.6.1 parentage, read from the daemon
   * row's `parentAgentId`) is RELEASED instead — the binding clears and a
   * `releasedSupervisors` record names the Lead the archive waits on, because
   * a Paseo archive would cascade onto the child. The records accumulate (the
   * duplicate-supervisor anomaly can release more than one), and each settles
   * (the old Supervisor archives) when its own Lead is archived — by the
   * plugin's handoff or from outside (the lost-Lead door's settle).
   */
  const retireSeatUnlocked = async (
    seat: "supervisor" | "lead",
    projectSlug: string | undefined,
    projectRoot: string | undefined,
    context?: SurfaceCallContext,
  ): Promise<{ ok: true; agentId: string; agentIds: string[]; releasedAgentIds: string[] } | { ok: false; code: string; error: string }> => {
    const daemon = resolveDaemon(context);
    let agents: SurfaceAgentSnapshot[];
    try {
      if (seat === "supervisor" && projectSlug !== undefined) {
        const page = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
        const allAgents = [...new Map(page.entries.map((entry) => [entry.agent.id, entry.agent])).values()];
        agents = seatCandidatesForScope(allAgents, "supervisor", projectSlug);
      } else {
        agents = await liveSeatCandidates(daemon, deps.stateDir, seat, projectSlug);
      }
    } catch (err) {
      return failure("daemon-unavailable", messageOf(err));
    }
    if (agents.length === 0) return failure(seat === "lead" ? "no-lead" : "no-supervisor", `no live ${seat} seat`);
    const productForRetire =
      seat === "supervisor"
        ? projectSlug !== undefined
          ? findProductByProject(deps.stateDir, projectSlug)
          : (() => {
              const first = agents[0];
              if (first === undefined) return undefined;
              const byLabel = typeof first.labels.product === "string" ? readProductRegistration(deps.stateDir, first.labels.product) : undefined;
              if (byLabel !== undefined) return byLabel;
              const byProject = typeof first.labels.project === "string" ? findProductByProject(deps.stateDir, first.labels.project) : undefined;
              if (byProject !== undefined) return byProject;
              return listProductRegistrations(deps.stateDir).find((p) => p.supervisor === first.id);
            })()
        : undefined;
    const effectiveProjectSlug = projectSlug ?? productForRetire?.primaryProject ?? (seat === "supervisor" ? agents[0]?.labels.project : undefined);
    const effectiveProjectRoot =
      projectRoot ?? (effectiveProjectSlug !== undefined ? readProjectRegistration(deps.stateDir, effectiveProjectSlug)?.root : undefined);
    const agentIds: string[] = [];
    const releasedAgentIds: string[] = [];
    const errors: string[] = [];
    for (const agent of agents) {
      // The v0.6.1 release arm: a live Lead parented to this Supervisor holds
      // the archive — the old Supervisor is released, never archived, until
      // that Lead's own handoff archives it (archiveSeatAgent's settle).
      if (seat === "supervisor" && effectiveProjectSlug !== undefined && effectiveProjectRoot !== undefined) {
        let parentedLeadId: string | undefined;
        try {
          parentedLeadId = (await liveSeatCandidates(daemon, deps.stateDir, "lead", effectiveProjectSlug)).find(
            (lead) => lead.parentAgentId === agent.id,
          )?.id;
        } catch {
          parentedLeadId = undefined; // a daemon miss archives as before — the pre-v0.6.1 behaviour
        }
        if (parentedLeadId !== undefined) {
          // v0.6.1 review fix: the release APPENDS to the registration's
          // released-Supervisor list instead of overwriting one record — the
          // duplicate-supervisor anomaly (the state the ensure sweep normally
          // prevents) can release more than one old Supervisor in this loop,
          // and each waits on its own parented Lead.
          const priorReleases = readProjectRegistration(deps.stateDir, effectiveProjectSlug)?.releasedSupervisors ?? [];
          writeNormalizedProjectRegistration(deps.stateDir, effectiveProjectSlug, {
            root: effectiveProjectRoot,
            supervisor: null,
            releasedSupervisors: [
              ...priorReleases.filter((record) => record.agentId !== agent.id),
              { agentId: agent.id, waitingOnLead: parentedLeadId, releasedAt: new Date().toISOString() },
            ],
          }, { onLog: log });
          if (productForRetire !== undefined) {
            const { supervisor: _dropSup, releasedSupervisors: priorProdRel, ...restProd } = readProductRegistration(deps.stateDir, productForRetire.slug) ?? productForRetire;
            writeProductRegistration(deps.stateDir, {
              ...restProd,
              releasedSupervisors: [
                ...(priorProdRel ?? []).filter((record) => record.agentId !== agent.id),
                { agentId: agent.id, waitingOnLeads: [parentedLeadId], releasedAt: new Date().toISOString(), reason: "parented-lead" },
              ],
              updatedAt: new Date().toISOString(),
            });
          }
          agentIds.push(agent.id);
          releasedAgentIds.push(agent.id);
          log(`supervisor: ${agent.id} released (not archived) — its live Lead ${parentedLeadId} is still parented to it; the release settles when that Lead hands off`);
          continue;
        }
      }
      // The retiring seat's final usage is flushed BEFORE the archive
      // (v0.0.87, ADR 0043 §3) — rotate/revoke never loses the session's
      // tokens. Best-effort by contract: accounting never blocks the act.
      if (deps.usage !== undefined) await deps.usage.flushAgent(agent, effectiveProjectSlug === undefined ? undefined : { slug: effectiveProjectSlug });
      try {
        await archiveSeatAgent(daemon, seat, agent, effectiveProjectSlug);
        agentIds.push(agent.id);
      } catch (err) { errors.push(`${agent.id}: ${messageOf(err)}`); }
    }
    if (errors.length > 0) return failure("archive-failed", errors.join("; "));
    if (effectiveProjectSlug !== undefined && effectiveProjectRoot !== undefined && releasedAgentIds.length === 0) {
      writeNormalizedProjectRegistration(deps.stateDir, effectiveProjectSlug, {
        root: effectiveProjectRoot,
        [seat]: null,
        ...(seat === "lead" ? { deliveredTopologyRevision: null } : {}),
      }, { onLog: log });
      if (productForRetire !== undefined) {
        const latestProd = readProductRegistration(deps.stateDir, productForRetire.slug);
        if (latestProd !== undefined) {
          const { supervisor: _dropSup, ...restProd } = latestProd;
          writeProductRegistration(deps.stateDir, { ...restProd, updatedAt: new Date().toISOString() });
        }
      }
    }
    if (seat === "lead" && effectiveProjectSlug !== undefined) {
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: effectiveProjectSlug });
      clearLeadAutoReviveGuard(deps.stateDir, effectiveProjectSlug);
    } else if (seat === "supervisor") {
      if (productForRetire !== undefined) {
        clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: productForRetire.slug });
      } else if (effectiveProjectSlug !== undefined) {
        clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: effectiveProjectSlug });
      }
    }
    return { ok: true as const, agentId: agentIds[0]!, agentIds, releasedAgentIds };
  };

  /**
   * Shared cleanup seam for `projectDelete` and `projectReset`:
   * 1. Collects all tasks belonging to the Project (from Ledger contracts/spawns, `taskWorkspaces`, and `worktrees/*`).
   * 2. Stops and archives bound agents (working agents always; standing/native seats when `includeSeats: true`).
   * 3. Archives temporary Paseo worktree workspaces (and the main Project workspace when `archiveMainWorkspace: true`).
   * 4. Removes `<projectStateDir>/worktrees/<task>` directories and deletes local `factory/*` git branches (when the root exists on disk).
   */
  const cleanupProjectArtifacts = async (
    daemon: SurfaceDaemonApi,
    project: { slug: string; root: string },
    options: { includeSeats: boolean; archiveMainWorkspace: boolean },
  ) => {
    const stop = deps.stopAgent ?? stopAgentViaCli;
    const projectDir = projectStateDir(deps.stateDir, project.slug);
    const worktreesDir = join(projectDir, "worktrees");
    const reg = readProjectRegistration(deps.stateDir, project.slug);

    // 1. Collect all tasks belonging to this Project (from ledger contracts/spawns, taskWorkspaces, and worktrees/*).
    // v0.0.89: the Project's OWN Factory holds its Contracts — never another
    // Project's events, never the root ledger.
    const projectEvents = deps.registry === undefined ? deps.factory.ledger.events : deps.registry.factoryForProject(project.slug).ledger.events;
    const projectTaskSet = new Set<string>();
    for (const evt of projectEvents) {
      if (
        evt.event === "contract_set" &&
        (evt.workspace === project.root ||
          evt.workspace.startsWith(`${project.root}/`) ||
          evt.workspace === worktreesDir ||
          evt.workspace.startsWith(`${worktreesDir}/`))
      ) {
        projectTaskSet.add(evt.task);
      } else if (
        evt.event === "spawn_dispatched" &&
        typeof evt.worktree === "string" &&
        (evt.worktree === worktreesDir || evt.worktree.startsWith(`${worktreesDir}/`))
      ) {
        projectTaskSet.add(evt.task);
      }
    }
    for (const task of Object.keys(reg?.taskWorkspaces ?? {})) {
      if (task !== "") projectTaskSet.add(task);
    }
    try {
      for (const entry of readdirSync(worktreesDir)) {
        if (entry !== "") projectTaskSet.add(entry);
      }
    } catch {
      // worktrees dir may not exist
    }

    // 2. Find and stop + archive all non-archived agents bound to this Project.
    const archivedSeats: string[] = [];
    const archivedAgents: string[] = [];
    const bound = agentTaskIndex(projectEvents);
    let rawAgents: SurfaceAgentSnapshot[] = [];
    try {
      const page = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
      rawAgents = page.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null);
    } catch {
      // best-effort agent listing
    }
    const normRoot = realpathSafe(project.root);
    const activeProductSupervisorIds = new Set(
      listProductRegistrations(deps.stateDir)
        .map((prod) => prod.supervisor)
        .filter((id): id is string => typeof id === "string" && id !== ""),
    );
    for (const agent of rawAgents) {
      if (activeProductSupervisorIds.has(agent.id)) continue;
      const seatLabel = agent.labels.seat;
      const inferredRole = inferRoleFromProviderId(agent.provider);
      const standaloneRegSupervisor = reg?.productSlug !== undefined && reg.productSlug !== "" ? undefined : reg?.supervisor;
      const isSeatRole =
        seatLabel === "supervisor" ||
        seatLabel === "lead" ||
        inferredRole === "supervisor" ||
        inferredRole === "lead" ||
        agent.id === standaloneRegSupervisor ||
        agent.id === reg?.lead;
      if (!options.includeSeats && isSeatRole) continue;
      const isLeadRole = seatLabel === "lead" || inferredRole === "lead" || agent.id === reg?.lead;
      const boundTask = bound.get(agent.id) ?? agent.labels.task;
      const inWorktree = agent.cwd === worktreesDir || agent.cwd.startsWith(`${worktreesDir}/`);
      const normCwd = realpathSafe(agent.cwd);
      const inProjectRoot =
        agent.cwd === project.root ||
        agent.cwd.startsWith(`${project.root}/`) ||
        normCwd === normRoot ||
        normCwd.startsWith(`${normRoot}/`);
      const matchesProject = options.includeSeats
        ? agent.labels.project === project.slug ||
          agent.id === standaloneRegSupervisor ||
          agent.id === reg?.lead ||
          inProjectRoot ||
          inWorktree ||
          (typeof boundTask === "string" && (projectTaskSet.has(boundTask) || taskInProject(boundTask, project.root, project.slug)))
        : (seatLabel === "agent" && agent.labels.project === project.slug) ||
          (typeof boundTask === "string" && (projectTaskSet.has(boundTask) || taskInProject(boundTask, project.root, project.slug))) ||
          inWorktree;
      if (!matchesProject) continue;

      if (options.includeSeats && isLeadRole) {
        try {
          deps.onLeadRetired?.({ slug: project.slug, agentId: agent.id });
        } catch {
          // best-effort
        }
      }
      // v0.6.1 (ADR 0057 §4): marked BEFORE the archive flies — reset/delete
      // archives are the plugin's own, never a lost Lead (projectDelete has
      // no retireSeat loop: this mark is its only guard).
      deps.markPluginArchive?.({ agentId: agent.id });
      try {
        await stop(agent.id, deps.home);
      } catch {
        // best-effort cancel
      }
      try {
        await daemon.agents.ref(agent.id).archive();
        if (options.includeSeats && isSeatRole) archivedSeats.push(agent.id);
        else archivedAgents.push(agent.id);
      } catch {
        // v0.6.1 review fix: the reset/delete archive never flew — drop its
        // marker so a later genuine outside archive of this id is not swallowed.
        deps.clearPluginArchive?.({ agentId: agent.id });
        // best-effort archive
      }
    }

    // 3. Archive temporary Paseo worktree workspaces (and the main Project workspace when requested).
    if (daemon.workspaces?.archive !== undefined) {
      const wsIds = new Set<string>();
      for (const wsId of Object.values(reg?.taskWorkspaces ?? {})) {
        if (typeof wsId === "string" && wsId !== "") wsIds.add(wsId);
      }
      if (
        options.archiveMainWorkspace &&
        typeof reg?.workspaceId === "string" &&
        reg.workspaceId !== "" &&
        isWorkspaceOwnedByProject(reg.workspaceId, project)
      ) {
        wsIds.add(reg.workspaceId);
      }
      for (const wsId of wsIds) {
        try {
          await daemon.workspaces.archive(wsId);
        } catch {
          // best-effort workspace archive
        }
      }
    }

    // 4. Remove <projectStateDir>/worktrees/<task> directories and delete local factory/* git branches when the root exists on disk.
    const rootExists = existsSync(project.root);
    for (const task of projectTaskSet) {
      const wtPath = join(worktreesDir, task);
      if (rootExists) {
        try {
          spawnSync("git", ["worktree", "remove", "--force", wtPath], {
            cwd: project.root,
            encoding: "utf8",
            timeout: 10_000,
          });
        } catch {
          // best-effort git worktree remove
        }
      }
      try {
        rmSync(wtPath, { recursive: true, force: true });
      } catch {
        // best-effort rm
      }
    }
    try {
      rmSync(worktreesDir, { recursive: true, force: true });
    } catch {
      // best-effort rm worktrees root
    }
    if (rootExists) {
      try {
        spawnSync("git", ["worktree", "prune"], { cwd: project.root, encoding: "utf8", timeout: 10_000 });
      } catch {
        // best-effort prune
      }
      const branchesToDelete = new Set<string>([...projectTaskSet].map((task) => `factory/${task}`));
      try {
        const refs = spawnSync("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads/factory/"], {
          cwd: project.root,
          encoding: "utf8",
          timeout: 10_000,
        });
        if (refs.status === 0 && typeof refs.stdout === "string") {
          for (const line of refs.stdout.split("\n")) {
            const branch = line.trim();
            if (branch.startsWith("factory/")) branchesToDelete.add(branch);
          }
        }
      } catch {
        // best-effort branch discovery
      }
      for (const branch of branchesToDelete) {
        try {
          spawnSync("git", ["branch", "-D", branch], { cwd: project.root, encoding: "utf8", timeout: 10_000 });
        } catch {
          // best-effort branch delete
        }
      }
    }

    return { projectDir, worktreesDir, reg, projectTaskSet, archivedSeats, archivedAgents };
  };

  // ---- the Lane profile gather + the machine-anchored reconcile (v0.0.38, ADR 0026 §1–§2) -------

  /** One core `LaneProfile` → the wire `LaneProfileView` (description normalized to null). */
  const quotaReader: QuotaReader =
    deps.quotaReader ?? createQuotaReader({ stateDir: deps.stateDir, userHome: deps.userHome ?? homedir(), onLog: log });

  const buildCodexAccountView = (slot: ReturnType<typeof listCodexAccounts>[number]): CodexAccountView => {
    const meta = readCodexAuthMetadata(slot.codexHome);
    const cached = quotaReader.getCachedCodexSlotQuota(slot.id);
    return {
      id: slot.id,
      label: slot.label,
      email: cached?.email ?? slot.email ?? meta.email ?? null,
      plan: cached?.plan ?? slot.plan ?? meta.plan ?? null,
      hasAuth: meta.hasAuth,
      codexHome: slot.codexHome,
      quota: cached
        ? {
            status: cached.status,
            fiveHourRemainingPct: cached.fiveHourRemainingPct,
            fiveHourResetsAt: cached.fiveHourResetsAt,
            weeklyRemainingPct: cached.weeklyRemainingPct,
            weeklyResetsAt: cached.weeklyResetsAt,
            fetchedAt: cached.fetchedAt,
            error: cached.error,
          }
        : null,
    };
  };

  const buildCodexAccountsView = (): CodexAccountView[] => {
    try {
      return listCodexAccounts(deps.stateDir).map(buildCodexAccountView);
    } catch {
      return [];
    }
  };

  const buildCachedProjectQuotaFallbackView = (slug: string): ProjectQuotaFallbackView => {
    const config = readProjectQuotaFallback(deps.stateDir, slug);
    const runtime = readQuotaRuntimeState(deps.stateDir, slug);
    const nowMs = Date.now();
    const cooldowns = pruneExpiredCooldowns(runtime.cooldowns, nowMs);
    const activeStepByRole: ProjectQuotaFallbackView["activeStepByRole"] = {};
    const stepStatusByRole: ProjectQuotaFallbackView["stepStatusByRole"] = {
      worker: [],
      lead: [],
      supervisor: [],
    };
    const allExhaustedByRole: ProjectQuotaFallbackView["allExhaustedByRole"] = {
      worker: false,
      lead: false,
      supervisor: false,
    };
    const earliestResetAtByRole: ProjectQuotaFallbackView["earliestResetAtByRole"] = {
      worker: null,
      lead: null,
      supervisor: null,
    };
    let lastRefresh: string | null = null;
    for (const role of QUOTA_FALLBACK_ROLES) {
      const chain = config.roles[role].chain;
      const snapshotsByStepId: Record<string, QuotaStepSnapshot> = {};
      for (const step of chain) {
        const parsed = parseLane(step.lane);
        let measurement: Parameters<typeof evaluateStepHealth>[1];
        if (parsed && isCodexLaneProvider(parsed.provider)) {
          const cached = quotaReader.getCachedCodexSlotQuota(step.account, slug);
          if (cached) {
            if (cached.fetchedAt && (lastRefresh === null || cached.fetchedAt > lastRefresh)) {
              lastRefresh = cached.fetchedAt;
            }
            measurement = {
              status: cached.status,
              fiveHourRemainingPct: cached.fiveHourRemainingPct,
              fiveHourResetsAt: cached.fiveHourResetsAt,
              weeklyRemainingPct: cached.weeklyRemainingPct,
              weeklyResetsAt: cached.weeklyResetsAt,
              error: cached.error,
            };
          } else {
            measurement = { status: "not_fetched" };
          }
        } else if (parsed && isAntigravityLaneProvider(parsed.provider)) {
          measurement = { status: "not_fetched" };
        } else if (parsed && isCopilotLaneProvider(parsed.provider)) {
          measurement = quotaReader.getCachedCopilotQuota() ?? { status: "not_fetched" };
        } else {
          measurement = { status: "unsupported" };
        }
        const { snapshot } = evaluateStepHealth(step, measurement, cooldowns, nowMs);
        snapshotsByStepId[step.id] = snapshot;
        stepStatusByRole[role].push(snapshot);
      }
      const selection = selectQuotaFallbackStep({
        config,
        role,
        activeStepId: runtime.activeStepByRole[role] ?? null,
        snapshotsByStepId,
        nowMs,
      });
      if (selection.activeStepId) activeStepByRole[role] = selection.activeStepId;
      allExhaustedByRole[role] = selection.allExhausted;
      earliestResetAtByRole[role] = selection.earliestResetAt;
    }
    return {
      config,
      activeStepByRole,
      stepStatusByRole,
      allExhaustedByRole,
      earliestResetAtByRole,
      lastQuotaRefreshAt: lastRefresh,
      agentSwitchLinked: !!linkedProfileId(deps.stateDir, slug),
    };
  };

  const laneProfileViewOf = (profile: LaneProfile, providers: readonly ProviderEntry[] = []): LaneProfileView => ({
    id: profile.id,
    name: profile.name,
    description: profile.description ?? null,
    lanes: normalizeLanesWithProviders(profile.lanes, providers),
    ...(profile.dispositionLanes !== undefined && Object.keys(profile.dispositionLanes).length > 0
      ? { dispositionLanes: normalizeDispositionLanesWithProviders(profile.dispositionLanes, providers) }
      : {}),
    ...(profile.dispositionFallbackToWorker !== undefined ? { dispositionFallbackToWorker: profile.dispositionFallbackToWorker } : {}),
    ...(profile.quotaFallback !== undefined ? { quotaFallback: profile.quotaFallback } : {}),
    hasQuotaFallback: hasConfiguredQuotaFallback(profile.quotaFallback),
    updatedAt: profile.updatedAt,
  });

  /**
   * The snapshot's `Lane profile` half (v0.0.38, ADR 0026 §5): the Owner's
   * whole profile library plus the scope's active-profile state. The gather
   * is a filesystem probe the snapshot handler owns (the vault-status
   * precedent — the fold stays pure over its inputs), so a damaged
   * `profiles.json` degrades to an empty library, never a failed snapshot.
   */
  const laneProfilesGather = (
    scopeSlug: string | undefined,
    lanes: Lanes,
    providers: readonly ProviderEntry[] = [],
    dispositionState?: { dispositionLanes: DispositionLanes; dispositionFallbackToWorker: boolean },
  ): { profiles: LaneProfileView[]; activeProfileId: string | null; activeProfileModified: boolean; hasProjectLaneOverride: boolean } => {
    let library: LaneProfile[] = [];
    let recordedId: string | null = null;
    try {
      library = listLaneProfiles(deps.stateDir);
      const scope = scopeSlug ?? "global";
      recordedId = readLaneProfilesFile(deps.stateDir).activeProfileByScope?.[scope] ?? null;
    } catch {
      // an unreadable profiles.json is not a snapshot failure — the bar renders empty
    }
    const normalizedLanes = normalizeLanesWithProviders(lanes, providers);
    const currentDisp = normalizeDispositionLanesWithProviders(dispositionState?.dispositionLanes ?? {}, providers);
    const currentFallback = dispositionState?.dispositionFallbackToWorker ?? true;
    const profiles = library.map((profile) => laneProfileViewOf(profile, providers));
    const lanesMatch = (candidate: LaneProfile | LaneProfileView): boolean => {
      const normalizedCandidate = normalizeLanesWithProviders(candidate.lanes, providers);
      if (!LANE_NAMES.every((name) => normalizedCandidate[name] === normalizedLanes[name])) return false;
      if (dispositionState !== undefined) {
        const candDisp = normalizeDispositionLanesWithProviders(candidate.dispositionLanes ?? {}, providers);
        if (!DISPOSITION_LANE_KEYS.every((k) => (candDisp[k] ?? "") === (currentDisp[k] ?? ""))) return false;
        if ((candidate.dispositionFallbackToWorker ?? true) !== currentFallback) return false;
      }
      return true;
    };
    // The recorded entry stands only while the profile it names still lives;
    // otherwise a profile whose lanes match the effective table is the
    // active one — neither names one, the bar says none.
    let recordedProfile: LaneProfile | undefined;
    if (recordedId !== null) {
      try {
        recordedProfile = getLaneProfile(deps.stateDir, recordedId);
      } catch {
        // a torn profiles.json read degrades to the match fallback
      }
    }
    const active =
      recordedProfile !== undefined
        ? laneProfileViewOf(recordedProfile, providers)
        : (profiles.find((profile) => lanesMatch(profile)) ?? null);
    let hasProjectLaneOverride = false;
    if (scopeSlug !== undefined) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(projectLanesPath(deps.stateDir, scopeSlug), "utf8"));
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          hasProjectLaneOverride =
            LANE_NAMES.some((name) => typeof rec[name] === "string") ||
            (typeof rec.dispositionLanes === "object" &&
              rec.dispositionLanes !== null &&
              !Array.isArray(rec.dispositionLanes) &&
              Object.keys(rec.dispositionLanes as Record<string, unknown>).length > 0) ||
            typeof rec.dispositionFallbackToWorker === "boolean";
        }
      } catch {
        // an absent override file is the common case — false
      }
    }
    return {
      profiles,
      activeProfileId: active?.id ?? null,
      // Only a RECORDED active profile can be "modified from" — a match-found
      // profile agrees with the table by construction.
      activeProfileModified: recordedProfile !== undefined && !lanesMatch(recordedProfile),
      hasProjectLaneOverride,
    };
  };

  /**
   * The daemon-global role providers reconcile, anchored STRICTLY to the
   * machine-level table (v0.0.38, ADR 0026 §1): `effectiveLanesForReconcile`
   * reads `<stateDir>/lanes.json` (the majority fallback across Project
   * overrides when the machine never named its lanes) — never a single
   * Project's saved lanes, so Project A's override save can never rewrite the
   * daemon-wide `factory-supervisor` / `factory-lead` / `factory-peer`
   * entries or the `Supervisor (Factory)` picker row Project B launches from.
   */
  /**
   * Reconciles `<home>/config.json` (`factory-supervisor`, `factory-lead`,
   * `factory-peer`, plus the `Supervisor (Factory)` New Chat picker row) from
   * the machine-scope `Lanes` (ADR 0017 §1, ADR 0026 §1; v0.6.1's ADR 0057 §11
   * narrows the scope to the machine table) so Paseo's New Chat picker tracks
   * the machine lanes the Owner just saved, while `server.before("agent.create")`
   * enforces each Project's own `<projectStateDir>/lanes.json` at agent launch
   * time. An `lanesOverride` is given only by the UNSCOPED machine save (the
   * table it just wrote); a Project-scoped save passes none, so the reconcile
   * reads the machine scope and a Project override never rewrites the
   * daemon-wide providers.
   */
  const reconcileRoleProvidersFromScope = (lanesOverride?: Lanes): void => {
    try {
      let lanesToReconcile: Lanes;
      if (lanesOverride !== undefined) {
        lanesToReconcile = lanesOverride;
      } else {
        const effective = effectiveLanesForReconcile(deps.stateDir);
        if (!effective.ok) {
          log(`role providers: lanes unreadable — <home>/config.json not reconciled — ${effective.reason}`);
          return;
        }
        lanesToReconcile = effective.lanes;
      }
      const reconciled = reconcilePaseoRoleProviders(
        deps.home,
        cachedProviderList !== null ? normalizeLanesWithProviders(lanesToReconcile, cachedProviderList) : lanesToReconcile,
        { reloadDaemon: reloadDaemonConfigViaWs },
      );
      if (reconciled.ok) {
        if (reconciled.changed) log("role providers: <home>/config.json reconciled — daemon reload requested");
      } else {
        log(`role providers: <home>/config.json not reconciled — ${reconciled.reason}`);
      }
    } catch (err) {
      log(`role providers: <home>/config.json reconcile failed — ${messageOf(err)}`);
    }
  };

  /**
   * The Live-Seat Transition Law's server-side execution (v0.0.38, ADR 0026
   * §3/§4), shared by every lane mutation (`lanesSet`, `lanesSetBatch`,
   * `profilesApply`, `lanesReset`): for each live supervisor/lead seat whose
   * lane value changed —
   * - same provider family (the LIVE AGENT's family vs the new lane's
   *   provider): the model and thinking level update in place, preserving the
   *   session and its conversation;
   * - different family: the seat retires — the Lead through the `leadRotate`
   *   flow (cancel + archive, clear `reg.lead`, `onLeadRetired` requeues the
   *   queued Lead mailbox items for the next Lead), the Supervisor by cancel +
   *   archive + clearing `reg.supervisor` — so the next turn/dispatch spawns a
   *   fresh seat on the new provider harness with the matching Layer-1 fence.
   * A live session can never switch its provider adapter in place; the reply
   * names what happened per seat.
   */
  const purgeRevivableSeatsOnCrossProviderLaneChange = (input: {
    projectSlug: string;
    after: Pick<Lanes, "supervisor" | "lead">;
    seats: readonly ("supervisor" | "lead")[];
  }): void => {
    for (const seat of input.seats) {
      const parsed = parseLane(input.after[seat]);
      const targetProvider = parsed?.provider ?? input.after[seat];
      const targetFamily = resolveEffectiveProviderFamily(targetProvider, seat, deps.stateDir, input.projectSlug);
      if (seat === "lead") {
        const rev = readRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: input.projectSlug });
        if (rev !== undefined && rev.providerFamily !== targetFamily) {
          clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: input.projectSlug });
          clearLeadAutoReviveGuard(deps.stateDir, input.projectSlug);
        }
      } else if (seat === "supervisor") {
        const product = findProductByProject(deps.stateDir, input.projectSlug);
        if (product !== undefined) {
          const rev = readRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: product.slug });
          if (rev !== undefined && rev.providerFamily !== targetFamily) {
            clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: product.slug });
          }
        } else {
          const rev = readRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: input.projectSlug });
          if (rev !== undefined && rev.providerFamily !== targetFamily) {
            clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: input.projectSlug });
          }
        }
      }
    }
  };

  const syncLiveSeatsAfterLaneUpdate = async (input: {
    projectSlug: string;
    projectRoot: string;
    /** The Project's effective lanes BEFORE the write. */
    before: Pick<Lanes, "supervisor" | "lead">;
    /** The Project's effective lanes AFTER the write. */
    after: Pick<Lanes, "supervisor" | "lead">;
    /** Only these seats are considered (the lanes the act actually touches). */
    seats?: readonly ("supervisor" | "lead")[];
    context?: SurfaceCallContext;
  }): Promise<string> => {
    const seats = input.seats ?? (["supervisor", "lead"] as const);
    purgeRevivableSeatsOnCrossProviderLaneChange({
      projectSlug: input.projectSlug,
      after: input.after,
      seats,
    });
    const daemon = resolveDaemon(input.context);
    const parts: string[] = [];
    for (const seat of seats) {
      const fromLane = input.before[seat];
      const toLane = input.after[seat];
      if (fromLane === toLane) continue; // the seat's lane is untouched — the seat is unaffected
      const fromParsed = parseLane(fromLane);
      const parsed = parseLane(toLane);
      let agent: SurfaceAgentSnapshot | undefined;
      try {
        agent = await seatOf(daemon, seat, input.projectSlug);
      } catch (err) {
        parts.push(`failed — reading the daemon's agents threw (${messageOf(err)}) (lanes.json is the config of record)`);
        continue;
      }
      if (agent === undefined) {
        parts.push(`skipped — no live ${seat} agent for project ${input.projectSlug}`);
        continue;
      }
      // The live agent's family BEFORE the lane write: if `agent.provider` is a
      // `factory-*` role provider, `saveLanes` has already written `after` to
      // disk, so `fromParsed` (the lane before the write) names the family the
      // live session was running on.
      const effectiveFamily =
        inferRoleFromProviderId(agent.provider) !== undefined && fromParsed !== undefined
          ? resolveEffectiveProviderFamily(fromParsed.provider, seat, deps.stateDir, input.projectSlug)
          : resolveEffectiveProviderFamily(agent.provider, seat, deps.stateDir, input.projectSlug);
      const targetFamily =
        parsed !== undefined ? resolveEffectiveProviderFamily(parsed.provider, seat, deps.stateDir, input.projectSlug) : "";
      const sameProviderFamily =
        parsed !== undefined &&
        (agent.provider === parsed.provider ||
          agent.provider === `${parsed.provider}/${parsed.model}` ||
          agent.provider.startsWith(`${parsed.provider}/`) ||
          (effectiveFamily !== "" && effectiveFamily === targetFamily));
      if (sameProviderFamily) {
        const sync = deps.setAgentModel ?? setAgentModelViaCli;
        const syncThinking = deps.setAgentThinking ?? setAgentThinkingViaCli;
        const slash = toLane.indexOf("/");
        const modelId = parsed?.model ?? (slash === -1 ? toLane : toLane.slice(slash + 1));
        try {
          const reply = await sync(agent.id, modelId, deps.home);
          if (!reply.ok) {
            parts.push(`failed — ${reply.reason} (lanes.json is the config of record; the next ensure/create runs it)`);
            continue;
          }
          const targetThinking = parsed?.thinking ?? "";
          if ((agent.thinkingOptionId ?? "") !== targetThinking || targetThinking !== "") {
            const thinkingReply = await syncThinking(agent.id, targetThinking, deps.home);
            parts.push(
              thinkingReply.ok
                ? `applied — agent ${agent.id.slice(0, 8)} now runs ${toLane} in place`
                : `applied model (${modelId}); thinking sync failed — ${thinkingReply.reason}`,
            );
          } else {
            parts.push(`applied — agent ${agent.id.slice(0, 8)} now runs ${toLane} in place`);
          }
        } catch (err) {
          parts.push(`failed — ${messageOf(err)} (lanes.json is the config of record)`);
        }
        continue;
      }
      if (deps.handoff !== undefined) {
        const reply = await deps.handoff({ slug: input.projectSlug, seat, action: "start", reason: "provider-change", fromLane, toLane });
        if (!reply.ok) saveLanes(deps.stateDir, { [seat]: fromLane }, input.projectSlug);
        parts.push(reply.ok ? `handoff scheduled — ${agent.id.slice(0, 8)} to ${toLane}` : `handoff refused — ${reply.error}`);
      } else {
        saveLanes(deps.stateDir, { [seat]: fromLane }, input.projectSlug);
        parts.push(`refused — ${seat === "supervisor" ? "Supervisor" : "Lead"} handoff unavailable; the previous lane is restored`);
      }
    }
    if (parts.length === 0) {
      return `skipped — no live supervisor or lead lane changed for project ${input.projectSlug} (applies to the next create)`;
    }
    return parts.join("; ");
  };

  const captureProjectLanesBeforeMachineWrite = (): Map<string, { root: string; lanes: Lanes }> => {
    const map = new Map<string, { root: string; lanes: Lanes }>();
    for (const reg of listProjectRegistrations(deps.stateDir)) {
      if (reg.root === "") continue;
      const loaded = loadLanes(deps.stateDir, reg.slug);
      if (loaded.ok) map.set(reg.slug, { root: reg.root, lanes: loaded.lanes });
    }
    return map;
  };

  const syncInheritedProjectSeatsAfterMachineWrite = async (
    beforeByProject: Map<string, { root: string; lanes: Lanes }>,
    seats: readonly ("supervisor" | "lead")[],
    context?: SurfaceCallContext,
  ): Promise<string | undefined> => {
    if (seats.length === 0 || beforeByProject.size === 0) return undefined;
    const daemon = resolveDaemon(context);
    const summaries: string[] = [];
    const syncedProductSupervisors = new Set<string>();
    for (const [slug, beforeProj] of beforeByProject.entries()) {
      const afterProj = loadLanes(deps.stateDir, slug);
      if (!afterProj.ok) continue;
      const product = findProductByProject(deps.stateDir, slug);
      const changedSeats = seats.filter((s) => {
        if (beforeProj.lanes[s] === afterProj.lanes[s]) return false;
        if (s === "supervisor" && product !== undefined) {
          if (syncedProductSupervisors.has(product.slug)) return false;
          syncedProductSupervisors.add(product.slug);
        }
        return true;
      });
      if (changedSeats.length === 0) continue;
      purgeRevivableSeatsOnCrossProviderLaneChange({
        projectSlug: slug,
        after: afterProj.lanes,
        seats: changedSeats,
      });
      let hasLiveSeat = false;
      for (const seat of changedSeats) {
        try {
          if ((await seatOf(daemon, seat, slug)) !== undefined) {
            hasLiveSeat = true;
            break;
          }
        } catch {
          // ignore probe error
        }
      }
      if (!hasLiveSeat) continue;
      summaries.push(
        await syncLiveSeatsAfterLaneUpdate({
          projectSlug: slug,
          projectRoot: beforeProj.root,
          before: beforeProj.lanes,
          after: afterProj.lanes,
          seats: changedSeats,
          context,
        }),
      );
    }
    return summaries.length > 0 ? summaries.join("; ") : undefined;
  };

  const resolveSurfaceUserHome = (): string => resolveVaultUserHome(deps.home, deps.userHome);

  const buildCompanionToolsView = (): CompanionPluginView[] => {
    const userHome = resolveSurfaceUserHome();
    return COMPANION_TOOLS_CATALOG.map((entry: CompanionToolCatalogEntry): CompanionPluginView => {
      const pack = inspectFactorySkillPack(userHome);
      const installed = pack.totalSkills > 0;
      const toolSnap = localToolUpdateSnapshot?.["factory-skills-pack"];
      const updateAvailable = !installed
        ? null
        : pack.status === "partial"
          ? true
          : (toolSnap?.updateAvailable ?? false);
      return {
        ...entry,
        capabilities: [...entry.capabilities],
        status: installed ? "running" : "not_installed",
        enabled: installed,
        installKind: installed ? "git" : null,
        installedSource: installed ? pack.path : null,
        currentRevision: installed ? (pack.revision ?? `${pack.installedCoreCount}/${CORE_FACTORY_SKILLS.length} skills`) : null,
        version: installed ? `${pack.totalSkills}.0.0` : null,
        latestRevision: toolSnap?.latestRevision ?? null,
        commitsBehind: null,
        updateAvailable,
        error:
          pack.status === "partial" && pack.missingCoreSkills.length > 0
            ? `Missing core skills: ${pack.missingCoreSkills.join(", ")}`
            : null,
      };
    });
  };

  const executeCompanionToolAction = (
    toolId: "factory-skills-pack",
    action: "install" | "update" | "reload" | "enable" | "disable" | "remove",
  ): { ok: true; summary: string } | { ok: false; reason: string } => {
    const userHome = resolveSurfaceUserHome();
    // factory-skills-pack
    if (action === "reload") {
      const linked = ensureProviderSkillSymlinks(userHome);
      const pack = inspectFactorySkillPack(userHome);
      return {
        ok: true,
        summary: `Re-linked Factory Core Skill Pack (${pack.totalSkills} skill(s) in ~/.agents/skills, ${linked.linked.length} new symlink(s)).`,
      };
    }
    if (action === "disable" || action === "remove") {
      return {
        ok: false,
        reason: "factory-skills-pack is a required Factory companion tool and cannot be disabled or removed",
      };
    }
    localToolUpdateSnapshot = null;
    materializeVaultSkillsFromRuntime(deps.home, action === "update", deps.userHome);
    const res = installOrUpdateFactorySkillPack({
      userHome,
      action: action === "update" ? "update" : "install",
      runner: deps.companionToolRunner,
    });
    if (!res.ok) return { ok: false, reason: res.reason };
    return { ok: true, summary: res.summary };
  };

  const updateInstalledExpo = (): { ok: true } | { ok: false; reason: string } => {
    const userHome = resolveSurfaceUserHome();
    if (!existsSync(join(userHome, '.agents/skills/expo-overview/SKILL.md'))) return { ok: true };
    return installOrUpdateExpoSkillPack({ userHome, action: 'update', runner: deps.companionToolRunner });
  };

  /** The Factory tab's self-update door — Settings' own Core update path (Expo skill pack first), guarded against downgrades. */
  const selfUpdate = createSelfUpdate({
    home: deps.home,
    ...(deps.pluginDir === undefined ? {} : { pluginDir: deps.pluginDir }),
    ...(deps.listPlugins === undefined ? {} : { listPlugins: deps.listPlugins }),
    ...(deps.checkPluginUpdates === undefined ? {} : { checkPluginUpdates: deps.checkPluginUpdates }),
    ...(deps.managePlugin === undefined ? {} : { managePlugin: deps.managePlugin }),
    ...(deps.listRemoteTags === undefined ? {} : { listRemoteTags: deps.listRemoteTags }),
    beforeUpdate: () => updateInstalledExpo(),
  });

  /**
   * Registers the Project a folder names (the onboarding commit's first write):
   * `resolveOrBootstrapProject` initialises Git when the folder is not a
   * repository (the caller has already refused that unless the Owner asked for
   * it) and gives an unborn repository its first commit; `project.json` is
   * written; and, when the daemon exposes it, Paseo's workspace registry is
   * synchronised so the Supervisor seat lands in the folder's own workspace.
   */
  const bootstrapProjectFolder = (
    folder: string,
    refusalHint = "open the Factory panel from a different workspace folder",
  ):
    | { ok: true; slug: string; root: string; gitCommonDir: string; name: string; bootstrapped: boolean }
    | { ok: false; code: string; error: string } => {
    const resolved = resolveOrBootstrapProject(folder, { stateDir: deps.stateDir, paseoHome: deps.home });
    if (!resolved.ok) {
      return failure(resolved.code, `${resolved.reason} — ${refusalHint}`);
    }
    return resolved;
  };

  const finalizeProjectRegistration = async (
    resolved: { slug: string; root: string; gitCommonDir: string; name: string; bootstrapped: boolean },
    context?: SurfaceCallContext,
  ): Promise<{ ok: true; slug: string; root: string; name: string; bootstrapped: boolean }> => {
    ensureProjectRegistered(deps.stateDir, resolved);
    selfHealProjectSupervisorIfStale(deps.stateDir, resolved.slug, { onLog: log });
    const daemon = resolveDaemon(context);
    const existingReg = readProjectRegistration(deps.stateDir, resolved.slug);
    let workspaceId = existingReg?.workspaceId;
    let paseoProjectId = existingReg?.paseoProjectId;
    if (daemon.workspaces?.open !== undefined && (workspaceId === undefined || paseoProjectId === undefined)) {
      try {
        const opened = await daemon.workspaces.open({ cwd: resolved.root });
        if (workspaceId === undefined && typeof opened?.id === "string" && opened.id !== "") workspaceId = opened.id;
        if (paseoProjectId === undefined && typeof opened?.projectId === "string" && opened.projectId !== "") paseoProjectId = opened.projectId;
        if (workspaceId !== undefined || paseoProjectId !== undefined) {
          writeNormalizedProjectRegistration(deps.stateDir, resolved.slug, {
            root: resolved.root,
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            ...(paseoProjectId !== undefined ? { paseoProjectId } : {}),
          }, { onLog: log });
        }
      } catch (err) {
        log(`onboarding: workspaces.open(${resolved.root}) did not resolve (${messageOf(err)})`);
      }
    }
    return { ok: true, slug: resolved.slug, root: resolved.root, name: resolved.name, bootstrapped: resolved.bootstrapped };
  };

  const registerProjectFolder = async (
    folder: string,
    context?: SurfaceCallContext,
    refusalHint = "open the Factory panel from a different workspace folder",
  ): Promise<
    | { ok: true; slug: string; root: string; name: string; bootstrapped: boolean }
    | { ok: false; code: string; error: string }
  > => {
    const boot = bootstrapProjectFolder(folder, refusalHint);
    if (!boot.ok) return boot;
    return finalizeProjectRegistration(boot, context);
  };

  const runOpenDesignSync = async (input: {
    projectRoot: string;
    projectId?: string;
    bundle?: import("./core/open-design/open-design-link.ts").OpenDesignBundle;
    syncRequestId?: string;
    expectedDigest?: string;
  }) => {
    try {
      const project = projectOrRefusal(input.projectRoot); if (!project.ok) return project;
      return await withProjectIngressLock(deps.stateDir, project.slug, async () => {
        ensureProjectRegistered(deps.stateDir, { root: project.root, slug: project.slug });
        const link = syncOpenDesignLink({ ...input, root: project.root, slug: project.slug, state: deps.stateDir, userHome: resolveSurfaceUserHome() });
        return { ok: true as const, link };
      });
    } catch (error) { return failure(codeOf(error), messageOf(error)); }
  };

  type OnboardingCommitInput = {
    folder: string;
    initGit?: boolean;
    profileId?: string;
    models?: { supervisor?: string; lead?: string; worker?: string };
    openDesignProjectId?: string;
    directive?: string;
  };
  type OnboardingPlan = {
    ok: true;
    folder: string;
    needsGitInit: boolean;
    profileId?: string;
    chosen: Partial<Record<LaneName, string>>;
    openDesignProjectId?: string;
    directive?: string;
  };

  const onboardingRunsById = new Map<string, OnboardingRun>();
  const latestOnboardingRunIdByFolder = new Map<string, string>();
  const cloneOnboardingRun = (run: OnboardingRun): OnboardingRun => ({
    ...run,
    phases: run.phases.map((phase) => ({ ...phase })),
    result: run.result === null ? null : { ...run.result },
  });

  const latestRunForFolder = (folder: string): OnboardingRun | undefined => {
    const canonical = realpathSafe(resolve(folder));
    const latestId = latestOnboardingRunIdByFolder.get(canonical);
    return latestId !== undefined ? onboardingRunsById.get(latestId) : undefined;
  };

  const emitOnboardingProgress = (projectRoot: string): void => {
    deps.onStateChange?.({ handler: "onboarding.progress", projectRoot });
  };

  const failOnboardingRun = (
    run: OnboardingRun,
    phase: OnboardingPhase | undefined,
    code: string,
    error: string,
  ): void => {
    const ts = new Date().toISOString();
    if (phase !== undefined) {
      phase.status = "failed";
      phase.finishedAt = ts;
      phase.error = error;
    }
    run.status = "failed";
    run.errorCode = code;
    run.error = error;
    run.updatedAt = ts;
    emitOnboardingProgress(run.folder);
  };

  const buildOnboardingPhases = (plan: OnboardingPlan, now: string): OnboardingPhase[] => {
    const phases: OnboardingPhase[] = [
      {
        id: "checking",
        label: "Checking folder & preconditions",
        status: "done",
        startedAt: now,
        finishedAt: now,
        error: null,
      },
    ];
    let firstBackgroundAssigned = false;
    const nextPhase = (id: OnboardingPhaseId, label: string): OnboardingPhase => {
      const isFirst = !firstBackgroundAssigned;
      firstBackgroundAssigned = true;
      return {
        id,
        label,
        status: isFirst ? "running" : "pending",
        startedAt: isFirst ? now : null,
        finishedAt: null,
        error: null,
      };
    };
    if (plan.needsGitInit) {
      phases.push(nextPhase("init-git", "Initialising Git repository"));
    }
    phases.push(nextPhase("register-and-lanes", "Registering Project & saving model lanes"));
    if (plan.openDesignProjectId !== undefined) {
      phases.push(nextPhase("open-design", "Linking Open Design"));
    }
    phases.push(nextPhase("start-supervisor", "Starting Supervisor"));
    return phases;
  };

  const startSupervisorWithWatchdog = async (
    input: { projectRoot: string; directive?: string },
    context: SurfaceCallContext | undefined,
    timeoutMs: number | undefined,
  ) => {
    if (timeoutMs === undefined) {
      return startSupervisor(input, context);
    }
    const clampedMs = Math.max(1, timeoutMs);
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return await new Promise<Awaited<ReturnType<typeof startSupervisor>>>((resolvePromise) => {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const timeoutLabel = clampedMs >= 1000 ? `${Math.round(clampedMs / 1000)}s` : `${clampedMs}ms`;
        resolvePromise({
          ok: false as const,
          code: "supervisor-start-timeout",
          error: `Starting Supervisor timed out after ${timeoutLabel} while waiting on Paseo or the model provider — check Paseo and provider health, then press Retry`,
        });
      }, clampedMs);
      timer.unref?.();

      startSupervisor(input, context).then(
        (reply) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          resolvePromise(reply);
        },
        (err) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          resolvePromise(failure(codeOf(err), messageOf(err)));
        },
      );
    });
  };

  const executeOnboardingPlan = async (
    plan: OnboardingPlan,
    context: SurfaceCallContext | undefined,
    hooks?: {
      supervisorTimeoutMs?: number;
      onPhaseDoneStartNext?: (doneId: OnboardingPhaseId, nextId: OnboardingPhaseId) => void;
      onPhaseFailed?: (phaseId: OnboardingPhaseId, code: string, error: string) => void;
      onSucceeded?: (result: OnboardingRunResult) => void;
    },
  ): Promise<({ ok: true } & OnboardingRunResult) | { ok: false; code: string; error: string }> => {
    const boot = bootstrapProjectFolder(plan.folder);
    if (!boot.ok) {
      const failedPhase: OnboardingPhaseId = plan.needsGitInit ? "init-git" : "register-and-lanes";
      hooks?.onPhaseFailed?.(failedPhase, boot.code, boot.error);
      return boot;
    }
    if (plan.needsGitInit) {
      hooks?.onPhaseDoneStartNext?.("init-git", "register-and-lanes");
    }

    const registered = await finalizeProjectRegistration(boot, context);

    if (plan.profileId !== undefined) {
      try {
        const providers = await bestEffortProviders(context);
        applyLaneProfile(deps.stateDir, plan.profileId, registered.slug, { providers });
      } catch (err) {
        const msg = `${messageOf(err)} — the Project is registered; fix the Lane profile in step 3 and Start again`;
        const code = codeOf(err);
        hooks?.onPhaseFailed?.("register-and-lanes", code, msg);
        return failure(code, msg);
      }
    }

    const effective = loadLanes(deps.stateDir, registered.slug);
    if (!effective.ok) {
      const msg = `${effective.reason} — repair lanes.json, then Start again`;
      hooks?.onPhaseFailed?.("register-and-lanes", "lanes-unreadable", msg);
      return failure("lanes-unreadable", msg);
    }
    const changed: Partial<Record<LaneName, string>> = {};
    for (const lane of Object.keys(plan.chosen) as LaneName[]) {
      if (plan.chosen[lane] !== effective.lanes[lane]) changed[lane] = plan.chosen[lane];
    }
    if (Object.keys(changed).length > 0) {
      try {
        saveLanesBatch(deps.stateDir, changed, registered.slug);
      } catch (err) {
        const msg = `${messageOf(err)} — the Project is registered; fix the model in step 3 and Start again`;
        const code = codeOf(err);
        hooks?.onPhaseFailed?.("register-and-lanes", code, msg);
        return failure(code, msg);
      }
    }

    hooks?.onPhaseDoneStartNext?.(
      "register-and-lanes",
      plan.openDesignProjectId !== undefined ? "open-design" : "start-supervisor",
    );

    if (plan.openDesignProjectId !== undefined) {
      const linked = await runOpenDesignSync({ projectRoot: registered.root, projectId: plan.openDesignProjectId });
      if (!linked.ok) {
        const msg = `Open Design link failed: ${linked.error} — check the design project still exists in Open Design, then Start again (or clear the Open Design choice to start without one)`;
        hooks?.onPhaseFailed?.("open-design", "open-design-failed", msg);
        return failure("open-design-failed", msg);
      }
      hooks?.onPhaseDoneStartNext?.("open-design", "start-supervisor");
    }

    const started = await startSupervisorWithWatchdog(
      { projectRoot: registered.root, ...(plan.directive !== undefined ? { directive: plan.directive } : {}) },
      context,
      hooks?.supervisorTimeoutMs,
    );
    if (!started.ok) {
      const msg = started.code === "supervisor-start-timeout"
        ? started.error
        : `${started.error} — the Project is registered, so the panel now offers Start Supervisor; or Start again here`;
      hooks?.onPhaseFailed?.("start-supervisor", started.code, msg);
      return failure(started.code, msg);
    }

    const summary = registered.bootstrapped
      ? `Initialised Git and set up ${registered.name} (${registered.slug}); the Supervisor is running.`
      : `Set up ${registered.name} (${registered.slug}); the Supervisor is running.`;
    log(`onboarding: ${summary}`);
    const result: OnboardingRunResult = {
      agentId: started.agentId,
      projectRoot: registered.root,
      slug: registered.slug,
      bootstrapped: registered.bootstrapped,
      summary,
    };
    hooks?.onSucceeded?.(result);
    return { ok: true as const, ...result };
  };

  const inspectOnboarding = async (input: { folder: string }, context?: SurfaceCallContext) => {
    const raw = (input.folder ?? "").trim();
    if (raw === "") {
      return failure("missing-directory", "there is no folder to inspect — open the Factory panel from a workspace folder");
    }
    const abs = resolve(raw);
    let isDirectory = false;
    try {
      isDirectory = statSync(abs).isDirectory();
    } catch {
      return failure("missing-directory", `${abs} does not exist on disk — open the Factory panel from an existing workspace folder`);
    }
    if (!isDirectory) {
      return failure("missing-directory", `${abs} is not a folder — open the Factory panel from a workspace folder`);
    }
    const folder = realpathSafe(abs);
    const git = inspectGitReadiness(folder);
    let registered = false;
    let existingLead = false;
    let existingSupervisor = false;
    const project = git.gitRepo ? resolveProject(folder) : undefined;
    if (project !== undefined && project.ok) {
      registered = readProjectRegistration(deps.stateDir, project.slug) !== undefined;
      try {
        const daemon = resolveDaemon(context);
        existingLead = (await seatOf(daemon, "lead", project.slug)) !== undefined;
        existingSupervisor = (await seatOf(daemon, "supervisor", project.slug)) !== undefined;
      } catch (err) {
        return failure("daemon-unavailable", `cannot read the daemon's agents to look for a running Lead — ${messageOf(err)}; check that Paseo is running, then try again`);
      }
    }
    const prerequisites = buildCompanionToolsView().map((tool) => {
      const ready = tool.status === "running" && tool.error === null;
      return { id: tool.id, title: tool.title, ready, detail: ready ? null : (tool.error ?? "not installed") };
    });
    return {
      ok: true as const,
      folder,
      gitRepo: git.gitRepo,
      hasCommits: git.hasCommits,
      registered,
      existingLead,
      existingSupervisor,
      prerequisites,
      missingPrerequisites: prerequisites.filter((item) => !item.ready).map((item) => item.title),
    };
  };

  const prepareOnboardingPlan = async (
    input: OnboardingCommitInput,
    context?: SurfaceCallContext,
  ): Promise<OnboardingPlan | { ok: false; code: string; error: string }> => {
    const inspected = await inspectOnboarding({ folder: input.folder }, context);
    if (!inspected.ok) return inspected;
    if (inspected.existingLead) {
      return failure("lead-live", `A Lead is already running in ${inspected.folder} — onboarding never creates a second chain over a live one; ask that Project's Supervisor to retire it, or open a different folder`);
    }
    // Beyond the spec's Lead-only block (story 49): the seat model is one Supervisor per Project (ADR 0017), the same rule `supervisorStart` enforces — see ADR 0056's review notes.
    if (inspected.existingSupervisor) {
      return failure("supervisor-live", `A Supervisor is already live in ${inspected.folder} — open it from Paseo, or revoke it first, then set the Project up again`);
    }
    if (!inspected.gitRepo && input.initGit !== true) {
      return failure("not-a-git-repo", `${inspected.folder} is not a Git repository — choose "Initialise Git" in step 1 (worktrees and the Gate need one), then Start again`);
    }
    let profileId: string | undefined;
    if (input.profileId !== undefined) {
      profileId = input.profileId.trim();
      if (profileId === "") {
        return failure("profile-not-found", "Lane profile id must be non-empty — pick a saved Lane profile or Machine defaults in step 3");
      }
      let profile: LaneProfile | undefined;
      try {
        profile = getLaneProfile(deps.stateDir, profileId);
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
      if (profile === undefined) {
        return failure("profile-not-found", `no Lane profile "${profileId}" under ${deps.stateDir} — save one first`);
      }
      try {
        validatedProfileLanes(profile.lanes);
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    }
    const providers = await bestEffortProviders(context);
    const chosen: Partial<Record<LaneName, string>> = {};
    for (const lane of ["supervisor", "lead", "worker"] as const) {
      const value = input.models?.[lane]?.trim();
      if (value === undefined || value === "") continue;
      const sanitized = migrateLegacyZcodeLane(sanitizeLaneWithProviders(value, providers));
      const problem = laneError(lane, sanitized);
      if (problem !== undefined) {
        return failure("invalid-lane", `${problem} — go back to step 3 and pick a provider and model for the ${lane}`);
      }
      chosen[lane] = sanitized;
    }
    const openDesignProjectId = input.openDesignProjectId?.trim();
    const directive = input.directive?.trim();
    return {
      ok: true,
      folder: inspected.folder,
      needsGitInit: !inspected.gitRepo && input.initGit === true,
      ...(profileId !== undefined ? { profileId } : {}),
      chosen,
      ...(openDesignProjectId !== undefined && openDesignProjectId !== "" ? { openDesignProjectId } : {}),
      ...(directive !== undefined && directive !== "" ? { directive } : {}),
    };
  };

  /**
   * Shared machine-wide directory gatherer backing both `seatsDirectory` and
   * `overview` (ADR 0057 §8/§11, ADR 0068): one daemon listing, one per-Project
   * panel fold, and one Gate-queue projection.
   */
  const gatherDirectoryAndOverview = async (context?: SurfaceCallContext) => {
    const now = Date.now();
    const daemon = resolveDaemon(context);
    let rawAgents: SurfaceAgentSnapshot[] = [];
    let providers: ProviderEntry[] = cachedProviderList ?? [];
    let daemonError: string | null = null;
    try {
      const page = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
      rawAgents = page.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null);
      providers = await bestEffortProviders(daemon);
    } catch (err) {
      daemonError = `daemon unavailable: ${messageOf(err)}`;
    }
    const missingPrerequisites = buildCompanionToolsView()
      .filter((tool) => tool.status !== "running" || tool.error !== null)
      .map((tool) => tool.title);
    const registrations = listProjectRegistrations(deps.stateDir);
    const regBySlug = new Map(registrations.map((reg) => [reg.slug, reg]));
    const queueSnap = currentGateQueueSnapshot();
    const preQueueView = buildGateQueueView(queueSnap, regBySlug, undefined, now);
    const orderedQueueEntries = [...preQueueView.running, ...preQueueView.queued];
    const rawQueueById = new Map([...queueSnap.running, ...queueSnap.queued].map((item) => [item.id, item]));

    const directoryRows: Parameters<typeof directorySeatOf>[] = [];
    const projects: ProjectDirectoryEntry[] = [];
    const overviewProjects: OverviewProjectEntry[] = [];
    const activeStoreReleases: OverviewStoreReleaseEntry[] = [];
    let storeReleaseRunningCount = 0;
    let storeReleasePausedHoleCount = 0;
    const workspaceBySlug = new Map<string, string | null>();
    const productsList = listProductRegistrations(deps.stateDir);
    const overviewProducts = productsList.map((prod) => buildProductSummaryView(deps.stateDir, prod, rawAgents));
    const emittedProductSupervisors = new Set<string>();

    for (const registration of registrations) {
      selfHealProjectSupervisorIfStale(deps.stateDir, registration.slug, { onLog: log });
      const product = findProductByProject(deps.stateDir, registration.slug);
      const supervisorRaw = seatCandidatesForScope(rawAgents, "supervisor", registration.slug)[0];
      const leadRaw = seatCandidatesForScope(rawAgents, "lead", registration.slug)[0];
      let events: readonly LedgerEvent[] = [];
      let ledgerError: string | null = null;
      try {
        events = factoryForSlug(registration.slug).ledger.events;
      } catch (err) {
        ledgerError = messageOf(err);
        log(`seatsDirectory: project ${registration.slug} ledger unreadable — ${ledgerError}`);
      }
      const tasks = foldTasks(events);
      const bound = agentTaskIndex(events);
      const peers: SurfaceAgentSnapshot[] = [];
      for (const agent of rawAgents) {
        if (agent.id === supervisorRaw?.id || agent.id === leadRaw?.id) continue;
        if (agent.labels.seat === "agent" && agent.labels.project === registration.slug) {
          peers.push(agent);
          continue;
        }
        if (agent.labels.seat !== undefined) continue;
        const task = bound.get(agent.id);
        if (task === undefined || !taskInProject(task, registration.root, registration.slug)) continue;
        const view = tasks.find((entry) => entry.task === task);
        if (view !== undefined && (view.status === "accepted" || view.status === "closed")) continue;
        peers.push(agent);
      }
      const supervisorScopeSlug = product?.primaryProject ?? registration.slug;
      const supervisor = supervisorRaw === undefined ? null : agentViewOf(supervisorRaw, null, "supervisor", supervisorScopeSlug, providers);
      const lead = leadRaw === undefined ? null : agentViewOf(leadRaw, null, "lead", registration.slug, providers);
      const agents = [
        ...(supervisor === null ? [] : [supervisor]),
        ...(lead === null ? [] : [lead]),
        ...peers.map((agent) => agentViewOf(agent, bound.get(agent.id) ?? agent.labels.task ?? null, undefined, registration.slug, providers)),
      ];
      const heldSupervisorMailCount = snapshotCache.getMailboxSummary(
        product !== undefined
          ? productMailboxPath(deps.stateDir, product.slug)
          : join(projectStateDir(deps.stateDir, registration.slug), "mailbox.jsonl"),
      ).supervisorQueuedCount;
      const effective = loadLanes(deps.stateDir, registration.slug);
      const effectiveLanes = effective.ok ? normalizeLanesWithProviders(effective.lanes, providers) : undefined;
      const effectiveDispLanes = effective.ok ? normalizeDispositionLanesWithProviders(effective.dispositionLanes, providers) : undefined;
      const profiles =
        effectiveLanes !== undefined && effective.ok
          ? laneProfilesGather(registration.slug, effectiveLanes, providers, {
              dispositionLanes: effectiveDispLanes ?? {},
              dispositionFallbackToWorker: effective.dispositionFallbackToWorker,
            })
          : { profiles: [], activeProfileId: null, activeProfileModified: false, hasProjectLaneOverride: false };
      const projectQueueItems = orderedQueueEntries.filter((entry) => {
        const raw = rawQueueById.get(entry.id);
        return raw !== undefined && gateItemBelongsToProject(deps.stateDir, registration.slug, registration.root, raw);
      });
      const headQueueItem = projectQueueItems.find((entry) => entry.status === "running") ?? projectQueueItems[0];
      const gateQueueStatus = headQueueItem?.status ?? null;
      const gateQueuePosition = headQueueItem?.position ?? null;
      const storeReleaseState = readReconciledStoreReleaseForProject(
        { slug: registration.slug, root: registration.root },
        events,
        now,
      );
      const latestDirective = readLatestDirectiveForProject(registration.slug);
      const productPanelContext = product !== undefined ? buildProductPanelContext(deps.stateDir, registration.slug) : null;
      const revivableSupervisor =
        supervisor === null
          ? (product !== undefined
              ? readRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: product.slug })
              : readRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: registration.slug })) ?? null
          : null;
      const revivableLead =
        lead === null
          ? readRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: registration.slug }) ?? null
          : null;
      const revivablePeersMap: Record<string, RevivableSeatRecord> = {};
      for (const peerRec of listRevivablePeers(deps.stateDir, registration.slug)) {
        if (peerRec.task) revivablePeersMap[peerRec.task] = peerRec;
      }
      const panel = foldPanel({
        ...(effectiveLanes !== undefined ? handoffPanelFacts(registration.slug, tasks, effectiveLanes) : {}),
        ...(effectiveLanes !== undefined ? { seatLanes: seatLanesOf(registration.slug, effectiveLanes) } : {}),
        ...(effectiveDispLanes !== undefined ? { dispositionLanes: effectiveDispLanes } : {}),
        ...(effective.ok ? { dispositionFallbackToWorker: effective.dispositionFallbackToWorker } : {}),
        profile: { active: profiles.profiles.find(p => p.id === profiles.activeProfileId) ?? null, list: profiles.profiles, modified: profiles.activeProfileModified },
        project: { slug: registration.slug, root: registration.root, ...(registration.name !== undefined ? { name: registration.name } : {}) },
        ...(productPanelContext !== null ? { product: productPanelContext } : {}),
        registered: true,
        folder: null,
        git: { gitRepo: true, hasCommits: true },
        tasks,
        agents,
        supervisor,
        lead,
        missingPrerequisites,
        openDesign: existsSync(registration.root) ? probeOpenDesign(deps.stateDir, registration.slug, registration.root) : null,
        rotationState: registration.rotationState ?? null,
        handoffRequestedAt: registration.handoffRequestedAt ?? null,
        heldSupervisorMailCount,
        supervisorCandidates: [],
        setupProposal: readRecoveredSetupProposal(registration.slug),
        gateQueue: panelGateQueueEntries(queueSnap, registration.slug, registration.root, regBySlug),
        release: releaseProgress(deps.stateDir, registration.slug, registration.root, events, now, deps.vaultRunner),
        storeRelease: storeReleaseState,
        latestDirective,
        ledgerEvents: events,
        revivableSeats: { supervisor: revivableSupervisor, lead: revivableLead },
        ...(Object.keys(revivablePeersMap).length > 0 ? { revivablePeers: revivablePeersMap } : {}),
        now,
      });
      const workspaceId = registration.workspaceId ?? supervisorRaw?.workspaceId ?? leadRaw?.workspaceId ?? null;
      workspaceBySlug.set(registration.slug, workspaceId);

      const activeRun = storeReleaseState.lastRun;
      const storeReleaseStatus: "running" | "paused-hole" | null =
        activeRun !== null && activeRun.status === "paused-hole"
          ? "paused-hole"
          : activeRun !== null && activeRun.status === "running"
            ? "running"
            : null;
      if (storeReleaseStatus === "running") storeReleaseRunningCount += 1;
      if (storeReleaseStatus === "paused-hole") storeReleasePausedHoleCount += 1;
      if (storeReleaseStatus !== null && activeRun !== null) {
        activeStoreReleases.push({
          projectSlug: registration.slug,
          projectName: projectDisplayName(registration.slug, registration),
          projectRoot: registration.root,
          workspaceId,
          run: activeRun,
          activeHole: storeReleaseState.activeHole,
        });
      }

      const seatRows = [panel.seats!.supervisor, panel.seats!.lead, ...panel.seats!.peers];
      const handoffActive = panel.handoffs.some(
        (handoff) => handoff.state !== "done" && handoff.state !== "failed",
      );
      const activeWorkCount = seatRows.filter(
        (row) => !("vacant" in row && row.vacant) && (row.statusLabel === "working" || row.statusLabel === "starting"),
      ).length;
      const backgroundWorkCount = seatRows.reduce(
        (sum, row) => sum + (row.backgroundWorkCount ?? 0),
        0,
      );
      projects.push({
        slug: registration.slug,
        root: registration.root,
        workspaceId,
        needsYouCount: panel.needsYou.length,
        handoffActive,
        activeWorkCount,
        backgroundWorkCount,
        gateQueueStatus,
        gateQueuePosition,
        gateQueuePaused: queueSnap.paused,
        storeReleaseStatus,
        storeReleaseBadge:
          storeReleaseStatus !== null ? (panel.activity?.badgeLabel ?? null) : null,
      });

      const overviewPeers = panel.seats!.peers.map((peer) => ({
        agentId: peer.agentId,
        task: peer.task,
        disposition: peer.disposition,
        statusLabel: peer.statusLabel,
        tone: peer.tone,
        ...(peer.revivable === true ? { revivable: true } : {}),
      }));
      const prodMember = product?.members.find((m) => m.slug === registration.slug);
      overviewProjects.push({
        slug: registration.slug,
        name: projectDisplayName(registration.slug, registration),
        root: registration.root,
        workspaceId,
        needsYouCount: panel.needsYou.length,
        handoffActive,
        supervisor: {
          statusLabel: panel.seats!.supervisor.statusLabel,
          tone: panel.seats!.supervisor.tone,
          vacant: panel.seats!.supervisor.vacant,
          agentId: panel.seats!.supervisor.agentId,
          ...(panel.seats!.supervisor.revivable === true ? { revivable: true } : {}),
        },
        lead: {
          statusLabel: panel.seats!.lead.statusLabel,
          tone: panel.seats!.lead.tone,
          vacant: panel.seats!.lead.vacant,
          agentId: panel.seats!.lead.agentId,
          ...(panel.seats!.lead.revivable === true ? { revivable: true } : {}),
        },
        peers: overviewPeers,
        latestGate: latestGateOf(events, projectQueueItems),
        gateQueueStatus,
        gateQueuePosition,
        ...(ledgerError === null ? {} : { ledgerError }),
        ...(panel.activity !== undefined ? { activity: panel.activity } : {}),
        ...(product !== undefined ? {
          productSlug: product.slug,
          productName: product.name,
          ...(prodMember?.role !== undefined ? { productRole: prodMember.role } : {}),
          isProductPrimary: registration.slug === product.primaryProject,
        } : {}),
      });

      if (supervisorRaw !== undefined) {
        if (product !== undefined) {
          if (!emittedProductSupervisors.has(product.slug)) {
            emittedProductSupervisors.add(product.slug);
            const primaryReg = regBySlug.get(product.primaryProject) ?? registration;
            const anchoredReg = {
              ...primaryReg,
              workspaceId: product.workspaceId ?? primaryReg.workspaceId ?? supervisorRaw.workspaceId ?? undefined,
            };
            directoryRows.push([anchoredReg, supervisorRaw, panel.seats!.supervisor, profiles]);
          }
        } else {
          directoryRows.push([registration, supervisorRaw, panel.seats!.supervisor, profiles]);
        }
      }
      if (leadRaw !== undefined) directoryRows.push([registration, leadRaw, panel.seats!.lead, profiles]);
      for (const row of panel.seats!.peers) { const peer = peers.find(p => p.id === row.agentId); if (peer) directoryRows.push([registration, peer, row, profiles]); }
    }

    const gateQueueView = buildGateQueueView(queueSnap, regBySlug, workspaceBySlug, now);
    return {
      daemonError,
      seats: directoryRows.map(args => directorySeatOf(...args)),
      projects,
      gateQueueSummary: {
        paused: queueSnap.paused,
        concurrency: queueSnap.concurrency,
        runningCount: queueSnap.running.length,
        queuedCount: queueSnap.queued.length,
      },
      storeReleaseSummary: {
        runningCount: storeReleaseRunningCount,
        pausedHoleCount: storeReleasePausedHoleCount,
      },
      overview: {
        generatedAt: new Date(now).toISOString(),
        daemonError,
        gateQueue: gateQueueView,
        ...(activeStoreReleases.length > 0 ? { activeStoreReleases } : {}),
        projects: overviewProjects,
        products: overviewProducts,
      },
    };
  };

  const applyStoreReleaseModeWrite = async (
    targetProject: { slug: string; root: string },
    mode: ProjectStoreReleaseMode,
    context?: SurfaceCallContext,
    options?: { skipSupervisorHandoffPrompt?: boolean },
  ) => {
    const beforeCapability = resolveStoreReleaseCapability({
      projectRoot: targetProject.root,
      stateDir: deps.stateDir,
      projectSlug: targetProject.slug,
    });
    const beforeSupCap = resolveEffectiveSupervisorStoreReleaseCapability(
      deps.stateDir,
      targetProject.slug,
      targetProject.root,
    );
    const hadPending = readStoreReleaseRequest(deps.stateDir, targetProject.slug) !== undefined;
    setProjectStoreReleaseSettings(deps.stateDir, targetProject.slug, { mode });
    const droppedPendingRequest = hadPending && readStoreReleaseRequest(deps.stateDir, targetProject.slug) === undefined;
    const afterCapability = resolveStoreReleaseCapability({
      projectRoot: targetProject.root,
      stateDir: deps.stateDir,
      projectSlug: targetProject.slug,
    });
    const afterSupCap = resolveEffectiveSupervisorStoreReleaseCapability(
      deps.stateDir,
      targetProject.slug,
      targetProject.root,
    );
    const leadBoundaryChanged = beforeCapability.leadEnabled !== afterCapability.leadEnabled;
    const supBoundaryChanged =
      beforeSupCap.supervisorTier !== afterSupCap.supervisorTier &&
      (beforeSupCap.supervisorTier === "full" || afterSupCap.supervisorTier === "full");
    const refreshedSeats: SeatName[] = [];
    let supervisorNeedsHandoff = false;
    let supervisorHandoffAgentId: string | undefined;
    if (leadBoundaryChanged || supBoundaryChanged) {
      const daemon = resolveDaemon(context);
      const isStarted = (agent: SurfaceAgentSnapshot): boolean =>
        deps.isSeatStarted?.(agent) ??
        (typeof agent.lastUserMessageAt === "string" && agent.lastUserMessageAt.trim() !== "");
      const isSeatIdleOrClosed = (agent: SurfaceAgentSnapshot): boolean =>
        (agent.status === "idle" || agent.status === "closed") &&
        !(agent.requiresAttention === true && agent.attentionReason === "permission");
      const anchor = resolveSupervisorAnchorProject(targetProject.slug, targetProject.root);
      const seatsToCheck: SeatName[] = [
        ...(supBoundaryChanged ? (["supervisor"] as const) : []),
        ...(leadBoundaryChanged ? (["lead"] as const) : []),
      ];
      for (const seat of seatsToCheck) {
        let liveSeat: SurfaceAgentSnapshot | undefined;
        const scope = seat === "supervisor" ? anchor : targetProject;
        try {
          liveSeat = await seatOf(daemon, seat, scope.slug);
        } catch (err) {
          log(`store-release: cannot inspect ${seat} seat for ${scope.slug} (${messageOf(err)})`);
          continue;
        }
        if (liveSeat === undefined) continue;
        if (!isStarted(liveSeat) && isSeatIdleOrClosed(liveSeat)) {
          const retired = await retireSeat(seat, scope.slug, scope.root, context);
          if (retired.ok) refreshedSeats.push(seat);
          else log(`store-release: could not retire unstarted ${seat} seat for ${scope.slug} (${retired.code}: ${retired.error})`);
        } else if (seat === "supervisor") {
          if (options?.skipSupervisorHandoffPrompt !== true) {
            supervisorNeedsHandoff = true;
            supervisorHandoffAgentId = liveSeat.id;
          }
        } else if (seat === "lead" && deps.handoff !== undefined) {
          const handoffReply = await deps.handoff({
            slug: targetProject.slug,
            seat: "lead",
            action: "start",
            reason: "owner",
            quietPoint: true,
          });
          if (!handoffReply.ok && handoffReply.code !== "handoff-in-progress") {
            log(`store-release: could not schedule Lead handoff for ${targetProject.slug} (${handoffReply.code}: ${handoffReply.error})`);
          }
        }
      }
    }
    const settings = await readStoreReleaseViewForProject(targetProject);
    log(`store-release: ${targetProject.slug} mode=${settings.mode}`);
    return {
      ok: true as const,
      droppedPendingRequest,
      settings,
      refreshedSeats,
      supervisorNeedsHandoff,
      ...(supervisorHandoffAgentId !== undefined ? { supervisorHandoffAgentId } : {}),
    };
  };

  snapshotCache = createSnapshotCache({
    factory: deps.factory,
    ...(deps.registry !== undefined ? { registry: deps.registry } : {}),
    stateDir: deps.stateDir,
    home: deps.home,
    ...(deps.userHome !== undefined ? { userHome: deps.userHome } : {}),
    ...(deps.usage !== undefined ? { usage: deps.usage } : {}),
    ...(deps.vaultRunner !== undefined ? { vaultRunner: deps.vaultRunner } : {}),
    ...(deps.listPlugins !== undefined ? { listPlugins: deps.listPlugins } : {}),
    ...(deps.probeOsSandbox !== undefined ? { probeOsSandbox: deps.probeOsSandbox } : {}),
    ...(deps.stateHub !== undefined ? { stateHub: deps.stateHub } : {}),
    ...(deps.onStateChange !== undefined ? { onStateChange: deps.onStateChange } : {}),
    onLog: log,
    resolveDaemon,
    resolveProviders,
    providersLoadingNow,
    resolveSurfaceUserHome,
    buildCompanionToolsView,
    getLocalUpdateSnapshot: () => localUpdateSnapshot,
    factoryForSlug,
    agentTaskIndex,
    seatCandidatesForScope,
    seatAgentByIdentity,
    agentViewOf,
    agentInProjectWorkspace,
    taskInProject,
    laneProfilesGather,
    seatLanesOf,
    handoffPanelFacts,
    currentGateQueueSnapshot,
    panelGateQueueEntries,
    readReconciledStoreReleaseForProject,
    readRecoveredSetupProposal,
    ...(deps.docsAlignmentRunner !== undefined
      ? { isDocsAlignmentRunActive: deps.docsAlignmentRunner.isRunActive }
      : {}),
  });
  const offStateHub = deps.stateHub !== undefined ? snapshotCache.attachStateHub(deps.stateHub) : undefined;

  const runDesignStudioPrep = async (
    project: { root: string; slug: string },
    input: {
      mode: 'new' | 'adopt-incremental' | 'adopt-full' | 'feature-update';
      brief?: string;
      archetype?: BrandStyleArchetypeId;
      lockStyle?: boolean;
    },
    context?: SurfaceCallContext,
  ) => {
    if (deps.designLeadRunner) {
      const res = await deps.designLeadRunner.sendOwnerMessage({
        projectRoot: project.root,
        project: project.slug,
        mode: input.mode,
        text: input.brief?.trim() || `Prepare Design Studio baseline (${input.mode}).`,
        ...(input.archetype ? { archetype: input.archetype } : {}),
        ...(input.lockStyle !== undefined ? { lockStyle: input.lockStyle } : {}),
      });
      if (!res.ok) return { ok: false as const, code: res.code, error: res.error };
      const ensured = await deps.designLeadRunner.ensureLead({ projectRoot: project.root, project: project.slug });
      if (!ensured.ok) return { ok: false as const, code: ensured.code, error: ensured.error };
      return {
        ok: true as const,
        agentId: ensured.agentId,
        created: ensured.created,
        slug: project.slug,
        projectRoot: project.root,
        mode: input.mode,
      };
    }
    if (input.archetype) {
      await withProjectIngressLock(deps.stateDir, project.slug, async () => {
        const prev = readBrandStyle(project.root);
        const profile = defaultBrandStyleProfile(input.archetype!, {
          source: 'owner',
          locked: input.lockStyle === true,
          palette: prev && prev.archetype === input.archetype ? prev.palette : undefined,
          typography: prev && prev.archetype === input.archetype ? prev.typography : undefined,
          customNotes: prev?.customNotes,
        });
        writeBrandStyle(project.root, profile);
        commitDesignStudioFilesOnRoot(project.root, {
          commitMessage: 'chore(design): set brand style profile',
        });
      });
      snapshotCache.invalidateAll();
    }
    const directive = [
      `Factory Design Studio prep for \`${project.slug}\` (${project.root}, mode=${input.mode}).`,
      ...(input.brief?.trim() ? [`Owner brief: ${input.brief.trim()}`] : []),
      'Run `factory open-design lint --dir design` and ask the Owner to review in Factory Design Studio before coding.',
    ].join('\n');
    const anchor = resolveSupervisorAnchorProject(project.slug, project.root);
    const ensured = await serializeSeat(`${anchor.slug}:supervisor`, () =>
      ensureSeatUnlocked('supervisor', { projectRoot: anchor.root, message: directive }, context, { roleProvider: true }),
    );
    if (!ensured.ok) return ensured;
    return {
      ok: true as const,
      agentId: ensured.agentId,
      created: ensured.created,
      slug: project.slug,
      projectRoot: project.root,
      mode: input.mode,
    };
  };

  const handlers = {
    async openDesignCatalog(_input: {}) {
      try { return { ok: true as const, projects: discoverOpenDesignProjects(resolveSurfaceUserHome()) }; }
      catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async openDesignExport(input: { projectId: string }) {
      try { return { ok: true as const, bundle: exportOpenDesignProject(input.projectId, resolveSurfaceUserHome()) }; }
      catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async openDesignStatus(input: { projectRoot: string }) {
      try {
        const project = projectOrRefusal(input.projectRoot); if (!project.ok) return project;
        const link = readOpenDesignLink(project.root) ?? readProjectSettings(deps.stateDir, project.slug).openDesignLink;
        const source = link && discoverOpenDesignProjects(resolveSurfaceUserHome()).find(p => p.projectId === link.projectId);
        return { ok: true as const, link: link ?? null, updateAvailable: !!(source && link && (source.digest !== link.digest || source.sourceUpdatedAt > link.sourceUpdatedAt)), sourceAvailable: !!source, syncRequestId: (() => { const source = readProjectSettings(deps.stateDir, project.slug).openDesignSource; return source?.requestId !== source?.acknowledgedRequestId ? source?.requestId : undefined; })() };
      } catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async openDesignSync(input: { projectRoot: string; projectId?: string; bundle?: import('./core/open-design/open-design-link.ts').OpenDesignBundle; syncRequestId?: string; expectedDigest?: string }) {
      return runOpenDesignSync(input);
    },
    async openDesignPreview(input: { projectRoot: string; operation?: 'preview.url' | 'preview.bundle' }) {
      try {
        const project = projectOrRefusal(input.projectRoot); if (!project.ok) return project;
        if (input.operation === 'preview.url') {
          const started = await serveDesignStudio(project.root, {
            getApprovedCommit: () => readProjectSettings(deps.stateDir, project.slug).designStudioApprovedCommit,
            getDesignLeadStatus: () => deps.designLeadRunner?.getStatus({ projectRoot: project.root, project: project.slug }) ?? null,
            onBrandStyleSaved: async () => {
              snapshotCache.invalidateAll();
            },
            onApprove: async (info) => {
              if (info.commitSha) {
                const cur = readProjectSettings(deps.stateDir, project.slug);
                writeProjectSettings(deps.stateDir, project.slug, {
                  ...cur,
                  revision: cur.revision + 1,
                  designStudioApprovedCommit: info.commitSha,
                });
              }
              snapshotCache.invalidateAll();
              if (info.notifySupervisor !== true) return;
              const anchor = resolveSupervisorAnchorProject(project.slug, project.root);
              const wakeMsg = [
                `Factory Design Studio approval recorded for \`${project.slug}\`.`,
                `- Commit: ${info.commitSha ?? '(unchanged)'}`,
                `- Screens: ${info.screenCount}`,
                ...(info.archetype ? [`- Brand Style: ${info.archetype}`] : []),
                '- Spec pointers: `design/DESIGN.md`, `design/design-manifest.json`, `design/brand-style.json`',
                'The Design Gate is now APPROVED. You may dispatch Lead for implementation waves when ready.',
              ].join('\n');
              await serializeSeat(`${anchor.slug}:supervisor`, () =>
                ensureSeatUnlocked('supervisor', { projectRoot: anchor.root, message: wakeMsg }, undefined, { roleProvider: true }),
              ).catch(() => {});
            },
            onRequestChanges: async (info) => {
              snapshotCache.invalidateAll();
              if (deps.designLeadRunner) {
                await deps.designLeadRunner.sendOwnerMessage({
                  projectRoot: project.root,
                  project: project.slug,
                  text: info.note,
                  pins: info.pins,
                  activeScreen: info.activeScreen,
                });
                return;
              }
              const anchor = resolveSupervisorAnchorProject(project.slug, project.root);
              const pinLines = info.pins.map((p, i) =>
                `  #${i + 1} [${p.screenId} · ${p.viewport} · ${p.state} @ (${p.xPct}%, ${p.yPct}%)]: ${p.note}`,
              );
              const wakeMsg = [
                `Factory Design Studio CHANGE REQUEST for \`${project.slug}\` (Design Gate stays PAUSED until approved):`,
                ...(info.note ? [`- Note: ${info.note}`] : []),
                ...(info.activeScreen ? [`- Active screen: ${info.activeScreen}`] : []),
                ...(pinLines.length > 0 ? ['- Pin comments:', ...pinLines] : ['- No coordinate pins attached.']),
                'Dispatch Lead -> `designer` peer to revise `design/`, verify via `factory open-design lint --dir design` + read-only `reviewer`, and report ready for re-review in Factory Design Studio. Do NOT start `engineer` implementation waves yet.',
              ].join('\n');
              await serializeSeat(`${anchor.slug}:supervisor`, () =>
                ensureSeatUnlocked('supervisor', { projectRoot: anchor.root, message: wakeMsg }, undefined, { roleProvider: true }),
              ).catch(() => {});
            },
            onSendDesignLeadMessage: async (info) => {
              snapshotCache.invalidateAll();
              if (!deps.designLeadRunner) {
                return { ok: false, message: 'Design Lead runner is unavailable.' };
              }
              const res = await deps.designLeadRunner.sendOwnerMessage({
                projectRoot: project.root,
                project: project.slug,
                text: info.message,
                pins: info.pins,
                activeScreen: info.activeScreen,
              });
              return res.ok
                ? { ok: true, message: res.message, designLead: res.designLead }
                : { ok: false, message: res.error };
            },
            onCancelDesignLead: async () => {
              if (!deps.designLeadRunner) return { ok: false, message: 'Design Lead runner is unavailable.' };
              const res = await deps.designLeadRunner.cancelActiveWork({ projectRoot: project.root, project: project.slug });
              return res.ok ? { ok: true, message: res.message } : { ok: false, message: res.message };
            },
            onDiscardDraft: async () => {
              snapshotCache.invalidateAll();
            },
            onPrepDesign: async (info) => {
              const res = await runDesignStudioPrep(project, info);
              return res.ok
                ? { ok: true as const, message: deps.designLeadRunner ? 'Dispatched to Design Lead.' : 'Design wave dispatched to Supervisor.' }
                : { ok: false as const, message: res.error };
            },
          });
          return { ok: true as const, ...started };
        }
        return { ok: true as const, bundle: linkedPreviewBundle(project.root) };
      } catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async designStudioStatus(input: { projectRoot: string }) {
      try {
        const project = projectOrRefusal(input.projectRoot); if (!project.ok) return project;
        const link = readOpenDesignLink(project.root) ?? readProjectSettings(deps.stateDir, project.slug).openDesignLink ?? null;
        const brandStyle = readBrandStyle(project.root) ?? null;
        const designState = readDesignState(project.root) ?? null;
        const bundleReady = openDesignBundleReady(project.root);
        const approvedCommit = readProjectSettings(deps.stateDir, project.slug).designStudioApprovedCommit ?? designState?.approvedCommit ?? null;
        const source: 'none' | 'factory-native' | 'open-design-link' = link
          ? designState?.source === 'factory-native' ? 'factory-native' : 'open-design-link'
          : brandStyle || designState || bundleReady ? 'factory-native' : 'none';
        const status: 'not-set' | 'draft' | 'approved' = designState
          ? designState.status
          : link ? 'approved' : bundleReady ? 'draft' : 'not-set';
        return {
          ok: true as const,
          source,
          status,
          bundleReady,
          brandStyle,
          designState,
          archetypes: [...BRAND_STYLE_ARCHETYPES],
          openDesignLink: link,
          approvedCommit,
          designLead: deps.designLeadRunner?.getStatus({ projectRoot: project.root, project: project.slug }) ?? null,
        };
      } catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async designLeadOpen(input: { projectRoot: string }) {
      try {
        const project = projectOrRefusal(input.projectRoot); if (!project.ok) return project;
        if (!deps.designLeadRunner) {
          return failure('design-lead-unavailable', 'Design Lead runner is not active on this server.');
        }
        const res = await deps.designLeadRunner.ensureLead({ projectRoot: project.root, project: project.slug });
        if (!res.ok) return failure(res.code, res.error);
        return res;
      } catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async designStudioSetStyle(input: {
      projectRoot: string;
      archetype: BrandStyleArchetypeId;
      locked: boolean;
      customNotes?: string;
      palette?: Record<string, unknown>;
      typography?: Record<string, unknown>;
    }) {
      try {
        const project = projectOrRefusal(input.projectRoot); if (!project.ok) return project;
        return await withProjectIngressLock(deps.stateDir, project.slug, async () => {
          const prev = readBrandStyle(project.root);
          const profile = defaultBrandStyleProfile(input.archetype, {
            source: 'owner',
            locked: input.locked,
            palette: (input.palette as BrandStyleProfile['palette'] | undefined) ?? (prev?.archetype === input.archetype ? prev.palette : undefined),
            typography: (input.typography as BrandStyleProfile['typography'] | undefined) ?? (prev?.archetype === input.archetype ? prev.typography : undefined),
            customNotes: input.customNotes ?? prev?.customNotes,
          });
          writeBrandStyle(project.root, profile);
          const commit = commitDesignStudioFilesOnRoot(project.root, {
            commitMessage: 'chore(design): update brand style profile',
          });
          snapshotCache.invalidateAll();
          if (!commit.ok) {
            return failure(commit.reason, commit.message);
          }
          const sha = commit.committed ? commit.commitSha : commit.headSha;
          return {
            ok: true as const,
            brandStyle: profile,
            ...(sha ? { commitSha: sha } : {}),
          };
        });
      } catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async designStudioAdoptOpenDesign(input: {
      projectRoot: string;
      archetype?: BrandStyleArchetypeId;
      lockStyle?: boolean;
    }) {
      try {
        const project = projectOrRefusal(input.projectRoot); if (!project.ok) return project;
        return await withProjectIngressLock(deps.stateDir, project.slug, async () => {
          const existingLink = readOpenDesignLink(project.root) ?? readProjectSettings(deps.stateDir, project.slug).openDesignLink;
          const linkPath = join(project.root, 'design', 'open-design-link.json');
          if (existsSync(linkPath)) rmSync(linkPath, { force: true });
          const brandStyle = extractBrandStyleFromDesignDir(project.root, {
            ...(input.archetype ? { archetype: input.archetype, source: 'owner' as const } : {}),
            ...(input.lockStyle !== undefined ? { locked: input.lockStyle } : {}),
            ...(existingLink?.directionId ? { directionHint: existingLink.directionId } : {}),
          });
          writeBrandStyle(project.root, brandStyle);
          const designState = writeDesignState(project.root, {
            schemaVersion: 1,
            source: 'factory-native',
            status: 'approved',
            revision: 1,
            adoptionMode: 'open-design-adopt',
            approvedAt: new Date().toISOString(),
            summary: 'Adopted from external Open Design link into Factory Design Studio',
            changedScreens: [],
            pins: [],
          });
          const commit = commitDesignStudioFilesOnRoot(project.root, {
            commitMessage: 'chore(design): adopt Open Design bundle into Factory Design Studio',
          });
          if (!commit.ok) return failure(commit.reason, commit.message);
          const sha = commit.committed ? commit.commitSha : commit.headSha;
          const settings = readProjectSettings(deps.stateDir, project.slug);
          const { openDesignLink: _l, openDesignSource: _s, openDesignCheckpointPaths: _p, ...rest } = settings;
          writeProjectSettings(deps.stateDir, project.slug, {
            ...rest,
            revision: settings.revision + 1,
            ...(sha ? { designStudioApprovedCommit: sha } : {}),
          });
          snapshotCache.invalidateAll();
          return {
            ok: true as const,
            brandStyle,
            designState,
            ...(sha ? { commitSha: sha } : {}),
          };
        });
      } catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async designStudioPrep(
      input: {
        projectRoot: string;
        mode: 'new' | 'adopt-incremental' | 'adopt-full' | 'feature-update';
        brief?: string;
        archetype?: BrandStyleArchetypeId;
        lockStyle?: boolean;
      },
      context?: SurfaceCallContext,
    ) {
      try {
        const project = projectOrRefusal(input.projectRoot); if (!project.ok) return project;
        return await runDesignStudioPrep(project, input, context);
      } catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async openDesignUnlink(input: { projectRoot: string }) {
      try {
        const project = projectOrRefusal(input.projectRoot); if (!project.ok) return project;
        await withProjectIngressLock(deps.stateDir, project.slug, async () => unlinkOpenDesign(deps.stateDir, project.slug, project.root));
        return { ok: true as const };
      } catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async historyUpgrade(input: UpgradeInput) {
      try {
        const result = await upgradeFactory(deps.factory, input);
        snapshotCache.invalidateVaultStatus();
        return { ok: true as const, result };
      }
      catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async historyImport(input: { project?: string; sources?: import("./core/history-import.ts").HistoryImportSource[] }) {
      if (input.sources !== undefined) { if (input.project !== undefined) deps.factory.history.stageForProject(input.project, input.sources); else deps.factory.history.stage(input.sources); }
      else deps.factory.history.drain();
      snapshotCache.invalidateVaultStatus();
      return { ok: true as const, imports: deps.factory.history.allStatus() };
    },
    async historyImports() { return { ok: true as const, imports: deps.factory.history.allStatus() }; },
    cachedProviders(): readonly ProviderEntry[] {
      return cachedProviderList ?? [];
    },

    sanitizeLane(laneValue: string, context?: SurfaceCallContext): Promise<string> {
      return sanitizeLane(laneValue, context);
    },

    async snapshot(input: { projectRoot?: string }, context?: SurfaceCallContext) {
      const reply = await snapshotCache.gatherSnapshot(input, context);
      if (!reply.ok) return reply;
      const codexAccounts = buildCodexAccountsView();
      const projectSlug = reply.view.project?.slug;
      const quotaFallback = projectSlug ? buildCachedProjectQuotaFallbackView(projectSlug) : undefined;
      return {
        ok: true as const,
        view: {
          ...reply.view,
          codexAccounts,
          ...(!input.projectRoot ? { agentSwitch: agentSwitchView(deps.stateDir, deps.userHome ?? homedir()) } : {}),
          panel: {
            ...reply.view.panel,
            ...(quotaFallback !== undefined ? { quotaFallback } : {}),
          },
        },
      };
    },

    /**
     * The all-Projects seat directory (v0.6.1 W4 spike, ADR 0057 §8/§11): one
     * read the client's header-button/composer-pill starter polls.
     */
    async seatsDirectory(_input: {}, context?: SurfaceCallContext) {
      const gathered = await gatherDirectoryAndOverview(context);
      return {
        ok: true as const,
        seats: gathered.seats,
        projects: gathered.projects,
        gateQueue: gathered.gateQueueSummary,
        storeReleases: gathered.storeReleaseSummary,
        daemonError: gathered.daemonError,
      };
    },

    /**
     * Machine-wide Factory overview snapshot (ADR 0068): returns the live
     * Gate queue + compact summary rows for all registered Projects.
     */
    async overview(_input: {}, context?: SurfaceCallContext) {
      const gathered = await gatherDirectoryAndOverview(context);
      return {
        ok: true as const,
        ...gathered.overview,
      };
    },

    async integrationRetry(input:{project:string},context?:SurfaceCallContext) {
      const reg = readProjectRegistration(deps.stateDir,input.project);
      if (!reg) return failure("unknown-project","Open a registered Project.");
      const factory = factoryForSlug(reg.slug);
      try {
        const summary = await withProjectIngressLock(deps.stateDir,reg.slug,()=>
          factory.history.runOperation(()=>recoverIntegration(factory,{stateDir:deps.stateDir,slug:reg.slug,root:reg.root},
            {daemon:resolveDaemon(context),home:deps.home,queue:resolveGateQueue()}),{newWork:true}));
        return {ok:true as const,summary};
      } catch(err) { return failure(codeOf(err),messageOf(err)); }
    },

    async gateQueuePause(_input: {}, _context?: SurfaceCallContext) {
      const queue = resolveGateQueue();
      if (queue === undefined) return failure("gate-queue-unavailable", "Gate queue is not active on this server");
      const snap = queue.pause();
      const regBySlug = new Map(listProjectRegistrations(deps.stateDir).map((reg) => [reg.slug, reg]));
      return { ok: true as const, gateQueue: buildGateQueueView(snap, regBySlug) };
    },

    async gateQueueResume(_input: {}, _context?: SurfaceCallContext) {
      const queue = resolveGateQueue();
      if (queue === undefined) return failure("gate-queue-unavailable", "Gate queue is not active on this server");
      const snap = queue.resume();
      const regBySlug = new Map(listProjectRegistrations(deps.stateDir).map((reg) => [reg.slug, reg]));
      return { ok: true as const, gateQueue: buildGateQueueView(snap, regBySlug) };
    },

    async gateQueueConcurrency(input: { concurrency: number }, _context?: SurfaceCallContext) {
      const queue = resolveGateQueue();
      if (queue === undefined) return failure("gate-queue-unavailable", "Gate queue is not active on this server");
      try {
        const snap = queue.setConcurrency(input.concurrency);
        const regBySlug = new Map(listProjectRegistrations(deps.stateDir).map((reg) => [reg.slug, reg]));
        return { ok: true as const, gateQueue: buildGateQueueView(snap, regBySlug) };
      } catch (err) {
        return failure("invalid-concurrency", messageOf(err));
      }
    },

    async gateQueueCancel(
      input: { queueId?: string; id?: string; projectSlug?: string; projectRoot?: string; task?: string },
      _context?: SurfaceCallContext,
    ) {
      const queue = resolveGateQueue();
      if (queue === undefined) return failure("gate-queue-unavailable", "Gate queue is not active on this server");
      const targetId = input.queueId?.trim() || input.id?.trim() || undefined;
      const targetTask = input.task?.trim() || undefined;
      const resolvedTarget = resolveGateProjectTarget({
        stateDir: deps.stateDir,
        project: input.projectSlug,
        workspace: input.projectRoot,
      });
      const targetSlug = resolvedTarget?.slug;
      const targetRoot = resolvedTarget?.root;

      if (targetId === undefined && (targetTask === undefined || (targetSlug === undefined && targetRoot === undefined))) {
        return failure("invalid-cancel-target", "provide queueId (or id), or task with projectSlug/projectRoot");
      }

      const cancelled = await queue.cancelMatching(
        (item) => {
          if (targetId !== undefined) return item.id === targetId;
          if (item.task !== targetTask) return false;
          if (targetSlug !== undefined && targetRoot !== undefined) {
            return gateItemBelongsToProject(deps.stateDir, targetSlug, targetRoot, item);
          }
          if (targetSlug !== undefined) return item.projectSlug === targetSlug;
          return targetRoot !== undefined && gateItemBelongsToProject(deps.stateDir, "", targetRoot, item);
        },
        { note: "cancelled-by-owner", suppressSettled: false },
      );

      if (cancelled.length === 0) {
        return failure(
          "queue-item-not-found",
          targetId !== undefined
            ? `no queued or running Gate found for queue id "${targetId}"`
            : `no queued or running Gate found for ${targetSlug ?? targetRoot}/${targetTask}`,
        );
      }
      const regBySlug = new Map(listProjectRegistrations(deps.stateDir).map((reg) => [reg.slug, reg]));
      return {
        ok: true as const,
        cancelledCount: cancelled.length,
        cancelledIds: cancelled.map((item) => item.id),
        gateQueue: buildGateQueueView(queue.snapshot(), regBySlug),
      };
    },

    async accountsAgentSwitch(input: AgentSwitchCommand) {
      try {
        changeAgentSwitch(deps.stateDir, deps.userHome ?? homedir(), input);
        quotaReader.clearCache();
        return { ok: true as const };
      } catch (error) {
        return failure(codeOf(error), messageOf(error));
      }
    },
    async accountsImportCodex(input: { id: string; label?: string }) {
      try {
        const sourceCodexHome = process.env.CODEX_HOME || join(deps.userHome ?? homedir(), ".codex");
        const slot = importCurrentCodexAccount(deps.stateDir, {
          id: input.id,
          ...(input.label !== undefined ? { label: input.label } : {}),
          sourceCodexHome,
        });
        await quotaReader.readCodexSlotQuota(slot.id, { force: true }).catch(() => undefined);
        const accounts = buildCodexAccountsView();
        const account = accounts.find((a) => a.id === slot.id) ?? buildCodexAccountView(slot);
        return { ok: true as const, account, accounts };
      } catch (error) {
        return failure(codeOf(error), messageOf(error));
      }
    },

    async accountsLoginCodex(input: { id: string; label?: string }) {
      try {
        const sourceCodexHome = process.env.CODEX_HOME || join(deps.userHome ?? homedir(), ".codex");
        const slot = registerCodexAccountSlot(deps.stateDir, {
          id: input.id,
          ...(input.label !== undefined ? { label: input.label } : {}),
          sourceCodexHome,
        });
        const meta = readCodexAuthMetadata(slot.codexHome);
        if (meta.hasAuth) {
          await quotaReader.readCodexSlotQuota(slot.id, { force: true }).catch(() => undefined);
          const accounts = buildCodexAccountsView();
          const account = accounts.find((a) => a.id === slot.id) ?? buildCodexAccountView(slot);
          return {
            ok: true as const,
            status: "authenticated" as const,
            account,
            accounts,
            message: `Slot "${slot.id}" is already authenticated.`,
          };
        }
        try {
          const child = spawn("codex", ["login"], {
            env: { ...process.env, CODEX_HOME: slot.codexHome },
            stdio: "ignore",
            detached: true,
          });
          child.unref();
        } catch (err) {
          const accounts = buildCodexAccountsView();
          const account = accounts.find((a) => a.id === slot.id) ?? buildCodexAccountView(slot);
          return {
            ok: true as const,
            status: "started" as const,
            account,
            accounts,
            message: `Slot created at ${slot.codexHome}. Run: CODEX_HOME="${slot.codexHome}" codex login (${messageOf(err)})`,
          };
        }
        const accounts = buildCodexAccountsView();
        const account = accounts.find((a) => a.id === slot.id) ?? buildCodexAccountView(slot);
        return {
          ok: true as const,
          status: "started" as const,
          account,
          accounts,
          message: `Started "codex login" for slot "${slot.id}". Complete sign-in in your browser, then click Test.`,
        };
      } catch (error) {
        return failure(codeOf(error), messageOf(error));
      }
    },

    async accountsTestCodex(input: { id: string }) {
      try {
        const slot = listCodexAccounts(deps.stateDir).find((a) => a.id === input.id.trim());
        if (!slot) return failure("account-not-found", `No Codex account slot "${input.id}"`);
        await quotaReader.readCodexSlotQuota(slot.id, { force: true });
        const accounts = buildCodexAccountsView();
        const account = accounts.find((a) => a.id === slot.id) ?? buildCodexAccountView(slot);
        return { ok: true as const, account, accounts };
      } catch (error) {
        return failure(codeOf(error), messageOf(error));
      }
    },

    async accountsRemoveCodex(input: { id: string }) {
      try {
        const removed = removeCodexAccount(deps.stateDir, input.id);
        if (!removed) return failure("account-not-found", `No Codex account slot "${input.id}"`);
        return { ok: true as const, accounts: buildCodexAccountsView() };
      } catch (error) {
        return failure(codeOf(error), messageOf(error));
      }
    },

    async quotaFallbackSet(input: { projectRoot: string; config: ProjectQuotaFallbackConfig }) {
      const project = projectOrRefusal(input.projectRoot);
      if (!project.ok) return project;
      try {
        saveProjectQuotaFallback(deps.stateDir, project.slug, input.config);
        const quotaFallback = buildCachedProjectQuotaFallbackView(project.slug);
        return { ok: true as const, quotaFallback };
      } catch (error) {
        return failure(codeOf(error), messageOf(error));
      }
    },

    async quotaFallbackRefresh(input: { projectRoot?: string; includeAntigravity?: boolean }) {
      try {
        const slots = listCodexAccounts(deps.stateDir);
        await Promise.all(slots.map((s) => quotaReader.readCodexSlotQuota(s.id, { force: true }).catch(() => undefined)));
        let quotaFallback: ProjectQuotaFallbackView | undefined;
        if (input.projectRoot) {
          const project = projectOrRefusal(input.projectRoot);
          if (!project.ok) return project;
          const ev = await quotaReader.evaluateProjectAllRoles(project.slug, {
            force: true,
            includeAntigravity: input.includeAntigravity === true,
          });
          quotaFallback = ev;
        }
        return {
          ok: true as const,
          codexAccounts: buildCodexAccountsView(),
          ...(quotaFallback !== undefined ? { quotaFallback } : {}),
        };
      } catch (error) {
        return failure(codeOf(error), messageOf(error));
      }
    },

    async lanesSet(input: { lane: LaneName; value: string; projectRoot?: string }, context?: SurfaceCallContext) {
      let projectSlug: string | undefined;
      let projectRoot: string | undefined;
      if (input.projectRoot !== undefined) {
        const project = projectOrRefusal(input.projectRoot);
        if (!project.ok) return project;
        projectSlug = project.slug;
        projectRoot = project.root;
      }
      const daemon = resolveDaemon(context);
      const providers = await bestEffortProviders(context);
      const sanitizedValue = sanitizeLaneWithProviders(input.value.trim(), providers);
      const before = projectSlug !== undefined ? loadLanes(deps.stateDir, projectSlug) : undefined;
      if (projectSlug !== undefined && before !== undefined && !before.ok) return failure("lanes-unreadable", before.reason);
      const beforeByProject = projectSlug === undefined ? captureProjectLanesBeforeMachineWrite() : undefined;
      const saved = saveLanes(deps.stateDir, { [input.lane]: sanitizedValue }, projectSlug);
      if (!saved.ok) return failure("invalid-lane", saved.reason);
      let modelSync: string;
      if (projectSlug !== undefined && projectRoot !== undefined && before?.ok) {
        // The project-scoped Live-Seat Transition Law (v0.0.38, ADR 0026 §3/§4):
        // same provider family updates the live seat in place; a family change
        // retires/rotates it — never a blind model push across adapters.
        if (input.lane === "supervisor" || input.lane === "lead") {
          modelSync = await syncLiveSeatsAfterLaneUpdate({
            projectSlug,
            projectRoot,
            before: before.lanes,
            after: saved.lanes,
            seats: [input.lane],
            context,
          });
        } else {
          modelSync = "skipped — not a seat lane (applies to the next create)";
        }
      } else {
        // The unscoped machine-table save: first apply the Live-Seat Transition
        // Law across any registered Project inheriting the machine lane; if no
        // registered Project has a live seat, fall back to the legacy unscoped
        // seat lookup.
        modelSync = "skipped — not a seat lane (applies to the next create)";
        if (input.lane === "supervisor" || input.lane === "lead") {
          const seat = input.lane;
          const inheritedSync =
            beforeByProject !== undefined
              ? await syncInheritedProjectSeatsAfterMachineWrite(beforeByProject, [seat], context)
              : undefined;
          if (inheritedSync !== undefined) {
            modelSync = inheritedSync;
          } else {
            try {
              const agent = await seatOf(daemon, seat, projectSlug);
              if (agent !== undefined) {
                const sync = deps.setAgentModel ?? setAgentModelViaCli;
                const syncThinking = deps.setAgentThinking ?? setAgentThinkingViaCli;
                const laneValue = saved.lanes[seat];
                const parsed = parseLane(laneValue);
                const slash = laneValue.indexOf("/");
                const modelId = parsed?.model ?? (slash === -1 ? laneValue : laneValue.slice(slash + 1));
                const reply = await sync(agent.id, modelId, deps.home);
                const hadThinkingInInput = parseLane(input.value.trim())?.thinking !== undefined;
                const shouldClearThinking = parsed?.thinking === undefined && ((agent.thinkingOptionId ?? "") !== "" || hadThinkingInInput);
                if (reply.ok && (parsed?.thinking !== undefined || shouldClearThinking)) {
                  const thinkingReply = await syncThinking(agent.id, parsed?.thinking ?? "", deps.home);
                  modelSync = thinkingReply.ok
                    ? `applied — agent ${agent.id.slice(0, 8)} now runs ${laneValue}`
                    : `applied model (${modelId}); thinking sync failed — ${thinkingReply.reason}`;
                } else {
                  modelSync = reply.ok
                    ? `applied — agent ${agent.id.slice(0, 8)} now runs ${laneValue}`
                    : `failed — ${reply.reason} (lanes.json is the config of record; the next ensure/create runs it)`;
                }
              } else {
                modelSync = `skipped — no live ${seat} agent${projectSlug === undefined ? "" : ` for project ${projectSlug}`} on this daemon`;
              }
            } catch (err) {
              modelSync = `failed — ${messageOf(err)} (lanes.json is the config of record)`;
            }
          }
        }
      }
      log(`lanes: ${input.lane}=${saved.lanes[input.lane]}${projectSlug === undefined ? "" : ` (project ${projectSlug})`} (${modelSync})`);
      // Reconcile `<home>/config.json` (v0.6.1, ADR 0057 §11): the unscoped
      // machine save reconciles from the table it just wrote; a Project-scoped
      // save reconciles from the MACHINE scope only, so a Project override
      // never rewrites the daemon-wide `factory-*` entries — the before-create
      // rewrite applies it at launch.
      reconcileRoleProvidersFromScope(projectSlug === undefined ? saved.lanes : undefined);
      const effective = loadLanes(deps.stateDir, projectSlug);
      return { ok: true as const, lanes: effective.ok ? effective.lanes : saved.lanes, modelSync };
    },

    /**
     * The atomic batch lane save (v0.0.38, ADR 0026 §1/§5): every lane lands
     * in ONE write (the Watch & Retro card's dual-save race fix), the live
     * seats follow the same transition law a single save does, and the daemon
     * config reconciles from the saved scope's effective lanes.
     */
    async lanesSetBatch(input: { lanes: Partial<Record<LaneName, string>>; projectRoot?: string }, context?: SurfaceCallContext) {
      let projectSlug: string | undefined;
      let projectRoot: string | undefined;
      if (input.projectRoot !== undefined) {
        const project = projectOrRefusal(input.projectRoot);
        if (!project.ok) return project;
        projectSlug = project.slug;
        projectRoot = project.root;
      }
      const providers = await bestEffortProviders(context);
      const sanitized: Partial<Record<LaneName, string>> = {};
      for (const [lane, value] of Object.entries(input.lanes)) {
        if (value === undefined) continue;
        sanitized[lane as LaneName] = sanitizeLaneWithProviders(value.trim(), providers);
      }
      const before = projectSlug !== undefined ? loadLanes(deps.stateDir, projectSlug) : undefined;
      if (projectSlug !== undefined && before !== undefined && !before.ok) return failure("lanes-unreadable", before.reason);
      const beforeByProject = projectSlug === undefined ? captureProjectLanesBeforeMachineWrite() : undefined;
      let saved: { lanes: Lanes; path: string };
      try {
        saved = saveLanesBatch(deps.stateDir, sanitized, projectSlug);
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
      let modelSync = "skipped — not a seat lane (applies to the next create)";
      const seats = (["supervisor", "lead"] as const).filter((seat) => sanitized[seat] !== undefined);
      if (projectSlug !== undefined && projectRoot !== undefined && before?.ok) {
        if (seats.length > 0) {
          modelSync = await syncLiveSeatsAfterLaneUpdate({
            projectSlug,
            projectRoot,
            before: before.lanes,
            after: saved.lanes,
            seats,
            context,
          });
        }
      } else if (beforeByProject !== undefined && seats.length > 0) {
        const inheritedSync = await syncInheritedProjectSeatsAfterMachineWrite(beforeByProject, seats, context);
        if (inheritedSync !== undefined) modelSync = inheritedSync;
      }
      log(`lanes: batch ${Object.keys(sanitized).join("+")}${projectSlug === undefined ? "" : ` (project ${projectSlug})`} → ${saved.path} (${modelSync})`);
      // v0.6.1 (ADR 0057 §11): only the unscoped machine batch reconciles the
      // daemon globals from the table it wrote; a Project batch stays
      // machine-anchored (the before-create rewrite applies the override).
      reconcileRoleProvidersFromScope(projectSlug === undefined ? saved.lanes : undefined);
      const effective = loadLanes(deps.stateDir, projectSlug);
      return { ok: true as const, lanes: effective.ok ? effective.lanes : saved.lanes, modelSync };
    },

    /**
     * Per-disposition worker lane override & 429 fallback toggle (Item #5A).
     * Never disrupts live seats — applies to subsequent Peer spawns/handoffs.
     */
    async lanesSetDisposition(
      input: { disposition?: DispositionLaneKey; value?: string | null; fallbackToWorker?: boolean; projectRoot?: string },
      context?: SurfaceCallContext,
    ) {
      let projectSlug: string | undefined;
      if (input.projectRoot !== undefined) {
        const project = projectOrRefusal(input.projectRoot);
        if (!project.ok) return project;
        projectSlug = project.slug;
      }
      const providers = await bestEffortProviders(context);
      let laneUpdate: Partial<Record<DispositionLaneKey, string | null>> | undefined;
      if (input.disposition !== undefined) {
        if (input.value === undefined) {
          return failure("invalid-lane", "value is required when disposition is specified (provider/model or null to inherit)");
        }
        laneUpdate = {
          [input.disposition]:
            input.value === null ? null : sanitizeLaneWithProviders(input.value.trim(), providers),
        };
      }
      const saved = saveDispositionLanes(
        deps.stateDir,
        {
          ...(laneUpdate !== undefined ? { lanes: laneUpdate } : {}),
          ...(input.fallbackToWorker !== undefined ? { fallbackToWorker: input.fallbackToWorker } : {}),
        },
        projectSlug,
      );
      if (!saved.ok) return failure("invalid-lane", saved.reason);
      log(
        `lanes: disposition update${projectSlug === undefined ? "" : ` (project ${projectSlug})`} → ` +
          `${input.disposition ? `${input.disposition}=${saved.dispositionLanes[input.disposition] ?? "inherit"}` : ""}` +
          `${input.fallbackToWorker !== undefined ? ` fallbackToWorker=${saved.dispositionFallbackToWorker}` : ""}`,
      );
      return {
        ok: true as const,
        lanes: normalizeLanesWithProviders(saved.lanes, providers),
        dispositionLanes: normalizeDispositionLanesWithProviders(saved.dispositionLanes, providers),
        dispositionFallbackToWorker: saved.dispositionFallbackToWorker,
      };
    },

    /**
     * The per-Project override reset (v0.0.38, ADR 0026 §2): removes the
     * Project's `lanes.json` so it inherits the machine table again, clearing
     * its recorded active profile — live seats follow the transition law
     * against the machine lanes they now run under.
     */
    async lanesReset(input: { projectRoot: string }, context?: SurfaceCallContext) {
      const project = projectOrRefusal(input.projectRoot);
      if (!project.ok) return project;
      const before = loadLanes(deps.stateDir, project.slug);
      if (!before.ok) return failure("lanes-unreadable", before.reason);
      let reset: { lanes: Lanes; removed: boolean };
      try {
        reset = resetProjectLanes(deps.stateDir, project.slug);
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
      const modelSync = await syncLiveSeatsAfterLaneUpdate({
        projectSlug: project.slug,
        projectRoot: project.root,
        before: before.lanes,
        after: reset.lanes,
        context,
      });
      log(`lanes: reset project ${project.slug} to the machine table (removed=${reset.removed}) (${modelSync})`);
      // v0.6.1 (ADR 0057 §11): the reset is Project-scoped, so the daemon
      // globals reconcile from the machine scope — never the reset Project's
      // inherited table (which equals the machine table anyway).
      reconcileRoleProvidersFromScope();
      const effective = loadLanes(deps.stateDir, project.slug);
      return { ok: true as const, lanes: effective.ok ? effective.lanes : reset.lanes, removed: reset.removed, modelSync };
    },

    /**
     * `Lane profile` save (v0.0.38, ADR 0026 §2/§5): creates or updates one
     * Owner-authored 6-lane preset — the current scope's effective table when
     * `lanes` is omitted (the `+ Save as Profile…` act), validated whole
     * before anything is written.
     */
    async profilesSave(input: { id?: string; name: string; description?: string; lanes?: Lanes; projectRoot?: string }, context?: SurfaceCallContext) {
      let projectSlug: string | undefined;
      if (input.projectRoot !== undefined) {
        const project = projectOrRefusal(input.projectRoot);
        if (!project.ok) return project;
        projectSlug = project.slug;
      }
      let lanes = input.lanes;
      const current = loadLanes(deps.stateDir, projectSlug);
      if (!current.ok) return failure("lanes-unreadable", current.reason);
      if (lanes === undefined || projectSlug !== undefined) {
        lanes = current.lanes;
      }
      const providers = await bestEffortProviders(context);
      const normalizedLanes = normalizeLanesWithProviders(lanes, providers);
      const normalizedDisp = normalizeDispositionLanesWithProviders(current.dispositionLanes, providers);
      try {
        const profile = saveLaneProfile(deps.stateDir, {
          ...(input.id === undefined ? {} : { id: input.id }),
          name: input.name,
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(projectSlug === undefined ? {} : { projectSlug }),
          lanes: normalizedLanes,
          ...(Object.keys(normalizedDisp).length > 0 ? { dispositionLanes: normalizedDisp } : {}),
          ...(current.dispositionFallbackToWorker === false ? { dispositionFallbackToWorker: false } : {}),
        });
        const summary = `Saved Lane profile "${profile.name}" (${profile.id}).`;
        log(`profiles: ${summary}`);
        return { ok: true as const, profile: laneProfileViewOf(profile, providers), summary };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    /**
     * `Lane profile` apply (v0.0.38, ADR 0026 §2/§5): Copy-on-Apply — all six
     * lanes land in ONE atomic write into the Project's override file (or the
     * machine table when no `projectRoot` is given), `activeProfileByScope`
     * records the act, and live seats follow the transition law.
     */
    async profilesApply(input: { profileId: string; projectRoot?: string }, context?: SurfaceCallContext) {
      let projectSlug: string | undefined;
      let projectRoot: string | undefined;
      if (input.projectRoot !== undefined) {
        const project = projectOrRefusal(input.projectRoot);
        if (!project.ok) return project;
        projectSlug = project.slug;
        projectRoot = project.root;
      }
      const before = projectSlug !== undefined ? loadLanes(deps.stateDir, projectSlug) : loadLanes(deps.stateDir);
      if (!before.ok) return failure("lanes-unreadable", before.reason);
      const beforeByProject = projectSlug === undefined ? captureProjectLanesBeforeMachineWrite() : undefined;
      const providers = await bestEffortProviders(context);
      let applied: { profile: LaneProfile; lanes: Lanes; path: string };
      try {
        applied = applyLaneProfile(deps.stateDir, input.profileId, projectSlug, { providers });
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
      let modelSync = "skipped — applied to the machine table (no Project seats to sync)";
      if (projectSlug !== undefined && projectRoot !== undefined) {
        modelSync = await syncLiveSeatsAfterLaneUpdate({
          projectSlug,
          projectRoot,
          before: before.lanes,
          after: applied.lanes,
          context,
        });
      } else if (beforeByProject !== undefined) {
        const inheritedSync = await syncInheritedProjectSeatsAfterMachineWrite(
          beforeByProject,
          ["supervisor", "lead"],
          context,
        );
        if (inheritedSync !== undefined) modelSync = inheritedSync;
      }
      log(`profiles: applied "${applied.profile.name}" (${applied.profile.id})${projectSlug === undefined ? " to the machine table" : ` to project ${projectSlug}`} → ${applied.path} (${modelSync})`);
      // v0.6.1 (ADR 0057 §11): a profile applied to the MACHINE table
      // reconciles the globals from it; a profile applied to a Project stays
      // machine-anchored (the Project's override applies at agent create).
      reconcileRoleProvidersFromScope(projectSlug === undefined ? applied.lanes : undefined);
      const effective = loadLanes(deps.stateDir, projectSlug);
      return { ok: true as const, lanes: effective.ok ? effective.lanes : applied.lanes, modelSync };
    },

    /**
     * `Lane profile` delete (v0.0.38, ADR 0026 §2/§5): tombstones the id and
     * clears every `activeProfileByScope` entry naming it — Copy-on-Apply
     * means no Project's `lanes.json` changes.
     */
    async profilesDelete(input: { profileId: string }, _context?: SurfaceCallContext) {
      let deleted: boolean;
      try {
        deleted = deleteLaneProfile(deps.stateDir, input.profileId);
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
      const summary = deleted
        ? `Deleted Lane profile ${input.profileId}.`
        : `No Lane profile ${input.profileId} exists — nothing deleted.`;
      log(`profiles: ${summary}`);
      return { ok: true as const, deleted, summary };
    },

    async supervisorEnsure(input: { projectRoot: string; message?: string }, context?: SurfaceCallContext) {
      return ensureSeat("supervisor", input, context);
    },

    /**
     * "Use this chat as Supervisor" (v0.6.1, ADR 0057 §5): adopt a live
     * candidate chat as the Project's Supervisor. Refuses an agent outside the
     * Project's workspace, one that is not a candidate, and one already bound
     * as the Lead or a Peer. On success the previous Supervisor is released
     * (archived, or marked released per the W1 parented-Lead rule) BEFORE the
     * new binding, the agent is labelled, the binding is written through the
     * state writer, and the first turn carries the Seat kickoff packet plus
     * every held report.
     */
    async supervisorAdopt(input: { projectRoot: string; agentId: string }, context?: SurfaceCallContext) {
      const project = projectOrRefusal(input.projectRoot);
      if (!project.ok) return project;
      const agentId = typeof input.agentId === "string" ? input.agentId.trim() : "";
      if (agentId === "") {
        return failure("invalid-agent", "adopt needs the agent id of the chat to adopt — pass the candidate chat's agentId");
      }
      const anchor = resolveSupervisorAnchorProject(project.slug, project.root);
      return serializeSeat(`${anchor.slug}:supervisor`, async () => {
        const daemon = resolveDaemon(context);
        const handoff = readHandoffProgress(deps.stateDir, anchor.slug, "supervisor");
        if (handoff && handoff.state !== "done") return failure("handoff-in-progress", "The Supervisor is handing off; wait for its successor");
        const registration = readProjectRegistration(deps.stateDir, anchor.slug);
        const agent = await liveAgentById(daemon, agentId);
        if (agent === undefined) {
          return failure("agent-not-live", `agent ${agentId} is not a live chat — open it in Paseo first, then adopt it as the Supervisor`);
        }
        if (!agentInProjectWorkspace(agent, anchor) && !agentInProjectWorkspace(agent, project)) {
          return failure("agent-outside-project", `agent ${agentId} does not sit in ${anchor.root}'s workspace — open the chat inside the Project before adopting it as the Supervisor`);
        }
        if (agent.id === registration?.lead || agent.labels.seat === "lead" || inferRoleFromProviderId(agent.provider) === "lead") {
          return failure("agent-bound-elsewhere", `agent ${agentId} is this Project's Lead — the Lead never becomes its own Supervisor`);
        }
        if ((typeof agent.labels.task === "string" && agent.labels.task !== "") || inferRoleFromProviderId(agent.provider) === "agent") {
          return failure("agent-bound-elsewhere", `agent ${agentId} is a task Peer — a Peer never becomes the Supervisor`);
        }
        if (!isSupervisorCandidate(agent, { stateDir: deps.stateDir, slug: anchor.slug, providers: await bestEffortProviders(daemon) })) {
          const loaded = loadLanes(deps.stateDir, anchor.slug);
          return failure(
            "agent-not-candidate",
            `agent ${agentId} is not a Supervisor candidate — start it on the factory-supervisor provider, or open it on the Supervisor lane (${loaded.ok ? loaded.lanes.supervisor : "the configured lane"}) inside this Project`,
          );
        }
        // The release precedes the binding so the retire sweep can only name
        // the old seat (the candidate is still unbound at that point).
        if ((anchor.product?.supervisor ?? registration?.supervisor) !== agentId) {
          const retired = await retireSeatUnlocked("supervisor", anchor.slug, anchor.root, context);
          if (!retired.ok && retired.code !== "no-supervisor") return retired;
        }
        await bindSupervisorCandidate(daemon, anchor, agent);
        return {
          ok: true as const,
          agentId: agent.id,
          slug: anchor.slug,
          summary: `adopted ${agent.id} as ${anchor.slug}'s Supervisor — kickoff sent, held reports delivered, the previous seat released`,
        };
      });
    },

    /**
     * The session-open auto-bind door (v0.6.1, ADR 0057 §5) — see
     * `supervisorSessionOpenedUnlocked`. Serialized on the Project's supervisor
     * seat lane like every seat act; void by design.
     */
    async supervisorSessionOpened(input: { agentId: string; cwd: string; workspaceId?: string | null }, context?: SurfaceCallContext): Promise<void> {
      const cwd = typeof input?.cwd === "string" ? input.cwd.trim() : "";
      if (cwd === "") return;
      const resolved = resolveProject(cwd);
      if (!resolved.ok) return;
      const anchor = resolveSupervisorAnchorProject(resolved.slug, resolved.root);
      await serializeSeat(`${anchor.slug}:supervisor`, () => supervisorSessionOpenedUnlocked(input, context));
    },

    /**
     * The released-Supervisor settle door (v0.6.1, ADR 0057 §4): the
     * Lead-mailbox runtime's lost-Lead recovery fires it when a parented Lead
     * is archived from OUTSIDE the plugin — every released Supervisor waiting
     * on that Lead archives (the cascade risk died with the Lead) and its
     * record clears. The plugin's own Lead archives settle the same way
     * through `archiveSeatAgent`. Void by design: a failed archive logs and
     * the record stands for the next attempt.
     */
    async settleReleasedSupervisor(input: { slug: string; leadAgentId: string }, context?: SurfaceCallContext): Promise<void> {
      await archiveReleasedSupervisorWaitingOnLead(resolveDaemon(context), input.slug, input.leadAgentId);
    },

    async supervisorStart(input: { projectRoot: string; directive?: string }, context?: SurfaceCallContext) {
      return startSupervisor(input, context);
    },

    async leadEnsure(input: { projectRoot: string; message?: string; accountSlot?: string; laneOverride?: string }, context?: SurfaceCallContext) {
      return ensureSeat("lead", input, context);
    },

    async seatReopen(
      input: { projectRoot?: string; project?: string; product?: string; seat: "supervisor" | "lead" },
      context?: SurfaceCallContext,
    ) {
      if (deps.reopenSeat !== undefined) {
        return deps.reopenSeat(input);
      }
      return reopenSeatFallback(input, context);
    },

    async supervisorRevoke(input: { projectRoot?: string }, context?: SurfaceCallContext) {
      if (input.projectRoot === undefined) {
        // The legacy global act (pre-0.0.14): with per-Project seats it must
        // not retire an arbitrary Project's supervisor — the first live seat
        // the daemon returns is a choice the caller never made. One live
        // supervisor stays the legacy act; two or more refuse by name.
        const daemon = resolveDaemon(context);
        let live: SurfaceAgentSnapshot[] = [];
        try {
          live = await liveSeatCandidates(daemon, deps.stateDir, "supervisor");
        } catch (err) {
          return failure("daemon-unavailable", `cannot read the daemon's agents: ${messageOf(err)}`);
        }
        if (live.length > 1) {
          const projects = [...new Set(live.map((agent) => agent.labels.project ?? "(unlabeled)"))].join(", ");
          return failure(
            "ambiguous-supervisor",
            `more than one live supervisor exists (${projects}) — an unscoped revoke must not pick between Projects' seats; pass projectRoot to name the one to retire`,
          );
        }
        return retireSeat("supervisor", undefined, undefined, context);
      }
      const project = projectOrRefusal(input.projectRoot);
      if (!project.ok) return project;
      return retireSeat("supervisor", project.slug, project.root, context);
    },

    async handoff(input: { projectRoot: string; seat: string; lane?: string }, action: HandoffAction, _context?: SurfaceCallContext): Promise<HandoffReply> {
      const project = projectOrRefusal(input.projectRoot);
      if (!project.ok) return project;
      if (!deps.handoff) return failure("handoff-unavailable", "Handoff runtime is unavailable");
      const reply = await deps.handoff({ slug: project.slug, seat: input.seat, action, ...(input.lane ? { lane: input.lane } : {}) });
      if (reply.ok && (action === "start" || action === "replaceNow")) {
        const seatName = input.seat.trim();
        if (seatName === "lead") {
          clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: project.slug });
          clearLeadAutoReviveGuard(deps.stateDir, project.slug);
        } else if (seatName === "supervisor" || seatName === "product-supervisor") {
          const product = findProductByProject(deps.stateDir, project.slug);
          if (product !== undefined) {
            clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: product.slug });
          } else {
            clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: project.slug });
          }
        } else if (seatName.startsWith("peer:")) {
          const task = seatName.slice("peer:".length).trim();
          if (task !== "" && safeId(task) && !task.includes("..")) {
            clearRevivablePeer(deps.stateDir, project.slug, task);
          }
        }
      }
      return reply;
    },

    async leadRotate(input: { projectRoot: string }, context?: SurfaceCallContext) {
      const project = projectOrRefusal(input.projectRoot);
      if (!project.ok) return project;
      const res = await retireSeat("lead", project.slug, project.root, context);
      const regAfter = readProjectRegistration(deps.stateDir, project.slug);
      if (regAfter !== undefined && regAfter.deliveredTopologyRevision !== undefined) {
        writeNormalizedProjectRegistration(
          deps.stateDir,
          project.slug,
          { root: regAfter.root, deliveredTopologyRevision: null },
          { onLog: log },
        );
      }
      return res;
    },

    /**
     * The session-open sweep door (v0.0.31, ADR 0017 §5): the shell's
     * `agent.session_open` hook calls this when a Supervisor session opens or
     * binds for a Project — the same orphaned `local_checkout` sweep
     * `ensureSeat("supervisor")` and `projectReset` run. Void by design: the
     * sweep is best-effort and never its caller's failure.
     */
    async sweepProjectWorkspaces(
      input: { projectRoot: string; keepWorkspaceIds?: readonly string[] },
      context?: SurfaceCallContext,
    ): Promise<void> {
      const project = projectOrRefusal(input.projectRoot);
      if (!project.ok) return;
      const daemon = resolveDaemon(context);
      await sweepSettledTaskArtifacts({
        stateDir: deps.stateDir,
        slug: project.slug,
        root: project.root,
        factory: factoryForSlug(project.slug),
        daemon,
        home: deps.home,
        ...(deps.cleanupDaemonWorkspaces !== undefined ? { cleanup: deps.cleanupDaemonWorkspaces } : {}),
        log,
      });
      await sweepOrphanedLocalCheckoutWorkspaces(daemon, project, input.keepWorkspaceIds);
    },

    /**
     * Read-only host folder browser for the global Onboarding screen (ADR 0063).
     * Defaults to `$HOME` (`resolveSurfaceUserHome()`), lists sorted visible
     * subdirectories with `.git` hints, and never mutates the filesystem.
     */
    async onboardingBrowse(input: { path?: string } = {}) {
      const home = realpathSafe(resolveSurfaceUserHome());
      const raw = (input.path ?? "").trim();
      const target = raw === "" ? home : resolve(home, expandHome(raw, home));
      let isDirectory = false;
      try {
        isDirectory = statSync(target).isDirectory();
      } catch (err) {
        const errno = (err as NodeJS.ErrnoException | null)?.code;
        if (errno === "EACCES" || errno === "EPERM") {
          return failure("unreadable-directory", `${target} cannot be read: ${messageOf(err)}`);
        }
        if (errno === "ENOTDIR") {
          return failure("not-a-directory", `${target} is not a folder`);
        }
        return failure("missing-directory", `${target} does not exist on disk`);
      }
      if (!isDirectory) {
        return failure("not-a-directory", `${target} is not a folder`);
      }
      const folder = realpathSafe(target);
      let dirents;
      try {
        dirents = readdirSync(folder, { withFileTypes: true });
      } catch (err) {
        return failure("unreadable-directory", `${folder} cannot be read: ${messageOf(err)}`);
      }
      const entries: { name: string; path: string; gitRepo: boolean }[] = [];
      for (const dirent of dirents) {
        if (dirent.name.startsWith(".")) continue;
        const entryPath = join(folder, dirent.name);
        let isDir = dirent.isDirectory();
        if (!isDir && dirent.isSymbolicLink()) {
          try {
            isDir = statSync(entryPath).isDirectory();
          } catch {
            isDir = false;
          }
        }
        if (!isDir) continue;
        entries.push({
          name: dirent.name,
          path: entryPath,
          gitRepo: existsSync(join(entryPath, ".git")),
        });
      }
      entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.name.localeCompare(b.name));
      const parentDir = dirname(folder);
      return {
        ok: true as const,
        path: folder,
        parent: parentDir === folder ? null : parentDir,
        home,
        entries,
      };
    },

    /**
     * The onboarding wizard's read-only look at the workspace's folder (v0.6.0
     * W7, ADR 0056): Git repository yes/no, whether it holds a commit, whether a
     * Project is already registered for it, a Lead or Supervisor already live
     * there, and the prerequisite status the Install-all step reads. It uses the
     * folder the panel is bound to — no Finder dialog, no pasted path — and it
     * never writes: no `git init`, no registration, no state directory.
     */
    async onboardingInspect(input: { folder: string }, context?: SurfaceCallContext) {
      return inspectOnboarding(input, context);
    },

    /**
     * The onboarding Start (v0.6.0 W7, ADR 0056 + the ADR 0017 amendment). Every
     * refusal that can be decided up front is decided BEFORE anything is written
     * — a live Lead or Supervisor, a non-Git folder without `initGit`, an
     * unusable lane — so a refused commit changes nothing. Then, in an order a
     * retry survives: register the Project (initialising Git only when asked, the
     * same bootstrap law `resolveOrBootstrapProject` always applied), persist the
     * model choices that differ from the machine defaults, link the Open Design
     * project, and last start the Supervisor through the shared seat-start path
     * with the directive as its first message. It never creates a Lead.
     */
    async onboardingCommit(
      input: OnboardingCommitInput,
      context?: SurfaceCallContext,
    ) {
      const plan = await prepareOnboardingPlan(input, context);
      if (!plan.ok) return plan;
      return executeOnboardingPlan(plan, context);
    },

    async onboardingStart(
      input: OnboardingCommitInput,
      context?: SurfaceCallContext,
    ): Promise<{ ok: true; run: OnboardingRun } | { ok: false; code: string; error: string }> {
      const rawFolder = (input.folder ?? "").trim();
      if (rawFolder !== "") {
        const activeRun = latestRunForFolder(rawFolder);
        if (activeRun !== undefined && activeRun.status === "running") {
          return { ok: true as const, run: cloneOnboardingRun(activeRun) };
        }
      }

      const plan = await prepareOnboardingPlan(input, context);
      if (!plan.ok) return plan;

      const racedRun = latestRunForFolder(plan.folder);
      if (racedRun !== undefined && racedRun.status === "running") {
        return { ok: true as const, run: cloneOnboardingRun(racedRun) };
      }

      const now = new Date().toISOString();
      const run: OnboardingRun = {
        runId: randomUUID(),
        folder: plan.folder,
        status: "running",
        phases: buildOnboardingPhases(plan, now),
        startedAt: now,
        updatedAt: now,
        result: null,
        error: null,
        errorCode: null,
      };
      onboardingRunsById.set(run.runId, run);
      latestOnboardingRunIdByFolder.set(plan.folder, run.runId);
      emitOnboardingProgress(plan.folder);

      const snapshotBeforeStart = cloneOnboardingRun(run);
      const markPhase = (id: OnboardingPhaseId, patch: Partial<OnboardingPhase>): void => {
        const phase = run.phases.find((item) => item.id === id);
        if (phase !== undefined) Object.assign(phase, patch);
      };

      void (async () => {
        // Yield a microtask so onboardingStart returns the initial snapshot cleanly before background writes begin.
        await Promise.resolve();
        try {
          await executeOnboardingPlan(plan, context, {
            supervisorTimeoutMs: deps.onboardingSupervisorTimeoutMs ?? 120_000,
            onPhaseDoneStartNext: (doneId, nextId) => {
              const ts = new Date().toISOString();
              markPhase(doneId, { status: "done", finishedAt: ts, error: null });
              markPhase(nextId, { status: "running", startedAt: ts, finishedAt: null, error: null });
              run.updatedAt = ts;
              emitOnboardingProgress(plan.folder);
            },
            onPhaseFailed: (phaseId, code, error) => {
              failOnboardingRun(
                run,
                run.phases.find((item) => item.id === phaseId),
                code,
                error,
              );
            },
            onSucceeded: (result) => {
              const ts = new Date().toISOString();
              markPhase("start-supervisor", { status: "done", finishedAt: ts, error: null });
              run.status = "succeeded";
              run.result = result;
              run.error = null;
              run.errorCode = null;
              run.updatedAt = ts;
              emitOnboardingProgress(plan.folder);
            },
          });
        } catch (err) {
          if (run.status === "running") {
            failOnboardingRun(
              run,
              run.phases.find((item) => item.status === "running"),
              codeOf(err),
              messageOf(err),
            );
          }
        }
      })();

      return { ok: true as const, run: snapshotBeforeStart };
    },

    async onboardingStatus(input: { runId?: string; folder?: string } = {}): Promise<{ ok: true; run: OnboardingRun | null } | { ok: false; code: string; error: string }> {
      const runId = typeof input?.runId === "string" ? input.runId.trim() : "";
      const folder = typeof input?.folder === "string" ? input.folder.trim() : "";
      if (runId !== "") {
        const found = onboardingRunsById.get(runId);
        return { ok: true as const, run: found === undefined ? null : cloneOnboardingRun(found) };
      }
      if (folder !== "") {
        const found = latestRunForFolder(folder);
        return { ok: true as const, run: found === undefined ? null : cloneOnboardingRun(found) };
      }
      return failure("missing-target", "pass runId or folder to check onboarding status");
    },

    /**
     * Owner-only Project registration for the CLI (`factory project register`,
     * delivered over the Spool — the plugin stays the single writer, ADR 0004).
     * An already-registered folder is reported and nothing is written. Otherwise
     * the registration goes through `registerProjectFolder` — the very writer the
     * onboarding Start uses — so a greenfield non-Git folder is bootstrapped
     * (`git init` + an empty initial commit; `$HOME`, `/` and the factory's own
     * state are refused) before its slug resolves and the Project is registered.
     */
    async projectRegister(input: { workspace: string }, context?: SurfaceCallContext & { seat?: string }) {
      const callerSeat = typeof context?.seat === "string" ? context.seat.trim() : "";
      if (isProjectSeat(callerSeat)) {
        return failure("seat-cannot-register", seatCannotRegisterMessage(callerSeat));
      }
      const workspace = (input?.workspace ?? "").trim();
      if (workspace === "") return failure("missing-directory", "project register needs a workspace folder — pass --workspace <dir>");
      const existing = resolveProject(workspace);
      const registration = existing.ok ? readProjectRegistration(deps.stateDir, existing.slug) : undefined;
      if (existing.ok && registration !== undefined) {
        const name = registration.name ?? (basename(registration.root) || existing.slug);
        return {
          ok: true as const,
          slug: existing.slug,
          root: registration.root,
          name,
          bootstrapped: false,
          alreadyRegistered: true,
          summary: `Project ${existing.slug} (${registration.root}) is already registered — nothing changed`,
        };
      }
      const registered = await registerProjectFolder(workspace, context, "run `factory project register --workspace <dir>` from a project folder of its own");
      if (!registered.ok) return registered;
      const summary = registered.bootstrapped
        ? `initialised Git and registered Project ${registered.slug} (${registered.root})`
        : `registered Project ${registered.slug} (${registered.root})`;
      log(`project register: ${summary}`);
      return {
        ok: true as const,
        slug: registered.slug,
        root: registered.root,
        name: registered.name,
        bootstrapped: registered.bootstrapped,
        alreadyRegistered: false,
        summary,
      };
    },

    /**
     * Owner-only full Project delete (v0.0.35, ADR 0024): refuses seats with
     * `seat-cannot-delete`, cancels and archives all bound daemon agents and
     * workspaces, deletes temporary task worktrees and `factory/*` branches
     * (when the root still exists on disk), purges all Ledger events, reports,
     * gate logs, retro files, and correlation records for the Project, removes
     * the entire `<stateDir>/projects/<slug>/` directory (including `project.json`
     * and `lanes.json`), sweeps Paseo's daemon workspaces/projects and
     * `<home>/projects/projects.json`, and returns a refreshed `FactoryView`.
     */
    async projectDelete(
      input: { projectRoot?: string; projectSlug?: string; project?: string; seat?: string } = {},
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat =
        typeof input?.seat === "string" && input.seat.trim() !== ""
          ? input.seat.trim()
          : typeof context?.seat === "string" && context.seat.trim() !== ""
            ? context.seat.trim()
            : "";
      if (isProjectSeat(callerSeat)) {
        return failure(
          "seat-cannot-delete",
          `${callerSeat} seat cannot run factory project delete — Project deletion is an Owner-only act`,
        );
      }

      const target = resolveDeleteTarget(input);
      if (!target.ok) return target;
      const project = target.project;

      await deps.docsAlignmentRunner?.cancelForProject(project.slug);
      await deps.designLeadRunner?.archiveProjectAgents(project.slug);

      if (deps.productService !== undefined) {
        await handleProjectDeleteProductCoordination(
          { stateDir: deps.stateDir, productService: deps.productService },
          project.slug,
        );
      }

      const daemon = resolveDaemon(context);
      const { projectDir, worktreesDir, projectTaskSet, archivedSeats, archivedAgents } =
        await cleanupProjectArtifacts(daemon, project, {
          includeSeats: true,
          archiveMainWorkspace: true,
        });

      // 5. Sweep Paseo's daemon workspaces and project records (including the main project record) and prune <home>/projects/projects.json.
      try {
        prunePaseoProjectRegistry(deps.home, { projectRoot: project.root, worktreesDir });
      } catch {
        // best-effort registry prune
      }
      try {
        const swept = await (deps.cleanupDaemonWorkspaces ?? cleanupDaemonWorkspacesAndProjectsViaWs)(deps.home, {
          worktreesDir,
          projectRoot: project.root,
          removeMainProjectRecord: true,
          removeProjectRoot: true,
        });
        if (swept.ok && (swept.removedWorkspaceIds.length > 0 || swept.removedProjectIds.length > 0)) {
          log(
            `delete: swept ${swept.removedWorkspaceIds.length} daemon workspace(s) and ${swept.removedProjectIds.length} project record(s) for ${project.slug}`,
          );
        }
      } catch (err) {
        log(`delete: the daemon workspace/project sweep did not land — ${messageOf(err)}`);
      }

      if (linkedProfileId(deps.stateDir, project.slug)) {
        changeAgentSwitch(deps.stateDir, deps.userHome ?? homedir(), { action: "bind", slug: project.slug, profileId: null });
      }
      // 6. Reset in-memory mailbox, purge Ledger events/reports/gate logs/retro files, purge CorrelationRegistry, and delete <stateDir>/projects/<slug>/ completely.
      try {
        deps.resetProjectMailbox?.(project.slug);
      } catch {
        // best-effort mailbox reset
      }
      // v0.0.87 (ADR 0043 §3): the delete drops `<projectStateDir>/usage.json`
      // with the whole project dir below — the in-memory half forgets too.
      deps.usage?.forget(project.slug);
      // v0.0.89 (ADR 0045 §1.3): the purge runs on the target Project's OWN
      // Factory — a per-Project ledger holds only that Project's events, so
      // reset/delete has zero cross-Project blast radius — and the cached
      // Factory instance is evicted with the directory it owned. A root no
      // registered Project owns falls back to the root Factory's purge (the
      // pre-registry shape), never a minted Project directory.
      const deleteFactory =
        deps.registry !== undefined && readProjectRegistration(deps.stateDir, project.slug) !== undefined
          ? deps.registry.factoryForProject(project.slug)
          : deps.factory;
      const { purgedEvents, tasks: purgedTasks, removedFiles } = deleteFactory.resetProject(project.root, project.slug);
      const tasks = [...new Set([...purgedTasks, ...projectTaskSet])];
      try {
        new CorrelationRegistry(deps.stateDir).purgeProject(project.slug, project.root, tasks);
      } catch {
        // best-effort correlation purge
      }
      deps.registry?.evict(project.slug);
      try {
        // The scoped sweep (v0.0.89, ADR 0045 §1.3): exactly this Project's
        // `<stateDir>/projects/<slug>/` directory — never a sibling Project's
        // state, never the root.
        removeProjectStateDirectory(deps.stateDir, project.slug);
      } catch {
        // best-effort project state directory deletion
      }

      const snap = await this.snapshot({}, context);
      const summary = `Deleted project ${project.name} and purged all Factory state (${purgedEvents} event${purgedEvents === 1 ? "" : "s"}, ${tasks.length} task${tasks.length === 1 ? "" : "s"}).`;
      log(`delete: ${summary}`);
      return {
        ok: true as const,
        project: project.slug,
        projectRoot: project.root,
        purgedEvents,
        tasks,
        removedFiles,
        archivedSeats,
        archivedAgents,
        summary,
        ...(snap.ok ? { view: snap.view } : {}),
      };
    },

    /**
     * Owner-only Project reset (v0.0.24, ADR 0015 §5): stops and archives bound
     * working Agents, archives temporary Paseo worktree workspaces, deletes
     * task worktrees and `factory/<task>` branches, retires Supervisor/Lead
     * seats (unless `keepSeats: true`), clears mailbox and handoff state while
     * preserving `lanes.json`, and purges the Project's Ledger events, tasks,
     * reports, and gate logs.
     */
    async projectReset(
      input: { projectRoot?: string; project?: string; keepSeats?: boolean } = {},
      context?: SurfaceCallContext,
    ) {
      const target = resolveActTarget(input, "reset");
      if (!target.ok) return target;
      const project = target.project;

      const protectedPluginDir = deps.pluginDir ?? pluginDirFor(deps.home);
      if (input.keepSeats !== true) {
        try { checkProjectResetRepository(project.root, protectedPluginDir); }
        catch (err) { return failure("repository-reset-refused", messageOf(err)); }
      }
      await deps.docsAlignmentRunner?.cancelForProject(project.slug);
      await deps.designLeadRunner?.archiveProjectAgents(project.slug);
      const daemon = resolveDaemon(context);
      const { projectDir, worktreesDir, projectTaskSet, archivedAgents } =
        await cleanupProjectArtifacts(daemon, project, {
          includeSeats: false,
          archiveMainWorkspace: false,
        });

      // 4.5. Sweep the daemon's own worktree records (v0.0.27, ADR 0017 §4)
      // and — since v0.0.31 (ADR 0017 §5) — the Project's orphaned
      // `local_checkout` workspaces: workspaces and projects rooted under the
      // (now removed) worktrees dir or missing on disk are deleted over the
      // daemon WebSocket, and a workspace at the project root archives only
      // when neither the keep set (the still-live Supervisor/Lead workspace —
      // seats retire at step 5, after this sweep) nor a live agent holds it.
      try {
      const sets = await resolveSweepWorkspaceSets(daemon, project);
        const swept = await (deps.cleanupDaemonWorkspaces ?? cleanupDaemonWorkspacesAndProjectsViaWs)(deps.home, {
          worktreesDir,
          ...(sets === null ? {} : { projectRoot: project.root, keepWorkspaceIds: sets.keepWorkspaceIds, activeWorkspaceIds: sets.activeWorkspaceIds }),
        });
        if (swept.ok && (swept.removedWorkspaceIds.length > 0 || swept.removedProjectIds.length > 0)) {
          log(
            `reset: swept ${swept.removedWorkspaceIds.length} daemon workspace(s) and ${swept.removedProjectIds.length} project record(s) under ${worktreesDir}`,
          );
        }
      } catch (err) {
        log(`reset: the daemon worktree-record sweep did not land — ${messageOf(err)}`);
      }

      // 5. Unless keepSeats === true, retire seats for this Project. When in a Product,
      // keep the shared Product Supervisor alive and retire only this member's Lead.
      const product = findProductByProject(deps.stateDir, project.slug);
      const archivedSeats: string[] = [];
      if (input.keepSeats !== true) {
        const seatsToRetire = product !== undefined ? (["lead"] as const) : (["supervisor", "lead"] as const);
        for (const seat of seatsToRetire) {
          const retired = await retireSeat(seat, project.slug, project.root, context);
          if (retired.ok) archivedSeats.push(...retired.agentIds);
          else if (retired.code !== "no-lead" && retired.code !== "no-supervisor") return retired;
        }
      }

      // 6. Reset in-memory mailbox state and delete mailbox.jsonl, lead-handoff.md, notebook.md, and stale registration fields while preserving lanes.json.
      try {
        deps.resetProjectMailbox?.(project.slug);
      } catch {
        // best-effort mailbox reset
      }
      try {
        rmSync(join(projectDir, "mailbox.jsonl"), { force: true });
      } catch {
        // best-effort
      }
      try {
        clearReleaseRequest(deps.stateDir, project.slug);
        clearStoreReleaseRequest(deps.stateDir, project.slug);
        clearSetupProposal(deps.stateDir, project.slug);
        clearSetupAudit(deps.stateDir, project.slug);
        clearDocsAlignmentState(deps.stateDir, project.slug);
        rmSync(docsAlignmentWorktreeDir(deps.stateDir, project.slug), { recursive: true, force: true });
        clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: project.slug });
        clearLeadAutoReviveGuard(deps.stateDir, project.slug);
        for (const peer of listRevivablePeers(deps.stateDir, project.slug)) {
          if (typeof peer.task === "string" && peer.task !== "") {
            clearRevivablePeer(deps.stateDir, project.slug, peer.task);
          }
        }
        if (input.keepSeats !== true && product === undefined) {
          clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: project.slug });
        }
      } catch {
        // best-effort
      }
      try {
        rmSync(join(projectDir, "lead-handoff.md"), { force: true });
      } catch {
        // best-effort
      }
      // v0.1.0 (ADR 0048 §3): a full reset wipes the Per-Project Lead notebook
      // alongside lead-handoff.md so the next wave starts from a clean slate.
      try {
        rmSync(projectNotebookPath(deps.stateDir, project.slug), { force: true });
      } catch {
        // best-effort
      }
      const preservedSupervisor = input.keepSeats === true ? undefined : null;
      writeNormalizedProjectRegistration(deps.stateDir, project.slug, {
        root: project.root,
        ...(preservedSupervisor !== undefined ? { supervisor: preservedSupervisor } : {}),
        ...(input.keepSeats === true ? {} : { lead: null, ...(product === undefined ? { releasedSupervisors: null } : {}) }),
        ...(product !== undefined ? { productSlug: product.slug } : {}),
        deliveredTopologyRevision: null,
        rotationState: null,
        handoffRequestedAt: null,
        taskWorkspaces: null,
        dispatchers: null,
      }, { onLog: log });
      // The usage rollup's reset law (v0.0.87, ADR 0043 §3): a full reset
      // drops `<projectStateDir>/usage.json` with the rest of the Project's
      // history; `--keep-seats` keeps ONLY the surviving Supervisor and Lead
      // session counters, pruning every task/peer and retired-seat entry.
      if (deps.usage !== undefined) {
        if (input.keepSeats === true) {
          const surviving = readProjectRegistration(deps.stateDir, project.slug);
          const survivingSup =
            product !== undefined
              ? (project.slug === product.primaryProject ? product.supervisor : undefined)
              : resolveSupervisorBinding(deps.stateDir, surviving ?? project.slug).supervisor ?? undefined;
          deps.usage.pruneForReset(project.slug, [survivingSup, surviving?.lead].filter((id): id is string => typeof id === "string" && id !== ""));
        } else {
          deps.usage.forget(project.slug);
        }
      }
      if (input.keepSeats !== true) {
        try {
          rmSync(join(projectDir, "usage.json"), { force: true });
        } catch {
          // best-effort — the project dir sweep below is the backstop
        }
      }

      // 7. Purge ledger events, contracts, reports, and gate logs in-memory and on disk.
      // v0.0.89 (ADR 0045 §1.3): the purge runs on the target Project's OWN
      // Factory — the per-Project ledger holds only this Project's events and
      // artifacts, so the reset's blast radius is exactly one Project. The
      // cached Factory stays (its purged, now-empty ledger is valid) — a
      // delete evicts its Factory with the directory instead. An unregistered
      // root keeps the root Factory's purge (the pre-registry shape).
      const resetFactory =
        deps.registry !== undefined && readProjectRegistration(deps.stateDir, project.slug) !== undefined
          ? deps.registry.factoryForProject(project.slug)
          : deps.factory;
      const { purgedEvents, tasks: purgedTasks, removedFiles } = resetFactory.resetProject(project.root, project.slug);
      const tasks = [...new Set([...purgedTasks, ...projectTaskSet])];
      new CorrelationRegistry(deps.stateDir).purgeProject(project.slug, project.root, tasks, input.keepSeats === true || product !== undefined);
      if (input.keepSeats !== true) resetProjectRepository(project.root, protectedPluginDir);

      if (product !== undefined) {
        await handleProjectResetProductCoordination(
          {
            stateDir: deps.stateDir,
            ...(deps.productService !== undefined ? { productService: deps.productService } : {}),
            ...(deps.pumpProductSupervisorMailbox !== undefined ? { pumpProductSupervisor: deps.pumpProductSupervisorMailbox } : {}),
          },
          project.slug,
        );
      }

      const snap = await this.snapshot({ projectRoot: project.root }, context);
      if (input.keepSeats !== true && product === undefined) {
        try {
          rmSync(join(projectDir, "project.json"), { force: true });
        } catch {
          // best-effort
        }
      }
      const summary = `Reset project ${project.slug}: purged ${purgedEvents} ledger event(s), ${tasks.length} task(s), archived ${archivedSeats.length} seat(s) & ${archivedAgents.length} agent(s).`;
      log(`reset: ${summary}`);
      return {
        ok: true as const,
        project: project.slug,
        projectRoot: project.root,
        purgedEvents,
        tasks,
        removedFiles,
        archivedSeats,
        archivedAgents,
        summary,
        ...(snap.ok ? { view: snap.view } : {}),
      };
    },

    /**
     * Rotate seats (ADR 0060): the Owner's one no-handover seat replacement.
     * Refused (nothing archived or deleted) with `seat-cannot-rotate` for a
     * stamped seat caller, `ledger-unreadable` when the Ledger cannot be
     * read, `peers-live` while any live non-`error` Peer is bound to a Task
     * that is not accepted or closed (queued Peer mail never settles it), and
     * `handoff-in-progress` while a Peer handoff runs. Otherwise supersedes the
     * Project's in-flight seat jobs, clears its mail and handover records
     * (`rotateProjectMailbox`, the Lead-mailbox runtime's own clear), retires
     * the Lead and then the Supervisor through the marked-archive path (never
     * lost-Lead recovery, no extraction, no Substitute handover), clears the
     * seat bindings, then sweeps once more for any seat that appeared in the
     * meantime. The notebook, lanes, Ledger, usage, worktrees, Task workspaces
     * and the Project's registration stay; Peers are never touched. A seat
     * retire that fails says plainly what was already dropped, and the act is
     * safe to run again. A Project with no bound seat succeeds with nothing
     * archived.
     */
    async projectRotate(
      input: { projectRoot?: string; project?: string; seat?: string } = {},
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat =
        typeof input?.seat === "string" && input.seat.trim() !== ""
          ? input.seat.trim()
          : typeof context?.seat === "string" && context.seat.trim() !== ""
            ? context.seat.trim()
            : "";
      if (isProjectSeat(callerSeat)) {
        return failure(
          "seat-cannot-rotate",
          `Seat ${callerSeat} cannot call factory project rotate; rotating a Project's seats is an Owner-only action.`,
        );
      }
      const target = resolveActTarget(input, "rotate");
      if (!target.ok) return target;
      if (deps.rotateProjectMailbox === undefined) {
        return failure("project-rotate-unavailable", "the Lead-mailbox runtime is not wired into this surface — rotating seats needs it to cancel in-flight handoffs");
      }
      const project = target.project;
      const daemon = resolveDaemon(context);

      // 1. Refuse while a live Peer holds work — the Owner decides what happens to in-flight Tasks.
      let live: SurfaceAgentSnapshot[];
      try {
        const page = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
        live = page.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null);
      } catch (err) {
        return failure("daemon-unavailable", `cannot check for live Peers — daemon unavailable: ${messageOf(err)}`);
      }
      const source = { factory: deps.factory, ...(deps.registry === undefined ? {} : { registry: deps.registry }) };
      let holding: ReturnType<typeof projectPeersInFlight>;
      let handoffTasks: string[];
      try {
        // Strict: an unreadable Ledger cannot prove "no live Peer", so it refuses.
        holding = projectPeersInFlight({ stateDir: deps.stateDir, slug: project.slug, root: project.root, source, live, law: "rotate", strict: true });
        handoffTasks = peerHandoffsInProgress({ stateDir: deps.stateDir, slug: project.slug, root: project.root, source, strict: true });
      } catch (err) {
        log(`rotate: project ${project.slug} ledger unreadable — ${messageOf(err)}`);
        return failure("ledger-unreadable", `cannot rotate project ${project.slug} — its Ledger is unreadable, so live Peers cannot be ruled out (${messageOf(err)}). Nothing was archived or deleted.`);
      }
      if (holding.length > 0) {
        const named = holding.map((round) => `${round.task}${round.agentIds.length > 0 ? ` (${round.agentIds.join(", ")})` : ""}`).join("; ");
        return failure(
          "peers-live",
          `project ${project.slug} still has live Peer work — ${named}. Let it finish or close the Task, then rotate again; nothing was archived or deleted.`,
        );
      }
      if (handoffTasks.length > 0) {
        return failure(
          "handoff-in-progress",
          `project ${project.slug} has a Peer handoff in progress — ${handoffTasks.join(", ")}. Let it finish, then rotate again; nothing was archived or deleted.`,
        );
      }

      // 2. Supersede the Project's in-flight seat jobs and drop queued mail and
      // handover records FIRST, so a concurrent pump finds nothing to deliver
      // and a paused handoff abandons itself instead of recreating a Lead.
      // In a Multi-Repo Product: non-Primary rotates member Lead only; Primary
      // rotates member Lead AND shared Product Supervisor.
      const product = findProductByProject(deps.stateDir, project.slug);
      const rotateSupervisor = product === undefined || product.primaryProject === project.slug;
      const seatsToRotate: readonly ("lead" | "supervisor")[] = rotateSupervisor ? (["lead", "supervisor"] as const) : (["lead"] as const);
      const archivedSeats: string[] = [];
      const archivedBy: string[] = [];
      const retireBoth = async () => {
        for (const seat of seatsToRotate) {
          const retired = await retireSeat(seat, project.slug, project.root, context);
          if (retired.ok) {
            const label = seat === "lead" ? "Lead" : "Supervisor";
            if (retired.agentIds.length > 0 && !archivedBy.includes(label)) archivedBy.push(label);
            archivedSeats.push(...retired.agentIds);
          } else if (retired.code !== "no-lead" && retired.code !== "no-supervisor") {
            return { seat, retired };
          }
        }
        return undefined;
      };
      deps.rotateProjectMailbox(project.slug);
      if (product !== undefined && rotateSupervisor) {
        deps.rotateProductSupervisorMailbox?.(product.slug);
      }
      clearReleaseRequest(deps.stateDir, project.slug);
      clearStoreReleaseRequest(deps.stateDir, project.slug);
      clearSetupProposal(deps.stateDir, project.slug);
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: project.slug });
      clearLeadAutoReviveGuard(deps.stateDir, project.slug);
      for (const peer of listRevivablePeers(deps.stateDir, project.slug)) {
        if (typeof peer.task === "string" && peer.task !== "") {
          clearRevivablePeer(deps.stateDir, project.slug, peer.task);
        }
      }
      if (rotateSupervisor) {
        if (product !== undefined) {
          clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: product.slug });
        } else {
          clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: project.slug });
        }
      }

      // 3. Lead first, then Supervisor — marked archives only. A failed retire stops here: the
      // mail and handovers are already dropped, and the reply says which seat is still bound.
      const stalled = await retireBoth();
      if (stalled !== undefined) {
        const label = stalled.seat === "lead" ? "Lead" : "Supervisor";
        log(`rotate: project ${project.slug} stopped at the ${label} retire (${stalled.retired.code}: ${stalled.retired.error})`);
        return failure(
          stalled.retired.code,
          `Rotate stopped partway: the ${label} could not be archived (${stalled.retired.error}). Queued mail and handover records of project ${project.slug} were already dropped${archivedSeats.length > 0 ? ` and ${archivedBy.join(" and ")} archived` : ""}; the ${label} seat is still bound. Run Rotate again — it is safe to re-run.`,
        );
      }

      // 4. Clear the registration's seat and handoff fields, then sweep again: any Lead or
      // Supervisor that appeared since the first retire (found by label, not by binding) goes too.
      writeNormalizedProjectRegistration(deps.stateDir, project.slug, {
        root: project.root,
        ...(rotateSupervisor ? { supervisor: null, releasedSupervisors: null } : {}),
        lead: null,
        deliveredTopologyRevision: null,
        rotationState: null,
        handoffRequestedAt: null,
      }, { onLog: log });
      if (product !== undefined && rotateSupervisor) {
        const latestProd = readProductRegistration(deps.stateDir, product.slug);
        if (latestProd !== undefined) {
          const { supervisor: _dropSup, releasedSupervisors: _dropRel, ...restProd } = latestProd;
          writeProductRegistration(deps.stateDir, { ...restProd, updatedAt: new Date().toISOString() });
        }
      }
      const swept = await retireBoth();
      if (swept !== undefined) {
        const label = swept.seat === "lead" ? "Lead" : "Supervisor";
        return failure(
          swept.retired.code,
          `Rotate stopped partway: a ${label} that appeared during the rotation could not be archived (${swept.retired.error}). Queued mail and handover records of project ${project.slug} were already dropped and the other seats archived; run Rotate again — it is safe to re-run.`,
        );
      }
      // The retires requeue a Lead's un-acked batch into the mailbox file; drop it and every record again.
      deps.rotateProjectMailbox(project.slug);
      if (product !== undefined && rotateSupervisor) {
        deps.rotateProductSupervisorMailbox?.(product.slug);
      }
      clearReleaseRequest(deps.stateDir, project.slug);
      clearStoreReleaseRequest(deps.stateDir, project.slug);
      clearSetupProposal(deps.stateDir, project.slug);
      clearRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: project.slug });
      clearLeadAutoReviveGuard(deps.stateDir, project.slug);
      for (const peer of listRevivablePeers(deps.stateDir, project.slug)) {
        if (typeof peer.task === "string" && peer.task !== "") {
          clearRevivablePeer(deps.stateDir, project.slug, peer.task);
        }
      }
      if (rotateSupervisor) {
        if (product !== undefined) {
          clearRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: product.slug });
        } else {
          clearRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: project.slug });
        }
      }

      const snap = await this.snapshot({ projectRoot: project.root }, context);
      const archivedText = archivedSeats.length === 0
        ? (rotateSupervisor ? "no Supervisor or Lead was bound, nothing archived" : "no Lead was bound, nothing archived")
        : `archived ${archivedBy.join(" and ")} (${archivedSeats.length} seat agent${archivedSeats.length === 1 ? "" : "s"})`;
      const summary = rotateSupervisor
        ? `Rotated seats of project ${project.slug}: ${archivedText}. Next: open a New Chat with the \`Supervisor (Factory)\` profile at ${project.root}.`
        : `Rotated Lead seat of Product member ${project.slug} (shared Product Supervisor preserved): ${archivedText}.`;
      log(`rotate: ${summary}`);
      return {
        ok: true as const,
        project: project.slug,
        projectRoot: project.root,
        archivedSeats,
        summary,
        ...(snap.ok ? { view: snap.view } : {}),
      };
    },

    /**
     * The UI's quick dispatch (v0.0.20, ADR 0013 §4): routes through the
     * Lead-mailbox runtime's `dispatchLead` — auto-ensure the Lead seat,
     * `enqueueLeadMail`, `pumpProjectLead` — the same pipeline the spool's
     * `lead_dispatch` rides, never a bare `agents.ref().send`.
     */
    async leadDispatch(
      input: { projectRoot?: string; project?: string; from?: "supervisor" | "owner"; message: string },
      _context?: SurfaceCallContext,
    ): Promise<
      | { ok: true; project: string; leadAgentId: string; mailId: string; rotationState: string; summary: string }
      | { ok: false; code: string; error: string }
    > {
      if (deps.leadDispatch === undefined) {
        return failure("lead-dispatch-unavailable", "the Lead-mailbox runtime is not wired into this surface — dispatch through `factory lead dispatch` instead");
      }
      // The request mirrors the spool's shape: a root resolves as `workspace`
      // (resolveProject), a slug rides `project` (the registry).
      const request: SpoolLeadDispatchRequest = {
        id: `surface-${randomUUID()}`,
        kind: "lead_dispatch",
        ...(input.projectRoot === undefined ? {} : { workspace: input.projectRoot }),
        ...(input.project === undefined ? {} : { project: input.project }),
        ...(input.from === undefined ? {} : { from: input.from }),
        message: input.message,
      };
      try {
        const project = projectOrRefusal(input.projectRoot ?? (input.project ? readProjectRegistration(deps.stateDir, input.project)?.root : undefined) ?? "");
        if (project.ok) await prepareOpenDesignDispatch({ state: deps.stateDir, slug: project.slug, root: project.root, requestId: request.id, userHome: resolveSurfaceUserHome() });
      } catch (error) { return failure(codeOf(error), messageOf(error)); }
      const reply = await deps.leadDispatch(request);
      if (!reply.ok) return { ok: false as const, code: reply.code ?? "lead-dispatch-failed", error: reply.message ?? "the dispatch failed" };
      return {
        ok: true as const,
        project: reply.project ?? "",
        leadAgentId: reply.leadAgentId ?? "",
        mailId: reply.mailId ?? "",
        rotationState: reply.rotationState ?? "normal",
        summary: reply.summary,
      };
    },

    // ---- the companion plugin lifecycle (v0.0.17, ADR 0012 §3) -----------------------------

    async skillsImport(input: { id: string }) {
      try {
        const reply = importHostSkillOrPack({ ...input, userHome: resolveSurfaceUserHome(), paseoHome: deps.home, runner: deps.companionToolRunner });
        return reply.ok ? { ok: true as const, summary: reply.summary } : failure('skill-import-failed', reply.reason);
      } catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async skillsPackSave(input: { id?: string; name: string; description?: string; skills: string[] }) {
      try { return { ok: true as const, pack: saveSkillPack(deps.stateDir, input) }; }
      catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async skillsPackDelete(input: { id: string }) {
      try { deleteSkillPack(deps.stateDir, input.id); return { ok: true as const, summary: 'Custom pack deleted' }; }
      catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async skillsPackReset(input: { projectRoot: string }) {
      try {
        const project = projectOrRefusal(input.projectRoot); if (!project.ok) return project;
        resetProjectSkillPacks(deps.stateDir, project.slug); return { ok: true as const, summary: 'Project packs follow auto-detection' };
      } catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async skillsTogglePack(input: { projectRoot: string; pack: string; enabled: boolean }) {
      try {
        const project = projectOrRefusal(input.projectRoot); if (!project.ok) return project;
        const current = readProjectSettings(deps.stateDir, project.slug).skillPacks ?? detectProjectSkillPacks(project.root);
        const pack = input.pack.trim();
        setProjectSkillPacks(deps.stateDir, project.slug, input.enabled ? [...new Set([...current, pack])] : current.filter(p => p !== pack));
        return { ok: true as const, summary: `${pack} ${input.enabled ? 'enabled' : 'disabled'} for Project; applies to new seats` };
      } catch (error) { return failure(codeOf(error), messageOf(error)); }
    },
    async pluginsInstall(
      input: { target: ManageablePluginId | "all"; source?: string; ref?: string; includeTools?: boolean },
      _context?: SurfaceCallContext,
    ): Promise<{ ok: true; installed: string[]; summary: string } | { ok: false; code: string; error: string }> {
      // A custom source or ref names ONE plugin — it cannot ride a batch.
      if (input.target === "all" && (input.source !== undefined || input.ref !== undefined)) {
        return failure("invalid-target", 'a custom source or ref targets one companion — pass a named target, not "all"');
      }
      if (MANAGEABLE_TOOL_IDS.has(input.target)) {
        const res = executeCompanionToolAction(input.target as "factory-skills-pack", "install");
        if (!res.ok) return failure("daemon_failed", res.reason);
        log(`plugins: ${res.summary}`);
        return { ok: true as const, installed: [input.target], summary: res.summary };
      }
      let targets: readonly (CompanionCatalogEntry | typeof CORE_PLUGIN_ENTRY)[];
      if (input.target === "all") {
        // Batch installs only the uninstalled PUBLIC companions (v0.0.30, ADR
        // 0012 §2) — a private invite-only repository never rides Install All,
        // so a machine without pull access never hits a clone failure mid-batch
        // and the button retires once every public companion is installed. The
        // list decides, and an unavailable list refuses rather than reinstall blind.
        const lister = deps.listPlugins ?? listDaemonPlugins;
        let listedIds: Set<string> | undefined;
        let listReason = "";
        try {
          const listed = await lister(deps.home);
          if (listed.ok) listedIds = new Set(listed.plugins.map((plugin) => plugin.id));
          else listReason = listed.reason;
        } catch (err) {
          listReason = messageOf(err);
        }
        if (listedIds === undefined) {
          return failure("daemon_failed", `cannot tell which companions are already installed — the daemon plugin list is unavailable: ${listReason}`);
        }
        targets = COMPANION_CATALOG.filter((entry) => entry.access === "public" && !listedIds!.has(entry.id));
      } else if (input.target === CORE_PLUGIN_ENTRY.id) {
        targets = [CORE_PLUGIN_ENTRY];
      } else {
        const entry = COMPANION_CATALOG.find((candidate) => candidate.id === input.target);
        if (entry === undefined) return failure("unknown-companion", `${input.target} is not a Factory companion — the surface manages only the catalog's own family`);
        targets = [entry];
      }
      const installer = deps.installPlugin ?? installDaemonPlugin;
      localUpdateSnapshot = null;
      const installed: string[] = [];
      for (const entry of targets) {
        // The catalog's canonicalSource is the default — no code path probes
        // or prefers `../` sibling directories on the host disk.
        const source = input.source ?? entry.canonicalSource;
        // The private-companion pre-flight (v0.0.30, ADR 0012 §2): an explicit
        // install of a `private` companion verifies pull access before the
        // daemon clones — `gh auth setup-git` when logged in, then
        // `git ls-remote`. Production always enforces (no installPlugin
        // override); tests enforce whenever the vaultRunner seam is injected,
        // so legacy unit tests faking only installPlugin never touch the
        // network. A local directory source skips GitHub entirely.
        if (entry.access === "private" && !isLocalCompanionGitSource(source) && (deps.installPlugin === undefined || deps.vaultRunner !== undefined)) {
          const probe = await probeCompanionGitAccess(source, vaultRunnerOptions());
          if (!probe.ok) return failure("private-companion-access-denied", probe.reason);
        }
        if (entry.id === CORE_PLUGIN_ENTRY.id) {
          const expo = updateInstalledExpo(); if (!expo.ok) return failure('skill-update-failed', expo.reason);
        }
        const reply = await installer(deps.home, { id: entry.id, source, ...(input.ref !== undefined ? { ref: input.ref } : {}) });
        if (!reply.ok) return failure("daemon_failed", reply.reason);
        installed.push(entry.id);
        log(`plugins: installed ${entry.id} from ${source}${input.ref === undefined ? "" : ` at ref ${input.ref}`}`);
      }
      if (input.target === "all" && input.includeTools === true) {
        for (const tool of buildCompanionToolsView()) {
          if (tool.access === "public" && (tool.status === "not_installed" || tool.status === "failed" || tool.error !== null)) {
            const res = executeCompanionToolAction(tool.id as "factory-skills-pack", "install");
            if (!res.ok) return failure("daemon_failed", res.reason);
            installed.push(tool.id);
            log(`plugins: ${res.summary}`);
          }
        }
      }
      return {
        ok: true as const,
        installed,
        summary: pluginsInstallSummary({ ids: installed, source: input.source ?? targets[0]?.canonicalSource ?? "", ref: input.ref, batch: input.target === "all" }),
      };
    },

    async pluginsManage(
      input: { pluginId: ManageablePluginId | "all"; action: DaemonPluginAction; includeTools?: boolean },
      _context?: SurfaceCallContext,
    ): Promise<{ ok: true; pluginId: string; action: string; summary: string } | { ok: false; code: string; error: string }> {
      if (MANAGEABLE_TOOL_IDS.has(input.pluginId)) {
        if (input.action === "disable" || input.action === "remove") {
          return failure(
            "companion-tool-protected",
            `${input.pluginId} is a required Factory companion tool and cannot be disabled or removed from the Factory surface`,
          );
        }
        const res = executeCompanionToolAction(input.pluginId as "factory-skills-pack", input.action);
        if (!res.ok) return failure("daemon_failed", res.reason);
        log(`plugins: ${res.summary}`);
        return { ok: true as const, pluginId: input.pluginId, action: input.action, summary: res.summary };
      }
      const manager = deps.managePlugin ?? manageDaemonPlugin;
      if (input.pluginId === "all") {
        if (input.action !== "update") {
          return failure("invalid-target", 'target "all" is only supported for action "update"');
        }
        const lister = deps.listPlugins ?? listDaemonPlugins;
        const listed = await lister(deps.home);
        if (!listed.ok) return failure("daemon_failed", listed.reason);
        const remoteInstalled = listed.plugins.filter((p) => {
          if (!MANAGEABLE_PLUGIN_IDS.has(p.id)) return false;
          const kind = p.installation?.identity?.kind ?? p.source;
          return kind === "git" || kind === "npm";
        });
        const updateSnap = localUpdateSnapshot ?? getCachedPluginUpdateStatus(deps.home);
        const targets = (
          updateSnap === null
            ? [...remoteInstalled]
            : remoteInstalled.filter((p) => updateSnap.statuses.get(p.id)?.updateAvailable === true)
        ).sort((a, b) => (a.id === CORE_PLUGIN_ENTRY.id ? 1 : b.id === CORE_PLUGIN_ENTRY.id ? -1 : 0));
        localUpdateSnapshot = null;
        const summaries: string[] = [];
        for (const target of targets) {
          if (target.id === CORE_PLUGIN_ENTRY.id) {
            const expo = updateInstalledExpo(); if (!expo.ok) return failure('skill-update-failed', expo.reason);
          }
          const reply = await manager(deps.home, target.id, "update");
          if (!reply.ok) return failure("daemon_failed", reply.reason);
          summaries.push(pluginsManageSummary(target.id, "update", reply.update));
        }
        if (input.includeTools === true) {
          for (const tool of buildCompanionToolsView()) {
            if (tool.updateAvailable === true) {
              const res = executeCompanionToolAction(tool.id as "factory-skills-pack", "update");
              if (!res.ok) return failure("daemon_failed", res.reason);
              summaries.push(res.summary);
            }
          }
        }
        if (summaries.length === 0) {
          return { ok: true as const, pluginId: "all", action: "update", summary: "All installed Factory plugins are already up to date." };
        }
        const summary = summaries.join(" · ");
        log(`plugins: ${summary}`);
        return { ok: true as const, pluginId: "all", action: "update", summary };
      }

      const isCore = input.pluginId === CORE_PLUGIN_ENTRY.id;
      const isCompanion = COMPANION_CATALOG.some((entry) => entry.id === input.pluginId);
      if (!isCore && !isCompanion) {
        return failure("unknown-companion", `${input.pluginId} is not a Factory plugin — the surface manages only the catalog's own family`);
      }
      if (isCore && (input.action === "disable" || input.action === "remove")) {
        return failure(
          "core-plugin-protected",
          "paseo-factory is the active Factory core plugin and cannot be disabled or removed from the Factory surface",
        );
      }
      localUpdateSnapshot = null;
      if (isCore && input.action === 'update') {
        const expo = updateInstalledExpo(); if (!expo.ok) return failure('skill-update-failed', expo.reason);
      }
      const reply = await manager(deps.home, input.pluginId, input.action);
      if (!reply.ok) return failure("daemon_failed", reply.reason);
      const summary = pluginsManageSummary(input.pluginId, input.action, reply.update);
      log(`plugins: ${summary}`);
      return { ok: true as const, pluginId: input.pluginId, action: input.action, summary };
    },

    async selfUpdateStatus(input: { force?: boolean }, _context?: SurfaceCallContext) {
      return selfUpdate.status(input);
    },

    async selfUpdateApply(_input: Record<string, never>, _context?: SurfaceCallContext) {
      localUpdateSnapshot = null;
      return selfUpdate.apply();
    },

    async helperMcpsSyncAndProbe(_input: Record<string, never>) {
      return serializeSeat("helper-mcps", async () => {
        try {
          const options = { stateDir: deps.stateDir, userHome: resolveSurfaceUserHome() };
          const result = await syncHelperMcps({ ...options, probe: true });
          provisionPiAgentHome({ stateDir: deps.stateDir, role: "agent", sourceAgentDir: join(options.userHome, ".pi/agent"), helperMcpSources: options });
          try { provisionAgyPlugin({ stateDir: deps.stateDir, userHome: options.userHome }); } catch { /* Best-effort agy plugin sync. */ }
          return { ok: true as const, helperMcps: helperMcpRoster(result.servers) };
        } catch { return failure("helper-mcp-sync-failed", "Helper MCP sync could not complete; check host configuration permissions"); }
      });
    },
    async helperMcpsSetEnabled(input: { name: string } & HelperMcpConfigUpdate) {
      return serializeSeat("helper-mcps", async () => {
        try {
          const options = { stateDir: deps.stateDir, userHome: resolveSurfaceUserHome() };
          const result = setHelperMcpEnabled(options, input.name, input);
          provisionPiAgentHome({ stateDir: deps.stateDir, role: "agent", sourceAgentDir: join(options.userHome, ".pi/agent"), helperMcpSources: options });
          try { provisionAgyPlugin({ stateDir: deps.stateDir, userHome: options.userHome }); } catch { /* Best-effort agy plugin sync. */ }
          return { ok: true as const, helperMcps: helperMcpRoster(result.servers) };
        } catch { return failure("helper-mcp-toggle-failed", "Helper MCP toggle failed; server may no longer exist or configuration is not writable"); }
      });
    },
    async helperMcpsSetToken(input: { name: string; bearerToken: string }) {
      return serializeSeat("helper-mcps", async () => {
        try {
          const options = { stateDir: deps.stateDir, userHome: resolveSurfaceUserHome() };
          const result = await setHelperMcpStaticToken({ ...options, probe: true }, input.name, { bearerToken: input.bearerToken });
          provisionPiAgentHome({ stateDir: deps.stateDir, role: "agent", sourceAgentDir: join(options.userHome, ".pi/agent"), helperMcpSources: options });
          try { provisionAgyPlugin({ stateDir: deps.stateDir, userHome: options.userHome }); } catch { /* Best-effort agy plugin sync. */ }
          return { ok: true as const, helperMcps: helperMcpRoster(result.servers) };
        } catch (error) {
          return failure("helper-mcp-token-failed", error instanceof Error ? error.message : "Failed to save static Helper MCP token");
        }
      });
    },
    async helperMcpsClearAuth(input: { name: string }) {
      return serializeSeat("helper-mcps", async () => {
        try {
          const options = { stateDir: deps.stateDir, userHome: resolveSurfaceUserHome() };
          const result = await clearHelperMcpAuth(options, input.name);
          provisionPiAgentHome({ stateDir: deps.stateDir, role: "agent", sourceAgentDir: join(options.userHome, ".pi/agent"), helperMcpSources: options });
          try { provisionAgyPlugin({ stateDir: deps.stateDir, userHome: options.userHome }); } catch { /* Best-effort agy plugin sync. */ }
          return { ok: true as const, helperMcps: helperMcpRoster(result.servers) };
        } catch (error) {
          return failure("helper-mcp-clear-auth-failed", error instanceof Error ? error.message : "Failed to clear Helper MCP credentials");
        }
      });
    },
    async helperMcpsStartOAuth(input: { name: string }) {
      try {
        const options = { stateDir: deps.stateDir, userHome: resolveSurfaceUserHome() };
        const handle = await startFactoryOAuthFlow({ ...options, serverName: input.name });
        void handle.waitForCompletion().then((completion) => {
          if (completion.ok) {
            try {
              provisionPiAgentHome({ stateDir: deps.stateDir, role: "agent", sourceAgentDir: join(options.userHome, ".pi/agent"), helperMcpSources: options });
              provisionAgyPlugin({ stateDir: deps.stateDir, userHome: options.userHome });
            } catch { /* Reprovision errors will surface on next Peer create or sync. */ }
          }
        });
        return { ok: true as const, sessionId: handle.sessionId, authUrl: handle.authUrl };
      } catch (error) {
        return failure("helper-mcp-oauth-start-failed", error instanceof Error ? error.message : "Failed to start Factory OAuth sign-in");
      }
    },
    async helperMcpsOAuthStatus(input: { sessionId: string }) {
      const session = getFactoryOAuthSession(input.sessionId);
      if (!session) return failure("helper-mcp-oauth-unknown", "OAuth sign-in session not found or expired");
      return {
        ok: true as const,
        state: session.state,
        ...(session.error ? { error: session.error } : {}),
        ...(session.servers ? { helperMcps: helperMcpRoster(session.servers) } : {}),
      };
    },
    async helperMcpsSetProject(input: { projectRoot: string; name: string; enabled: boolean }) {
      const project = projectOrRefusal(input.projectRoot);
      if (!project.ok) return project;
      const nameCheck = validateHelperMcpNameForSurface(input.name);
      if (!nameCheck.ok) return failure("invalid-helper-mcp", nameCheck.error);
      if (typeof input.enabled !== "boolean") {
        return failure("invalid-helper-mcp", "Helper MCP enabled flag must be a boolean");
      }
      return serializeSeat(`helper-mcps:${project.slug}`, async () => {
        try {
          const userHome = resolveSurfaceUserHome();
          const catalog = discoverHelperMcps({ stateDir: deps.stateDir, userHome });
          const server = catalog.servers.find((candidate) => candidate.name === nameCheck.name);
          if (!server) {
            return failure(
              "helper-mcp-unknown",
              `Helper MCP "${nameCheck.name}" was not found in host discovery; verify its name first.`,
            );
          }
          if (input.enabled) {
            if (!server.enabled) {
              return failure(
                "helper-mcp-machine-disabled",
                `Helper MCP "${nameCheck.name}" is disabled at the machine level; enable it in Settings -> Plugins first.`,
              );
            }
            if (server.status === "auth_expired" || server.status === "missing_env") {
              return failure(
                "helper-mcp-auth-required",
                `Helper MCP "${nameCheck.name}" requires authentication or environment setup (${server.status}).`,
              );
            }
          }
          const machineEnabledNames = new Set(
            catalog.servers.filter((candidate) => candidate.enabled).map((candidate) => candidate.name),
          );
          const settings = readProjectSettings(deps.stateDir, project.slug);
          const current =
            settings.helperMcps ??
            detectProjectHelperMcps(project.root, settings).filter((name) => machineEnabledNames.has(name));
          const next = input.enabled
            ? [...new Set([...current, nameCheck.name])]
            : current.filter((name) => name !== nameCheck.name);
          setProjectHelperMcps(deps.stateDir, project.slug, next);
          return {
            ok: true as const,
            summary: `Project Helper MCP ${nameCheck.name} ${input.enabled ? "enabled" : "disabled"} for Project`,
            ...projectHelperMcpProjection(project),
          };
        } catch (error) {
          return failure(codeOf(error), messageOf(error));
        }
      });
    },
    async helperMcpsResetProject(input: { projectRoot: string }) {
      const project = projectOrRefusal(input.projectRoot);
      if (!project.ok) return project;
      return serializeSeat(`helper-mcps:${project.slug}`, async () => {
        try {
          resetProjectHelperMcps(deps.stateDir, project.slug);
          return {
            ok: true as const,
            summary: "Project Helper MCPs follow auto-detection",
            ...projectHelperMcpProjection(project),
          };
        } catch (error) {
          return failure(codeOf(error), messageOf(error));
        }
      });
    },
    async helperMcpsApproveRepo(input: { projectRoot: string; name: string; sha256: string }) {
      const project = projectOrRefusal(input.projectRoot);
      if (!project.ok) return project;
      const nameCheck = validateHelperMcpNameForSurface(input.name);
      if (!nameCheck.ok) return failure("invalid-repo-mcp-trust", nameCheck.error);
      const normalizedSha = typeof input.sha256 === "string" ? input.sha256.trim().toLowerCase() : "";
      if (!SHA256_HEX_RE.test(normalizedSha)) {
        return failure("invalid-repo-mcp-sha256", "Repo MCP sha256 must be a 64-character hex digest");
      }
      return serializeSeat(`helper-mcps:${project.slug}`, async () => {
        try {
          const userHome = resolveSurfaceUserHome();
          const catalogNames = new Set(
            discoverHelperMcps({ stateDir: deps.stateDir, userHome }).servers.map((server) => server.name),
          );
          if (catalogNames.has(nameCheck.name)) {
            return failure(
              "repo-mcp-catalog-collision",
              `Repo MCP "${nameCheck.name}" collides with a machine-catalog Helper MCP; the machine catalog owns "${nameCheck.name}" and cannot be approved as a Repo MCP.`,
            );
          }
          const live = discoverRepoMcps(project.root).find((entry) => entry.name === nameCheck.name);
          if (!live) {
            return failure(
              "repo-mcp-unknown",
              `Repo MCP "${nameCheck.name}" was not found in .mcp.json or .pi/mcp.json for this Project.`,
            );
          }
          if (live.sha256 !== normalizedSha) {
            return failure(
              "repo-mcp-sha-mismatch",
              `Repo MCP "${nameCheck.name}" SHA-256 changed on disk (expected ${normalizedSha}, found ${live.sha256}); approval aborted.`,
            );
          }
          setRepoMcpTrust(deps.stateDir, project.slug, nameCheck.name, {
            sha256: live.sha256,
            sourceFile: live.sourceFile,
          });
          return {
            ok: true as const,
            summary: `Approved Repo MCP "${nameCheck.name}" (${live.sourceFile}, ${live.sha256.slice(0, 12)})`,
            ...projectHelperMcpProjection(project),
          };
        } catch (error) {
          return failure(codeOf(error), messageOf(error));
        }
      });
    },

    async pluginsCheckUpdates(
      _input: Record<string, never>,
      _context?: SurfaceCallContext,
    ): Promise<
      | { ok: true; checkedAt: string; updatesAvailable: string[]; summary: string }
      | { ok: false; code: string; error: string }
    > {
      const checker = deps.checkPluginUpdates ?? checkDaemonPluginUpdates;
      const reply = await checker(deps.home);
      if (!reply.ok) return failure("daemon_failed", reply.reason);
      const map = new Map<string, DaemonPluginSourceStatus>();
      for (const row of reply.statuses) map.set(row.id, row);
      localUpdateSnapshot = { statuses: map, checkedAt: reply.checkedAt };
      const updatesAvailable = reply.statuses
        .filter((row) => MANAGEABLE_PLUGIN_IDS.has(row.id) && row.updateAvailable === true)
        .map((row) => row.id);
      if (deps.checkPluginUpdates === undefined || deps.companionToolRunner !== undefined) {
        localToolUpdateSnapshot = checkCompanionToolsUpdates({
          userHome: resolveSurfaceUserHome(),
          runner: deps.companionToolRunner,
        });
        for (const toolId of ["factory-skills-pack"] as const) {
          if (localToolUpdateSnapshot[toolId]?.updateAvailable === true && !updatesAvailable.includes(toolId)) {
            updatesAvailable.push(toolId);
          }
        }
      }
      const summary =
        updatesAvailable.length > 0
          ? `${updatesAvailable.length} plugin update(s) available: ${updatesAvailable.join(", ")}`
          : "All installed Factory plugins are up to date.";
      log(`plugins: checked updates — ${summary}`);
      return {
        ok: true as const,
        checkedAt: reply.checkedAt,
        updatesAvailable,
        summary,
      };
    },

    // ---- the Private vault surface (v0.0.21–v0.0.22, ADR 0014 §2/§4) ------------------------

    async vaultConfigure(
      input: { repo: string; branch: string; passphrase?: string },
      _context?: SurfaceCallContext,
    ): Promise<{ ok: true; vault: VaultStatusView; summary: string } | { ok: false; code: string; error: string }> {
      const repo = input.repo.trim();
      if (repo === "") {
        return failure("vault-invalid-repo", "the vault repo cannot be blank — pass the GitHub owner/repo slug (or a local git path for tests)");
      }
      let prior: VaultConfig | null;
      try {
        prior = loadVaultConfig(deps.home);
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
      // The passphrase tri-state: absent preserves the persisted value, an
      // empty string clears it, text sets it (ADR 0014 Decision 3's optional leg).
      const passphrase = input.passphrase === undefined ? prior?.passphrase : input.passphrase === "" ? undefined : input.passphrase;
      const branch = input.branch.trim();
      saveVaultConfig(deps.home, {
        repo,
        branch,
        // The prior config's durable stamps survive a re-configure untouched.
        ...(prior?.nodeId === undefined ? {} : { nodeId: prior.nodeId }),
        ...(passphrase === undefined ? {} : { passphrase }),
        ...(prior?.lastHydratedAt === undefined ? {} : { lastHydratedAt: prior.lastHydratedAt }),
        ...(prior?.lastHydrateMode === undefined ? {} : { lastHydrateMode: prior.lastHydrateMode }),
        ...(prior?.lastPushedAt === undefined ? {} : { lastPushedAt: prior.lastPushedAt }),
      });
      const vault = await vaultStatusOf({ refresh: true });
      const summary = `Saved vault config for ${repo} (branch ${vault.branch}).`;
      log(`vault: configured ${repo} (branch ${vault.branch})`);
      return { ok: true as const, vault, summary };
    },

    async vaultHydrate(
      input: { repo?: string; ref?: string; mergeLedgers?: boolean; overwriteConfigs?: boolean },
      _context?: SurfaceCallContext,
    ): Promise<{ ok: true; vault: VaultStatusView; hydratedFiles: string[]; summary: string; materialization?: import("./core/history-stage.ts").ImportMaterialization; historyImports?: import("./core/history-stage.ts").ImportStatus[] } | { ok: false; code: string; error: string }> {
      try {
        const result = await hydrateVaultDirect(deps.home, {
          ...(input.repo === undefined ? {} : { repo: input.repo }),
          ...(input.ref === undefined ? {} : { ref: input.ref }),
          ...(input.mergeLedgers === undefined ? {} : { mergeLedgers: input.mergeLedgers }),
          ...(input.overwriteConfigs === undefined ? {} : { overwriteConfigs: input.overwriteConfigs }),
          ...vaultRunnerOptions(),
        });
        snapshotCache.invalidateSkillHub();
        const vault = await vaultStatusOf({ refresh: true });
        const summary = `Direct hydrate unpacked ${result.hydratedFiles.length} file(s) from ${vault.repo ?? input.repo ?? "vault"}${result.historyImports?.length ? `; history ${result.historyImports.map((item) => item.status).join(", ")}` : ""}; materialization ${result.materialization?.status ?? "applied"}.`;
        log(`vault: direct hydrate wrote ${result.hydratedFiles.length} files from the gh api tarball stream (no clone left behind)`);
        return { ok: true as const, vault, hydratedFiles: result.hydratedFiles, summary, materialization: result.materialization, historyImports: result.historyImports };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async vaultPull(
      input: { mergeLedgers?: boolean },
      _context?: SurfaceCallContext,
    ): Promise<{ ok: true; vault: VaultStatusView; hydratedFiles: string[]; summary: string; materialization?: import("./core/history-stage.ts").ImportMaterialization; historyImports?: import("./core/history-stage.ts").ImportStatus[] } | { ok: false; code: string; error: string }> {
      try {
        const result = await pullVault(deps.home, {
          ...(input.mergeLedgers === undefined ? {} : { mergeLedgers: input.mergeLedgers }),
          ...vaultRunnerOptions(),
        });
        snapshotCache.invalidateSkillHub();
        const vault = await vaultStatusOf({ refresh: true });
        const summary = `Pulled and hydrated ${result.hydratedFiles.length} file(s) from ${vault.repo ?? "vault"}${result.historyImports?.length ? `; history ${result.historyImports.map((item) => item.status).join(", ")}` : ""}; materialization ${result.materialization?.status ?? "applied"}.`;
        log(`vault: sync pull hydrated ${result.hydratedFiles.length} files from the cached checkout${input.mergeLedgers === true ? " and staged node history" : ""}`);
        return { ok: true as const, vault, hydratedFiles: result.hydratedFiles, summary, materialization: result.materialization, historyImports: result.historyImports };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async vaultPush(
      input: { includeLedgers?: boolean },
      _context?: SurfaceCallContext,
    ): Promise<{ ok: true; vault: VaultStatusView; pushedFiles: string[]; summary: string } | { ok: false; code: string; error: string }> {
      try {
        const result = await pushVault(deps.home, {
          ...(input.includeLedgers === undefined ? {} : { includeLedger: input.includeLedgers }),
          ...vaultRunnerOptions(),
        });
        const vault = await vaultStatusOf({ refresh: true });
        const summary = result.pushed
          ? `Pushed ${result.pushedFiles.length} file(s) to ${vault.repo ?? "vault"}.`
          : `Vault ${vault.repo ?? "checkout"} is already up to date (${result.pushedFiles.length} file(s) tracked).`;
        log(`vault: push packaged ${result.pushedFiles.length} files${result.pushed ? " and pushed a commit to the remote" : " — the checkout was already clean"}`);
        return { ok: true as const, vault, pushedFiles: result.pushedFiles, summary };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async vaultSync(
      input: Omit<SyncVaultOptions, "runner">,
      _context?: SurfaceCallContext,
    ): Promise<
      | { ok: true; vault: VaultStatusView; createdRepo: boolean; hydratedFiles: string[]; pushedFiles: string[]; pushed: boolean; summary: string; materialization?: import("./core/history-stage.ts").ImportMaterialization; historyImports?: import("./core/history-stage.ts").ImportStatus[] }
      | { ok: false; code: string; error: string }
    > {
      try {
        const result = await syncVault(deps.home, {
          ...input,
          ...vaultRunnerOptions(),
        });
        snapshotCache.invalidateSkillHub();
        const vault = await vaultStatusOf({ refresh: true });
        log(`vault: ${result.summary}`);
        return {
          ok: true as const,
          vault,
          materialization: result.materialization,
          historyImports: result.historyImports,
          createdRepo: result.createdRepo,
          hydratedFiles: result.hydratedFiles,
          pushedFiles: result.pushedFiles,
          pushed: result.pushed,
          summary: result.summary,
        };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async vaultImport(
      input: Omit<ImportVaultSecretsInput, "runner">,
      _context?: SurfaceCallContext,
    ): Promise<
      | { ok: true; vault: VaultStatusView; importedFiles: string[]; pushed: boolean; summary: string; materialization?: import("./core/history-stage.ts").ImportMaterialization; historyImports?: import("./core/history-stage.ts").ImportStatus[] }
      | { ok: false; code: string; error: string }
    > {
      try {
        const result = await importVaultSecrets(deps.home, {
          ...input,
          ...vaultRunnerOptions(),
        });
        const vault = await vaultStatusOf({ refresh: true });
        log(`vault: ${result.summary}`);
        return {
          ok: true as const,
          vault,
          materialization: result.synced?.materialization,
          historyImports: result.synced?.historyImports,
          importedFiles: result.importedFiles,
          pushed: result.synced?.pushed ?? false,
          summary: result.summary,
        };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async vaultInspectProjects(
      input: { projectRoot?: string; project?: string } = {},
      _context?: SurfaceCallContext,
    ) {
      try {
        if (
          (typeof input.projectRoot === "string" && input.projectRoot.trim() !== "") ||
          (typeof input.project === "string" && input.project.trim() !== "")
        ) {
          const target = resolveActTarget(input, "inspect project secrets");
          if (!target.ok) return target;
          const inspected = inspectProjectVaultSecrets(deps.home, target.project.root, target.project.slug);
          return { ok: true as const, projects: [inspected] };
        }
        const projects = listProjectRegistrations(deps.stateDir)
          .filter((reg) => existsSync(reg.root))
          .sort((a, b) => a.slug.localeCompare(b.slug))
          .flatMap((reg) => {
            try {
              return [inspectProjectVaultSecrets(deps.home, reg.root, reg.slug)];
            } catch {
              return [];
            }
          });
        return { ok: true as const, projects };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async releaseSettingsRead(
      input: { projectRoot?: string; project?: string } = {},
      _context?: SurfaceCallContext,
    ) {
      const target = resolveActTarget(input, "read release settings");
      if (!target.ok) return target;
      try {
        const settings = await readReleaseSettingsViewForProject(target.project);
        return { ok: true as const, settings };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async releaseSettingsWrite(
      input: {
        projectRoot?: string;
        project?: string;
        mode?: ProjectReleaseMode;
        branch?: string | null;
        clearPendingRequest?: boolean;
        seat?: string;
      } = {},
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat = callerSeatOf(input, context);
      if (isProjectSeat(callerSeat)) {
        return failure(
          "seat-cannot-grant",
          `Seat ${callerSeat} cannot change Release settings; Release mode and Release branch are Owner-only.`,
        );
      }
      const target = resolveActTarget(input, "update release settings");
      if (!target.ok) return target;
      if (input.mode === undefined && input.branch === undefined && input.clearPendingRequest !== true) {
        return failure("invalid-release-settings", "pass mode, branch, or clearPendingRequest to update release settings");
      }
      try {
        const hadPending = readReleaseRequest(deps.stateDir, target.project.slug) !== undefined;
        if (input.mode !== undefined || input.branch !== undefined) {
          setProjectReleaseSettings(deps.stateDir, target.project.slug, {
            ...(input.mode !== undefined ? { mode: input.mode } : {}),
            ...(input.branch !== undefined ? { branch: input.branch } : {}),
          });
        }
        if (input.clearPendingRequest === true) {
          clearReleaseRequest(deps.stateDir, target.project.slug);
        }
        const droppedPendingRequest = hadPending && readReleaseRequest(deps.stateDir, target.project.slug) === undefined;
        const settings = await readReleaseSettingsViewForProject(target.project);
        log(
          `release-settings: ${target.project.slug} mode=${settings.mode} branch=${settings.resolvedBranch ?? "-"}${
            input.clearPendingRequest === true ? " clearPendingRequest=true" : ""
          }`,
        );
        return { ok: true as const, droppedPendingRequest, settings };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async storeReleaseRead(
      input: { projectRoot?: string; project?: string } = {},
      _context?: SurfaceCallContext,
    ) {
      const target = resolveActTarget(input, "read store release settings");
      if (!target.ok) return target;
      try {
        const settings = await readStoreReleaseViewForProject(target.project);
        return { ok: true as const, settings };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async storeReleaseWrite(
      input: {
        projectRoot?: string;
        project?: string;
        mode?: ProjectStoreReleaseMode;
        executionTarget?: StoreExecutionTarget;
        clearPendingRequest?: boolean;
        seat?: string;
      },
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat = callerSeatOf(input, context);
      if (isProjectSeat(callerSeat)) {
        return failure(
          "seat-cannot-grant",
          `Seat ${callerSeat} cannot change Store release settings; Store release settings are Owner-only.`,
        );
      }
      const target = resolveActTarget(input, "update store release settings");
      if (!target.ok) return target;
      if (input.mode === undefined && input.executionTarget === undefined && input.clearPendingRequest !== true) {
        return failure(
          "invalid-store-release-settings",
          "pass mode, executionTarget, or clearPendingRequest to update store release settings",
        );
      }
      try {
        if (input.executionTarget !== undefined) {
          writeReleaseLabProjectExecutionTarget(deps.home, target.project.slug, input.executionTarget);
          log(`store-release: ${target.project.slug} executionTarget=${input.executionTarget}`);
        }
        if (input.mode === undefined) {
          let droppedPendingRequest = false;
          if (input.clearPendingRequest === true) {
            const hadPending = readStoreReleaseRequest(deps.stateDir, target.project.slug) !== undefined;
            clearStoreReleaseRequest(deps.stateDir, target.project.slug);
            droppedPendingRequest = hadPending && readStoreReleaseRequest(deps.stateDir, target.project.slug) === undefined;
            log(`store-release: ${target.project.slug} clearPendingRequest=true dropped=${droppedPendingRequest}`);
          }
          const settings = await readStoreReleaseViewForProject(target.project);
          return {
            ok: true as const,
            droppedPendingRequest,
            settings,
            refreshedSeats: [] as SeatName[],
            supervisorNeedsHandoff: false,
          };
        }
        const hadPending = readStoreReleaseRequest(deps.stateDir, target.project.slug) !== undefined;
        const productForStore = findProductByProject(deps.stateDir, target.project.slug);
        let skipSupervisorHandoffPrompt = false;
        if (productForStore !== undefined) {
          const anchor = resolveSupervisorAnchorProject(target.project.slug, target.project.root);
          try {
            const liveSup = await seatOf(resolveDaemon(context), "supervisor", anchor.slug);
            if (liveSup !== undefined) {
              const family = resolveEffectiveProviderFamily(liveSup.provider, "supervisor", deps.stateDir, anchor.slug);
              skipSupervisorHandoffPrompt = DYNAMIC_TOOLS_LIST_CHANGED_PROVIDERS.has(family);
            }
          } catch {
            skipSupervisorHandoffPrompt = false;
          }
        }
        const res = await applyStoreReleaseModeWrite(target.project, input.mode, context, {
          skipSupervisorHandoffPrompt,
        });
        const { supervisorHandoffAgentId: _ignored, ...rpcRes } = res;
        if (input.clearPendingRequest === true && readStoreReleaseRequest(deps.stateDir, target.project.slug) !== undefined) {
          clearStoreReleaseRequest(deps.stateDir, target.project.slug);
          const settings = await readStoreReleaseViewForProject(target.project);
          return {
            ...rpcRes,
            droppedPendingRequest: hadPending && readStoreReleaseRequest(deps.stateDir, target.project.slug) === undefined,
            settings,
          };
        }
        return rpcRes;
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async storeReleaseStudioOpen(
      input: {
        projectRoot?: string;
        project?: string;
        runId?: string;
        tab?: "brand" | "screenshots";
      } = {},
      _context?: SurfaceCallContext,
    ) {
      const target = resolveActTarget(input, "open Store Asset Studio");
      if (!target.ok) return target;
      const canonicalRoot = realpathSafe(target.project.root);
      const requestedRunId = nonEmptyString(input.runId);
      const tab = input.tab;
      const defaultCommandHint = `release-lab studio --project ${JSON.stringify(target.project.root)} --slug ${JSON.stringify(target.project.slug)} --managed-by paseo-factory${requestedRunId !== undefined ? ` --run ${JSON.stringify(requestedRunId)}` : ""} --no-open --json`;

      const inFlight = inFlightStudioLaunches.get(canonicalRoot);
      if (inFlight !== undefined) {
        return inFlight;
      }

      const existing = activeStoreReleaseStudios.get(canonicalRoot);
      if (existing !== undefined) {
        if (requestedRunId === undefined || existing.runId === requestedRunId) {
          return {
            ok: true as const,
            url: existing.url,
            urls: existing.urls,
            commandHint: existing.commandHint,
          };
        }
        activeStoreReleaseStudios.delete(canonicalRoot);
        try {
          existing.stop();
        } catch {
          // ignore cleanup failure before restarting with a new runId
        }
      }

      const launchPromise = (async () => {
        const runnerBin = await resolveStoreReleaseRunnerBin(
          deps.home,
          deps.listPlugins ?? listDaemonPlugins,
        );
        if (runnerBin === null) {
          return failure(
            "runner-not-installed",
            "factory-release-lab companion plugin is not installed or enabled under <paseoHome>/plugins/factory-release-lab/.",
          );
        }

        if (deps.storeReleaseStudioLauncher !== undefined) {
          const launched = await deps.storeReleaseStudioLauncher({
            binPath: runnerBin.binPath,
            projectRoot: target.project.root,
            projectSlug: target.project.slug,
            managedBy: "paseo-factory",
            ...(requestedRunId !== undefined ? { runId: requestedRunId } : {}),
            ...(tab !== undefined ? { tab } : {}),
            paseoHome: deps.home,
          });
          if (!launched.ok) return launched;
          const urls = launched.urls.length > 0 ? launched.urls : [launched.url];
          const commandHint = nonEmptyString(launched.commandHint) ?? defaultCommandHint;
          activeStoreReleaseStudios.set(canonicalRoot, {
            url: launched.url,
            urls,
            commandHint,
            ...(requestedRunId !== undefined ? { runId: requestedRunId } : {}),
            stop: launched.stop ?? (() => {}),
          });
          return { ok: true as const, url: launched.url, urls, commandHint };
        }

        const args = [
          runnerBin.binPath,
          "studio",
          "--project",
          target.project.root,
          "--slug",
          target.project.slug,
          "--managed-by",
          "paseo-factory",
          ...(requestedRunId !== undefined ? ["--run", requestedRunId] : []),
          ...(tab !== undefined ? ["--tab", tab] : []),
          "--no-open",
          "--json",
        ];

        return await new Promise<
          | { ok: true; url: string; urls: string[]; commandHint: string }
          | { ok: false; code: string; error: string }
        >((resolvePromise) => {
          let settled = false;
          let stdoutBuf = "";
          let stderrBuf = "";
          let child: ReturnType<typeof spawn>;
          try {
            child = spawn(process.execPath, args, {
              cwd: target.project.root,
              env: {
                ...process.env,
                PASEO_HOME: deps.home,
                PATH: buildVaultPath(process.env.PATH ?? ""),
              },
              stdio: ["ignore", "pipe", "pipe"],
              detached: process.platform !== "win32",
              windowsHide: true,
            });
          } catch (err) {
            resolvePromise(
              failure(
                "studio-launch-failed",
                `failed to launch Store Asset Studio: ${messageOf(err)}`,
              ),
            );
            return;
          }

          const stopChild = () => {
            if (child.pid !== undefined && process.platform !== "win32") {
              try {
                process.kill(-child.pid, "SIGTERM");
              } catch {
                // ignore ESRCH
              }
            }
            try {
              child.kill("SIGTERM");
            } catch {
              // ignore already exited
            }
          };

          const startupTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            stopChild();
            resolvePromise(
              failure(
                "studio-start-timeout",
                "Store Asset Studio did not report a URL within 15s.",
              ),
            );
          }, 15_000);
          startupTimer.unref?.();

          const finishWithError = (code: string, error: string) => {
            if (settled) return;
            settled = true;
            clearTimeout(startupTimer);
            stopChild();
            resolvePromise(failure(code, error));
          };

          const tryParseStudioLine = (raw: string): boolean => {
            const trimmed = raw.trim();
            if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
            let parsed: Record<string, unknown>;
            try {
              const obj = JSON.parse(trimmed) as unknown;
              if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return false;
              parsed = obj as Record<string, unknown>;
            } catch {
              return false;
            }
            if (parsed.ok === false) {
              finishWithError(
                nonEmptyString(parsed.code) ?? "studio-launch-failed",
                nonEmptyString(parsed.error) ?? "Store Asset Studio exited with an error.",
              );
              return true;
            }
            const url = nonEmptyString(parsed.url);
            if (url === undefined) return false;
            const urls = Array.isArray(parsed.urls)
              ? parsed.urls
                  .map((u) => nonEmptyString(u))
                  .filter((u): u is string => u !== undefined)
              : [];
            const effectiveUrls = urls.length > 0 ? urls : [url];
            const commandHint = nonEmptyString(parsed.commandHint) ?? defaultCommandHint;

            if (settled) return true;
            settled = true;
            clearTimeout(startupTimer);
            const entry = {
              url,
              urls: effectiveUrls,
              commandHint,
              ...(requestedRunId !== undefined ? { runId: requestedRunId } : {}),
              stop: stopChild,
            };
            activeStoreReleaseStudios.set(canonicalRoot, entry);
            child.once("exit", () => {
              if (activeStoreReleaseStudios.get(canonicalRoot) === entry) {
                activeStoreReleaseStudios.delete(canonicalRoot);
              }
            });
            child.unref?.();
            resolvePromise({ ok: true as const, url, urls: effectiveUrls, commandHint });
            return true;
          };

          child.stdout?.on("data", (chunk: Buffer) => {
            stdoutBuf += chunk.toString("utf8");
            if (stdoutBuf.length > 256 * 1024) stdoutBuf = stdoutBuf.slice(-256 * 1024);
            for (const line of stdoutBuf.split(/\r?\n/)) {
              if (tryParseStudioLine(line)) return;
            }
            tryParseStudioLine(stdoutBuf);
          });

          child.stderr?.on("data", (chunk: Buffer) => {
            stderrBuf += chunk.toString("utf8");
            if (stderrBuf.length > 64 * 1024) stderrBuf = stderrBuf.slice(-64 * 1024);
          });

          child.on("error", (err) => {
            finishWithError("studio-launch-failed", `Store Asset Studio error: ${messageOf(err)}`);
          });

          child.on("exit", (code) => {
            if (settled) return;
            for (const line of stderrBuf.split(/\r?\n/)) {
              const trimmed = line.trim();
              if (!trimmed.startsWith("{")) continue;
              try {
                const errObj = JSON.parse(trimmed) as Record<string, unknown>;
                const failureObj =
                  errObj.failure !== null && typeof errObj.failure === "object"
                    ? (errObj.failure as Record<string, unknown>)
                    : errObj;
                const errCode = nonEmptyString(failureObj.code) ?? "studio-launch-failed";
                const errMsg = nonEmptyString(failureObj.message) ?? nonEmptyString(failureObj.error);
                if (errMsg !== undefined) {
                  finishWithError(errCode, errMsg);
                  return;
                }
              } catch {
                // ignore malformed stderr line
              }
            }
            finishWithError(
              "studio-launch-failed",
              stderrBuf.trim() || `Store Asset Studio exited early with code ${code ?? 1}.`,
            );
          });
        });
      })().finally(() => {
        if (inFlightStudioLaunches.get(canonicalRoot) === launchPromise) {
          inFlightStudioLaunches.delete(canonicalRoot);
        }
      });

      inFlightStudioLaunches.set(canonicalRoot, launchPromise);
      return launchPromise;
    },

    async storeReleaseAssetsPrep(
      input: { projectRoot?: string; project?: string } = {},
      context?: SurfaceCallContext,
    ) {
      const target = resolveActTarget(input, "prepare Store Assets");
      if (!target.ok) return target;
      const platforms = detectMobilePlatforms(target.project.root);
      const isMobile =
        platforms.length > 0 || existsSync(join(target.project.root, ".store-release", "manifest.json"));
      if (!isMobile) {
        return failure("not-mobile-project", "Store assets prep is only available for mobile Projects.");
      }
      const mode = readStoreReleaseSettings(deps.stateDir, target.project.slug).mode;
      const assetsStatus = inspectStoreAssetsStatus(target.project.root);
      const screenshotBrief = mode === "off" ? undefined : screenshotDecision(target.project.root, { target: "assets" });
      const modeStep =
        mode === "off"
          ? "4. If the `reviewer` finds visual defects, run at most 1 bounded `designer` polish pass and re-run `studio-preview --strict`. Since Store release mode is currently off, after Peer verification/studio-preview completes, report ready to the Owner so they can open Asset Studio directly from the Store Release card."
          : "4. If the `reviewer` finds visual defects, run at most 1 bounded `designer` polish pass and re-run `studio-preview --strict`. Once assets are authored and verified with `studio-preview --strict`, dispatch Lead with `storeRelease: { target: \"assets\" }` so Lead runs `lead_store_release({ action: \"assets\" })` (`screenshot-studio`) and surfaces the `store-assets-approval` Hole for Owner approval.";
      const directive = [
        `Store assets prep for mobile project \`${target.project.slug}\` (${target.project.root}, current assetsStatus=${assetsStatus}, storeReleaseMode=${mode}).`,
        "Coordinate a bounded Lead -> Peer (`designer`) -> read-only `reviewer` full-resolution vision verification loop following `/Users/andrewpham/.gemini/config/skills/mobile-store-release/SKILL.md`:",
        "1. **Creative `designer` wave (`disposition: \"designer\"`, `skills: [\"frontend-design\", \"mobile-store-release\"]`)**: Discover existing app icon / Feature Graphic first (`preserveExistingIcon: true` when live-on-store). Inspect **ALL** real raw screenshots under `.store-release/screenshots/raw/` (or `toolchain.screenshotOutputDir`) FIRST — verifying locale language match and rejecting splash/auth/permission-error/wizard-failure **and** Settings/Preferences/Guide/FAQ/Troubleshoot text-wall screens on **ALL slides (1–10)** — never crop blindly. Author `.store-release/art-direction.json`, seed culturally authentic story-driven demo data when capturing, and capture layered `<locale>/<rawFile>` active-feature/outcome shots (clean `9:41` status bar). Author 4–6 bespoke 2D `*.icon.html` tactile artboards (using `{{STUDIO_KIT_CSS}}` / `{{STUDIO_FILTERS_SVG}}` depth — zero flat `<rect>` clipart SVGs) in `.store-release/brand/candidates/`, an active repo-owned Custom Studio Theme under `.store-release/studio/templates/<theme-id>/` (`customThemeId` set in `asset-studio.json`, `>= 2` `slides/<archetype>.html` files or `{{ARCHETYPE}}` branching, headline scale `>= 0.070 * --canvas-width`, varied header hierarchy without 100% ALL-CAPS eyebrows, accessible WCAG contrast, **100% UI-Anchored Glance Law**: every slide template including `slides/bento-grid.html` MUST embed `{{DEVICE_FRAME_HTML}}` occupying `>= 60–75%` of the canvas with visible app navigation/controls — zero 0%-UI graphic posters and zero `>135%` raw crops stripping app chrome; `bento-grid` uses a single sleek horizontal row of `2–3` 2-tier metric pills with zero `subtitle` above a dominant `bottom-bleed`/`upright` device frame — plus bespoke `feature-graphic.html` when Android is enabled), and `.store-release/asset-studio.json` obeying the **1-Second Glance Law** across 100% of `manifest.locales`: 3–6 word headlines (`<= 7` EN / `<= 11` VI tokens), **omit `subheadline`s** (hard-banned with `callouts`/`bentoItems`/`proofCard`; `<= 6` words EN / `<= 8` VI card-free), total marketing copy `<= 13` words card-free / `<= 22` with cards EN (`<= 18`/`32` VI), 2-tier `html-card` glance chips (`title <= 5` words, zero sentence `subtitle`) or magnified `raw-crop` spotlights, and zero self-attributed `proofCard` quotes (zero placeholder boilerplate).",
        "2. **Deterministic strict check & `designer` full-res self-critique**: Run `node <release-lab>/bin/release-lab.mjs studio-preview --strict --project <root> --json` to enforce Tier 1 anti-uniformity/ui-anchor/glance-word-budget/custom-theme/icon-craft/contrast/callout/copy rules, then have the `designer` Peer visually inspect `store-simulation-sheet.png` **AND every full-resolution slide PNG in `fullResSlidePaths` plus `candidatePreviewPaths`** (applying the 1-Second / ~110pt Search Thumbnail Squint Test + Apple 2.3.3 app-in-use check) before committing and calling `agent_claim`.",
        "3. **Independent read-only `reviewer` full-res vision audit**: Dispatch a read-only `reviewer` peer to run `node <release-lab>/bin/release-lab.mjs studio-preview --strict --project . --out /tmp/preview-<task> --json` (read-only `--out` outside repo when gitignored `.store-release/screenshots/preview/` is absent) and visually inspect **`store-simulation-sheet.png` AND every full-resolution slide PNG (`fullResSlidePaths`) + `sharedRawLocaleFallbacks`** against `.store-release/art-direction.json`. Fail flat primitive clipart, uniform slide headers, wordy \"slideuments\" (2-line subheadlines, 4-line callouts), Settings/FAQ/Guide text-wall dumps, 0%-UI graphic posters, `>135%` chrome-stripping crops (Apple 2.3.3 / Play Metadata policy risk), disjointed white-on-dark bricks, self-attributed quotes, clipped `raw-crop` words, low-contrast kickers, Play `240x240` center play-button collisions, or wrong-locale/error raw screenshots as **BLOCKING** defects.",
        modeStep,
        ...(screenshotBrief ? [screenshotBrief] : []),
      ].join("\n");

      const anchor = resolveSupervisorAnchorProject(target.project.slug, target.project.root);
      const ensured = await serializeSeat(`${anchor.slug}:supervisor`, () =>
        ensureSeatUnlocked(
          "supervisor",
          { projectRoot: anchor.root, message: directive },
          context,
          { roleProvider: true },
        ),
      );
      if (!ensured.ok) return ensured;
      return {
        ok: true as const,
        agentId: ensured.agentId,
        created: ensured.created,
        slug: target.project.slug,
        projectRoot: target.project.root,
        mode,
        assetsStatus,
      };
    },

    async ensureSupervisorForStoreReleaseWakeup(input: {
      projectSlug: string;
      projectRoot: string;
    }) {
      const anchor = resolveSupervisorAnchorProject(input.projectSlug, input.projectRoot);
      const ensured = await serializeSeat(`${anchor.slug}:supervisor`, () =>
        ensureSeatUnlocked(
          "supervisor",
          { projectRoot: anchor.root },
          undefined,
          { roleProvider: true },
        ),
      );
      if (!ensured.ok) {
        return {
          ok: false as const,
          code: ensured.code,
          error: ensured.error,
          anchorSlug: anchor.slug,
          anchorRoot: anchor.root,
        };
      }
      return {
        ok: true as const,
        agentId: ensured.agentId,
        created: ensured.created,
        anchorSlug: anchor.slug,
        anchorRoot: anchor.root,
      };
    },

    stop(): void {
      offStateHub?.();
      snapshotCache.invalidateAll();
      for (const [key, studio] of [...activeStoreReleaseStudios.entries()]) {
        activeStoreReleaseStudios.delete(key);
        try {
          studio.stop();
        } catch {
          // ignore cleanup failure during shutdown
        }
      }
    },

    async setupProposalApprove(
      input: { projectRoot?: string; project?: string; proposalId: string; actionsHash?: string; seat?: string },
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat = callerSeatOf(input, context);
      if (isProjectSeat(callerSeat)) {
        return failure(
          "seat-cannot-grant",
          `Seat ${callerSeat} cannot approve a Setup Proposal; Setup Proposal approval is Owner-only.`,
        );
      }
      const target = resolveActTarget(input, "approve setup proposal");
      if (!target.ok) return target;
      const proposalId = typeof input?.proposalId === "string" ? input.proposalId.trim() : "";
      if (proposalId === "") {
        return failure("setup-proposal-stale", "Setup proposal ID is required.");
      }

      let existing: SetupProposalRecord | undefined;
      try {
        existing = recoverInterruptedSetupProposal(deps.stateDir, target.project.slug, activeSetupProposalRuns);
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
      if (existing === undefined || existing.id !== proposalId) {
        return failure(
          "setup-proposal-stale",
          `Setup proposal "${proposalId}" is missing or has been superseded.`,
        );
      }
      if (input.actionsHash !== undefined && input.actionsHash.trim() !== existing.actionsHash) {
        return failure(
          "setup-proposal-stale",
          "Setup proposal contents changed before approval; review the latest proposal.",
        );
      }
      if (existing.status === "applying" || activeSetupProposalRuns.has(target.project.slug)) {
        return failure(
          "setup-proposal-busy",
          `Setup proposal "${existing.id}" is already being applied for ${target.project.slug}.`,
        );
      }

      activeSetupProposalRuns.set(target.project.slug, existing.id);
      try {
        const applyingRecord: SetupProposalRecord = {
          ...existing,
          status: "applying",
          updatedAt: new Date().toISOString(),
        };
        writeSetupProposal(deps.stateDir, target.project.slug, applyingRecord);
        deps.onStateChange?.({
          handler: "setupProposalApprove.applying",
          projectSlug: target.project.slug,
          projectRoot: target.project.root,
        });

        const anchor = resolveSupervisorAnchorProject(target.project.slug, target.project.root);
        let liveSupervisor: SurfaceAgentSnapshot | undefined;
        let supportsLiveToolsListChanged = false;
        try {
          liveSupervisor = await seatOf(resolveDaemon(context), "supervisor", anchor.slug);
          if (liveSupervisor !== undefined) {
            const family = resolveEffectiveProviderFamily(
              liveSupervisor.provider,
              "supervisor",
              deps.stateDir,
              anchor.slug,
            );
            supportsLiveToolsListChanged = DYNAMIC_TOOLS_LIST_CHANGED_PROVIDERS.has(family);
          }
        } catch (err) {
          log(`setup-proposal: could not inspect Supervisor provider for ${anchor.slug} (${messageOf(err)})`);
        }

        let refreshedSeats: SeatName[] = [];
        let supervisorNeedsHandoff = false;
        let supervisorHandoffAgentId: string | undefined;
        if (
          existing.supervisorHandoffAgentId !== undefined &&
          liveSupervisor !== undefined &&
          liveSupervisor.id === existing.supervisorHandoffAgentId &&
          !supportsLiveToolsListChanged
        ) {
          supervisorNeedsHandoff = true;
          supervisorHandoffAgentId = existing.supervisorHandoffAgentId;
        }

        const runnerDeps: FactorySetupRunnerDeps = {
          stateDir: deps.stateDir,
          home: deps.home,
          userHome: resolveSurfaceUserHome(),
          factory: deps.factory,
          ...(deps.registry !== undefined ? { registry: deps.registry } : {}),
          daemon: () => resolveDaemon(context),
          ...(deps.listPlugins !== undefined ? { listPlugins: deps.listPlugins } : {}),
          ...(deps.installPlugin !== undefined ? { installPlugin: deps.installPlugin } : {}),
          ...(deps.vaultRunner !== undefined ? { vaultRunner: deps.vaultRunner } : {}),
          ...(deps.companionToolRunner !== undefined ? { companionToolRunner: deps.companionToolRunner } : {}),
          ...(deps.productService !== undefined ? { productService: deps.productService } : {}),
          ...(deps.docsAlignmentRunner !== undefined
            ? {
                runDocsAlignment: (alignInput) => deps.docsAlignmentRunner!.run(alignInput),
                isDocsAlignmentRunActive: deps.docsAlignmentRunner.isRunActive,
              }
            : {}),
          activeProposalRuns: activeSetupProposalRuns,
          onLog: log,
        };

        const applied = await applySetupProposalSteps(runnerDeps, target.project, applyingRecord, {
          installCompanion: async ({ id }) => {
            const res = await handlers.pluginsInstall({ target: id }, context);
            if (!res.ok) throw new FactoryError(res.code, res.error);
            return res.summary;
          },
          applyReleaseMode: async ({ project: p, mode, branch }) => {
            const res = await handlers.releaseSettingsWrite(
              {
                projectRoot: p.root,
                mode,
                ...(branch !== undefined ? { branch } : {}),
              },
              context,
            );
            if (!res.ok) throw new FactoryError(res.code, res.error);
            return `Set Release mode to ${res.settings.mode}${res.settings.branch ? ` (branch ${res.settings.branch})` : ""}`;
          },
          applyStoreReleaseMode: async ({ project: p, mode }) => {
            const res = await applyStoreReleaseModeWrite(p, mode, context, {
              skipSupervisorHandoffPrompt: supportsLiveToolsListChanged,
            });
            refreshedSeats = res.refreshedSeats;
            supervisorNeedsHandoff = res.supervisorNeedsHandoff;
            supervisorHandoffAgentId = res.supervisorHandoffAgentId;
            return `Set Store release mode to ${res.settings.mode}`;
          },
          applyStoreExecutionTarget: async ({ project: p, target }) => {
            writeReleaseLabProjectExecutionTarget(deps.home, p.slug, target);
            log(`store-release: ${p.slug} executionTarget=${target} (via Setup Proposal)`);
            return `Set Store execution target to ${target}`;
          },
          applySkillPack: async ({ project: p, pack, enabled }) => {
            const res = await handlers.skillsTogglePack({ projectRoot: p.root, pack, enabled });
            if (!res.ok) throw new FactoryError(res.code, res.error);
            return res.summary;
          },
          applyHelperMcp: async ({ name, enabled }) => {
            const res = await handlers.helperMcpsSetEnabled({ name, enabled });
            if (!res.ok) throw new FactoryError(res.code, res.error);
            return `Helper MCP ${name} ${enabled ? "enabled" : "disabled"} (machine-wide)`;
          },
          ...(deps.productService !== undefined
            ? {
                setProductMemberContract: async ({ project: p, action }) => {
                  const prod = findProductByProject(deps.stateDir, p.slug);
                  if (prod === undefined) {
                    throw new FactoryError("not-in-product", `Project "${p.slug}" does not belong to a Multi-Repo Product.`);
                  }
                  const updated = await deps.productService!.setProductMemberContract({
                    product: prod.slug,
                    project: action.project,
                    ...(action.role !== undefined ? { role: action.role } : {}),
                    ...(action.dependsOn !== undefined ? { dependsOn: action.dependsOn } : {}),
                    ...(action.contractPaths !== undefined ? { contractPaths: action.contractPaths } : {}),
                    ...(action.contractPolicy !== undefined ? { contractPolicy: action.contractPolicy } : {}),
                  });
                  return updated.summary;
                },
              }
            : {}),
          onStepDone: (checkpointSteps) => {
            writeSetupProposal(deps.stateDir, target.project.slug, {
              ...applyingRecord,
              steps: checkpointSteps,
              updatedAt: new Date().toISOString(),
            });
          },
        });

        if (!applied.ok) {
          const { supervisorHandoffAgentId: _staleSupervisorHandoffAgentId, ...failedBase } = applyingRecord;
          const failedRecord: SetupProposalRecord = {
            ...failedBase,
            status: "failed",
            ...(supervisorHandoffAgentId !== undefined ? { supervisorHandoffAgentId } : {}),
            steps: applied.steps,
            updatedAt: new Date().toISOString(),
          };
          writeSetupProposal(deps.stateDir, target.project.slug, failedRecord);
          appendSetupAudit(deps.stateDir, target.project.slug, {
            projectSlug: target.project.slug,
            proposalId: existing.id,
            actionsHash: existing.actionsHash,
            tier: 2,
            actor: "owner-approved",
            reason: existing.reason,
            steps: applied.steps,
          });
          const failedStep = applied.steps[applied.failedIndex];
          const stepLabel = failedStep
            ? `[${classifySetupActionScope(failedStep.action)}] ${formatSetupActionLabel(failedStep.action)}`
            : `step ${applied.failedIndex + 1}`;
          const completedLines = applied.steps
            .filter((step) => step.status === "done")
            .map(
              (step) =>
                `- [done] [${classifySetupActionScope(step.action)}] ${formatSetupActionLabel(step.action)}${step.summary ? `: ${step.summary}` : ""}`,
            );
          const failureNotice = [
            `[Setup Proposal failed] proposalId=${existing.id} failedAt="${stepLabel}" (${applied.code}): ${applied.error}`,
            ...(completedLines.length > 0 ? ["Completed before failure:", ...completedLines] : []),
            "The Owner can click Retry (resuming from the failed step) or Dismiss in Needs you.",
          ].join("\n");
          try {
            const failureRequestId = `setup-proposal:${existing.id}:failed:${applied.failedIndex}:${Date.now()}-${randomUUID().slice(0, 8)}`;
            await deps.notifySupervisorSetup?.(anchor.slug, failureRequestId, failureNotice);
          } catch (notifyErr) {
            log(`setup-proposal: failed to notify Supervisor of failure for ${anchor.slug} (${messageOf(notifyErr)})`);
          }
          return failure(applied.code, applied.error);
        }

        clearSetupProposal(deps.stateDir, target.project.slug);
        appendSetupAudit(deps.stateDir, target.project.slug, {
          projectSlug: target.project.slug,
          proposalId: existing.id,
          actionsHash: existing.actionsHash,
          tier: 2,
          actor: "owner-approved",
          reason: existing.reason,
          steps: applied.steps,
        });

        const afterCapability = resolveEffectiveSupervisorStoreReleaseCapability(
          deps.stateDir,
          target.project.slug,
          target.project.root,
        );
        const stepLines = applied.steps.map(
          (step) =>
            `- [${classifySetupActionScope(step.action)}] ${formatSetupActionLabel(step.action)}: ${step.summary ?? "done"}`,
        );
        const wakeupLines = [
          `[Setup Proposal approved & applied] proposalId=${existing.id}`,
          ...stepLines,
        ];
        if (afterCapability.supervisorTier === "full") {
          wakeupLines.push(
            "",
            supervisorNeedsHandoff
              ? "Unlocked capability status: Store release is active (static MCP client fallback: supervisorNeedsHandoff=true; the Owner can hand off Supervisor if cached tools do not appear, while Lead refreshes automatically)."
              : supportsLiveToolsListChanged
                ? "Unlocked capability status: Store release is now active live in this session (`supervisor_dispatch_lead({ message, storeRelease: { target, platforms?, resumeRunId?, resolution? } })` and `supervisor_record_store_note` unlocked via `notifications/tools/list_changed`)."
                : "Unlocked capability status: Store release is active for this Project (no Supervisor handoff required; if a static MCP Supervisor session does not see Store release tools, hand off Supervisor).",
            SUPERVISOR_STORE_RELEASE_BOUNDARY,
          );
        }
        try {
          await deps.notifySupervisorSetup?.(
            anchor.slug,
            `setup-proposal:${existing.id}:approved`,
            wakeupLines.join("\n"),
          );
        } catch (notifyErr) {
          log(`setup-proposal: failed to notify Supervisor of approval for ${anchor.slug} (${messageOf(notifyErr)})`);
        }

        const summary = `Applied Setup Proposal (${applied.steps.length} step(s)) for ${target.project.slug}.`;
        log(`setup-proposal: approved and applied ${existing.id} for ${target.project.slug}`);
        return {
          ok: true as const,
          project: target.project.slug,
          projectRoot: target.project.root,
          proposalId: existing.id,
          actionsHash: existing.actionsHash,
          applied: true as const,
          steps: applied.steps,
          ...(refreshedSeats.length > 0 ? { refreshedSeats } : {}),
          supervisorNeedsHandoff,
          summary,
        };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      } finally {
        if (activeSetupProposalRuns.get(target.project.slug) === existing.id) {
          activeSetupProposalRuns.delete(target.project.slug);
        }
      }
    },

    async setupProposalDecline(
      input: { projectRoot?: string; project?: string; proposalId: string; seat?: string },
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat = callerSeatOf(input, context);
      if (isProjectSeat(callerSeat)) {
        return failure(
          "seat-cannot-grant",
          `Seat ${callerSeat} cannot decline a Setup Proposal; Setup Proposal decisions are Owner-only.`,
        );
      }
      const target = resolveActTarget(input, "decline setup proposal");
      if (!target.ok) return target;
      const proposalId = typeof input?.proposalId === "string" ? input.proposalId.trim() : "";
      if (proposalId === "") {
        return failure("setup-proposal-stale", "Setup proposal ID is required.");
      }
      try {
        const existing = recoverInterruptedSetupProposal(deps.stateDir, target.project.slug, activeSetupProposalRuns);
        if (existing === undefined || existing.id !== proposalId) {
          return failure(
            "setup-proposal-stale",
            `Setup proposal "${proposalId}" is missing or has been superseded.`,
          );
        }
        if (existing.status === "applying" || activeSetupProposalRuns.has(target.project.slug)) {
          return failure(
            "setup-proposal-busy",
            `Setup proposal "${existing.id}" is currently applying for ${target.project.slug}.`,
          );
        }
        clearSetupProposal(deps.stateDir, target.project.slug);
        appendSetupAudit(deps.stateDir, target.project.slug, {
          projectSlug: target.project.slug,
          proposalId: existing.id,
          actionsHash: existing.actionsHash,
          tier: 2,
          actor: "owner-declined",
          reason: existing.reason,
          steps: existing.steps,
        });
        const declineText = [
          `[Setup Proposal declined] proposalId=${existing.id}`,
          `Reason requested: ${existing.reason}`,
          "The Owner declined this Setup Proposal in Needs you. Adjust your plan or ask the Owner how they want to proceed.",
        ].join("\n");
        const anchor = resolveSupervisorAnchorProject(target.project.slug, target.project.root);
        try {
          await deps.notifySupervisorSetup?.(
            anchor.slug,
            `setup-proposal:${existing.id}:declined`,
            declineText,
          );
        } catch (notifyErr) {
          log(`setup-proposal: failed to notify Supervisor of decline for ${anchor.slug} (${messageOf(notifyErr)})`);
        }
        const summary = `Declined Setup Proposal ${existing.id} for ${target.project.slug}.`;
        log(`setup-proposal: declined ${existing.id} for ${target.project.slug}`);
        return {
          ok: true as const,
          project: target.project.slug,
          projectRoot: target.project.root,
          proposalId: existing.id,
          summary,
        };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async setupProposalDismiss(
      input: { projectRoot?: string; project?: string; proposalId: string; seat?: string },
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat = callerSeatOf(input, context);
      if (isProjectSeat(callerSeat)) {
        return failure(
          "seat-cannot-grant",
          `Seat ${callerSeat} cannot dismiss a Setup Proposal; Setup Proposal decisions are Owner-only.`,
        );
      }
      const target = resolveActTarget(input, "dismiss setup proposal");
      if (!target.ok) return target;
      const proposalId = typeof input?.proposalId === "string" ? input.proposalId.trim() : "";
      if (proposalId === "") {
        return failure("setup-proposal-stale", "Setup proposal ID is required.");
      }
      try {
        const existing = recoverInterruptedSetupProposal(deps.stateDir, target.project.slug, activeSetupProposalRuns);
        if (existing === undefined || existing.id !== proposalId) {
          return failure(
            "setup-proposal-stale",
            `Setup proposal "${proposalId}" is missing or has been superseded.`,
          );
        }
        if (existing.status === "applying" || activeSetupProposalRuns.has(target.project.slug)) {
          return failure(
            "setup-proposal-busy",
            `Setup proposal "${existing.id}" is currently applying for ${target.project.slug}.`,
          );
        }
        clearSetupProposal(deps.stateDir, target.project.slug);
        appendSetupAudit(deps.stateDir, target.project.slug, {
          projectSlug: target.project.slug,
          proposalId: existing.id,
          actionsHash: existing.actionsHash,
          tier: 2,
          actor: "owner-dismissed",
          reason: existing.reason,
          steps: existing.steps,
        });
        const summary = `Dismissed Setup Proposal ${existing.id} for ${target.project.slug}.`;
        log(`setup-proposal: dismissed ${existing.id} for ${target.project.slug}`);
        return {
          ok: true as const,
          project: target.project.slug,
          projectRoot: target.project.root,
          proposalId: existing.id,
          summary,
        };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async githubPublishPreflight(
      input: { projectRoot?: string; project?: string } = {},
      _context?: SurfaceCallContext,
    ) {
      const target = resolveActTarget(input, "inspect GitHub publish preflight");
      if (!target.ok) return target;
      const runner = deps.vaultRunner ?? builtinVaultRunner;
      try {
        const remoteUrl = await runTextOrNull(runner, "git", ["remote", "get-url", "origin"], target.project.root);
        const ghAuth = await probeGhAuth(deps.vaultRunner);
        const owners = ghAuth.ghAuthenticated
          ? await probeGhOwners(deps.vaultRunner, ghAuth.ghUser)
          : [];

        const sensitiveFiles = await scanTrackedSensitiveFiles(runner, target.project.root);
        const statusOut = await runTextOrNull(runner, "git", ["status", "--porcelain"], target.project.root);
        return {
          ok: true as const,
          project: target.project.slug,
          projectRoot: target.project.root,
          originPresent: remoteUrl !== null,
          gh: {
            installed: ghAuth.ghInstalled,
            authenticated: ghAuth.ghAuthenticated,
            user: ghAuth.ghUser,
          },
          owners,
          defaultOwner: owners[0] ?? ghAuth.ghUser ?? null,
          defaultName: basename(target.project.root) || target.project.slug,
          sensitiveFiles,
          hasUncommittedChanges: statusOut !== null,
          commitHistoryNotScannedNote: "Commit history is not scanned for past secrets — only tracked files at HEAD are checked.",
        };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async githubPublish(
      input: {
        projectRoot?: string;
        project?: string;
        owner: string;
        name: string;
        description?: string;
        visibility: "private" | "public";
        confirmPublicName?: string;
        allowSensitiveFiles?: boolean;
        seat?: string;
      },
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat = callerSeatOf(input, context);
      if (isProjectSeat(callerSeat)) {
        return failure(
          "seat-cannot-publish",
          `Seat ${callerSeat} cannot publish a repository to GitHub; GitHub publish is Owner-only.`,
        );
      }
      const target = resolveActTarget(input, "publish repository to GitHub");
      if (!target.ok) return target;
      const runner = deps.vaultRunner ?? builtinVaultRunner;

      const owner = input.owner.trim();
      const name = input.name.trim();
      const description = typeof input.description === "string" ? input.description.trim() : "";
      if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(name)) {
        return failure("invalid-publish-target", "Owner and repository name must use valid GitHub characters.");
      }
      const slug = `${owner}/${name}`;

      try {
        const existingOrigin = await runTextOrNull(runner, "git", ["remote", "get-url", "origin"], target.project.root);
        if (existingOrigin !== null) {
          return failure("origin-already-configured", `Project already has an origin remote (${existingOrigin}).`);
        }

        const ghAuth = await probeGhAuth(deps.vaultRunner);
        if (!ghAuth.ghInstalled) {
          return failure("gh-unavailable", "GitHub CLI (`gh`) is required to publish repositories.");
        }
        if (!ghAuth.ghAuthenticated) {
          return failure("gh-unauthenticated", "Run `gh auth login --web -p https` to sign in to GitHub first.");
        }

        const headCommit = await runTextOrNull(runner, "git", ["rev-parse", "--verify", "HEAD"], target.project.root);
        if (headCommit === null) {
          return failure("no-commits", "Create an initial commit before publishing to GitHub.");
        }

        if (input.visibility === "public") {
          const sensitiveFiles = await scanTrackedSensitiveFiles(runner, target.project.root);
          if (sensitiveFiles.length > 0 && input.allowSensitiveFiles !== true) {
            return failure(
              "sensitive-files-present",
              `Tracked sensitive files detected (${sensitiveFiles.join(", ")}). Confirm override to include them when publishing as Public.`,
            );
          }

          if ((input.confirmPublicName?.trim() ?? "") !== name) {
            return failure(
              "public-confirmation-required",
              `Type "${name}" to confirm publishing a Public repository.`,
            );
          }
        }

        const outBuf = await runner({
          command: "gh",
          args: [
            "repo",
            "create",
            slug,
            input.visibility === "public" ? "--public" : "--private",
            ...(description !== "" ? ["--description", description] : []),
            `--source=${target.project.root}`,
            "--remote=origin",
            "--push",
          ],
          cwd: target.project.root,
        });
        const stdoutText = outBuf.toString("utf8").trim();
        const urlMatch = /https:\/\/github\.com\/[^\s]+/.exec(stdoutText);
        const settings = await readReleaseSettingsViewForProject(target.project);
        const remoteUrl = settings.origin?.remoteUrl ?? `https://github.com/${slug}.git`;
        const resolvedSlug = settings.origin?.slug ?? slug;
        const resolvedVisibility = settings.origin?.visibility ?? input.visibility;
        log(`github-publish: ${target.project.slug} -> ${resolvedSlug} (${resolvedVisibility})`);
        return {
          ok: true as const,
          slug: resolvedSlug,
          remoteUrl,
          visibility: resolvedVisibility,
          url: urlMatch?.[0] ?? `https://github.com/${resolvedSlug}`,
          settings,
        };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async peerResume(
      input: { projectRoot?: string; project?: string; task: string; note?: string; message?: string },
      context?: SurfaceCallContext,
    ) {
      const target = resolveActTarget(input, "resume peer");
      if (!target.ok) return target;
      const task = typeof input?.task === "string" ? input.task.trim() : "";
      if (task === "") return failure("invalid-task", "task is required");
      const ownerFactory = factoryForSlug(target.project.slug);
      const events = projectOwnAndTaskEventsOf(
        { factory: ownerFactory, ...(deps.registry === undefined ? {} : { registry: deps.registry }) },
        deps.stateDir,
        target.project.slug,
        target.project.root,
      );
      const projected = projectTask(events, task);
      if (projected.contract === undefined) return failure("unknown-task", `task ${task} has no Contract`);
      if (projected.acceptance !== undefined && projected.settled) {
        return failure("already-accepted", `task ${task} is already accepted`);
      }
      if (projected.closed !== undefined) return failure("already-closed", `task ${task} is closed`);
      const daemon = resolveDaemon(context);
      let live: SurfaceAgentSnapshot[];
      try {
        const listed = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
        live = listed.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null);
      } catch (err) {
        return failure("daemon-unavailable", `cannot inspect live Peers: ${messageOf(err)}`);
      }
      const watchdog = typeof deps.peerWatchdog === "function" ? deps.peerWatchdog() : deps.peerWatchdog;
      const custom = (input.message ?? input.note ?? "").trim();
      const safeTaskOk = safeId(task) && !task.includes("..");
      const revivablePeer = safeTaskOk ? readRevivablePeer(deps.stateDir, target.project.slug, task) : undefined;
      const peer = boundTaskPeers({ stateDir: deps.stateDir, slug: target.project.slug, task, events, live })[0];
      if (peer !== undefined && revivablePeer !== undefined) {
        clearRevivablePeer(deps.stateDir, target.project.slug, task);
      }
      if (peer === undefined && revivablePeer !== undefined) {
        if (watchdog !== undefined) {
          const reopened = await watchdog.reopenRevivablePeer({
            slug: target.project.slug,
            task,
            ...(custom !== "" ? { message: custom } : {}),
          });
          if (!reopened.ok) return failure(reopened.code, reopened.error);
          clearRevivablePeer(deps.stateDir, target.project.slug, task);
          return {
            ok: true as const,
            project: target.project.slug,
            task,
            agentId: reopened.agentId,
            reopened: true as const,
            fallbackReplaced: reopened.fallbackReplaced,
            summary: reopened.summary,
          };
        }
        const fallbackWt = taskWorktreePath(deps.stateDir, target.project.slug, task);
        const worktree = ownerFactory.worktreeFor(task) ?? (existsSync(fallbackWt) ? fallbackWt : revivablePeer.cwd || target.project.root);
        const lanes = loadLanes(deps.stateDir, target.project.slug);
        const providers = await bestEffortProviders(daemon);
        const targetLane = lanes.ok ? sanitizeLaneWithProviders(lanes.lanes.worker, providers) : revivablePeer.provider;
        const parsedTarget = parseLane(targetLane);
        const targetProvider = parsedTarget?.provider ?? targetLane;
        const targetFamily = resolveEffectiveProviderFamily(targetProvider, "agent", deps.stateDir, target.project.slug);
        if (
          deps.reviveBridge !== undefined &&
          revivablePeer.persistence !== null &&
          targetFamily === revivablePeer.providerFamily
        ) {
          const attempt = await attemptSeatReviveViaBridge({
            daemon,
            record: revivablePeer,
            projectSlug: target.project.slug,
            seatKind: "peer",
            root: target.project.root,
            targetLane,
            cwdOverride: worktree,
            labels: { ...revivablePeer.labels, seat: "agent", project: target.project.slug, task },
          });
          if (attempt.ok) {
            clearRevivablePeer(deps.stateDir, target.project.slug, task);
            const prompt = custom !== "" ? custom : revivablePeer.wasRunningAtArchive ? "[Session reopened after UI close]" : undefined;
            if (prompt !== undefined) {
              try {
                await daemon.agents.ref(attempt.agent.id).send(prompt);
              } catch {
                // best-effort post-revive message
              }
            }
            return {
              ok: true as const,
              project: target.project.slug,
              task,
              agentId: attempt.agent.id,
              reopened: true as const,
              fallbackReplaced: false,
              summary: `Reopened Peer ${attempt.agent.id} on Task ${task}`,
            };
          }
        }
        clearRevivablePeer(deps.stateDir, target.project.slug, task);
        const config =
          parsedTarget?.thinking !== undefined
            ? { provider: `${parsedTarget.provider}/${parsedTarget.model}`, thinkingOptionId: parsedTarget.thinking }
            : { provider: targetLane };
        let createdHandle: { id: string };
        try {
          createdHandle = await daemon.agents.create({
            config,
            cwd: worktree,
            title: revivablePeer.title ?? `Peer · ${task}`,
            labels: { seat: "agent", project: target.project.slug, task },
          });
        } catch (err) {
          return failure("create-failed", `reopening Peer for Task ${task} failed: ${messageOf(err)}`);
        }
        let handoverText = "";
        try {
          handoverText = readFileSync(join(projectStateDir(deps.stateDir, target.project.slug), `peer-handoff-${task}.md`), "utf8").trim();
        } catch {
          // optional handover file
        }
        const replacementPrompt = [
          `Owner reopened Task ${task} after the previous Peer session closed.`,
          ...(handoverText !== "" ? [`Prior Peer handover:\n\n${handoverText}`] : []),
          ...(custom !== "" ? [`Owner note: ${custom}`] : []),
        ].join("\n\n");
        try {
          await daemon.agents.ref(createdHandle.id).send(replacementPrompt);
        } catch {
          // best-effort initial send
        }
        return {
          ok: true as const,
          project: target.project.slug,
          task,
          agentId: createdHandle.id,
          reopened: true as const,
          fallbackReplaced: true,
          summary: `Reopened Task ${task} with replacement Peer ${createdHandle.id}`,
        };
      }
      if (peer === undefined) return failure("peer-unavailable", `Task ${task} has no live Peer`);
      if (peer.status === "error") {
        return failure("peer-unavailable", `Peer ${peer.id} is in error state and cannot be resumed`);
      }
      if (watchdog !== undefined) {
        watchdog.resumePeer({ slug: target.project.slug, task, agentId: peer.id });
      } else {
        const tsIso = new Date().toISOString();
        const existing = readPeerWatchdogState(deps.stateDir, target.project.slug, task);
        const epochId = existing?.epochId ?? projected.contract.event_id ?? String(projected.contract.seq);
        const attempt = projected.currentAttempt?.attempt ?? projected.attempts.at(-1)?.attempt ?? existing?.attempt ?? 0;
        atomicJson(peerWatchdogPath(deps.stateDir, target.project.slug, task), {
          version: 1,
          task,
          epochId,
          attempt,
          agentId: peer.id,
          nudgeCount: existing?.nudgeCount ?? 0,
          lastNudgeAt: existing?.lastNudgeAt ?? null,
          lastTimelineSeq: existing?.lastTimelineSeq ?? null,
          lastGrowthAt: tsIso,
          denialNudgeDispatched: existing?.denialNudgeDispatched ?? false,
          denialNudgeAt: existing?.denialNudgeAt ?? null,
          watchdogStopping: false,
          pausedByOwner: false,
          pausedAt: null,
          handedBackAt: null,
          updatedAt: tsIso,
        });
      }
      const prompt =
        custom !== ""
          ? custom
          : `Owner resumed your session for Task ${task}. Continue working on your Task and call \`agent_claim\` when ready (or \`agent_ask\` if blocked).`;
      try {
        await daemon.agents.ref(peer.id).send(prompt);
      } catch (err) {
        return failure("peer-send-failed", `could not send resume prompt to Peer ${peer.id}: ${messageOf(err)}`);
      }
      return {
        ok: true as const,
        project: target.project.slug,
        task,
        agentId: peer.id,
        summary: `Resumed Peer ${peer.id} on Task ${task}`,
      };
    },

    async peerHandBack(
      input: { projectRoot?: string; project?: string; task: string; note?: string; message?: string },
      context?: SurfaceCallContext,
    ) {
      const target = resolveActTarget(input, "hand peer back to Lead");
      if (!target.ok) return target;
      const task = typeof input?.task === "string" ? input.task.trim() : "";
      if (task === "") return failure("invalid-task", "task is required");
      const ownerFactory = factoryForSlug(target.project.slug);
      const events = projectOwnAndTaskEventsOf(
        { factory: ownerFactory, ...(deps.registry === undefined ? {} : { registry: deps.registry }) },
        deps.stateDir,
        target.project.slug,
        target.project.root,
      );
      const projected = projectTask(events, task);
      if (projected.contract === undefined) return failure("unknown-task", `task ${task} has no Contract`);
      if (projected.acceptance !== undefined && projected.settled) {
        return failure("already-accepted", `task ${task} is already accepted`);
      }
      if (projected.closed !== undefined) return failure("already-closed", `task ${task} is closed`);
      const fallbackWt = taskWorktreePath(deps.stateDir, target.project.slug, task);
      const rawWorktree = ownerFactory.worktreeFor(task) ?? (existsSync(fallbackWt) ? fallbackWt : undefined);
      const worktree = rawWorktree !== undefined && existsSync(rawWorktree) ? rawWorktree : null;

      let branch: string | null = null;
      let commitsAhead = 0;
      let dirtyFiles: string[] = [];
      let statusShort = "(no worktree)";
      if (worktree !== null) {
        const execFileAsync = promisify(execFile);
        const runGit = async (args: string[]): Promise<string | null> => {
          try {
            const { stdout } = await execFileAsync("git", args, { cwd: worktree, encoding: "utf8", timeout: 5_000, maxBuffer: 1024 * 1024 });
            return stdout.trimEnd();
          } catch {
            return null;
          }
        };
        const branchOut = await runGit(["branch", "--show-current"]);
        branch = branchOut !== null && branchOut.trim() !== "" ? branchOut.trim() : null;
        const statusOut = await runGit(["status", "--short"]);
        if (statusOut !== null) {
          dirtyFiles = statusOut.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
          statusShort = dirtyFiles.length > 0 ? dirtyFiles.join("\n") : "(clean)";
        } else {
          statusShort = "(git status unavailable)";
        }
        const base = projected.contract.base?.trim();
        const countArgs = base ? ["rev-list", "--count", `${base}..HEAD`] : ["rev-list", "--count", "HEAD"];
        const countOut = await runGit(countArgs);
        if (countOut !== null) {
          const parsedCount = Number.parseInt(countOut.trim(), 10);
          if (Number.isFinite(parsedCount) && parsedCount >= 0) commitsAhead = parsedCount;
        }
      }

      let livePeerId: string | undefined;
      try {
        const daemon = resolveDaemon(context);
        const listed = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
        const live = listed.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null);
        livePeerId = boundTaskPeers({ stateDir: deps.stateDir, slug: target.project.slug, task, events, live })[0]?.id;
      } catch {
        // best-effort live Peer id lookup for the Lead notice
      }

      const safeTaskOk = safeId(task) && !task.includes("..");
      const revivablePeer = safeTaskOk ? readRevivablePeer(deps.stateDir, target.project.slug, task) : undefined;
      const peerAgentId = livePeerId ?? revivablePeer?.agentId;

      const watchdog = typeof deps.peerWatchdog === "function" ? deps.peerWatchdog() : deps.peerWatchdog;
      if (watchdog !== undefined) {
        watchdog.markHandedBack({ slug: target.project.slug, task, ...(peerAgentId !== undefined ? { agentId: peerAgentId } : {}) });
      } else {
        const tsIso = new Date().toISOString();
        const existing = readPeerWatchdogState(deps.stateDir, target.project.slug, task);
        const epochId = existing?.epochId ?? projected.contract.event_id ?? String(projected.contract.seq);
        const attempt = projected.currentAttempt?.attempt ?? projected.attempts.at(-1)?.attempt ?? existing?.attempt ?? 0;
        atomicJson(peerWatchdogPath(deps.stateDir, target.project.slug, task), {
          version: 1,
          task,
          epochId,
          attempt,
          agentId: peerAgentId ?? existing?.agentId ?? "",
          nudgeCount: existing?.nudgeCount ?? 0,
          lastNudgeAt: existing?.lastNudgeAt ?? null,
          lastTimelineSeq: existing?.lastTimelineSeq ?? null,
          lastGrowthAt: existing?.lastGrowthAt ?? tsIso,
          denialNudgeDispatched: existing?.denialNudgeDispatched ?? false,
          denialNudgeAt: existing?.denialNudgeAt ?? null,
          watchdogStopping: false,
          pausedByOwner: false,
          pausedAt: null,
          handedBackAt: tsIso,
          updatedAt: tsIso,
        });
      }
      if (safeTaskOk && revivablePeer !== undefined) {
        clearRevivablePeer(deps.stateDir, target.project.slug, task);
      }

      const handoffNotePath = safeTaskOk ? join(projectStateDir(deps.stateDir, target.project.slug), `peer-handoff-${task}.md`) : undefined;
      const hasHandoverNote = handoffNotePath !== undefined && existsSync(handoffNotePath);
      const note = (input.note ?? input.message ?? "").trim();
      const mailLines = [
        livePeerId !== undefined
          ? `[Owner Hand-Back] Task ${task} was handed back to Lead (Task worktree and live Peer preserved; uncommitted edits untouched).`
          : `[Owner Hand-Back] Task ${task} was handed back to Lead (archived Peer cleared; Task worktree preserved; uncommitted edits untouched).`,
        `Worktree: ${worktree ?? "(missing)"}`,
        `Branch: ${branch ?? "(unknown)"}`,
        `Commits ahead${projected.contract.base ? ` of ${projected.contract.base}` : ""}: ${commitsAhead}`,
        ...(livePeerId !== undefined
          ? [`Live Peer: ${livePeerId} (idle/suppressed)`]
          : revivablePeer !== undefined
            ? [`Archived Peer: ${revivablePeer.agentId} (Closed · Revivable cleared)`]
            : []),
        ...(hasHandoverNote ? [`Peer handover: ${handoffNotePath}`] : []),
        `git status --short:\n${statusShort}`,
        ...(note !== "" ? [`Owner note: ${note}`] : []),
      ];
      const text = mailLines.join("\n");
      const mail =
        deps.enqueueLeadMail !== undefined
          ? await deps.enqueueLeadMail(target.project.slug, { to: "lead", from: "system", kind: "report", task, text })
          : appendMailQueued(join(projectStateDir(deps.stateDir, target.project.slug), "mailbox.jsonl"), {
              to: "lead",
              from: "system",
              kind: "report",
              task,
              text,
            });
      if (deps.pumpProjectLead !== undefined) {
        await deps.pumpProjectLead(target.project.slug);
      }

      return {
        ok: true as const,
        project: target.project.slug,
        task,
        worktree,
        branch,
        commitsAhead,
        dirtyFiles,
        mailId: mail.mailId,
        summary:
          livePeerId !== undefined
            ? `Handed Task ${task} back to Lead (worktree & live Peer preserved)`
            : `Handed Task ${task} back to Lead (worktree preserved)`,
      };
    },

    async productList(context?: SurfaceCallContext) {
      if (deps.productService !== undefined) {
        return { ok: true as const, products: await deps.productService.listProducts() };
      }
      let rawAgents: SurfaceAgentSnapshot[] = [];
      try {
        const page = await resolveDaemon(context).agents.list({ filter: { includeArchived: false, includeBackground: true } });
        rawAgents = page.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null);
      } catch {
        rawAgents = [];
      }
      const products = listProductRegistrations(deps.stateDir).map((prod) =>
        buildProductSummaryView(deps.stateDir, prod, rawAgents),
      );
      return { ok: true as const, products };
    },

    async productCreate(
      input: {
        slug?: string;
        name: string;
        primaryProject: string;
        members: Array<{ project: string; role?: string; dependsOn?: string[]; contractPaths?: string[] }>;
        seat?: string;
      },
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat = callerSeatOf(input, context);
      if (isProjectSeat(callerSeat)) {
        return failure("seat-cannot-mutate-product", `Seat ${callerSeat} cannot create Products; Product management is Owner-only.`);
      }
      if (deps.productService === undefined) {
        return failure("product-service-unavailable", "Multi-Repo Product service is not wired into this surface.");
      }
      try {
        const res = await deps.productService.createProduct({
          ...(input.slug !== undefined ? { slug: input.slug } : {}),
          name: input.name,
          primaryProject: input.primaryProject,
          members: input.members,
        });
        return {
          ok: true as const,
          product: res.product,
          summary: res.summary,
          ...(res.supervisorNeedsHandoff !== undefined ? { supervisorNeedsHandoff: res.supervisorNeedsHandoff } : {}),
          ...(res.refreshedSeats !== undefined ? { refreshedSeats: res.refreshedSeats } : {}),
        };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async productAddMember(
      input: { product: string; project: string; role?: string; dependsOn?: string[]; contractPaths?: string[]; seat?: string },
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat = callerSeatOf(input, context);
      if (isProjectSeat(callerSeat)) {
        return failure("seat-cannot-mutate-product", `Seat ${callerSeat} cannot mutate Products; Product management is Owner-only.`);
      }
      if (deps.productService === undefined) {
        return failure("product-service-unavailable", "Multi-Repo Product service is not wired into this surface.");
      }
      try {
        const res = await deps.productService.addProductMember({
          product: input.product,
          project: input.project,
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.dependsOn !== undefined ? { dependsOn: input.dependsOn } : {}),
          ...(input.contractPaths !== undefined ? { contractPaths: input.contractPaths } : {}),
        });
        return {
          ok: true as const,
          product: res.product,
          summary: res.summary,
          ...(res.supervisorNeedsHandoff !== undefined ? { supervisorNeedsHandoff: res.supervisorNeedsHandoff } : {}),
          ...(res.refreshedSeats !== undefined ? { refreshedSeats: res.refreshedSeats } : {}),
        };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async productRemoveMember(
      input: { product: string; project: string; seat?: string },
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat = callerSeatOf(input, context);
      if (isProjectSeat(callerSeat)) {
        return failure("seat-cannot-mutate-product", `Seat ${callerSeat} cannot mutate Products; Product management is Owner-only.`);
      }
      if (deps.productService === undefined) {
        return failure("product-service-unavailable", "Multi-Repo Product service is not wired into this surface.");
      }
      try {
        const res = await deps.productService.removeProductMember({
          product: input.product,
          project: input.project,
        });
        return {
          ok: true as const,
          product: res.product,
          ...(res.dissolved !== undefined ? { dissolved: res.dissolved } : {}),
          summary: res.summary,
          ...(res.supervisorNeedsHandoff !== undefined ? { supervisorNeedsHandoff: res.supervisorNeedsHandoff } : {}),
          ...(res.refreshedSeats !== undefined ? { refreshedSeats: res.refreshedSeats } : {}),
        };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async productSetMemberContract(
      input: {
        product: string;
        project: string;
        role?: string;
        dependsOn?: string[];
        contractPaths?: string[];
        contractPolicy?: "read-only";
        seat?: string;
      },
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat = callerSeatOf(input, context);
      if (isProjectSeat(callerSeat)) {
        return failure("seat-cannot-mutate-product", `Seat ${callerSeat} cannot mutate Product contracts; Product management is Owner-only.`);
      }
      if (deps.productService === undefined) {
        return failure("product-service-unavailable", "Multi-Repo Product service is not wired into this surface.");
      }
      try {
        const res = await deps.productService.setProductMemberContract({
          product: input.product,
          project: input.project,
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.dependsOn !== undefined ? { dependsOn: input.dependsOn } : {}),
          ...(input.contractPaths !== undefined ? { contractPaths: input.contractPaths } : {}),
          ...(input.contractPolicy !== undefined ? { contractPolicy: input.contractPolicy } : {}),
        });
        return {
          ok: true as const,
          product: res.product,
          summary: res.summary,
          ...(res.supervisorNeedsHandoff !== undefined ? { supervisorNeedsHandoff: res.supervisorNeedsHandoff } : {}),
        };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async productSetPrimary(
      input: { product: string; project: string; seat?: string },
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat = callerSeatOf(input, context);
      if (isProjectSeat(callerSeat)) {
        return failure("seat-cannot-mutate-product", `Seat ${callerSeat} cannot mutate Products; Product management is Owner-only.`);
      }
      if (deps.productService === undefined) {
        return failure("product-service-unavailable", "Multi-Repo Product service is not wired into this surface.");
      }
      try {
        const res = await deps.productService.setProductPrimary({
          product: input.product,
          project: input.project,
        });
        return {
          ok: true as const,
          product: res.product,
          summary: res.summary,
        };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async productDelete(
      input: { product: string; seat?: string },
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat = callerSeatOf(input, context);
      if (isProjectSeat(callerSeat)) {
        return failure("seat-cannot-mutate-product", `Seat ${callerSeat} cannot delete Products; Product management is Owner-only.`);
      }
      if (deps.productService === undefined) {
        return failure("product-service-unavailable", "Multi-Repo Product service is not wired into this surface.");
      }
      try {
        const res = await deps.productService.deleteProduct({ product: input.product });
        return { ok: true as const, summary: res.summary };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },

    async productCancelDispatch(
      input: { product: string; dispatchId: string; reason?: string; seat?: string },
      context?: SurfaceCallContext & { seat?: string },
    ) {
      const callerSeat = callerSeatOf(input, context);
      if (isProjectSeat(callerSeat)) {
        return failure("seat-cannot-mutate-product", `Seat ${callerSeat} cannot cancel Product dispatches; Product management is Owner-only.`);
      }
      if (deps.productService === undefined) {
        return failure("product-service-unavailable", "Multi-Repo Product service is not wired into this surface.");
      }
      try {
        const res = await deps.productService.cancelDispatch({
          product: input.product,
          dispatchId: input.dispatchId,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        });
        return {
          ok: true as const,
          dispatchId: res.dispatchId,
          canceledIds: res.canceledIds,
          summary: res.summary,
        };
      } catch (err) {
        return failure(codeOf(err), messageOf(err));
      }
    },
    async docsAlignmentInspect(input: { projectRoot: string }) {
      const rawRoot = typeof input?.projectRoot === "string" ? input.projectRoot.trim() : "";
      if (rawRoot === "" || !existsSync(rawRoot)) {
        return failure("not-git-repo", `Project root does not exist: ${rawRoot}`);
      }
      const resolved = resolveProject(rawRoot);
      const regByRoot = listProjectRegistrations(deps.stateDir).find(
        (r) => r.root === rawRoot || realpathSafe(r.root) === realpathSafe(rawRoot),
      );
      const slug = resolved.ok ? resolved.slug : (regByRoot?.slug ?? null);
      const root = resolved.ok ? resolved.root : (regByRoot?.root ?? resolve(rawRoot));
      const inspection =
        deps.docsAlignmentRunner !== undefined
          ? deps.docsAlignmentRunner.inspect({ projectRoot: root, ...(slug !== null ? { project: slug } : {}) })
          : inspectProjectDocsAlignment(root, deps.stateDir, slug ?? undefined);
      return {
        ok: true as const,
        project: slug,
        projectRoot: root,
        docsAlignment: docsAlignmentInspectionToView(inspection),
      };
    },
    async docsAlignmentRun(input: { projectRoot: string; reason?: string }) {
      if (deps.docsAlignmentRunner === undefined) {
        return failure("docs-alignment-unavailable", "Docs alignment runner is unavailable.");
      }
      const res = await deps.docsAlignmentRunner.run({
        projectRoot: input.projectRoot,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      });
      if (!res.ok) {
        if (res.project !== undefined || res.projectRoot !== undefined) {
          deps.stateHub?.emit("surface.docs_alignment", {
            ...(res.project !== undefined ? { projectSlug: res.project } : {}),
            ...(res.projectRoot !== undefined ? { projectRoot: res.projectRoot } : {}),
          });
        }
        return failure(res.code, res.error);
      }
      return {
        ok: true as const,
        started: res.started,
        project: res.project,
        projectRoot: res.projectRoot,
        docsAlignment: docsAlignmentInspectionToView(res.inspection),
      };
    },
  };
  /** The Owner's whole-Project acts: each runs on its target Project's own Factory lane. */
  const PROJECT_ACT_HANDLERS: ReadonlySet<string> = new Set(["projectReset", "projectDelete", "projectRotate"]);
  /** The handlers that take their lane's exclusive maintenance — the Project acts plus register. The one place the set is named. */
  const EXCLUSIVE_MAINTENANCE_HANDLERS: ReadonlySet<string> = new Set([...PROJECT_ACT_HANDLERS, "projectRegister"]);
  const reads = new Set(["stop", "cachedProviders", "sanitizeLane", "snapshot", "seatsDirectory", "overview", "docsAlignmentInspect", "productList", "onboardingBrowse", "onboardingStatus", "pluginsCheckUpdates", "selfUpdateStatus", "selfUpdateApply", "historyImport", "historyImports", "historyUpgrade", "vaultHydrate", "vaultPull", "vaultPush", "vaultSync", "vaultImport", "vaultInspectProjects", "releaseSettingsRead", "storeReleaseRead", "storeReleaseStudioOpen", "githubPublishPreflight"]);
  const nonEmptyString = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  const surfaceChangeTarget = (
    input: unknown,
    result: unknown,
    fallbackSlug: string | undefined,
  ): { projectSlug?: string; projectRoot?: string } => {
    const arg = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
    const res = result !== null && typeof result === "object" ? (result as Record<string, unknown>) : undefined;
    const productQuery = nonEmptyString(arg?.product);
    const productReg = productQuery !== undefined ? resolveProductRegistration(deps.stateDir, productQuery) : undefined;
    const projectCandidate = nonEmptyString(res?.project) ?? nonEmptyString(arg?.project);
    const projectSlug =
      nonEmptyString(res?.projectSlug) ??
      nonEmptyString(res?.slug) ??
      nonEmptyString(arg?.projectSlug) ??
      (projectCandidate !== undefined && !projectCandidate.includes("/") && !projectCandidate.includes("\\") ? projectCandidate : undefined) ??
      productReg?.primaryProject ??
      fallbackSlug;
    const projectRoot =
      nonEmptyString(res?.projectRoot) ??
      nonEmptyString(res?.root) ??
      nonEmptyString((res?.run as Record<string, unknown> | undefined)?.folder) ??
      nonEmptyString(arg?.projectRoot) ??
      nonEmptyString(arg?.workspace) ??
      nonEmptyString(arg?.root) ??
      nonEmptyString(arg?.folder) ??
      (projectCandidate !== undefined && (projectCandidate.includes("/") || projectCandidate.includes("\\")) ? projectCandidate : undefined);
    return {
      ...(projectSlug !== undefined ? { projectSlug } : {}),
      ...(projectRoot !== undefined ? { projectRoot } : {}),
    };
  };
  const wrappers = new Map<PropertyKey, unknown>();
  return new Proxy(handlers, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key === "selfUpdateApply" || key === "pluginsManage" || key === "pluginsInstall") {
        return async (arg: {action?:string;pluginId?:string;target?:string},context?:SurfaceCallContext) => {
          const id = arg?.target ?? arg?.pluginId;
          const core = key==="selfUpdateApply" || ((id==="all" || id===CORE_PLUGIN_ENTRY.id) &&
            (key==="pluginsInstall" || arg?.action==="update" || arg?.action==="reload"));
          if (!core) return deps.factory.history.runOperation(()=>value.call(receiver,arg,context),{newWork:true});
          const queue = resolveGateQueue();
          const release = queue?.holdForUpdate?.();
          if (!release && (queue?.holdForUpdate || currentGateQueueSnapshot().running.length))
            return failure("gate-in-flight","Wait for the active Gate or update to finish, then retry the update.");
          try { return await value.call(receiver,arg,context); }
          finally { release?.(); }
        };
      }
      if (typeof key !== "string" || typeof value !== "function" || reads.has(key)) return value;
      // v0.0.89 (ADR 0045 §1.3): a project reset/delete takes its target
      // Project's OWN maintenance lane — independent Projects keep admitting
      // ordinary work while one Project's history is exclusively held.
      if (!wrappers.has(key)) wrappers.set(key, (...args: unknown[]) => {
        // A register takes the lane of the Project its folder is already registered as (the spool's router uses the same helper).
        const registerSlug = key === "projectRegister" && deps.registry !== undefined
          ? registerLaneSlug(deps.registry, (args[0] as { workspace?: string } | undefined)?.workspace)
          : undefined;
        const lane = PROJECT_ACT_HANDLERS.has(key)
          ? factoryForResetTarget(args[0] as { projectRoot?: string; project?: string; projectSlug?: string; workspace?: string } | undefined)
          : registerSlug !== undefined && deps.registry !== undefined
            ? deps.registry.factoryForProject(registerSlug)
            : deps.factory;
        const execute = () =>
          !lane.history.maintenanceActive && EXCLUSIVE_MAINTENANCE_HANDLERS.has(key)
            ? lane.history.withExclusiveMaintenance(() => value.apply(receiver, args))
            : lane.history.runOperation(() => value.apply(receiver, args), { newWork: true });
        const pending =
          !lane.history.maintenanceActive && (key === "projectReset" || key === "projectDelete")
            ? cancelGatesBeforeProjectMaintenance(key, args[0], args[1]).then(execute)
            : execute();
        return pending.then((result) => {
          const targetMeta = surfaceChangeTarget(args[0], result, registerSlug);
          snapshotCache.handleStateHubEmit({
            reason: key.includes(".") ? key : `surface.${key}`,
            ...targetMeta,
          });
          deps.onStateChange?.({ handler: key, ...targetMeta });
          return result;
        });
      });
      return wrappers.get(key);
    },
  });
}

// ---- the server wiring --------------------------------------------------------------------

/** The handlers' shared type — the shell builds them once and hands them to both the RPC registrations and the spool. */
export type SurfaceHandlers = ReturnType<typeof createSurfaceHandlers>;

/**
 * Registers every `factory.*` handler on the plugin server. Each daemon
 * call prefers the PaseoApi the daemon hands the handler (`context.paseo`);
 * the constructor's `daemon` is the fallback (and the tests' fake). Since
 * v0.0.27 (ADR 0017 §4) an optional `onContext` fires on EVERY call before
 * the handler runs — the shell passes its `capturePaseo` so the one
 * long-lived PaseoApi is captured from the first `factory.*` RPC alone,
 * before any agent hook (create, session open, a permit ask) ever fires.
 */
export function registerSurfaceRpc(
  server: PluginServerContext,
  handlers: SurfaceHandlers,
  onContext?: (context: { paseo?: unknown }) => void,
): void {
  const pass = (context: { paseo?: unknown }): SurfaceCallContext => {
    if (onContext !== undefined) onContext(context);
    return { paseo: context.paseo };
  };
  server.handle(historyUpgrade, (input, context) => { pass(context); return handlers.historyUpgrade(input); });
      server.handle(snapshot, (input, context) => handlers.snapshot(input, pass(context)));
  server.handle(seatsDirectory, (input, context) => handlers.seatsDirectory(input, pass(context)));
  server.handle(overview, (input, context) => handlers.overview(input, pass(context)));
  server.handle(integrationRetry, (input, context) => handlers.integrationRetry(input, pass(context)));
  server.handle(gateQueuePause, (input, context) => handlers.gateQueuePause(input, pass(context)));
  server.handle(gateQueueResume, (input, context) => handlers.gateQueueResume(input, pass(context)));
  server.handle(gateQueueConcurrency, (input, context) => handlers.gateQueueConcurrency(input, pass(context)));
  server.handle(gateQueueCancel, (input, context) => handlers.gateQueueCancel(input, pass(context)));
  server.handle(openDesignCatalog, input => handlers.openDesignCatalog(input));
  server.handle(openDesignExport, input => handlers.openDesignExport(input));
  server.handle(openDesignStatus, input => handlers.openDesignStatus(input));
  server.handle(openDesignSync, input => handlers.openDesignSync(input));
  server.handle(openDesignUnlink, input => handlers.openDesignUnlink(input));
  server.handle(openDesignPreview, input => handlers.openDesignPreview(input));
  server.handle(designStudioStatus, input => handlers.designStudioStatus(input));
  server.handle(designStudioSetStyle, input => handlers.designStudioSetStyle(input));
  server.handle(designStudioAdoptOpenDesign, input => handlers.designStudioAdoptOpenDesign(input));
  server.handle(designStudioPrep, (input, context) => handlers.designStudioPrep(input, pass(context)));
  server.handle(designLeadOpen, input => handlers.designLeadOpen(input));
  server.handle(accountsAgentSwitch, input => handlers.accountsAgentSwitch(input));
  server.handle(accountsImportCodex, input => handlers.accountsImportCodex(input));
  server.handle(accountsLoginCodex, input => handlers.accountsLoginCodex(input));
  server.handle(accountsTestCodex, input => handlers.accountsTestCodex(input));
  server.handle(accountsRemoveCodex, input => handlers.accountsRemoveCodex(input));
  server.handle(quotaFallbackSet, input => handlers.quotaFallbackSet(input));
  server.handle(quotaFallbackRefresh, input => handlers.quotaFallbackRefresh(input));
  server.handle(lanesSet, (input, context) => handlers.lanesSet(input, pass(context)));
  server.handle(lanesSetBatch, (input, context) => handlers.lanesSetBatch(input, pass(context)));
  server.handle(lanesSetDisposition, (input, context) => handlers.lanesSetDisposition(input, pass(context)));
  server.handle(lanesReset, (input, context) => handlers.lanesReset(input, pass(context)));
  server.handle(profilesSave, (input, context) => handlers.profilesSave(input, pass(context)));
  server.handle(profilesApply, (input, context) => handlers.profilesApply(input, pass(context)));
  server.handle(profilesDelete, (input, context) => handlers.profilesDelete(input, pass(context)));
  server.handle(supervisorEnsure, (input, context) => handlers.supervisorEnsure(input, pass(context)));
  server.handle(supervisorAdopt, (input, context) => handlers.supervisorAdopt(input, pass(context)));
  server.handle(supervisorStart, (input, context) => handlers.supervisorStart(input, pass(context)));
  // Deprecated public alias preserves history through the same Owner handoff door.
  server.handle(supervisorRevoke, (input, context) => input.projectRoot === undefined
    ? Promise.resolve({ ok: false as const, code: "project-required", error: "Supervisor handoff requires a Project; pass projectRoot" })
    : handlers.handoff({ projectRoot: input.projectRoot, seat: "supervisor" }, "start", pass(context)));
  server.handle(leadEnsure, (input, context) => handlers.leadEnsure(input, pass(context)));
  server.handle(seatReopen, (input, context) => handlers.seatReopen(input, pass(context)));
  server.handle(handoffStart, (input, context) => handlers.handoff(input, "start", pass(context)));
  server.handle(handoffReplaceNow, (input, context) => handlers.handoff(input, "replaceNow", pass(context)));
  server.handle(handoffCancel, (input, context) => handlers.handoff(input, "cancel", pass(context)));
  server.handle(handoffRetry, (input, context) => handlers.handoff(input, "retry", pass(context)));
  server.handle(handoffHandover, (input, context) => handlers.handoff(input, "handover", pass(context)));
  server.handle(peerResume, (input, context) => handlers.peerResume(input, pass(context)));
  server.handle(peerHandBack, (input, context) => handlers.peerHandBack(input, pass(context)));
  server.handle(onboardingBrowse, (input, context) => { pass(context); return handlers.onboardingBrowse(input); });
  server.handle(onboardingInspect, (input, context) => handlers.onboardingInspect(input, pass(context)));
  server.handle(onboardingCommit, (input, context) => handlers.onboardingCommit(input, pass(context)));
  server.handle(onboardingStart, (input, context) => handlers.onboardingStart(input, pass(context)));
  server.handle(onboardingStatus, (input, context) => { pass(context); return handlers.onboardingStatus(input); });
  server.handle(projectDelete, (input, context) => handlers.projectDelete(input, pass(context)));
  server.handle(projectReset, (input, context) => handlers.projectReset(input, pass(context)));
  server.handle(projectRotate, (input, context) => handlers.projectRotate(input, pass(context)));
  server.handle(leadDispatch, (input, context) => handlers.leadDispatch(input, pass(context)));
  server.handle(skillsImport, input => handlers.skillsImport(input));
  server.handle(skillsPackSave, input => handlers.skillsPackSave(input));
  server.handle(skillsPackDelete, input => handlers.skillsPackDelete(input));
  server.handle(skillsPackReset, input => handlers.skillsPackReset(input));
  server.handle(skillsTogglePack, input => handlers.skillsTogglePack(input));
  server.handle(pluginsInstall, (input, context) => handlers.pluginsInstall(input, pass(context)));
  server.handle(pluginsManage, (input, context) => handlers.pluginsManage(input, pass(context)));
  server.handle(helperMcpsSyncAndProbe, (input, context) => { pass(context); return handlers.helperMcpsSyncAndProbe(input); });
  server.handle(helperMcpsSetEnabled, (input, context) => { pass(context); return handlers.helperMcpsSetEnabled(input); });
  server.handle(helperMcpsSetToken, (input, context) => { pass(context); return handlers.helperMcpsSetToken(input); });
  server.handle(helperMcpsClearAuth, (input, context) => { pass(context); return handlers.helperMcpsClearAuth(input); });
  server.handle(helperMcpsStartOAuth, (input, context) => { pass(context); return handlers.helperMcpsStartOAuth(input); });
  server.handle(helperMcpsOAuthStatus, (input, context) => { pass(context); return handlers.helperMcpsOAuthStatus(input); });
  server.handle(helperMcpsSetProject, (input, context) => { pass(context); return handlers.helperMcpsSetProject(input); });
  server.handle(helperMcpsResetProject, (input, context) => { pass(context); return handlers.helperMcpsResetProject(input); });
  server.handle(helperMcpsApproveRepo, (input, context) => { pass(context); return handlers.helperMcpsApproveRepo(input); });
  server.handle(pluginsCheckUpdates, (input, context) => handlers.pluginsCheckUpdates(input, pass(context)));
  server.handle(selfUpdateStatus, (input, context) => handlers.selfUpdateStatus(input, pass(context)));
  server.handle(selfUpdateApply, (input, context) => handlers.selfUpdateApply(input, pass(context)));
  server.handle(vaultConfigure, (input, context) => handlers.vaultConfigure(input, pass(context)));
  server.handle(vaultHydrate, (input, context) => handlers.vaultHydrate(input, pass(context)));
  server.handle(historyImport, (input) => handlers.historyImport(input));
  server.handle(historyImports, () => handlers.historyImports());
  server.handle(vaultPull, (input, context) => handlers.vaultPull(input, pass(context)));
  server.handle(vaultPush, (input, context) => handlers.vaultPush(input, pass(context)));
  server.handle(vaultSync, (input, context) => handlers.vaultSync(input, pass(context)));
  server.handle(vaultImport, (input, context) => handlers.vaultImport(input, pass(context)));
  server.handle(vaultInspectProjects, (input, context) => handlers.vaultInspectProjects(input, pass(context)));
  server.handle(releaseSettingsRead, (input, context) => handlers.releaseSettingsRead(input, pass(context)));
  server.handle(releaseSettingsWrite, (input, context) => handlers.releaseSettingsWrite(input, pass(context)));
  server.handle(storeReleaseRead, (input, context) => handlers.storeReleaseRead(input, pass(context)));
  server.handle(storeReleaseWrite, (input, context) => handlers.storeReleaseWrite(input, pass(context)));
  server.handle(storeReleaseStudioOpen, (input, context) => handlers.storeReleaseStudioOpen(input, pass(context)));
  server.handle(storeReleaseAssetsPrep, (input, context) => handlers.storeReleaseAssetsPrep(input, pass(context)));
  server.handle(setupProposalApprove, (input, context) => handlers.setupProposalApprove(input, pass(context)));
  server.handle(setupProposalDecline, (input, context) => handlers.setupProposalDecline(input, pass(context)));
  server.handle(setupProposalDismiss, (input, context) => handlers.setupProposalDismiss(input, pass(context)));
  server.handle(githubPublishPreflight, (input, context) => handlers.githubPublishPreflight(input, pass(context)));
  server.handle(githubPublish, (input, context) => handlers.githubPublish(input, pass(context)));
  server.handle(productList, (_input, context) => handlers.productList(pass(context)));
  server.handle(productCreate, (input, context) => handlers.productCreate(input, pass(context)));
  server.handle(productAddMember, (input, context) => handlers.productAddMember(input, pass(context)));
  server.handle(productRemoveMember, (input, context) => handlers.productRemoveMember(input, pass(context)));
  server.handle(productSetMemberContract, (input, context) => handlers.productSetMemberContract(input, pass(context)));
  server.handle(productSetPrimary, (input, context) => handlers.productSetPrimary(input, pass(context)));
  server.handle(productDelete, (input, context) => handlers.productDelete(input, pass(context)));
  server.handle(productCancelDispatch, (input, context) => handlers.productCancelDispatch(input, pass(context)));
  server.handle(docsAlignmentInspect, (input) => handlers.docsAlignmentInspect(input));
  server.handle(docsAlignmentRun, (input) => handlers.docsAlignmentRun(input));
}
