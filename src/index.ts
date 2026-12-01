/**
 * paseo-factory core — the v0.0.1 verification loop as a plain module.
 *
 * Zero Paseo imports by design: the plugin shell (and anything else) loads
 * this and gets contract → ledger → gate → report. Written once, lives
 * forever (`research/03-hands-on/04-andrew-room.md` §12).
 */
export { createFactory } from "./factory.ts";
export type { Factory, FactoryOptions, ContractInput, PeerAskInput, ClaimInput, AdmitClaimInput, AdmitClaimResult, ExecuteQueuedClaimInput, ClaimOutcome, AcceptInput, CloseInput, SpawnInput, SpawnDecision, RespawnInput, RespawnDecision, MeterInput } from "./factory.ts";
export { resolveProject, resolveOrBootstrapProject, ensureGitRepository, projectStateDir, projectNotebookPath, readProjectNotebook, writeProjectNotebook, syncLegacyScratchNotebook, PROJECT_NOTEBOOK_FILENAME, PROJECT_NOTEBOOK_MAX_LINES, PROJECT_NOTEBOOK_MAX_BYTES, PROJECT_NOTEBOOK_MAX_GUARD_ROWS, readProjectRegistration, writeProjectRegistration, ensureProjectRegistered, listProjectRegistrations, discoverProjects } from "./project.ts";
export type { ProjectResolution, BootstrapProjectOptions, BootstrapProjectResolution, DiscoveredProject, ProjectRegistration, LegacyNotebookSync } from "./project.ts";
export { resolveClaimedCommit, checkCleanAt, diffBetween, changedFiles, scopeCoversFile, headCommitSync, changesOutsideScope, landTaskWorktree, commitSeatMemoryOnRoot, reapWorktreeProcesses, taskWorktreePath, parseTaskWorktreePath, taskWorktreeBranch, prepareTaskWorktree, deleteTaskWorktreeBranch } from "./workspace.ts";
export type { CommitResolution, TreeCheck, LandingResult, PrepareTaskWorktreeOptions, PrepareTaskWorktreeResult, WorktreeProcessDependencies } from "./workspace.ts";
export { Ledger, usageIsValid, isValidLedgerEvent, parseLedgerJsonl } from "./ledger.ts";
export { readLedgerEvents } from "./ledger-read.ts";
export { stageLedgerImport, readLedgerImports } from "./history-stage.ts";
export type { ImportStatus } from "./history-stage.ts";
export { LedgerAdmission } from "./history-admission.ts";
export { runGate } from "./gate.ts";
export type { GateInput, GateResult } from "./gate.ts";
export { eyeConfigPath, isEyeLaneUsable, loadEyeConfig, resolveEyeLane, runFreshEyesPass, tailWithMarker, parseEyeAnswer } from "./fresh-eyes.ts";
export type { EyeConfig, EyeConfigResult, EyeLaneResolution, FreshEyesOutcome, FreshEyesPassInput, ParsedEyeAnswer } from "./fresh-eyes.ts";
export {
  WATCH_QUESTIONS,
  buildCodeAnswers,
  buildWatchPrompt,
  isTestFilePath,
  parseWatchAnswers,
  renderTimelineTranscript,
  runWatchPass,
  sliceDiffWithBudget,
  watchLaneAvailable,
} from "./watch.ts";
export type {
  CodeAnswersInput,
  CopilotRunner,
  RepeatedErrorCount,
  SecretRegexHit,
  TestDiffStats,
  TimelineFetcher,
  TimelineFetchResult,
  WatchOutcome,
  WatchPassInput,
  WatchQuestion,
  WatchTimelineEntry,
} from "./watch.ts";
export { renderReport, renderHandbackReport } from "./report.ts";
export type { HandbackReportInput } from "./report.ts";
export { computeLoopHealth, computeLoopHealthForStreams, formatLoopHealthLines } from "./loop-health.ts";
export type { LoopHealth } from "./loop-health.ts";
export { FactoryError } from "./errors.ts";
export {
  DEFAULT_LANE,
  EYE_JSON_LANE,
  LANE_NAMES,
  TOOLLESS_OPENCODE_CONFIG,
  defaultLanes,
  laneCliAvailable,
  laneCliInvocation,
  laneError,
  lanesPath,
  loadLanes,
  migrateLegacyZcodeLane,
  normalizeLaneWithProviders,
  parseLane,
  projectLanesPath,
  runLaneCli,
  saveLanes,
  validatedProfileLanes,
} from "./lanes.ts";
export type { LaneCliInvocation, LaneCliRunner, LaneName, Lanes, LanesResult, ParsedLane } from "./lanes.ts";
export { provisionPiAgentHome, renderRoleAppendSystem } from "./pi-home.ts";
export type { PiAgentRole, ProvisionPiHomeOptions } from "./pi-home.ts";
export {
  FOOTER_MARK,
  LEAD_STORE_RELEASE_LAW,
  ROLE_PROMPT_BYTE_BUDGETS,
  ROLE_SKILL_INDEX,
  SEAT_TITLES,
  SUPERVISOR_STORE_RELEASE_BOUNDARY,
  SUPERVISOR_STORE_RELEASE_OFF_HINT,
  renderRoleContract,
  renderSeatBootstrapPrompt,
  skillFooter,
} from "./roles-contract.ts";
export type { ProjectIdentity, RoleContractOptions, RoleName, SeatBootstrapInput, SeatName, StoreReleaseContractGate } from "./roles-contract.ts";
export { resolveStoreReleaseCapability } from "./store-release-capability.ts";
export type { ResolveStoreReleaseCapabilityInput, StoreReleaseCapability, StoreReleaseSupervisorTier } from "./store-release-capability.ts";
export { ensureFactorySkill, ensureFactorySkillRootsSafe, ensureFactorySkillSafe, factorySkillPath, factorySkillRoots, renderFactorySkill } from "./skill.ts";
export type { FactorySkillInput } from "./skill.ts";
export {
  ackLeadMail,
  ackMailDelivery,
  deliverLeadMail,
  enqueueLeadMail,
  foldLeadMailboxEvents,
  foldMailboxEvents,
  markMailDelivered,
  readLeadMailbox,
  recoverLeadMailbox,
  requeueLeadMail,
  requeueMailDelivery,
} from "./mailbox.ts";
export type {
  InFlightDelivery,
  LeadMailFrom,
  LeadMailItem,
  LeadMailKind,
  LeadMailMessage,
  LeadMailboxEvent,
  LeadMailboxState,
  MailAckedEvent,
  MailDeliveredEvent,
  MailKind,
  MailQueuedEvent,
  MailRecipient,
  MailRequeuedEvent,
  MailSource,
} from "./mailbox.ts";
export { STORE_LESSONS_MAX_LINES, STORE_MEMORY_DIR, assertStoreLessonsWithinLimit, buildVaultPath, clearGhAuthCache, countStoreLessonLines, createDefaultVaultRunner, ensureLocalGitExcludeAndWorktreeInclude, ensureRemoteVaultRepo, hydrateVaultDirect, importVaultSecrets, inspectProjectVaultSecrets, loadVaultConfig, materializeProjectVaultFiles, parseEnvelope, parseStoreDefaults, parseVaultManifest, probeGhAuth, pullVault, pushVault, readStoreAppNotebook, readStoreDefaults, readStoreLessons, readVaultAppSummaries, readVaultRuntimeEnv, readVaultStatus, readVaultStoreReadiness, reconcileVaultLedgers, resolveVaultApps, saveVaultConfig, sealVaultBuffer, storeAppNotebookPath, storeDefaultsPath, storeLessonsPath, storeMemoryDir, syncVault, unsealVaultBuffer, writeBackAndroidKeystore, writeStoreAppNotebook, writeStoreDefaults, writeStoreLessons } from "./vault.ts";
export type { HydrateVaultDirectOptions, ImportVaultSecretsInput, ImportVaultSecretsResult, PullVaultOptions, PushVaultOptions, ResolvedVaultApp, SyncVaultOptions, SyncVaultResult, VaultAppSummary, VaultConfig, VaultEnvelope, VaultGhAuthStatus, VaultHydrationResult, VaultLedgerSource, VaultManifest, VaultManifestEntry, VaultProjectInspect, VaultPushResult, VaultRunner, VaultRunnerCall, VaultRuntimeEnv, VaultStatusView, VaultStoreDefaults, VaultStoreReadiness, VaultStoreReviewContact, VaultTransportOptions, WriteBackAndroidKeystoreInput, WriteBackAndroidKeystoreResult } from "./vault.ts";
export {
  judgeShellCommand,
  judgeFilePath,
  judgeSeatShellCommand,
  judgeSeatFilePath,
  extractWriteTargets,
  refuseGitArgv,
  refuseSupervisorGitArgv,
  shellTokens,
  writableRootsFor,
  MEMORY_FILES,
  SEAT_MEMORY_WHITELIST,
  SEAT_WRITE_FENCE_MESSAGE,
  isSeatMemoryPathAllowed,
  isSeatMemoryRelativePathAllowed,
  isProtectedFactoryStatePath,
} from "./choke.ts";
export type { ChokeDecision, GitRefusal, WritableRoots, MemoryFence, MemoryFileName } from "./choke.ts";
export {
  MIN_CONTRACT_TIMEOUT_SECONDS,
  MAX_CONTRACT_TIMEOUT_SECONDS,
  DEFAULT_CONTRACT_TIMEOUT_SECONDS,
  DEFAULT_GATE_TIMEOUT_MS,
  isValidContractTimeoutSeconds,
  contractTimeoutSeconds,
  contractTimeoutMs,
  GATE_OUTPUT_CAP_BYTES,
  REPORT_NOTE_MAX_CHARS,
  EYE_TOTAL_BUDGET_MS,
  EYE_DIFF_MAX_CHARS,
  EYE_GATE_OUTPUT_MAX_CHARS,
  EYE_MAX_TOKENS,
  WATCH_TOTAL_BUDGET_MS,
  WATCH_TIMELINE_MAX_CHARS,
  WATCH_DIFF_MAX_CHARS,
  WATCH_GATE_OUTPUT_MAX_CHARS,
  WATCH_TOOL_CONTENT_MAX_CHARS,
  WATCH_CALLOUT_THRESHOLD,
} from "./constants.ts";
export type {
  Verdict,
  EventName,
  Timestamp,
  LedgerEvent,
  PendingEvent,
  ContractSet,
  GateQueued,
  ClaimReported,
  GateStarted,
  GateFinished,
  FreshEyesWritten,
  WatchWritten,
  ReportWritten,
  AttemptAccepted,
  PermitAllowed,
  PermitDenied,
  GitBlocked,
  SpawnDispatched,
  SpawnRefused,
  RespawnDispatched,
  RespawnRefused,
  RepokeDispatched,
  RepokeRefused,
  PeerAsked,
  MeterWritten,
  MeterUsage,
  RetroWritten,
  TaskClosed,
} from "./events.ts";
export {
  EVENT_NAMES,
  MAX_ATTEMPTS,
  MAX_REOPEN_CONDITION_CHARS,
  MAX_REOPEN_CONDITIONS,
  PEER_ASK_KINDS,
  PEER_ASK_LAYERS,
  PEER_ASK_SOURCES,
  PEER_DISPOSITIONS,
  PEER_HANDOFF_OUTCOMES,
  REPOKE_KINDS,
  REPOKE_MESSAGE_MAX_CHARS,
} from "./events.ts";

export { projectTask, hasUnansweredPeerAsk, repokeContextFromLedger } from "./task-state.ts";
export { taskStatusLines } from "./task-status.ts";
export type { TaskStatusOptions } from "./task-status.ts";
export type { AcceptanceRole, AttemptState, RepokeLedgerContext, ReviewState, TaskClosure } from "./task-state.ts";
export {
  buildBridgePeerPrompt,
  buildDriverPeerPrompt,
  buildDriverRepokeText,
  buildPeerContinuationPrompt,
  enrichSpoolPeerPrompt,
  ensurePeerDispositionGuidance,
  formatActiveContractDelta,
  formatDenialStallCitation,
  formatRequiredSkillsLine,
  formatSkillDisciplineLine,
  stripPeerDescriptionForCheck,
} from "./peer-prompt.ts";
export type {
  BridgePeerPromptInput,
  DriverPeerPromptInput,
  EnrichSpoolPeerPromptInput,
  PeerContinuationPromptInput,
} from "./peer-prompt.ts";

export { legacyIdentityMappingIsValid, planLegacyIdentity, resolveLedgerReference, remapLedgerReferences, classifyEventIdentities, semanticEventContent, canonicalHistoryJson, historyHash } from "./history-identity.ts";
export type { IdentityMappingEntry, LegacyIdentityMapping, IdentityPlan, ReferenceResolution } from "./history-identity.ts";
export type { EventIdentityMetadata, LedgerSchema, LedgerReferenceField, PeerAskKind, PeerAskLayer, PeerAskSource, PeerDisposition, PeerHandoffFields, PeerHandoffOutcome, RepokeKind } from "./events.ts";

export { planHistoryImport, validateHistoryCausality, reconcileHistory, HistoryImportError } from "./history-import.ts";
export type { HistoryImportInput, HistoryImportSource, HistoryImportPlan, ImportSourcePlan, ImportConflict, VerifiedImportBinding, VerifiedImportFile, HistoryArtifact } from "./history-import.ts";

export { preflightUpgrade, upgradeFactory, upgradeDirectory } from "./history-upgrade.ts";
export type { UpgradeAction, UpgradeInput, UpgradeResult, UpgradePreflight } from "./history-upgrade.ts";
export { migrateLegacyRootState, compactedContractStub } from "./ledger-migration.ts";
export type { LegacyRootMigrationOptions, LegacyRootMigrationProject, LegacyRootMigrationResult, LegacyRootMigrationExtras } from "./ledger-migration.ts";
export { readLocalWriterIdentity, localWriterPath } from "./writer-identity.ts";
export {
  FACTORY_SETUP_CANONICAL_ORDER,
  FACTORY_SETUP_COMPANION_IDS,
  FACTORY_SETUP_MAX_ACTIONS,
  FACTORY_SETUP_MAX_DIAGNOSTIC_CHARS,
  FACTORY_SETUP_MAX_HELPER_MCP_NAME_CHARS,
  FACTORY_SETUP_MAX_REASON_CHARS,
  FACTORY_SETUP_RECOVERED_APPLYING_ERROR,
  FACTORY_SETUP_TIER1_COMPANIONS,
  FACTORY_SETUP_TIER2_COMPANIONS,
  SETUP_SECRET_PATTERNS,
  appendSetupAudit,
  canonicalizeSetupActions,
  classifySetupActionScope,
  classifySetupActionTier,
  classifySetupBundleTier,
  clearSetupAudit,
  clearSetupProposal,
  computeSetupActionsHash,
  formatSetupActionLabel,
  isSetupActionMachineWide,
  isValidGitBranchRef,
  isValidSetupBranchName,
  readSetupAudit,
  readSetupProposal,
  recoverInterruptedSetupProposal,
  scanSecretPatterns,
  scrubSetupDiagnostic,
  setupAuditPath,
  setupProposalPath,
  validateFactorySetupInput,
  writeSetupProposal,
} from "./factory-setup.ts";
export type {
  FactorySetupAction,
  FactorySetupActionKind,
  FactorySetupActionScope,
  FactorySetupCompanionId,
  FactorySetupTier,
  SecretPatternHit,
  SetupActionStepResult,
  SetupActionStepStatus,
  SetupAuditActor,
  SetupAuditEntry,
  SetupProposalRecord,
  SetupProposalStatus,
  SetupSecretPatternPhase,
  SetupSecretPatternRule,
  ValidatedFactorySetupInput,
} from "./factory-setup.ts";


