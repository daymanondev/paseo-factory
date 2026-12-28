import { releaseProgress } from "./release-progress.ts";
/**
 * Snapshot gather, async probes, and short-TTL / StateHub-invalidated caches
 * extracted from `surface-rpc.ts` (Phase B2):
 *
 * - `gitReadiness` (`10_000` ms TTL, non-blocking async `execFile`, invalidated
 *   immediately on `StateHub` worktree / git / claim / gate events)
 * - `vaultStatus` (`15_000` ms TTL, single-flight, invalidated immediately on
 *   `StateHub` vault / product / history events)
 * - `mailbox.jsonl` summary cache keyed by `(mtimeMs, size)` file stat
 * - Concurrent `Promise.all` probing across daemon agents, providers, plugins,
 *   vault, git readiness, Open Design, Skill Hub, repo MCPs, and repo skills
 * - Non-blocking `usage.json` read with deduped background async backfill that
 *   emits `StateHub` `"usage.backfilled"` ONLY when `backfillProject` executed
 *   and completed.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  AgentView,
  CompanionPluginView,
  DocsAlignmentView,
  Lanes,
  OsSandboxStatus,
  PanelGateQueueEntry,
  RepoSkillView,
  ScopedLaneRef,
  TaskView,
  VaultStatusView,
} from "../shared/view.ts";
import { inspectProjectDocsAlignment } from "./core/docs-alignment.ts";
import { docsAlignmentInspectionToView } from "./docs-alignment-runner.ts";
import type { HandoffProgress } from "../shared/handoff.ts";
import type { LedgerEvent } from "./core/events.ts";
import type { Factory } from "./core/factory.ts";
import type { SetupProposalRecord } from "./core/factory-setup.ts";
import type { GateQueueSnapshot } from "./core/gate-queue-status.ts";
import { inspectSkillHub } from "./core/companion-tools.ts";
import {
  classifyRepoMcps,
  discoverHelperMcps,
  helperMcpRoster,
  type ClassifiedRepoMcp,
  type HelperMcpServerEntry,
} from "./core/helper-mcp-sync.ts";
import { loadLanes, normalizeDispositionLanesWithProviders, normalizeLanesWithProviders } from "./core/lanes.ts";
import { foldLeadMailboxEvents, readMailboxEvents, type LeadMailboxEvent } from "./core/mailbox.ts";
import { probeOsNetworkSandbox, toPublicOsSandboxStatus, type OsNetworkSandboxProbeResult } from "./core/os-sandbox.ts";
import {
  listProjectRegistrations,
  projectStateDir,
  readProjectRegistration,
  type ProjectRegistration,
  type ProjectResolution,
} from "./core/project.ts";
import { readProjectSettings, type ProjectSettings } from "./core/project-settings.ts";
import {
  findProductByProject,
  listProductRegistrations,
  productMailboxPath,
} from "./core/products.ts";
import { discoverRepoSkills, type RepoSkillEntry } from "./core/repo-capabilities.ts";
import {
  listRevivablePeers,
  readRevivableSeat,
  type RevivableSeatRecord,
} from "./core/revivable-seats.ts";
import type { StoreReleaseHoleInfo, StoreReleaseRunInfo } from "./core/store-release-probe.ts";
import type { ProjectUsageFile } from "./core/usage-status.ts";
import { probeGhAuth, readVaultStatus, type VaultRunner } from "./core/vault.ts";
import {
  getCachedPluginUpdateStatus,
  listDaemonPlugins,
  type DaemonPluginItem,
  type DaemonPluginSourceStatus,
} from "./daemon-cli.ts";
import { probeOpenDesign, type PanelOpenDesignProbe } from "./panel.ts";
import { buildProductPanelContext, buildProductSummaryView } from "./product-service.ts";
import type { FactoryRegistry } from "./projects.ts";
import { inferRoleFromProviderId, isSupervisorCandidate } from "./roles.ts";
import { selfHealProjectSupervisorIfStale } from "./seat-binding.ts";
import type { StateHub, StateHubEmitEvent } from "./state-hub.ts";
import type {
  ProviderEntry,
  SurfaceAgentSnapshot,
  SurfaceCallContext,
  SurfaceDaemonApi,
} from "./surface-rpc.ts";
import type { UsageRuntime } from "./usage-rollup.ts";
import { foldProjectHelperMcps, foldTasks, foldView, type ProjectEventStream } from "./view.ts";

const execFileAsync = promisify(execFile);

const SNAPSHOT_AGENT_CAP = 12;
const GIT_TIMEOUT_MS = 10_000;

export const GIT_READINESS_TTL_MS = 10_000;
export const RESOLVE_PROJECT_TTL_MS = 10_000;
export const VAULT_STATUS_TTL_MS = 15_000;
export const SKILL_HUB_TTL_MS = 15_000;
export const OS_SANDBOX_TTL_MS = 30_000;
export const STORE_RELEASE_TTL_MS = 5_000;

export interface GitReadinessResult {
  gitRepo: boolean;
  hasCommits: boolean;
}

export interface MailboxDirectiveSummary {
  text: string;
  ts: string;
  resolvedByReport: boolean;
}

export interface MailboxSummary {
  queuedCount: number;
  supervisorQueuedCount: number;
  latestDirective: MailboxDirectiveSummary | null;
}

export interface SnapshotCacheDeps {
  factory: Factory;
  registry?: FactoryRegistry;
  stateDir: string;
  home: string;
  userHome?: string;
  usage?: UsageRuntime;
  vaultRunner?: VaultRunner;
  listPlugins?: typeof listDaemonPlugins;
  probeOsSandbox?: () => OsSandboxStatus | OsNetworkSandboxProbeResult;
  stateHub?: StateHub;
  onStateChange?: (event: { handler: string; projectSlug?: string; projectRoot?: string }) => void;
  now?: () => number;
  onLog?: (message: string) => void;
  /** Optional probe overrides for deterministic unit/perf testing. */
  probeGitReadiness?: (folder: string | null) => Promise<GitReadinessResult>;
  probeResolveProject?: (cwd: string) => Promise<ProjectResolution>;
  probeVaultStatus?: () => Promise<VaultStatusView>;
  probeOpenDesignFn?: (stateDir: string, slug: string, root: string) => PanelOpenDesignProbe | Promise<PanelOpenDesignProbe>;
  probeSkillHubFn?: typeof inspectSkillHub;
  probeClassifyRepoMcpsFn?: typeof classifyRepoMcps;
  probeDiscoverRepoSkillsFn?: (projectRoot?: string) => RepoSkillEntry[];
  /** Shared surface helpers. */
  resolveDaemon: (context?: SurfaceCallContext) => SurfaceDaemonApi;
  resolveProviders: (daemon: SurfaceDaemonApi) => Promise<ProviderEntry[]>;
  providersLoadingNow: () => boolean;
  resolveSurfaceUserHome: () => string;
  buildCompanionToolsView: () => CompanionPluginView[];
  getLocalUpdateSnapshot: () => { statuses: ReadonlyMap<string, DaemonPluginSourceStatus>; checkedAt: string } | null;
  factoryForSlug: (slug: string) => Factory;
  agentTaskIndex: (events: readonly LedgerEvent[]) => Map<string, string>;
  seatCandidatesForScope: (agents: SurfaceAgentSnapshot[], seat: "supervisor" | "lead", slug?: string) => SurfaceAgentSnapshot[];
  seatAgentByIdentity: (agents: SurfaceAgentSnapshot[], slug: string, seat: "supervisor" | "lead") => SurfaceAgentSnapshot | undefined;
  agentViewOf: (
    agent: SurfaceAgentSnapshot,
    task: string | null,
    seatOverride?: "supervisor" | "lead",
    projectSlug?: string,
    providers?: readonly ProviderEntry[],
  ) => AgentView;
  agentInProjectWorkspace: (agent: SurfaceAgentSnapshot, project: { slug: string; root: string }) => boolean;
  taskInProject: (task: string, root: string, slug?: string) => boolean;
  laneProfilesGather: (
    scopeSlug: string | undefined,
    lanes: Lanes,
    providers?: readonly ProviderEntry[],
    dispositionState?: { dispositionLanes: import("./core/lanes.ts").DispositionLanes; dispositionFallbackToWorker: boolean },
  ) => {
    profiles: import("../shared/view.ts").LaneProfileView[];
    activeProfileId: string | null;
    activeProfileModified: boolean;
    hasProjectLaneOverride: boolean;
  };
  seatLanesOf: (slug: string | undefined, lanes: Lanes) => Record<"supervisor" | "lead" | "worker", ScopedLaneRef>;
  handoffPanelFacts: (
    slug: string | undefined,
    tasks: readonly TaskView[],
    lanes: Lanes,
  ) => {
    handoffs: Record<string, HandoffProgress>;
    handovers: string[];
    peerWatchdogs?: Record<string, { pausedByOwner: boolean; pausedAt: string | null; handedBackAt: string | null }>;
  };
  currentGateQueueSnapshot: () => GateQueueSnapshot;
  panelGateQueueEntries: (
    snap: GateQueueSnapshot,
    slug: string,
    root: string,
    regBySlug: ReadonlyMap<string, ProjectRegistration>,
    now?: number,
  ) => PanelGateQueueEntry[];
  readReconciledStoreReleaseForProject: (
    project: { slug: string; root: string },
    events: readonly LedgerEvent[],
    now?: number,
  ) => { lastRun: StoreReleaseRunInfo | null; activeHole: StoreReleaseHoleInfo | null };
  readRecoveredSetupProposal: (slug: string) => SetupProposalRecord | null;
  isDocsAlignmentRunActive?: (slug: string, runId: string) => boolean;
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

/**
 * Non-blocking async git readiness probe (`execFile("git", ...)`), used on
 * the `factory.snapshot` hot path while `panel.ts:inspectGitReadiness` stays
 * synchronous for its existing sync callers.
 */
export async function inspectGitReadinessAsync(folder: string | null): Promise<GitReadinessResult> {
  if (folder === null || !existsSync(folder)) return { gitRepo: false, hasCommits: false };
  const gitOk = async (args: string[]): Promise<boolean> => {
    try {
      await execFileAsync("git", args, { cwd: folder, timeout: GIT_TIMEOUT_MS, windowsHide: true });
      return true;
    } catch {
      return false;
    }
  };
  if (!(await gitOk(["rev-parse", "--git-dir"]))) {
    return { gitRepo: false, hasCommits: false };
  }
  return { gitRepo: true, hasCommits: await gitOk(["rev-parse", "--verify", "HEAD"]) };
}

/** Non-blocking async project identity resolution matching `core/project.ts:resolveProject`. */
export async function resolveProjectAsync(cwd: string): Promise<ProjectResolution> {
  let stdout: string;
  try {
    const res = await execFileAsync("git", ["rev-parse", "--show-toplevel", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    });
    stdout = res.stdout;
  } catch (err) {
    const stderr = (err as { stderr?: unknown }).stderr;
    const first = typeof stderr === "string" && stderr.trim() !== "" ? stderr.trim().split("\n")[0] : "";
    return { ok: false, reason: first !== "" ? first : err instanceof Error ? err.message : String(err) };
  }
  const lines = stdout.trim().split("\n");
  const root = lines[0]?.trim() ?? "";
  const commonDirRaw = lines[1]?.trim() ?? "";
  if (root === "" || commonDirRaw === "") {
    return { ok: false, reason: `git did not answer --show-toplevel --git-common-dir for ${cwd}` };
  }
  const commonDirAbs = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(cwd, commonDirRaw);
  let gitCommonDir: string;
  try {
    gitCommonDir = realpathSync(commonDirAbs);
  } catch {
    return { ok: false, reason: `the git common dir ${commonDirAbs} of ${root} does not exist on disk` };
  }
  const hash = createHash("sha1").update(gitCommonDir).digest("hex").slice(0, 6);
  return { ok: true, root, gitCommonDir, slug: `${basename(root)}-${hash}` };
}

const EMPTY_MAILBOX_SUMMARY: MailboxSummary = {
  queuedCount: 0,
  supervisorQueuedCount: 0,
  latestDirective: null,
};

function extractLatestDirectiveFromEvents(events: readonly LeadMailboxEvent[]): MailboxDirectiveSummary | null {
  let latestIdx = -1;
  let latestDirective: { text: string; ts: string } | null = null;
  for (let i = events.length - 1; i >= 0; i--) {
    const evt = events[i]!;
    if (
      evt.type === "mail_queued" &&
      evt.kind === "directive" &&
      evt.to !== "supervisor" &&
      typeof evt.text === "string" &&
      typeof evt.ts === "string"
    ) {
      latestIdx = i;
      latestDirective = { text: evt.text, ts: evt.ts };
      break;
    }
  }
  if (latestDirective === null) return null;
  let resolvedByReport = false;
  for (let i = latestIdx + 1; i < events.length; i++) {
    const evt = events[i]!;
    if (evt.type === "mail_queued" && evt.to === "supervisor" && evt.from === "lead") {
      resolvedByReport = true;
      break;
    }
  }
  return { text: latestDirective.text, ts: latestDirective.ts, resolvedByReport };
}

function extractLatestDirectiveTolerant(raw: string): MailboxDirectiveSummary | null {
  const lines = raw.split(/\r?\n/);
  let latestDirective: { text: string; ts: string; idx: number } | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (
      parsed.type === "mail_queued" &&
      parsed.kind === "directive" &&
      parsed.to !== "supervisor" &&
      typeof parsed.text === "string" &&
      typeof parsed.ts === "string"
    ) {
      latestDirective = { text: parsed.text, ts: parsed.ts, idx: i };
      break;
    }
  }
  if (latestDirective === null) return null;
  let resolvedByReport = false;
  for (let i = latestDirective.idx + 1; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.type === "mail_queued" && parsed.to === "supervisor" && parsed.from === "lead") {
      resolvedByReport = true;
      break;
    }
  }
  return { text: latestDirective.text, ts: latestDirective.ts, resolvedByReport };
}

function computeMailboxSummary(filePath: string): MailboxSummary {
  try {
    const events = readMailboxEvents(filePath);
    const state = foldLeadMailboxEvents(events);
    return {
      queuedCount: state.queued.length,
      supervisorQueuedCount: state.supervisorQueued.length,
      latestDirective: extractLatestDirectiveFromEvents(events),
    };
  } catch {
    try {
      const raw = readFileSync(filePath, "utf8");
      return {
        queuedCount: 0,
        supervisorQueuedCount: 0,
        latestDirective: extractLatestDirectiveTolerant(raw),
      };
    } catch {
      return EMPTY_MAILBOX_SUMMARY;
    }
  }
}

export function createSnapshotCache(deps: SnapshotCacheDeps) {
  const log = deps.onLog ?? (() => {});
  const nowFn = deps.now ?? Date.now;

  // ---- gitReadiness + resolveProject caches (10s TTL) ---------------------------------------
  const gitCache = new Map<string, { value: GitReadinessResult; cachedAt: number }>();
  const gitInFlight = new Map<string, Promise<GitReadinessResult>>();
  const projectResolveCache = new Map<string, { value: ProjectResolution; cachedAt: number }>();
  const projectResolveInFlight = new Map<string, Promise<ProjectResolution>>();
  const gitGen = new Map<string, number>();
  let globalGitGen = 0;

  const gitKeyOf = (folder: string): string => realpathSafe(resolve(folder));

  const invalidateGitReadiness = (target?: { projectRoot?: string; projectSlug?: string }): void => {
    const rootCandidates = new Set<string>();
    if (typeof target?.projectRoot === "string" && target.projectRoot.trim() !== "") {
      rootCandidates.add(gitKeyOf(target.projectRoot.trim()));
      rootCandidates.add(resolve(target.projectRoot.trim()));
    }
    if (typeof target?.projectSlug === "string" && target.projectSlug.trim() !== "") {
      const reg = readProjectRegistration(deps.stateDir, target.projectSlug.trim());
      if (reg !== undefined) {
        rootCandidates.add(gitKeyOf(reg.root));
        rootCandidates.add(resolve(reg.root));
      }
    }
    if (rootCandidates.size === 0) {
      globalGitGen += 1;
      gitCache.clear();
      gitInFlight.clear();
      projectResolveCache.clear();
      projectResolveInFlight.clear();
      return;
    }
    for (const key of [...gitCache.keys()]) {
      for (const root of rootCandidates) {
        if (key === root || key.startsWith(`${root}/`) || root.startsWith(`${key}/`)) {
          gitCache.delete(key);
          gitInFlight.delete(key);
          gitGen.set(key, (gitGen.get(key) ?? 0) + 1);
          break;
        }
      }
    }
    for (const key of [...projectResolveCache.keys()]) {
      for (const root of rootCandidates) {
        if (key === root || key.startsWith(`${root}/`) || root.startsWith(`${key}/`)) {
          projectResolveCache.delete(key);
          projectResolveInFlight.delete(key);
          gitGen.set(key, (gitGen.get(key) ?? 0) + 1);
          break;
        }
      }
    }
    for (const root of rootCandidates) {
      gitGen.set(root, (gitGen.get(root) ?? 0) + 1);
      gitInFlight.delete(root);
      projectResolveInFlight.delete(root);
    }
  };

  const getResolvedProject = async (folder: string): Promise<ProjectResolution> => {
    const key = gitKeyOf(folder);
    const cached = projectResolveCache.get(key);
    const now = nowFn();
    if (cached !== undefined && now - cached.cachedAt < RESOLVE_PROJECT_TTL_MS) {
      return cached.value;
    }
    const existing = projectResolveInFlight.get(key);
    if (existing !== undefined) return existing;

    const startGlobalGen = globalGitGen;
    const startKeyGen = gitGen.get(key) ?? 0;
    const job = (deps.probeResolveProject ?? resolveProjectAsync)(folder)
      .then((value) => {
        if (globalGitGen === startGlobalGen && (gitGen.get(key) ?? 0) === startKeyGen) {
          projectResolveCache.set(key, { value, cachedAt: nowFn() });
        }
        return value;
      })
      .finally(() => {
        if (projectResolveInFlight.get(key) === job) projectResolveInFlight.delete(key);
      });
    projectResolveInFlight.set(key, job);
    return job;
  };

  const getGitReadiness = async (folder: string | null): Promise<GitReadinessResult> => {
    if (folder === null || folder.trim() === "") return { gitRepo: false, hasCommits: false };
    const key = gitKeyOf(folder);
    const cached = gitCache.get(key);
    const now = nowFn();
    if (cached !== undefined && now - cached.cachedAt < GIT_READINESS_TTL_MS) {
      return cached.value;
    }
    const existing = gitInFlight.get(key);
    if (existing !== undefined) return existing;

    const startGlobalGen = globalGitGen;
    const startKeyGen = gitGen.get(key) ?? 0;
    const probe = (deps.probeGitReadiness ?? inspectGitReadinessAsync)(folder);
    const job = probe
      .then((value) => {
        if (globalGitGen === startGlobalGen && (gitGen.get(key) ?? 0) === startKeyGen) {
          gitCache.set(key, { value, cachedAt: nowFn() });
        }
        return value;
      })
      .finally(() => {
        if (gitInFlight.get(key) === job) gitInFlight.delete(key);
      });
    gitInFlight.set(key, job);
    return job;
  };

  // ---- vaultStatus cache (15s TTL) ----------------------------------------------------------
  let vaultCache: { value: VaultStatusView; cachedAt: number } | undefined;
  let vaultInFlight: Promise<VaultStatusView> | undefined;
  let vaultGen = 0;

  const invalidateVaultStatus = (): void => {
    vaultGen += 1;
    vaultCache = undefined;
    vaultInFlight = undefined;
  };

  const readUncachedVaultStatus = async (): Promise<VaultStatusView> => {
    if (deps.probeVaultStatus !== undefined) {
      return deps.probeVaultStatus();
    }
    try {
      const base = readVaultStatus(deps.home);
      if (!base.configured) {
        const ghAuth = await probeGhAuth(deps.vaultRunner);
        return readVaultStatus(deps.home, undefined, ghAuth);
      }
      return base;
    } catch (err) {
      return {
        configured: false,
        historyImports: deps.factory.history.allStatus(),
        repo: null,
        branch: "main",
        nodeId: "node",
        hasPassphrase: false,
        cloneExists: false,
        lastHydratedAt: null,
        lastHydrateMode: null,
        lastPushedAt: null,
        sharedSecrets: { ascKey: false, ascCredentials: false, gplayServiceAccount: false, eyeConfig: false },
        hydratedApps: [],
        ghInstalled: false,
        ghAuthenticated: false,
        ghUser: null,
        suggestedRepo: null,
        error: messageOf(err),
      };
    }
  };

  const getVaultStatus = async (): Promise<VaultStatusView> => {
    const now = nowFn();
    const hasPendingHistory = vaultCache?.value.historyImports?.some((item) => item.status === "pending") === true;
    if (vaultCache !== undefined && !hasPendingHistory && now - vaultCache.cachedAt < VAULT_STATUS_TTL_MS) {
      return vaultCache.value;
    }
    if (vaultInFlight !== undefined) return vaultInFlight;
    const startGen = vaultGen;
    const job = readUncachedVaultStatus()
      .then((value) => {
        if (vaultGen === startGen) {
          vaultCache = { value, cachedAt: nowFn() };
        }
        return value;
      })
      .finally(() => {
        if (vaultInFlight === job) vaultInFlight = undefined;
      });
    vaultInFlight = job;
    return job;
  };

  // ---- mailbox.jsonl summary cache keyed by (mtimeMs, size) ---------------------------------
  const mailboxCache = new Map<string, { mtimeMs: number; size: number; summary: MailboxSummary }>();

  const getMailboxSummary = (filePath: string): MailboxSummary => {
    let mtimeMs: number;
    let size: number;
    try {
      const st = statSync(filePath);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      mailboxCache.delete(filePath);
      return EMPTY_MAILBOX_SUMMARY;
    }
    const cached = mailboxCache.get(filePath);
    if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size) {
      return cached.summary;
    }
    const summary = computeMailboxSummary(filePath);
    // Re-stat if computeMailboxSummary quarantined an unterminated tail; keeps cache exact.
    try {
      const after = statSync(filePath);
      mailboxCache.set(filePath, { mtimeMs: after.mtimeMs, size: after.size, summary });
    } catch {
      mailboxCache.delete(filePath);
    }
    return summary;
  };

  const getLatestDirectiveForProject = (slug: string): MailboxDirectiveSummary | null =>
    getMailboxSummary(join(projectStateDir(deps.stateDir, slug), "mailbox.jsonl")).latestDirective;

  // ---- skillHub cache (15s TTL) -------------------------------------------------------------
  const skillHubCache = new Map<string, { value: ReturnType<typeof inspectSkillHub>; cachedAt: number }>();

  const invalidateSkillHub = (): void => {
    skillHubCache.clear();
  };

  const getSkillHub = (input: {
    userHome: string;
    projectRoot?: string;
    configuredPacks?: string[];
    lanes: Lanes;
  }): ReturnType<typeof inspectSkillHub> => {
    const packsKey = input.configuredPacks === undefined ? "__undef__" : [...input.configuredPacks].sort().join(",");
    const lanesKey = `${input.lanes.supervisor}\0${input.lanes.lead}\0${input.lanes.worker}\0${input.lanes.watch}\0${input.lanes.freshEyes}`;
    const key = `${input.projectRoot ?? ""}\0${input.userHome}\0${packsKey}\0${lanesKey}`;
    const now = nowFn();
    const cached = skillHubCache.get(key);
    if (cached !== undefined && now - cached.cachedAt < SKILL_HUB_TTL_MS) {
      return cached.value;
    }
    const value = (deps.probeSkillHubFn ?? inspectSkillHub)({
      stateDir: deps.stateDir,
      paseoHome: deps.home,
      slpLanes: input.lanes,
      userHome: input.userHome,
      projectRoot: input.projectRoot,
      configuredPacks: input.configuredPacks,
    });
    skillHubCache.set(key, { value, cachedAt: nowFn() });
    return value;
  };

  // ---- osSandbox cache (30s TTL when probeOsSandbox is not injected) ------------------------
  let osSandboxCache: { value: OsSandboxStatus; cachedAt: number } | undefined;

  const invalidateOsSandbox = (): void => {
    osSandboxCache = undefined;
  };

  const getOsSandboxStatus = (): OsSandboxStatus => {
    if (deps.probeOsSandbox !== undefined) {
      return toPublicOsSandboxStatus(deps.probeOsSandbox());
    }
    const now = nowFn();
    if (osSandboxCache !== undefined && now - osSandboxCache.cachedAt < OS_SANDBOX_TTL_MS) {
      return osSandboxCache.value;
    }
    const value = toPublicOsSandboxStatus(probeOsNetworkSandbox());
    osSandboxCache = { value, cachedAt: nowFn() };
    return value;
  };

  // ---- storeRelease cache (5s TTL per slug + events.length) ---------------------------------
  const storeReleaseCache = new Map<
    string,
    { eventsLength: number; value: { lastRun: StoreReleaseRunInfo | null; activeHole: StoreReleaseHoleInfo | null }; cachedAt: number }
  >();

  const invalidateStoreRelease = (slug?: string): void => {
    if (slug !== undefined && slug.trim() !== "") {
      storeReleaseCache.delete(slug.trim());
      return;
    }
    storeReleaseCache.clear();
  };

  const getReconciledStoreRelease = (
    project: { slug: string; root: string },
    events: readonly LedgerEvent[],
    panelNow: number,
  ): { lastRun: StoreReleaseRunInfo | null; activeHole: StoreReleaseHoleInfo | null } => {
    const cached = storeReleaseCache.get(project.slug);
    if (cached !== undefined && cached.eventsLength === events.length && panelNow - cached.cachedAt < STORE_RELEASE_TTL_MS) {
      return cached.value;
    }
    const value = deps.readReconciledStoreReleaseForProject(project, events, panelNow);
    storeReleaseCache.set(project.slug, { eventsLength: events.length, value, cachedAt: panelNow });
    return value;
  };

  const invalidateAll = (): void => {
    invalidateGitReadiness();
    invalidateVaultStatus();
    invalidateSkillHub();
    invalidateOsSandbox();
    invalidateStoreRelease();
    mailboxCache.clear();
  };

  const handleStateHubEmit = (event: StateHubEmitEvent): void => {
    const reason = event.reason;
    if (
      reason === "daemon.workspaces" ||
      reason === "daemon.projects" ||
      reason.startsWith("gate.") ||
      reason.startsWith("ledger.") ||
      /(?:worktree|git|claim|gate|accept|reset|onboarding|projectDelete|projectReset|projectRegister|projectRotate|docs.?alignment)/i.test(reason)
    ) {
      invalidateGitReadiness({
        ...(event.projectRoot !== undefined ? { projectRoot: event.projectRoot } : {}),
        ...(event.projectSlug !== undefined ? { projectSlug: event.projectSlug } : {}),
      });
    }
    if (event.productSlug !== undefined || /(?:vault|product|history)/i.test(reason)) {
      invalidateVaultStatus();
    }
    if (reason.startsWith("surface.") || /(?:lane|setup|skill|profile|vault)/i.test(reason)) {
      invalidateSkillHub();
    }
    if (reason.startsWith("store") || reason.startsWith("ledger.") || reason.startsWith("surface.")) {
      invalidateStoreRelease(event.projectSlug);
    }
  };

  const attachStateHub = (stateHub: StateHub): (() => void) => stateHub.onEmit(handleStateHubEmit);

  const emitUsageBackfilled = (slug: string): void => {
    if (deps.stateHub !== undefined) {
      deps.stateHub.emit("usage.backfilled", { projectSlug: slug });
      return;
    }
    deps.onStateChange?.({ handler: "usage.backfilled", projectSlug: slug });
  };

  // ---- main snapshot gather -----------------------------------------------------------------
  const gatherSnapshot = async (input: { projectRoot?: string }, context?: SurfaceCallContext) => {
    const panelFolder = input.projectRoot !== undefined && input.projectRoot.trim() !== "" ? input.projectRoot.trim() : null;
    const daemon = deps.resolveDaemon(context);

    // Kick off daemon & folder-independent I/O immediately while resolving project identity.
    const projectResolvePromise = (async (): Promise<import("../shared/view.ts").ProjectView | null> => {
      if (panelFolder === null) return null;
      const resolved = await getResolvedProject(panelFolder);
      if (resolved.ok) {
        return {
          slug: resolved.slug,
          root: resolved.root,
          name: basename(resolved.root) || resolved.slug,
          commonDir: resolved.gitCommonDir,
        };
      }
      const normInput = realpathSafe(resolve(panelFolder));
      const matched = listProjectRegistrations(deps.stateDir).find(
        (reg) =>
          reg.root === panelFolder ||
          resolve(reg.root) === resolve(panelFolder) ||
          realpathSafe(resolve(reg.root)) === normInput ||
          reg.slug === panelFolder,
      );
      if (matched !== undefined) {
        const missing = !existsSync(matched.root);
        return {
          slug: matched.slug,
          root: matched.root,
          name: matched.name ?? (basename(matched.root) || matched.slug),
          ...(matched.commonDir !== undefined ? { commonDir: matched.commonDir } : {}),
          ...(missing ? { missingRoot: true } : {}),
        };
      }
      return null;
    })();

    const agentsPromise = (async () => {
      try {
        const page = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
        return {
          ok: true as const,
          rawAgents: page.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null),
        };
      } catch (err) {
        return { ok: false as const, error: `daemon unavailable: ${messageOf(err)}`, rawAgents: [] as SurfaceAgentSnapshot[] };
      }
    })();

    const providersPromise = (async () => {
      try {
        const providers = await deps.resolveProviders(daemon);
        return { ok: true as const, providers, loading: providers.length === 0 && deps.providersLoadingNow() };
      } catch (err) {
        return { ok: false as const, error: `daemon unavailable: ${messageOf(err)}`, providers: [] as ProviderEntry[], loading: false };
      }
    })();

    const pluginsPromise = (async (): Promise<DaemonPluginItem[] | null> => {
      try {
        const listed = await (deps.listPlugins ?? listDaemonPlugins)(deps.home);
        return listed.ok ? listed.plugins : null;
      } catch {
        return null;
      }
    })();

    const vaultPromise = getVaultStatus();
    const gitPromise = getGitReadiness(panelFolder);

    const project = await projectResolvePromise;
    if (project !== null) {
      selfHealProjectSupervisorIfStale(deps.stateDir, project.slug, { onLog: log });
    }
    const lanes = loadLanes(deps.stateDir, project?.slug);
    if (!lanes.ok) return { ok: false as const, code: "lanes-unreadable" as const, error: lanes.reason };
    const machineLanes = loadLanes(deps.stateDir);
    if (!machineLanes.ok) return { ok: false as const, code: "lanes-unreadable" as const, error: machineLanes.reason };

    const streamErrors = new Map<string, string>();
    const streamForSlug = (slug: string): ProjectEventStream => {
      try {
        return { slug, events: deps.factoryForSlug(slug).ledger.events };
      } catch (error) {
        const message = messageOf(error);
        streamErrors.set(slug, message);
        log(`snapshot: project ${slug} ledger unreadable — ${message}`);
        return { slug, events: [] };
      }
    };
    const scopedStream = (slug: string): ProjectEventStream =>
      readProjectRegistration(deps.stateDir, slug) !== undefined
        ? streamForSlug(slug)
        : { slug, events: deps.factory.ledger.events };
    const allEvents: readonly LedgerEvent[] =
      deps.registry === undefined ? deps.factory.ledger.events : project !== null ? scopedStream(project.slug).events : [];
    const bound = deps.agentTaskIndex(allEvents);

    const activeProductReg = project !== null ? findProductByProject(deps.stateDir, project.slug) : undefined;
    const canScanRepo = project !== null && project.missingRoot !== true;
    let configuredPacks: string[] | undefined;
    let projectSettings: ProjectSettings = { schemaVersion: 1, revision: 0 };
    if (project !== null) {
      try {
        projectSettings = readProjectSettings(deps.stateDir, project.slug);
        configuredPacks = projectSettings.skillPacks;
      } catch {
        configuredPacks = [];
        projectSettings = { schemaVersion: 1, revision: 0 };
      }
    }

    const userHome = deps.resolveSurfaceUserHome();
    const openDesignPromise = Promise.resolve().then(() =>
      project === null || project.missingRoot === true
        ? null
        : (deps.probeOpenDesignFn ?? probeOpenDesign)(deps.stateDir, project.slug, project.root),
    );
    const skillHubPromise = Promise.resolve().then(() =>
      getSkillHub({
        lanes: lanes.lanes,
        userHome,
        projectRoot: project?.root,
        configuredPacks,
      }),
    );
    const classifiedRepoMcpsPromise = Promise.resolve().then((): ClassifiedRepoMcp[] =>
      canScanRepo
        ? (deps.probeClassifyRepoMcpsFn ?? classifyRepoMcps)({
            stateDir: deps.stateDir,
            projectSlug: project.slug,
            projectRoot: project.root,
            projectSettings,
          })
        : [],
    );
    const repoSkillsPromise = Promise.resolve().then((): RepoSkillView[] =>
      canScanRepo
        ? (deps.probeDiscoverRepoSkillsFn ?? discoverRepoSkills)(project.root).map(({ name, source, relativePath }) => ({
            name,
            source,
            relativePath,
          }))
        : [],
    );
    const catalogServersPromise = Promise.resolve().then((): HelperMcpServerEntry[] => {
      try {
        return discoverHelperMcps({ stateDir: deps.stateDir, userHome }).servers;
      } catch {
        return [];
      }
    });
    const osSandboxPromise = Promise.resolve().then(() => getOsSandboxStatus());

    const [
      agentsResult,
      providersResult,
      daemonPlugins,
      vaultStatus,
      gitReadiness,
      openDesignResult,
      skillHubResult,
      classifiedRepoMcps,
      repoSkills,
      catalogServers,
      osSandbox,
    ] = await Promise.all([
      agentsPromise,
      providersPromise,
      pluginsPromise,
      vaultPromise,
      gitPromise,
      openDesignPromise,
      skillHubPromise,
      classifiedRepoMcpsPromise,
      repoSkillsPromise,
      catalogServersPromise,
      osSandboxPromise,
    ]);

    const rawAgents = agentsResult.rawAgents;
    let providers: ProviderEntry[] = [];
    let providersLoading = false;
    let daemonError: string | null = null;
    if (!agentsResult.ok) {
      daemonError = agentsResult.error;
    } else if (!providersResult.ok) {
      daemonError = providersResult.error;
    } else {
      providers = providersResult.providers;
      providersLoading = providersResult.loading;
    }

    const seatOfProject = (seat: "supervisor" | "lead"): SurfaceAgentSnapshot | undefined =>
      deps.seatCandidatesForScope(rawAgents, seat, project?.slug)[0];
    const supervisorRaw = agentsResult.ok ? seatOfProject("supervisor") : undefined;
    const leadRaw = agentsResult.ok ? seatOfProject("lead") : undefined;

    const allProductsList = listProductRegistrations(deps.stateDir);
    const allProductsView = allProductsList.map((prod) => buildProductSummaryView(deps.stateDir, prod, rawAgents));
    const activeProductView =
      project !== null ? (allProductsView.find((p) => p.members.some((m) => m.slug === project.slug)) ?? null) : null;
    const panelProduct = project !== null ? buildProductPanelContext(deps.stateDir, project.slug) : null;

    const taskInProjectMemo = new Map<string, boolean>();
    const isTaskInProject = (task: string, root: string, slug?: string): boolean => {
      let hit = taskInProjectMemo.get(task);
      if (hit === undefined) {
        hit = deps.taskInProject(task, root, slug);
        taskInProjectMemo.set(task, hit);
      }
      return hit;
    };

    const inScope = (agent: SurfaceAgentSnapshot): boolean => {
      if (project === null) {
        return (
          agent.labels.seat !== undefined ||
          supervisorRaw?.id === agent.id ||
          leadRaw?.id === agent.id ||
          inferRoleFromProviderId(agent.provider) === "supervisor" ||
          inferRoleFromProviderId(agent.provider) === "lead" ||
          bound.has(agent.id)
        );
      }
      if (supervisorRaw?.id === agent.id || leadRaw?.id === agent.id) return true;
      if (
        activeProductReg !== undefined &&
        agent.labels.seat === "supervisor" &&
        (agent.labels.project === activeProductReg.primaryProject || agent.labels.product === activeProductReg.slug)
      ) {
        return true;
      }
      if (agent.labels.seat !== undefined) return agent.labels.project === project.slug;
      const task = bound.get(agent.id);
      return task !== undefined && isTaskInProject(task, project.root, project.slug);
    };

    const relevant = rawAgents.filter(inScope).slice(0, SNAPSHOT_AGENT_CAP);
    const agents: AgentView[] = [];
    for (const agent of relevant) {
      const seatOverride =
        agent.id === supervisorRaw?.id ? ("supervisor" as const) : agent.id === leadRaw?.id ? ("lead" as const) : undefined;
      const viewSlug =
        (agent.labels.seat === "supervisor" || seatOverride === "supervisor") && activeProductReg !== undefined
          ? activeProductReg.primaryProject
          : project?.slug;
      agents.push(deps.agentViewOf(agent, bound.get(agent.id) ?? null, seatOverride, viewSlug, providers));
    }
    const supervisor = supervisorRaw === undefined ? null : (agents.find((agent) => agent.id === supervisorRaw.id) ?? null);
    const lead = leadRaw === undefined ? null : (agents.find((agent) => agent.id === leadRaw.id) ?? null);

    const supervisorCandidates: AgentView[] = [];
    if (project !== null && supervisorRaw !== undefined) {
      for (const agent of rawAgents) {
        if (supervisorCandidates.length >= 5) break;
        if (agent.id === supervisorRaw.id || agent.id === leadRaw?.id) continue;
        if (!deps.agentInProjectWorkspace(agent, project)) continue;
        if (!isSupervisorCandidate(agent, { stateDir: deps.stateDir, slug: project.slug, providers })) continue;
        supervisorCandidates.push(deps.agentViewOf(agent, null, undefined, project.slug, providers));
      }
    }

    const events =
      project === null
        ? allEvents
        : allEvents.filter(
            (evt) => !("task" in evt) || (typeof evt.task === "string" && isTaskInProject(evt.task, project.root, project.slug)),
          );

    const enrichProjectView = (entry: import("../shared/view.ts").ProjectView): import("../shared/view.ts").ProjectView => {
      const reg = readProjectRegistration(deps.stateDir, entry.slug);
      const entryProduct = findProductByProject(deps.stateDir, entry.slug);
      const liveSup = deps.seatCandidatesForScope(rawAgents, "supervisor", entry.slug)[0];
      const liveLead = deps.seatAgentByIdentity(rawAgents, entry.slug, "lead");
      const resolvedCommonDir =
        entry.commonDir ??
        reg?.commonDir ??
        join(entry.root, ".git");
      const ledgerError = streamErrors.get(entry.slug);
      return {
        slug: entry.slug,
        root: entry.root,
        name: entry.name ?? reg?.name ?? (basename(entry.root) || entry.slug),
        ...(resolvedCommonDir !== undefined ? { commonDir: resolvedCommonDir } : {}),
        ...(entry.missingRoot ? { missingRoot: true } : {}),
        ...(ledgerError !== undefined ? { ledgerError } : {}),
        supervisorId: liveSup?.id ?? entryProduct?.supervisor ?? reg?.supervisor ?? entry.supervisorId ?? null,
        leadId: liveLead?.id ?? reg?.lead ?? entry.leadId ?? null,
      };
    };
    const enrichedProject = project === null ? null : enrichProjectView(project);

    const updateSnap = deps.getLocalUpdateSnapshot() ?? getCachedPluginUpdateStatus(deps.home);

    // Non-blocking usage read: read cached/existing usage.json immediately and
    // run backfillProject asynchronously in the background if needed.
    let usageFile: ProjectUsageFile | undefined = undefined;
    if (enrichedProject !== null && deps.usage !== undefined) {
      try {
        if (typeof deps.usage.readCachedProjectUsage === "function") {
          usageFile = deps.usage.readCachedProjectUsage(enrichedProject.slug);
          if (usageFile === undefined || usageFile.backfilledAt === undefined) {
            deps.usage.triggerBackfillInBackground?.(enrichedProject.slug, () => {
              emitUsageBackfilled(enrichedProject.slug);
            });
          }
        } else {
          usageFile = await deps.usage.loadOrBackfillProjectUsage(enrichedProject.slug);
        }
      } catch (error) {
        log(`usage: rollup read of ${enrichedProject.slug} deferred — ${messageOf(error)}`);
      }
    }

    const panelRegistration = enrichedProject === null ? undefined : readProjectRegistration(deps.stateDir, enrichedProject.slug);
    let heldSupervisorMailCount = 0;
    if (enrichedProject !== null) {
      const supMailboxPath =
        activeProductReg !== undefined
          ? productMailboxPath(deps.stateDir, activeProductReg.slug)
          : join(projectStateDir(deps.stateDir, enrichedProject.slug), "mailbox.jsonl");
      heldSupervisorMailCount = getMailboxSummary(supMailboxPath).supervisorQueuedCount;
    }

    const companionTools = deps.buildCompanionToolsView();
    const panelMissingPrerequisites = companionTools
      .filter((tool) => tool.status !== "running" || tool.error !== null)
      .map((tool) => tool.title);
    const effectiveLanes = normalizeLanesWithProviders(lanes.lanes, providers);
    const effectiveMachineLanes = normalizeLanesWithProviders(machineLanes.lanes, providers);
    const effectiveDispositionLanes = normalizeDispositionLanesWithProviders(lanes.dispositionLanes, providers);
    const effectiveMachineDispositionLanes = normalizeDispositionLanesWithProviders(machineLanes.dispositionLanes, providers);
    const profileInfo = deps.laneProfilesGather(enrichedProject?.slug, effectiveLanes, providers, {
      dispositionLanes: effectiveDispositionLanes,
      dispositionFallbackToWorker: lanes.dispositionFallbackToWorker,
    });
    const panelRegistrations = new Map(listProjectRegistrations(deps.stateDir).map((reg) => [reg.slug, reg]));
    const queueSnap = deps.currentGateQueueSnapshot();
    const panelGateQueue =
      enrichedProject !== null && panelRegistration !== undefined
        ? deps.panelGateQueueEntries(queueSnap, enrichedProject.slug, enrichedProject.root, panelRegistrations)
        : undefined;
    const panelNow = nowFn();
    const panelStoreRelease =
      enrichedProject !== null && panelRegistration !== undefined
        ? getReconciledStoreRelease({ slug: enrichedProject.slug, root: enrichedProject.root }, events, panelNow)
        : null;
    const panelLatestDirective =
      enrichedProject !== null && panelRegistration !== undefined
        ? getLatestDirectiveForProject(enrichedProject.slug)
        : null;

    let revivableSeats: { supervisor?: RevivableSeatRecord | null; lead?: RevivableSeatRecord | null } | undefined;
    let revivablePeers: Record<string, RevivableSeatRecord> | undefined;
    if (enrichedProject !== null && panelRegistration !== undefined) {
      let revivableSupervisor: RevivableSeatRecord | null = null;
      let revivableLead: RevivableSeatRecord | null = null;
      try {
        if (supervisor === null) {
          revivableSupervisor =
            (activeProductReg !== undefined
              ? readRevivableSeat(deps.stateDir, { seatKind: "product-supervisor", productSlug: activeProductReg.slug })
              : readRevivableSeat(deps.stateDir, { seatKind: "supervisor", projectSlug: enrichedProject.slug })) ?? null;
        }
      } catch {
        revivableSupervisor = null;
      }
      try {
        if (lead === null) {
          revivableLead =
            readRevivableSeat(deps.stateDir, { seatKind: "lead", projectSlug: enrichedProject.slug }) ?? null;
        }
      } catch {
        revivableLead = null;
      }
      revivableSeats = { supervisor: revivableSupervisor, lead: revivableLead };
      try {
        const peerRecords = listRevivablePeers(deps.stateDir, enrichedProject.slug);
        if (peerRecords.length > 0) {
          revivablePeers = {};
          for (const rec of peerRecords) {
            if (rec.task) revivablePeers[rec.task] = rec;
          }
        }
      } catch {
        revivablePeers = undefined;
      }
    }

    const panelDocsAlignment: DocsAlignmentView | null =
      enrichedProject !== null && canScanRepo && panelRegistration !== undefined
        ? docsAlignmentInspectionToView(
            inspectProjectDocsAlignment(enrichedProject.root, deps.stateDir, enrichedProject.slug, {
              ...(deps.isDocsAlignmentRunActive !== undefined
                ? { isRunActive: (runId) => deps.isDocsAlignmentRunActive!(enrichedProject.slug, runId) }
                : {}),
            }),
          )
        : null;

    const view = foldView({
      stateDir: deps.stateDir,
      generatedAt: new Date(panelNow).toISOString(),
      lanes: effectiveLanes,
      events,
      usage: usageFile,
      daemon: { agents, supervisor, lead, providers, providersLoading, daemonError },
      companions: {
        plugins: daemonPlugins,
        updates: updateSnap?.statuses ?? null,
        checkedAt: updateSnap?.checkedAt ?? null,
      },
      vault: vaultStatus,
      project: enrichedProject,
      products: allProductsView,
      activeProduct: activeProductView,
      panel: {
        usage: deps.usage === undefined ? undefined : usageFile ?? null,
        ...deps.handoffPanelFacts(enrichedProject?.slug, foldTasks(events), effectiveLanes),
        seatLanes: deps.seatLanesOf(enrichedProject?.slug, effectiveLanes),
        dispositionLanes: effectiveDispositionLanes,
        dispositionFallbackToWorker: lanes.dispositionFallbackToWorker,
        profile: {
          active: profileInfo.profiles.find((p) => p.id === profileInfo.activeProfileId) ?? null,
          list: profileInfo.profiles,
          modified: profileInfo.activeProfileModified,
        },
        project: enrichedProject,
        ...(panelProduct !== null ? { product: panelProduct } : {}),
        registered: panelRegistration !== undefined,
        folder: panelFolder,
        git: gitReadiness,
        missingPrerequisites: panelMissingPrerequisites,
        openDesign: openDesignResult,
        rotationState: panelRegistration?.rotationState ?? null,
        handoffRequestedAt: panelRegistration?.handoffRequestedAt ?? null,
        heldSupervisorMailCount,
        supervisorCandidates,
        setupProposal: enrichedProject === null ? null : deps.readRecoveredSetupProposal(enrichedProject.slug),
        ...(panelGateQueue === undefined ? {} : { gateQueue: panelGateQueue }),
        release: enrichedProject ? releaseProgress(deps.stateDir, enrichedProject.slug, enrichedProject.root, events, panelNow, deps.vaultRunner) : undefined,
        ...(panelStoreRelease !== null ? { storeRelease: panelStoreRelease } : {}),
        ...(panelLatestDirective !== null ? { latestDirective: panelLatestDirective } : {}),
        ...(revivableSeats !== undefined ? { revivableSeats } : {}),
        ...(revivablePeers !== undefined ? { revivablePeers } : {}),
        docsAlignment: panelDocsAlignment,
        now: panelNow,
      },
    });

    const { projectHelperMcps, projectHelperMcpsExplicit } = foldProjectHelperMcps({
      project: enrichedProject,
      catalogServers,
      projectSettings,
      classifiedRepoMcps,
    });

    return {
      ok: true as const,
      view: {
        ...view,
        machineLanes: effectiveMachineLanes,
        dispositionLanes: effectiveDispositionLanes,
        machineDispositionLanes: effectiveMachineDispositionLanes,
        dispositionFallbackToWorker: lanes.dispositionFallbackToWorker,
        machineDispositionFallbackToWorker: machineLanes.dispositionFallbackToWorker,
        skillHub: skillHubResult,
        companionTools,
        helperMcps: helperMcpRoster(catalogServers),
        projectHelperMcps,
        projectHelperMcpsExplicit,
        osSandbox,
        repoSkills,
        gateQueueConcurrency: queueSnap.concurrency,
        ...profileInfo,
      },
    };
  };

  return {
    getGitReadiness,
    invalidateGitReadiness,
    getVaultStatus,
    invalidateVaultStatus,
    getMailboxSummary,
    getLatestDirectiveForProject,
    invalidateSkillHub,
    invalidateStoreRelease,
    invalidateOsSandbox,
    handleStateHubEmit,
    invalidateAll,
    attachStateHub,
    gatherSnapshot,
  };
}
