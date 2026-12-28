/**
 * Server-side Factory Setup Runner (ADR 0073 — Wave 2):
 * - Tier 0 (`inspectFactoryForProject`): secret-free, context-bounded Project &
 *   Factory readiness snapshot.
 * - Tier 1 (`executeFactorySetup` when bundle tier === 1): sequential execution
 *   with strictly project-scoped `hydrateVaultDirect(..., { runtimeOnly: true, projectDir })`,
 *   additive `factory-skills-pack`, `set_skill_pack`, and lock-safe `sync_open_design`.
 * - Tier 2 (`executeFactorySetup` when bundle tier === 2): upfront preconditions,
 *   `ghAuth` preflight, missing Vault key warnings, and atomic `SetupProposalRecord`
 *   persistence under `<projectStateDir>/setup-proposal.json`.
 * - Shared step execution (`applySetupProposalSteps`) reused by Wave 3a
 *   `factory.setup_proposal.approve`.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  appendSetupAudit,
  classifySetupActionTier,
  scrubSetupDiagnostic,
  validateFactorySetupInput,
  writeSetupProposal,
  recoverInterruptedSetupProposal,
} from "./core/factory-setup.ts";
import type {
  FactorySetupAction,
  FactorySetupCompanionId,
  FactorySetupTier,
  SetupActionStepResult,
  SetupProposalRecord,
} from "./core/factory-setup.ts";
import { FactoryError } from "./core/errors.ts";
import { isReadOnlyPeerDisposition } from "./core/events.ts";
import type { Factory } from "./core/factory.ts";
import { withProjectIngressLock } from "./core/project-ingress-lock.ts";
import {
  findProductByProject,
  readProductRegistration,
  resolveProductMember,
  validateProductMemberDependencies,
  type ProductMember,
} from "./core/products.ts";
import { projectLedgerPath } from "./core/ledger-project.ts";
import { readProjectRegistration } from "./core/project.ts";
import type { ProductService } from "./product-service.ts";
import {
  readProjectSettings,
  readReleaseSettings,
  readStoreReleaseSettings,
  setProjectHelperMcps,
  setProjectReleaseSettings,
  setProjectSkillPacks,
  setProjectStoreReleaseSettings,
  setRepoMcpTrust,
} from "./core/project-settings.ts";
import {
  readReleaseLabProjectSettings,
  writeReleaseLabProjectExecutionTarget,
  type StoreExecutionTarget,
} from "./core/release-lab-settings.ts";
import type { ProjectReleaseMode, ProjectStoreReleaseMode } from "./core/project-settings.ts";
import { resolveStoreReleaseCapability } from "./core/store-release-capability.ts";
import type { StoreReleaseSupervisorTier } from "./core/store-release-capability.ts";
import { detectMobilePlatforms } from "./core/store-release-probe.ts";
import { inspectProjectDocsAlignment } from "./core/docs-alignment.ts";
import type { DocsAlignmentStatus } from "./core/docs-alignment.ts";
import type { DocsAlignmentRunInput, DocsAlignmentRunResult } from "./docs-alignment-runner.ts";
import {
  detectProjectSkillPacks,
  inspectFactorySkillPack,
  installOrUpdateFactorySkillPack,
} from "./core/companion-tools.ts";
import type { CompanionToolRunner } from "./core/companion-tools.ts";
import { projectSkillPackInventory } from "./core/skill-hub.ts";
import {
  UNIVERSAL_HELPER_MCPS,
  classifyRepoMcps,
  detectProjectHelperMcps,
  discoverHelperMcps,
  getHelperMcpReadOnlyAccess,
  getHelperMcpTransportMode,
  setHelperMcpEnabled,
  syncHelperMcpsIfNeeded,
  type HelperMcpAuthMode,
  type HelperMcpReadOnlyAccess,
  type HelperMcpServerEntry,
  type HelperMcpTransportMode,
} from "./core/helper-mcp-sync.ts";
import {
  probeOsNetworkSandbox,
  toPublicOsSandboxStatus,
  type OsNetworkSandboxStatus,
} from "./core/os-sandbox.ts";
import { discoverRepoMcps, type DiscoveredRepoMcp } from "./core/repo-capabilities.ts";
import { provisionPiAgentHome } from "./core/pi-home.ts";
import { discoverOpenDesignProjects, syncOpenDesignLink } from "./core/open-design/open-design-link.ts";
import {
  builtinVaultRunner,
  hydrateVaultDirect,
  inspectGithubRepoVisibility,
  isLocalCompanionGitSource,
  loadVaultConfig,
  parseGithubSlugFromRemoteUrl,
  probeCompanionGitAccess,
  probeGhAuth,
  probeGhOwners,
  scanTrackedSensitiveFiles,
} from "./core/vault.ts";
import type { GithubRepoVisibilityInspection, VaultRunner } from "./core/vault.ts";
import {
  materializeVaultSkillsFromRuntime,
  readVaultStoreReadiness,
  resolveVaultUserHome,
} from "./core/vault-materialization.ts";
import { COMPANION_CATALOG } from "../shared/companions.ts";
import { installDaemonPlugin, listDaemonPlugins } from "./daemon-cli.ts";
import { probeOpenDesign } from "./panel.ts";
import { projectPeersInFlight, taskFactoryOf } from "./peer-in-flight.ts";
import { ensureProjectRegistered } from "./projects.ts";
import type { FactoryRegistry } from "./projects.ts";
import { resolveReleaseLabWithDaemon } from "./store-release.ts";
import type { SurfaceDaemonApi } from "./surface-rpc.ts";

export const VAULT_HYDRATE_TIMEOUT_MS = 60_000;
export const COMPANION_INSTALL_TIMEOUT_MS = 120_000;
export const OPEN_DESIGN_INSPECT_MAX_PROJECTS = 20;

const UNIVERSAL_HELPER_MCP_SET: ReadonlySet<string> = new Set(UNIVERSAL_HELPER_MCPS);
const STACK_HELPER_MCP_SET: ReadonlySet<string> = new Set([
  "expo-mcp",
  "supabase",
  "firebase",
  "chrome-devtools-mcp",
]);

export type FactoryInspectHelperMcpOrigin = "universal" | "stack" | "explicit" | "repo";

export interface FactorySetupProjectTarget {
  slug: string;
  root: string;
}

export interface FactorySetupRunnerDeps {
  stateDir: string;
  home: string;
  userHome?: string;
  factory?: Factory;
  registry?: FactoryRegistry;
  daemon?: SurfaceDaemonApi | (() => SurfaceDaemonApi | undefined);
  productService?: ProductService;
  listPlugins?: typeof listDaemonPlugins;
  installPlugin?: typeof installDaemonPlugin;
  vaultRunner?: VaultRunner;
  companionToolRunner?: CompanionToolRunner;
  activeProposalRuns?: Map<string, string> | Set<string>;
  onStateChange?: (event: { handler: string; projectSlug?: string; projectRoot?: string }) => void;
  onLog?: (message: string) => void;
  now?: () => string;
  vaultHydrateTimeoutMs?: number;
  companionInstallTimeoutMs?: number;
  probeOsSandbox?: () => OsNetworkSandboxStatus;
  runDocsAlignment?: (input: DocsAlignmentRunInput) => Promise<DocsAlignmentRunResult>;
  isDocsAlignmentRunActive?: (slug: string, runId: string) => boolean;
}

export interface FactoryInspectSnapshot {
  project: {
    slug: string;
    root: string;
  };
  isMobile: boolean;
  detectedPlatforms: Array<"android" | "ios" | "expo">;
  hasOrigin: boolean;
  hasStoreManifest: boolean;
  companions: {
    "factory-release-lab": {
      installed: boolean;
      enabled: boolean;
      status: string;
    };
    "factory-skills-pack": {
      installed: boolean;
      status: string;
      installedCoreCount: number;
      revision: string | null;
    };
  };
  release: {
    mode: ProjectReleaseMode;
    branch: string | null;
  };
  storeRelease: {
    mode: ProjectStoreReleaseMode;
    executionTarget: StoreExecutionTarget;
    remoteDispatchRepo: string | null;
    supervisorTier: StoreReleaseSupervisorTier;
    leadEnabled: boolean;
  };
  skillPacks: {
    enabled: string[];
    available: Array<{
      id: string;
      label: string;
      autoDetected: boolean;
    }>;
  };
  helperMcps: Array<{
    name: string;
    enabled: boolean;
    machineEnabled: boolean;
    status: string;
    authMode: HelperMcpAuthMode;
    statusDetail?: string;
    scope: "project-scoped";
    machineWide: false;
    origin: FactoryInspectHelperMcpOrigin;
    transportMode: HelperMcpTransportMode;
    readOnlyAccess: HelperMcpReadOnlyAccess;
    approvalRequired: boolean;
    sha256?: string;
    sourceFile?: string;
  }>;
  osSandbox: OsNetworkSandboxStatus;
  openDesign: {
    linked: boolean;
    linkedProjectName: string | null;
    syncedAt: string | null;
    bundlePresent: boolean;
    unreadable: string | null;
    availableProjects: Array<{
      projectId: string;
      projectName: string;
      screenCount: number;
    }>;
  };
  vault: {
    configured: boolean;
    ascKey: boolean;
    appleTeamId: boolean;
    gplayJson: boolean;
  };
  ghAuth: {
    installed: boolean;
    authenticated: boolean;
    user: string | null;
    owners?: string[];
    defaultRepoName?: string;
  };
  pendingProposal: {
    id: string;
    actionsHash: string;
    status: SetupProposalRecord["status"];
    reason: string;
    actionKinds: FactorySetupAction["kind"][];
    warnings: string[];
    updatedAt: string;
  } | null;
  docsAlignment: {
    status: DocsAlignmentStatus;
    summary: string;
  };
  freshProjectSetupHint?: string;
}

const FRESH_PROJECT_SETUP_HINT =
  "Fresh project (0 tasks) with Release and Store release off: confirm Release / Store release posture with the Owner upfront. If keeping Store release off for local coding first, focus coding waves on product code (do not hand-author .store-release/manifest.json or manual privacy-policy.md) and delegate store prep/assets/legal pages to Release Lab (Prepare Store Assets / init-manifest / probe) when ready.";

function hasRecordedTasks(stateDir: string, slug: string): boolean {
  const path = projectLedgerPath(stateDir, slug);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      const parsed = JSON.parse(trimmed) as { event?: unknown };
      if (parsed.event === "contract_set") return true;
    } catch {
      // Ignore malformed trailing/legacy lines when probing for recorded tasks.
    }
  }
  return false;
}

export interface ApplySetupProposalOptions {
  applyStoreReleaseMode?: (input: {
    project: FactorySetupProjectTarget;
    mode: ProjectStoreReleaseMode;
  }) => Promise<string | void> | string | void;
  applyStoreExecutionTarget?: (input: {
    project: FactorySetupProjectTarget;
    target: StoreExecutionTarget;
  }) => Promise<string | void> | string | void;
  applyReleaseMode?: (input: {
    project: FactorySetupProjectTarget;
    mode: ProjectReleaseMode;
    branch?: string | null;
  }) => Promise<string | void> | string | void;
  installCompanion?: (input: { id: FactorySetupCompanionId }) => Promise<string>;
  applySkillPack?: (input: {
    project: FactorySetupProjectTarget;
    pack: string;
    enabled: boolean;
  }) => Promise<string> | string;
  applyHelperMcp?: (input: { name: string; enabled: boolean }) => Promise<string> | string;
  applyProjectHelperMcp?: (input: {
    project: FactorySetupProjectTarget;
    name: string;
    enabled: boolean;
  }) => Promise<string> | string;
  approveRepoMcp?: (input: {
    project: FactorySetupProjectTarget;
    name: string;
    sha256: string;
  }) => Promise<string> | string;
  syncOpenDesign?: (input: {
    project: FactorySetupProjectTarget;
    projectId: string;
  }) => Promise<string> | string;
  setProductMemberContract?: (input: {
    project: FactorySetupProjectTarget;
    action: Extract<FactorySetupAction, { kind: "set_product_member_contract" }>;
  }) => Promise<string> | string;
  alignProjectDocs?: (input: {
    project: FactorySetupProjectTarget;
  }) => Promise<string> | string;
  hydrateVault?: (input: { project: FactorySetupProjectTarget }) => Promise<string>;
  onStepDone?: (steps: SetupActionStepResult[]) => void;
  vaultHydrateTimeoutMs?: number;
  companionInstallTimeoutMs?: number;
}

export type ApplySetupStepsResult =
  | { ok: true; steps: SetupActionStepResult[] }
  | { ok: false; failedIndex: number; code: string; error: string; steps: SetupActionStepResult[] };

export type ExecuteFactorySetupResult =
  | {
      ok: true;
      applied: true;
      tier: 1;
      steps: SetupActionStepResult[];
    }
  | {
      ok: true;
      applied: false;
      proposalPending: true;
      tier: 2;
      proposalId: string;
      actionsHash: string;
      warnings: string[];
    }
  | {
      ok: false;
      code: string;
      error: string;
      tier?: FactorySetupTier;
      steps?: SetupActionStepResult[];
    };

function resolveDaemonApi(daemon?: SurfaceDaemonApi | (() => SurfaceDaemonApi | undefined)): SurfaceDaemonApi | undefined {
  return typeof daemon === "function" ? daemon() : daemon;
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number, code: string, label: string): Promise<T> {
  const effectiveMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new FactoryError(code, `${label} timed out after ${effectiveMs}ms`));
    }, effectiveMs);
    timer.unref?.();
    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function gitHasOrigin(projectRoot: string): boolean {
  try {
    const res = spawnSync("git", ["-C", projectRoot, "remote", "get-url", "origin"], {
      encoding: "utf8",
      timeout: 1_500,
    });
    return res.status === 0 && typeof res.stdout === "string" && res.stdout.trim() !== "";
  } catch {
    return false;
  }
}

async function runGitTextOrNull(
  runner: VaultRunner,
  args: readonly string[],
  cwd: string,
): Promise<string | null> {
  try {
    const buf = await runner({ command: "git", args, cwd });
    const text = buf.toString("utf8").trim();
    return text === "" ? null : text;
  } catch {
    return null;
  }
}

function assertDesignIndexCleanForSync(projectRoot: string): void {
  const unmerged = spawnSync("git", ["-C", projectRoot, "diff", "--name-only", "--diff-filter=U"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  if (unmerged.status === 0 && typeof unmerged.stdout === "string" && unmerged.stdout.trim() !== "") {
    throw new FactoryError(
      "open-design-dirty-index",
      "Repository has unmerged git index conflicts; resolve conflicts before syncing Open Design.",
    );
  }
  const designStatus = spawnSync("git", ["-C", projectRoot, "status", "--porcelain", "--", "design/"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  if (designStatus.status !== 0) {
    throw new FactoryError(
      "open-design-checkpoint-failed",
      "Unable to inspect git status for design/ before Open Design sync.",
    );
  }
  if (typeof designStatus.stdout === "string" && designStatus.stdout.trim() !== "") {
    throw new FactoryError(
      "open-design-dirty-index",
      "design/ has uncommitted or unmerged changes; commit, stash, or resolve conflicts in design/ before syncing Open Design.",
    );
  }
}

async function assertNoWritablePeerInFlight(
  deps: FactorySetupRunnerDeps,
  project: FactorySetupProjectTarget,
): Promise<void> {
  const daemon = resolveDaemonApi(deps.daemon);
  const rootFactory = deps.registry?.root ?? deps.factory;
  if (daemon?.agents?.list === undefined || rootFactory === undefined) return;
  const page = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
  const live = page.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null);
  const source = { factory: rootFactory, ...(deps.registry === undefined ? {} : { registry: deps.registry }) };
  const inFlight = projectPeersInFlight({
    stateDir: deps.stateDir,
    slug: project.slug,
    root: project.root,
    source,
    live,
    law: "quiet-point",
  });
  const writable = inFlight.find((round) => {
    const contract = taskFactoryOf(source, project.slug, round.task).contractFor(round.task);
    return !isReadOnlyPeerDisposition(contract?.disposition);
  });
  if (writable !== undefined) {
    throw new FactoryError(
      "writable-peer-in-flight",
      `Cannot sync Open Design while writable Peer task ${writable.task} is in flight; let it settle or close it first.`,
    );
  }
}

function isVaultConfiguredSafely(paseoHome: string): boolean {
  try {
    const cfg = loadVaultConfig(paseoHome);
    return cfg !== null && cfg.repo.trim() !== "";
  } catch {
    return false;
  }
}

function missingStoreVaultKeys(paseoHome: string, projectRoot: string): string[] {
  const readiness = readVaultStoreReadiness(paseoHome);
  const platforms = detectMobilePlatforms(projectRoot);
  const needsIos = platforms.includes("ios") || platforms.includes("expo") || platforms.length === 0;
  const needsAndroid = platforms.includes("android") || platforms.includes("expo") || platforms.length === 0;
  const missing: string[] = [];
  if (needsIos) {
    if (!readiness.ascKey) missing.push("ASC_KEY_PATH (.p8)");
    if (!readiness.appleTeamId) missing.push("APPLE_TEAM_ID");
  }
  if (needsAndroid) {
    if (!readiness.gplayJson) missing.push("GPLAY_KEY_PATH (Google Play JSON)");
  }
  return missing;
}

/**
 * Tier 0: Secret-free, context-bounded Factory readiness inspection for a
 * registered Project.
 */
export async function inspectFactoryForProject(
  deps: FactorySetupRunnerDeps,
  project: FactorySetupProjectTarget,
): Promise<FactoryInspectSnapshot> {
  const userHome = resolveVaultUserHome(deps.home, deps.userHome);
  const capability = resolveStoreReleaseCapability({
    projectRoot: project.root,
    stateDir: deps.stateDir,
    projectSlug: project.slug,
  });
  const detectedPlatforms = detectMobilePlatforms(project.root);
  const hasOrigin = gitHasOrigin(project.root);
  const hasStoreManifest = existsSync(join(project.root, ".store-release", "manifest.json"));

  const releaseSettings = readReleaseSettings(deps.stateDir, project.slug);
  const storeReleaseSettings = readStoreReleaseSettings(deps.stateDir, project.slug);
  const releaseLabSettings = readReleaseLabProjectSettings(deps.home, project.slug);

  const releaseLab = await resolveReleaseLabWithDaemon(deps.home, deps.listPlugins ?? listDaemonPlugins);
  const skillsPack = inspectFactorySkillPack(userHome);

  const rawPacks = projectSkillPackInventory({
    stateDir: deps.stateDir,
    paseoHome: deps.home,
    userHome,
    projectRoot: project.root,
  });
  const skillPacks = {
    enabled: rawPacks.filter((pack) => pack.enabled).map((pack) => pack.id),
    available: rawPacks.map((pack) => ({
      id: pack.id,
      label: pack.label,
      autoDetected: pack.autoDetected,
    })),
  };

  let helperCatalog;
  try {
    helperCatalog = await syncHelperMcpsIfNeeded({ stateDir: deps.stateDir, userHome, minIntervalMs: 30_000 });
  } catch {
    helperCatalog = discoverHelperMcps({ stateDir: deps.stateDir, userHome });
  }
  const projectSettings = readProjectSettings(deps.stateDir, project.slug);
  const selectedHelperNames = new Set(
    projectSettings.helperMcps ?? detectProjectHelperMcps(project.root, projectSettings),
  );
  const seenHelperNames = new Set<string>();
  const helperMcps: FactoryInspectSnapshot["helperMcps"] = helperCatalog.servers.map((server) => {
    seenHelperNames.add(server.name);
    const origin: FactoryInspectHelperMcpOrigin =
      UNIVERSAL_HELPER_MCP_SET.has(server.name) ||
      (server.name === "open-design" && Boolean(projectSettings.openDesignLink))
        ? "universal"
        : STACK_HELPER_MCP_SET.has(server.name)
          ? "stack"
          : "explicit";
    return {
      name: server.name,
      enabled: server.enabled && selectedHelperNames.has(server.name),
      machineEnabled: server.enabled,
      status: server.status,
      authMode: server.authMode,
      ...(server.statusDetail ? { statusDetail: server.statusDetail } : {}),
      scope: "project-scoped" as const,
      machineWide: false as const,
      origin,
      transportMode: getHelperMcpTransportMode(server.name),
      readOnlyAccess: getHelperMcpReadOnlyAccess(server.name, "helper"),
      approvalRequired: false,
    };
  });
  for (const repoMcp of classifyRepoMcps({
    stateDir: deps.stateDir,
    projectSlug: project.slug,
    projectRoot: project.root,
    projectSettings,
  })) {
    if (seenHelperNames.has(repoMcp.name)) continue;
    seenHelperNames.add(repoMcp.name);
    helperMcps.push({
      name: repoMcp.name,
      enabled: repoMcp.enabled && repoMcp.trustState === "trusted",
      machineEnabled: false,
      status: !repoMcp.enabled
        ? "disabled"
        : repoMcp.trustState === "trusted"
          ? "connected"
          : "approval_required",
      authMode: "none" as const,
      scope: "project-scoped" as const,
      machineWide: false as const,
      origin: "repo" as const,
      transportMode: "codemode" as const,
      readOnlyAccess: "none" as const,
      approvalRequired: repoMcp.trustState !== "trusted",
      sha256: repoMcp.sha256,
      sourceFile: repoMcp.sourceFile,
    });
  }

  const osSandbox = deps.probeOsSandbox
    ? deps.probeOsSandbox()
    : toPublicOsSandboxStatus(probeOsNetworkSandbox());

  const odProbe = probeOpenDesign(deps.stateDir, project.slug, project.root);
  const odCatalog = discoverOpenDesignProjects(userHome)
    .slice(0, OPEN_DESIGN_INSPECT_MAX_PROJECTS)
    .map((entry) => ({
      projectId: entry.projectId,
      projectName: entry.projectName,
      screenCount: entry.screenCount,
    }));

  const vaultReadiness = readVaultStoreReadiness(deps.home);
  const vault = {
    configured: isVaultConfiguredSafely(deps.home),
    ascKey: vaultReadiness.ascKey,
    appleTeamId: vaultReadiness.appleTeamId,
    gplayJson: vaultReadiness.gplayJson,
  };

  const gh = await probeGhAuth(deps.vaultRunner);
  const ghOwners = !hasOrigin && gh.ghAuthenticated ? await probeGhOwners(deps.vaultRunner, gh.ghUser) : undefined;
  const defaultRepoName = !hasOrigin && gh.ghAuthenticated ? basename(project.root) || project.slug : undefined;
  const proposal = recoverInterruptedSetupProposal(
    deps.stateDir,
    project.slug,
    deps.activeProposalRuns,
    deps.now,
  );

  return {
    project: {
      slug: project.slug,
      root: project.root,
    },
    isMobile: capability.isMobile,
    detectedPlatforms,
    hasOrigin,
    hasStoreManifest,
    companions: {
      "factory-release-lab": {
        installed: releaseLab.installed,
        enabled: releaseLab.enabled,
        status: releaseLab.status,
      },
      "factory-skills-pack": {
        installed: skillsPack.totalSkills > 0,
        status: skillsPack.status,
        installedCoreCount: skillsPack.installedCoreCount,
        revision: skillsPack.revision,
      },
    },
    release: {
      mode: releaseSettings.mode,
      branch: releaseSettings.branch ?? null,
    },
    storeRelease: {
      mode: storeReleaseSettings.mode,
      executionTarget: releaseLabSettings.executionTarget,
      remoteDispatchRepo: releaseLabSettings.remoteDispatchRepo,
      supervisorTier: capability.supervisorTier,
      leadEnabled: capability.leadEnabled,
    },
    skillPacks,
    helperMcps,
    osSandbox,
    openDesign: {
      linked: odProbe.link !== null,
      linkedProjectName: odProbe.link?.projectName ?? null,
      syncedAt: odProbe.link?.syncedAt ?? null,
      bundlePresent: odProbe.bundlePresent,
      unreadable: odProbe.unreadable,
      availableProjects: odCatalog,
    },
    vault,
    ghAuth: {
      installed: gh.ghInstalled,
      authenticated: gh.ghAuthenticated,
      user: gh.ghUser,
      ...(ghOwners !== undefined ? { owners: ghOwners } : {}),
      ...(defaultRepoName !== undefined ? { defaultRepoName } : {}),
    },
    pendingProposal: proposal
      ? {
          id: proposal.id,
          actionsHash: proposal.actionsHash,
          status: proposal.status,
          reason: proposal.reason,
          actionKinds: proposal.actions.map((action) => action.kind),
          warnings: proposal.warnings ? [...proposal.warnings] : [],
          updatedAt: proposal.updatedAt,
        }
      : null,
    docsAlignment: (() => {
      const inspected = inspectProjectDocsAlignment(project.root, deps.stateDir, project.slug, {
        ...(deps.isDocsAlignmentRunActive !== undefined
          ? { isRunActive: (runId) => deps.isDocsAlignmentRunActive!(project.slug, runId) }
          : {}),
      });
      return {
        status: inspected.status,
        summary: inspected.summary,
      };
    })(),
    ...(!hasRecordedTasks(deps.stateDir, project.slug) &&
    releaseSettings.mode === "off" &&
    storeReleaseSettings.mode === "off"
      ? { freshProjectSetupHint: FRESH_PROJECT_SETUP_HINT }
      : {}),
  };
}

export interface ProductInspectSnapshot {
  product: {
    slug: string;
    name: string;
    primaryProject: string;
    topologyRevision: number;
  };
  members: Array<
    FactoryInspectSnapshot & {
      role?: string;
      dependsOn: string[];
      contractPaths: string[];
      isPrimary: boolean;
    }
  >;
}

export async function inspectFactoryForProduct(
  deps: FactorySetupRunnerDeps,
  productOrProjectSlug: string,
): Promise<ProductInspectSnapshot | undefined> {
  const product =
    readProductRegistration(deps.stateDir, productOrProjectSlug) ??
    findProductByProject(deps.stateDir, productOrProjectSlug);
  if (product === undefined) return undefined;
  const members: ProductInspectSnapshot["members"] = [];
  for (const member of product.members) {
    const reg = readProjectRegistration(deps.stateDir, member.slug);
    if (reg === undefined) continue;
    const snap = await inspectFactoryForProject(deps, { slug: member.slug, root: reg.root });
    members.push({
      ...snap,
      ...(member.role !== undefined ? { role: member.role } : {}),
      dependsOn: [...member.dependsOn],
      contractPaths: [...member.contractPaths],
      isPrimary: member.slug === product.primaryProject,
    });
  }
  return {
    product: {
      slug: product.slug,
      name: product.name,
      primaryProject: product.primaryProject,
      topologyRevision: product.topologyRevision,
    },
    members,
  };
}

async function executeSingleSetupAction(
  deps: FactorySetupRunnerDeps,
  project: FactorySetupProjectTarget,
  action: FactorySetupAction,
  options: ApplySetupProposalOptions,
  stepContext: { isRetry?: boolean } = {},
): Promise<string> {
  const userHome = resolveVaultUserHome(deps.home, deps.userHome);
  const vaultTimeoutMs = options.vaultHydrateTimeoutMs ?? deps.vaultHydrateTimeoutMs ?? VAULT_HYDRATE_TIMEOUT_MS;
  const companionTimeoutMs =
    options.companionInstallTimeoutMs ?? deps.companionInstallTimeoutMs ?? COMPANION_INSTALL_TIMEOUT_MS;

  switch (action.kind) {
    case "publish_github_private":
    case "connect_github_origin": {
      const runner = deps.vaultRunner ?? builtinVaultRunner;
      const gh = await probeGhAuth(deps.vaultRunner, { bypassCache: true });
      if (!gh.ghAuthenticated) {
        throw new FactoryError(
          "gh-auth-required",
          gh.ghInstalled
            ? 'GitHub CLI is not authenticated. Run "gh auth login --web -p https" before applying GitHub repository actions.'
            : 'GitHub CLI (`gh`) is not installed or authenticated. Install `gh` and run "gh auth login --web -p https" before applying GitHub repository actions.',
        );
      }
      const owners = await probeGhOwners(deps.vaultRunner, gh.ghUser, { bypassCache: true });
      if (!owners.some((candidate) => candidate.toLowerCase() === action.owner.toLowerCase())) {
        throw new FactoryError(
          "invalid-github-owner",
          `GitHub owner "${action.owner}" is not in the authenticated gh account allowlist (${owners.join(", ") || "none"}).`,
        );
      }

      const slug = `${action.owner}/${action.name}`;
      const isRetry = stepContext.isRetry === true;
      const existingOrigin = await runGitTextOrNull(runner, ["remote", "get-url", "origin"], project.root);

      if (existingOrigin !== null) {
        if (!isRetry) {
          throw new FactoryError(
            "origin-already-configured",
            `Project already has an origin remote (${existingOrigin}).`,
          );
        }
        const existingSlug = parseGithubSlugFromRemoteUrl(existingOrigin);
        if (existingSlug === null || existingSlug.toLowerCase() !== slug.toLowerCase()) {
          throw new FactoryError(
            "origin-already-configured",
            `Project already has an origin remote (${existingOrigin}) that does not match ${slug}.`,
          );
        }
        const repo = await inspectGithubRepoVisibility(deps.vaultRunner, slug);
        if (!repo.exists) {
          throw new FactoryError(
            "github-repo-not-found",
            `GitHub repository ${slug} was not found.`,
          );
        }
        if (repo.visibility !== "PRIVATE") {
          throw new FactoryError(
            "github-repo-not-private",
            `GitHub repository ${slug} is ${repo.visibility}, not PRIVATE; ${action.kind} only accepts PRIVATE repositories.`,
          );
        }
        if (action.kind === "connect_github_origin") {
          return `Connected Private GitHub origin ${slug} (verified PRIVATE)`;
        }
        const headCommit = await runGitTextOrNull(runner, ["rev-parse", "--verify", "HEAD"], project.root);
        if (headCommit === null) {
          throw new FactoryError("no-commits", "Create an initial commit before publishing to GitHub.");
        }
        await runner({ command: "git", args: ["push", "-u", "origin", "HEAD"], cwd: project.root });
        return `Published Private GitHub repo ${slug}`;
      }

      if (action.kind === "publish_github_private") {
        const headCommit = await runGitTextOrNull(runner, ["rev-parse", "--verify", "HEAD"], project.root);
        if (headCommit === null) {
          throw new FactoryError("no-commits", "Create an initial commit before publishing to GitHub.");
        }
        const repo = await inspectGithubRepoVisibility(deps.vaultRunner, slug);
        if (repo.exists) {
          throw new FactoryError(
            "github-repo-already-exists",
            `GitHub repository ${slug} already exists; use connect_github_origin for an existing Private repository.`,
          );
        }
        await runner({
          command: "gh",
          args: [
            "repo",
            "create",
            slug,
            "--private",
            ...(action.description !== undefined && action.description !== "" ? ["--description", action.description] : []),
            `--source=${project.root}`,
            "--remote=origin",
            "--push",
          ],
          cwd: project.root,
        });
        return `Published Private GitHub repo ${slug}`;
      }

      const repo = await inspectGithubRepoVisibility(deps.vaultRunner, slug);
      if (!repo.exists) {
        throw new FactoryError("github-repo-not-found", `GitHub repository ${slug} was not found.`);
      }
      if (repo.visibility !== "PRIVATE") {
        throw new FactoryError(
          "github-repo-not-private",
          `GitHub repository ${slug} is ${repo.visibility}, not PRIVATE; connect_github_origin only accepts PRIVATE repositories.`,
        );
      }
      await runner({
        command: "git",
        args: ["remote", "add", "origin", `https://github.com/${slug}.git`],
        cwd: project.root,
      });
      return `Connected Private GitHub origin ${slug} (verified PRIVATE)`;
    }
    case "vault_hydrate": {
      if (options.hydrateVault !== undefined) {
        return await withTimeout(
          options.hydrateVault({ project }),
          vaultTimeoutMs,
          "vault-hydrate-timeout",
          "vault_hydrate",
        );
      }
      const res = await withTimeout(
        hydrateVaultDirect(deps.home, {
          runtimeOnly: true,
          projectDir: project.root,
          ...(deps.vaultRunner !== undefined ? { runner: deps.vaultRunner } : {}),
        }),
        vaultTimeoutMs,
        "vault-hydrate-timeout",
        "vault_hydrate",
      );
      const count = res.materializedProjectFiles?.length ?? 0;
      return `Hydrated runtime Vault (${res.hydratedFiles.length} runtime file(s), ${count} project file(s))`;
    }
    case "install_companion": {
      if (options.installCompanion !== undefined) {
        return await withTimeout(
          options.installCompanion({ id: action.id }),
          companionTimeoutMs,
          "companion-install-timeout",
          action.id,
        );
      }
      if (action.id === "factory-skills-pack") {
        return await withTimeout(
          Promise.resolve().then(() => {
            materializeVaultSkillsFromRuntime(deps.home, false, userHome);
            const res = installOrUpdateFactorySkillPack({
              userHome,
              action: "install",
              runner: deps.companionToolRunner,
            });
            if (!res.ok) {
              throw new FactoryError("companion-install-failed", res.reason);
            }
            return res.summary;
          }),
          companionTimeoutMs,
          "companion-install-timeout",
          "factory-skills-pack",
        );
      }
      const entry = COMPANION_CATALOG.find((candidate) => candidate.id === "factory-release-lab");
      if (entry === undefined) {
        throw new FactoryError("unknown-companion", `Unknown companion ${action.id}`);
      }
      if (
        entry.access === "private" &&
        !isLocalCompanionGitSource(entry.canonicalSource) &&
        (deps.installPlugin === undefined || deps.vaultRunner !== undefined)
      ) {
        const accessProbe = await withTimeout(
          probeCompanionGitAccess(
            entry.canonicalSource,
            deps.vaultRunner !== undefined ? { runner: deps.vaultRunner } : undefined,
          ),
          companionTimeoutMs,
          "companion-install-timeout",
          "factory-release-lab git access check",
        );
        if (!accessProbe.ok) {
          throw new FactoryError("private-companion-access-denied", accessProbe.reason);
        }
      }
      const installer = deps.installPlugin ?? installDaemonPlugin;
      const reply = await withTimeout(
        installer(deps.home, { id: entry.id, source: entry.canonicalSource }),
        companionTimeoutMs,
        "companion-install-timeout",
        entry.id,
      );
      if (!reply.ok) {
        throw new FactoryError("daemon_failed", reply.reason);
      }
      return `Installed companion ${entry.id}`;
    }
    case "set_release_mode": {
      if (options.applyReleaseMode !== undefined) {
        const res = await options.applyReleaseMode({
          project,
          mode: action.mode,
          ...(action.branch !== undefined ? { branch: action.branch } : {}),
        });
        return typeof res === "string" && res.trim() !== ""
          ? res
          : `Set Release mode to ${action.mode}${action.branch ? ` (branch ${action.branch})` : ""}`;
      }
      setProjectReleaseSettings(deps.stateDir, project.slug, {
        mode: action.mode,
        ...(action.branch !== undefined ? { branch: action.branch } : {}),
      });
      return `Set Release mode to ${action.mode}${action.branch ? ` (branch ${action.branch})` : ""}`;
    }
    case "set_store_release_mode": {
      if (options.applyStoreReleaseMode !== undefined) {
        const res = await options.applyStoreReleaseMode({ project, mode: action.mode });
        return typeof res === "string" && res.trim() !== ""
          ? res
          : `Set Store release mode to ${action.mode}`;
      }
      setProjectStoreReleaseSettings(deps.stateDir, project.slug, { mode: action.mode });
      return `Set Store release mode to ${action.mode}`;
    }
    case "set_store_execution_target": {
      if (options.applyStoreExecutionTarget !== undefined) {
        const res = await options.applyStoreExecutionTarget({ project, target: action.target });
        return typeof res === "string" && res.trim() !== ""
          ? res
          : `Set Store execution target to ${action.target}`;
      }
      writeReleaseLabProjectExecutionTarget(deps.home, project.slug, action.target);
      return `Set Store execution target to ${action.target}`;
    }
    case "set_skill_pack": {
      if (options.applySkillPack !== undefined) {
        return await options.applySkillPack({ project, pack: action.pack, enabled: action.enabled });
      }
      const current = readProjectSettings(deps.stateDir, project.slug).skillPacks ?? detectProjectSkillPacks(project.root);
      const next = action.enabled
        ? [...new Set([...current, action.pack])]
        : current.filter((pack) => pack !== action.pack);
      setProjectSkillPacks(deps.stateDir, project.slug, next);
      return `${action.pack} ${action.enabled ? "enabled" : "disabled"} for Project`;
    }
    case "set_helper_mcp": {
      if (options.applyHelperMcp !== undefined) {
        return await options.applyHelperMcp({ name: action.name, enabled: action.enabled });
      }
      setHelperMcpEnabled({ stateDir: deps.stateDir, userHome }, action.name, { enabled: action.enabled });
      provisionPiAgentHome({
        stateDir: deps.stateDir,
        role: "agent",
        sourceAgentDir: join(userHome, ".pi", "agent"),
        helperMcpSources: { userHome },
      });
      return `Helper MCP ${action.name} ${action.enabled ? "enabled" : "disabled"} (machine-wide)`;
    }
    case "set_project_helper_mcp": {
      if (options.applyProjectHelperMcp !== undefined) {
        return await options.applyProjectHelperMcp({ project, name: action.name, enabled: action.enabled });
      }
      const catalog = discoverHelperMcps({ stateDir: deps.stateDir, userHome });
      const server = catalog.servers.find((candidate) => candidate.name === action.name);
      if (!server) {
        throw new FactoryError(
          "helper-mcp-unknown",
          `Helper MCP "${action.name}" was not found in host discovery; verify its name with supervisor_inspect_factory first.`,
        );
      }
      if (action.enabled) {
        if (!server.enabled) {
          throw new FactoryError(
            "helper-mcp-machine-disabled",
            `Helper MCP "${action.name}" is disabled at the machine level; propose Tier 2 set_helper_mcp (or enable it in Settings -> Plugins) before enabling it for this Project.`,
          );
        }
        if (server.status === "auth_expired" || server.status === "missing_env") {
          throw new FactoryError(
            "helper-mcp-auth-required",
            `Helper MCP "${action.name}" requires authentication or environment setup (${server.status}); configure credentials in Settings -> Plugins before enabling it for this Project.`,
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
      const next = action.enabled
        ? [...new Set([...current, action.name])]
        : current.filter((name) => name !== action.name);
      setProjectHelperMcps(deps.stateDir, project.slug, next);
      return `Project Helper MCP ${action.name} ${action.enabled ? "enabled" : "disabled"} for Project`;
    }
    case "approve_repo_mcp": {
      if (options.approveRepoMcp !== undefined) {
        return await options.approveRepoMcp({ project, name: action.name, sha256: action.sha256 });
      }
      const catalogNames = new Set(
        discoverHelperMcps({ stateDir: deps.stateDir, userHome }).servers.map((server) => server.name),
      );
      if (catalogNames.has(action.name)) {
        throw new FactoryError(
          "repo-mcp-catalog-collision",
          `Repo MCP "${action.name}" collides with a machine-catalog Helper MCP; the machine catalog owns "${action.name}" and cannot be approved as a Repo MCP.`,
        );
      }
      const live = discoverRepoMcps(project.root).find((entry) => entry.name === action.name);
      if (!live) {
        throw new FactoryError(
          "repo-mcp-unknown",
          `Repo MCP "${action.name}" was not found in .mcp.json or .pi/mcp.json for this Project.`,
        );
      }
      if (live.sha256 !== action.sha256) {
        throw new FactoryError(
          "repo-mcp-sha-mismatch",
          `Repo MCP "${action.name}" SHA-256 changed on disk (expected ${action.sha256}, found ${live.sha256}); approval aborted.`,
        );
      }
      setRepoMcpTrust(
        deps.stateDir,
        project.slug,
        action.name,
        { sha256: live.sha256, sourceFile: live.sourceFile },
        deps.now,
      );
      return `Approved Repo MCP "${action.name}" (${live.sourceFile}, ${live.sha256.slice(0, 12)})`;
    }
    case "sync_open_design": {
      if (options.syncOpenDesign !== undefined) {
        return await options.syncOpenDesign({ project, projectId: action.projectId });
      }
      await assertNoWritablePeerInFlight(deps, project);
      assertDesignIndexCleanForSync(project.root);
      return await withProjectIngressLock(deps.stateDir, project.slug, async () => {
        ensureProjectRegistered(deps.stateDir, { root: project.root, slug: project.slug });
        const link = syncOpenDesignLink({
          state: deps.stateDir,
          slug: project.slug,
          root: project.root,
          projectId: action.projectId,
          userHome,
        });
        return `Synced Open Design project "${link.projectName}" (${link.projectId})`;
      });
    }
    case "set_product_member_contract": {
      if (options.setProductMemberContract !== undefined) {
        return await options.setProductMemberContract({ project, action });
      }
      const product = findProductByProject(deps.stateDir, project.slug);
      if (product === undefined) {
        throw new FactoryError("not-in-product", `Project "${project.slug}" does not belong to a Multi-Repo Product.`);
      }
      if (deps.productService !== undefined) {
        const updated = await deps.productService.setProductMemberContract({
          product: product.slug,
          project: action.project,
          ...(action.role !== undefined ? { role: action.role } : {}),
          ...(action.dependsOn !== undefined ? { dependsOn: action.dependsOn } : {}),
          ...(action.contractPaths !== undefined ? { contractPaths: action.contractPaths } : {}),
          ...(action.contractPolicy !== undefined ? { contractPolicy: action.contractPolicy } : {}),
        });
        return updated.summary;
      }
      throw new FactoryError(
        "product-service-unavailable",
        "ProductService is required to apply set_product_member_contract.",
      );
    }
    case "align_project_docs": {
      if (options.alignProjectDocs !== undefined) {
        return await options.alignProjectDocs({ project });
      }
      if (deps.runDocsAlignment !== undefined) {
        const res = await deps.runDocsAlignment({
          projectRoot: project.root,
          project: project.slug,
          reason: "factory_setup",
          awaitCompletion: true,
        });
        if (!res.ok) {
          throw new FactoryError(res.code, res.error);
        }
        return res.inspection.summary;
      }
      throw new FactoryError(
        "docs-alignment-unavailable",
        "Docs alignment runner is unavailable in this setup context.",
      );
    }
  }
}

/**
 * Executes proposal/bundle steps sequentially starting from the first step
 * where `status !== "done"`. Fails fast on the first error, scrubs & caps
 * diagnostics via `scrubSetupDiagnostic`, and marks remaining steps `"skipped"`.
 *
 * Structured cleanly for both Tier 1 immediate execution and Wave 3a
 * `factory.setup_proposal.approve` (including `Retry` resumption).
 */
export async function applySetupProposalSteps(
  deps: FactorySetupRunnerDeps,
  project: FactorySetupProjectTarget,
  record: Pick<SetupProposalRecord, "steps">,
  options: ApplySetupProposalOptions = {},
): Promise<ApplySetupStepsResult> {
  const steps: SetupActionStepResult[] = record.steps.map((step) => ({ ...step }));
  const firstPendingIndex = steps.findIndex((step) => step.status !== "done");
  if (firstPendingIndex === -1) {
    return { ok: true, steps };
  }

  for (let i = firstPendingIndex; i < steps.length; i += 1) {
    const step = steps[i]!;
    if (step.status === "done") continue;
    try {
      const summary = await executeSingleSetupAction(deps, project, step.action, options, {
        isRetry: step.status === "failed",
      });
      steps[i] = {
        index: step.index,
        action: step.action,
        tier: step.tier,
        status: "done",
        summary: scrubSetupDiagnostic(summary),
      };
      options.onStepDone?.(steps.map((entry) => ({ ...entry })));
    } catch (err) {
      const code = err instanceof FactoryError ? err.code : "setup-step-failed";
      const scrubbedError = scrubSetupDiagnostic(err instanceof Error ? err.message : String(err));
      steps[i] = {
        index: step.index,
        action: step.action,
        tier: step.tier,
        status: "failed",
        error: scrubbedError,
      };
      for (let j = i + 1; j < steps.length; j += 1) {
        const remaining = steps[j]!;
        steps[j] = {
          index: remaining.index,
          action: remaining.action,
          tier: remaining.tier,
          status: "skipped",
        };
      }
      return {
        ok: false,
        failedIndex: i,
        code,
        error: scrubbedError,
        steps,
      };
    }
  }

  return { ok: true, steps };
}

/**
 * Validates, checks preconditions, and either executes a Tier 1 setup bundle
 * sequentially or persists an atomic Tier 2 `SetupProposalRecord`.
 */
export async function executeFactorySetup(
  deps: FactorySetupRunnerDeps,
  project: FactorySetupProjectTarget,
  rawInput: { actions?: unknown; reason?: unknown },
  options: ApplySetupProposalOptions = {},
): Promise<ExecuteFactorySetupResult> {
  let validated;
  try {
    validated = validateFactorySetupInput(rawInput?.actions, rawInput?.reason);
  } catch (err) {
    if (err instanceof FactoryError) {
      return { ok: false, code: err.code, error: err.message };
    }
    return { ok: false, code: "invalid-setup-input", error: err instanceof Error ? err.message : String(err) };
  }

  const { canonicalActions, actionsHash, tier, reason } = validated;
  const userHome = resolveVaultUserHome(deps.home, deps.userHome);

  // Upfront action preconditions
  const capability = resolveStoreReleaseCapability({
    projectRoot: project.root,
    stateDir: deps.stateDir,
    projectSlug: project.slug,
  });
  let cachedHelperServers: Map<string, HelperMcpServerEntry> | undefined;
  let cachedRepoMcps: Map<string, DiscoveredRepoMcp> | undefined;
  let cachedOpenDesignIds: Set<string> | undefined;
  let simulatedProductMembers: ProductMember[] | undefined;

  for (const action of canonicalActions) {
    if (action.kind === "set_store_release_mode" && action.mode !== "off" && !capability.isMobile) {
      return {
        ok: false,
        code: "store-release-not-mobile",
        error: `Store release mode "${action.mode}" requires a mobile Project (android, ios, or expo); ${project.slug} is not detected as a mobile Project.`,
      };
    }
    if (action.kind === "set_store_execution_target" && !capability.isMobile) {
      return {
        ok: false,
        code: "store-release-not-mobile",
        error: `Store execution target "${action.target}" requires a mobile Project (android, ios, or expo); ${project.slug} is not detected as a mobile Project.`,
      };
    }
    if (action.kind === "set_helper_mcp") {
      cachedHelperServers ??= new Map(
        discoverHelperMcps({ stateDir: deps.stateDir, userHome }).servers.map((server) => [server.name, server]),
      );
      if (!cachedHelperServers.has(action.name)) {
        return {
          ok: false,
          code: "helper-mcp-unknown",
          error: `Helper MCP "${action.name}" was not found in host discovery; verify its name with supervisor_inspect_factory first.`,
        };
      }
    }
    if (action.kind === "set_project_helper_mcp") {
      cachedHelperServers ??= new Map(
        discoverHelperMcps({ stateDir: deps.stateDir, userHome }).servers.map((server) => [server.name, server]),
      );
      const server = cachedHelperServers.get(action.name);
      if (!server) {
        return {
          ok: false,
          code: "helper-mcp-unknown",
          error: `Helper MCP "${action.name}" was not found in host discovery; verify its name with supervisor_inspect_factory first.`,
        };
      }
      if (action.enabled) {
        if (!server.enabled) {
          return {
            ok: false,
            code: "helper-mcp-machine-disabled",
            error: `Helper MCP "${action.name}" is disabled at the machine level; propose Tier 2 set_helper_mcp (or enable it in Settings -> Plugins) before enabling it for this Project.`,
          };
        }
        if (server.status === "auth_expired" || server.status === "missing_env") {
          return {
            ok: false,
            code: "helper-mcp-auth-required",
            error: `Helper MCP "${action.name}" requires authentication or environment setup (${server.status}); configure credentials in Settings -> Plugins before enabling it for this Project.`,
          };
        }
      }
    }
    if (action.kind === "approve_repo_mcp") {
      cachedHelperServers ??= new Map(
        discoverHelperMcps({ stateDir: deps.stateDir, userHome }).servers.map((server) => [server.name, server]),
      );
      if (cachedHelperServers.has(action.name)) {
        return {
          ok: false,
          code: "repo-mcp-catalog-collision",
          error: `Repo MCP "${action.name}" collides with a machine-catalog Helper MCP; the machine catalog owns "${action.name}" and cannot be approved as a Repo MCP.`,
        };
      }
      cachedRepoMcps ??= new Map(
        discoverRepoMcps(project.root).map((entry) => [entry.name, entry]),
      );
      const live = cachedRepoMcps.get(action.name);
      if (!live) {
        return {
          ok: false,
          code: "repo-mcp-unknown",
          error: `Repo MCP "${action.name}" was not found in .mcp.json or .pi/mcp.json for this Project.`,
        };
      }
      if (live.sha256 !== action.sha256) {
        return {
          ok: false,
          code: "repo-mcp-sha-mismatch",
          error: `Repo MCP "${action.name}" SHA-256 mismatch (expected ${action.sha256}, live ${live.sha256}); re-inspect to get the current digest.`,
        };
      }
    }
    if (action.kind === "sync_open_design") {
      cachedOpenDesignIds ??= new Set(
        discoverOpenDesignProjects(userHome).map((entry) => entry.projectId),
      );
      if (!cachedOpenDesignIds.has(action.projectId)) {
        return {
          ok: false,
          code: "open-design-project-unavailable",
          error: `Open Design project "${action.projectId}" is not available on this host.`,
        };
      }
    }
    if (action.kind === "set_product_member_contract") {
      const product = findProductByProject(deps.stateDir, project.slug);
      if (product === undefined) {
        return {
          ok: false,
          code: "not-in-product",
          error: `Project "${project.slug}" does not belong to a Multi-Repo Product.`,
        };
      }
      const targetMember = resolveProductMember(deps.stateDir, product, action.project);
      if (targetMember === undefined) {
        return {
          ok: false,
          code: "cross-product-refused",
          error: `Project "${action.project}" is not a member of Product "${product.slug}".`,
        };
      }
      if (action.dependsOn !== undefined) {
        const depSlugs: string[] = [];
        for (const depRef of action.dependsOn) {
          const depMember = resolveProductMember(deps.stateDir, product, depRef);
          if (depMember === undefined) {
            return {
              ok: false,
              code: "unknown-member-dependency",
              error: `Dependency "${depRef}" is not a member of Product "${product.slug}".`,
            };
          }
          depSlugs.push(depMember.slug);
        }
        simulatedProductMembers ??= product.members.map((m) => ({
          ...m,
          dependsOn: [...m.dependsOn],
        }));
        simulatedProductMembers = simulatedProductMembers.map((m) =>
          m.slug === targetMember.slug ? { ...m, dependsOn: depSlugs } : m,
        );
        try {
          validateProductMemberDependencies(simulatedProductMembers);
        } catch (err) {
          if (err instanceof FactoryError) {
            return { ok: false, code: err.code, error: err.message };
          }
          throw err;
        }
      }
    }
  }

  const nowIso = deps.now?.() ?? new Date().toISOString();
  const initialSteps: SetupActionStepResult[] = canonicalActions.map((action, index) => ({
    index,
    action,
    tier: classifySetupActionTier(action),
    status: "pending",
  }));

  if (tier === 1) {
    const applied = await applySetupProposalSteps(
      deps,
      project,
      { steps: initialSteps },
      options,
    );
    appendSetupAudit(deps.stateDir, project.slug, {
      timestamp: deps.now?.() ?? new Date().toISOString(),
      projectSlug: project.slug,
      actionsHash,
      tier: 1,
      actor: "supervisor",
      reason,
      steps: applied.steps,
    });
    deps.onStateChange?.({
      handler: "factory.setup",
      projectSlug: project.slug,
      projectRoot: project.root,
    });
    if (!applied.ok) {
      return {
        ok: false,
        code: applied.code,
        error: applied.error,
        tier: 1,
        steps: applied.steps,
      };
    }
    return {
      ok: true,
      applied: true,
      tier: 1,
      steps: applied.steps,
    };
  }

  // Tier 2 preflight: ghAuth check when installing uninstalled private factory-release-lab
  const wantsReleaseLab = canonicalActions.some(
    (action) => action.kind === "install_companion" && action.id === "factory-release-lab",
  );
  if (wantsReleaseLab) {
    const releaseLabEntry = COMPANION_CATALOG.find((candidate) => candidate.id === "factory-release-lab");
    const releaseLabStatus = await resolveReleaseLabWithDaemon(deps.home, deps.listPlugins ?? listDaemonPlugins);
    if (
      !releaseLabStatus.installed &&
      releaseLabEntry !== undefined &&
      !isLocalCompanionGitSource(releaseLabEntry.canonicalSource)
    ) {
      const gh = await probeGhAuth(deps.vaultRunner);
      if (!gh.ghAuthenticated) {
        return {
          ok: false,
          code: "gh-auth-required",
          error: gh.ghInstalled
            ? 'GitHub CLI is not authenticated. Run "gh auth login --web -p https" before proposing factory-release-lab.'
            : 'GitHub CLI (`gh`) is not installed or authenticated. Install `gh` and run "gh auth login --web -p https" before proposing factory-release-lab.',
        };
      }
    }
  }

  // Non-blocking warnings (e.g., sensitive tracked files, missing Vault store keys)
  const warnings: string[] = [];

  // Tier 2 preflight: GitHub Private publish / origin connect
  const githubAction = canonicalActions.find(
    (action): action is Extract<FactorySetupAction, { kind: "publish_github_private" | "connect_github_origin" }> =>
      action.kind === "publish_github_private" || action.kind === "connect_github_origin",
  );
  if (githubAction !== undefined) {
    const gh = await probeGhAuth(deps.vaultRunner);
    if (!gh.ghAuthenticated) {
      return {
        ok: false,
        code: "gh-auth-required",
        error: gh.ghInstalled
          ? `GitHub CLI is not authenticated. Run "gh auth login --web -p https" before proposing ${githubAction.kind}.`
          : `GitHub CLI (\`gh\`) is not installed or authenticated. Install \`gh\` and run "gh auth login --web -p https" before proposing ${githubAction.kind}.`,
      };
    }
    const owners = await probeGhOwners(deps.vaultRunner, gh.ghUser);
    if (!owners.some((candidate) => candidate.toLowerCase() === githubAction.owner.toLowerCase())) {
      return {
        ok: false,
        code: "invalid-github-owner",
        error: `GitHub owner "${githubAction.owner}" is not in the authenticated gh account allowlist (${owners.join(", ") || "none"}).`,
      };
    }
    const runner = deps.vaultRunner ?? builtinVaultRunner;
    const existingOrigin = await runGitTextOrNull(runner, ["remote", "get-url", "origin"], project.root);
    if (existingOrigin !== null) {
      return {
        ok: false,
        code: "origin-already-configured",
        error: `Project already has an origin remote (${existingOrigin}).`,
      };
    }

    const slug = `${githubAction.owner}/${githubAction.name}`;
    if (githubAction.kind === "publish_github_private") {
      const headCommit = await runGitTextOrNull(runner, ["rev-parse", "--verify", "HEAD"], project.root);
      if (headCommit === null) {
        return {
          ok: false,
          code: "no-commits",
          error: "Create an initial commit before proposing publish_github_private.",
        };
      }
      let repo: GithubRepoVisibilityInspection;
      try {
        repo = await inspectGithubRepoVisibility(deps.vaultRunner, slug);
      } catch (err) {
        if (err instanceof FactoryError) {
          return { ok: false, code: err.code, error: err.message };
        }
        return {
          ok: false,
          code: "github-preflight-failed",
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (repo.exists) {
        return {
          ok: false,
          code: "github-repo-already-exists",
          error: `GitHub repository ${slug} already exists; use connect_github_origin for an existing Private repository.`,
        };
      }
      const sensitiveFiles = await scanTrackedSensitiveFiles(runner, project.root);
      if (sensitiveFiles.length > 0) {
        warnings.push(
          `Tracked sensitive file(s) will be pushed to the Private GitHub repo (${sensitiveFiles.join(", ")}). Review .gitignore or untrack them before approving if unintended.`,
        );
      }
    } else {
      let repo: GithubRepoVisibilityInspection;
      try {
        repo = await inspectGithubRepoVisibility(deps.vaultRunner, slug);
      } catch (err) {
        if (err instanceof FactoryError) {
          return { ok: false, code: err.code, error: err.message };
        }
        return {
          ok: false,
          code: "github-preflight-failed",
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (!repo.exists) {
        return {
          ok: false,
          code: "github-repo-not-found",
          error: `GitHub repository ${slug} was not found.`,
        };
      }
      if (repo.visibility !== "PRIVATE") {
        return {
          ok: false,
          code: "github-repo-not-private",
          error: `GitHub repository ${slug} is ${repo.visibility}, not PRIVATE; connect_github_origin only accepts PRIVATE repositories.`,
        };
      }
    }
  }

  // Non-blocking warnings (e.g., missing Vault store keys for detected mobile platforms)
  const enablesStoreRelease = canonicalActions.some(
    (action) => action.kind === "set_store_release_mode" && action.mode !== "off",
  );
  if (enablesStoreRelease) {
    const missingKeys = missingStoreVaultKeys(deps.home, project.root);
    if (missingKeys.length > 0) {
      warnings.push(
        `Missing Private Vault store keys (${missingKeys.join(", ")}). Configure them in Settings -> Private Vault before staging or submitting builds.`,
      );
    }
  }
  const setsGithubActionsTarget = canonicalActions.some(
    (action) => action.kind === "set_store_execution_target" && action.target === "github-actions",
  );
  const configuresOriginInBundle = canonicalActions.some(
    (action) => action.kind === "publish_github_private" || action.kind === "connect_github_origin",
  );
  if (setsGithubActionsTarget && !gitHasOrigin(project.root) && !configuresOriginInBundle) {
    warnings.push(
      "Execution target github-actions requires git remote 'origin' pointing to a private GitHub repository before running remote Store releases.",
    );
  }

  // Recover any crashed "applying" proposal before checking busy state
  const existing = recoverInterruptedSetupProposal(
    deps.stateDir,
    project.slug,
    deps.activeProposalRuns,
    deps.now,
  );
  if (existing?.status === "applying") {
    return {
      ok: false,
      code: "setup-proposal-busy",
      error: "Another Setup Proposal is currently applying for this Project; wait for it to finish before submitting a new proposal.",
    };
  }

  const record: SetupProposalRecord = {
    schemaVersion: 1,
    id: randomUUID(),
    actionsHash,
    projectSlug: project.slug,
    status: "pending",
    reason,
    ...(warnings.length > 0 ? { warnings } : {}),
    actions: canonicalActions,
    steps: initialSteps,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  writeSetupProposal(deps.stateDir, project.slug, record);
  deps.onStateChange?.({
    handler: "factory.setup_proposal.created",
    projectSlug: project.slug,
    projectRoot: project.root,
  });

  return {
    ok: true,
    applied: false,
    proposalPending: true,
    tier: 2,
    proposalId: record.id,
    actionsHash: record.actionsHash,
    warnings,
  };
}
