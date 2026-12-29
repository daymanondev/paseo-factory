import { withHostExecution, type Execution } from "./core/host-execution.ts";
import { requirementBlock, receiptRevisions } from "./requirements.ts";
/**
 * Store Release Server Bridge (ADR 0066):
 * runs strictly inside the plugin server (never inside bridge.mjs or a seat
 * shell), locating `factory-release-lab` under `<paseoHome>/plugins/factory-release-lab/`,
 * checking preconditions in strict order, running `probe` synchronously and
 * `stage` / `submit` / `resume` asynchronously in the background with `PASEO_HOME`
 * and Finder-safe `PATH`, recording Project-level Ledger events, writing back
 * Day-0 Android upload keystores, waking Lead via mailbox, and managing the
 * Vault-only `Store notebook`.
 */
import { screenshotDecision } from "./screenshot-decision.ts";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type {
  StoreReleaseAction,
  StoreReleaseFailureClass,
  StoreReleaseMode,
} from "./core/events.ts";
import { FactoryError } from "./core/errors.ts";
import type { PlayAction } from "./core/play-actions.ts";
import type { Factory } from "./core/factory.ts";
import { listProjectRegistrations, type ProjectRegistration } from "./core/project.ts";
import {
  clearStoreReleaseRequest,
  readReleaseSettings,
  readStoreReleaseRequest,
  readStoreReleaseSettings,
  type StoreReleaseRequest,
} from "./core/project-settings.ts";
import {
  readReleaseLabProjectSettings,
  type StoreExecutionTarget,
} from "./core/release-lab-settings.ts";
import {
  detectMobilePlatforms,
  discoverReleaseLabInstall,
  isPlainRecord,
  parseJsonObject,
  parseRunnerFailure,
  readJsonObject,
  readStoreReleaseRunHoleInfo,
  RELEASE_LAB_PLUGIN_ID,
  trimDiagnosticTail,
  type ReleaseLabCompanionStatus,
  type StoreReleasePlatform,
  type StoreReleaseRunnerFailure,
} from "./core/store-release-probe.ts";
import {
  buildVaultPath,
  builtinVaultRunner,
  loadVaultConfig,
  pushVault,
  readVaultRuntimeEnv,
  readVaultStoreReadiness,
  writeBackAndroidKeystore,
  writeStoreAppNotebook,
  writeStoreLessons,
  type VaultRunner,
  type VaultStoreReadiness,
} from "./core/vault.ts";
import { assertContainedProjectFile } from "./core/vault-containment.ts";
import { readPreferredVaultManifest } from "./core/vault-materialization.ts";
import {
  commitApprovedStoreAssetsOnRoot,
  headCommitSync,
  listTrackedDirtyPathsOnRoot,
  restoreEphemeralStoreBuildMutationsOnRoot,
  type CommitStoreAssetsResult,
} from "./core/workspace.ts";
import { listDaemonPlugins, type DaemonPluginItem } from "./daemon-cli.ts";
import {
  checkRepoReleaseIntegrity,
  readConfiguredScreenshotOutputDir,
  TRUSTED_STORE_RELEASE_SYNC_COMMIT_SUBJECT,
} from "./release.ts";

export type StoreReleasePlatformTarget = "android" | "ios";

export interface StoreReleaseRunnerCall {
  binPath: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
  graceMs?: number;
  executionTarget?: StoreExecutionTarget;
  paseoHome?: string;
  projectSlug?: string;
  runId?: string;
  queueCeilingMs?: number;
  watchdogPollMs?: number;
}

export interface StoreReleaseRunnerOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type StoreReleaseRunner = (call: StoreReleaseRunnerCall) => Promise<StoreReleaseRunnerOutput>;

export interface StoreReleaseInput {
  factory: Factory;
  stateDir: string;
  paseoHome: string;
  projectSlug: string;
  projectRoot: string;
  action: StoreReleaseAction;
  platforms?: StoreReleasePlatformTarget[];
  executionTarget?: StoreExecutionTarget;
  runId?: string;
  resolution?: unknown;
  timeoutMs?: number;
  graceMs?: number;
  runner?: StoreReleaseRunner;
  vaultRunner?: VaultRunner;
  listPlugins?: typeof listDaemonPlugins;
  notifyLead?: (input: { slug: string; text: string }) => Promise<void> | void;
}

export interface StoreReleaseSettledPause {
  status: "paused-hole";
  runId: string;
  holeKind: string;
  phase: string;
  hasConsoleGuide: boolean;
  guidePath?: string;
}

export type StoreReleaseResult =
  | {
      ok: true;
      action: "probe";
      mode: StoreReleaseMode;
      vault: VaultStoreReadiness;
      detectedPlatforms: StoreReleasePlatform[];
      platforms: StoreReleasePlatformTarget[];
      runner: { binPath: string };
      probe: unknown;
      consoleGuideDigest?: string;
    }
  | {
      ok: true;
      started: true;
      action: Exclude<StoreReleaseAction, "probe">;
      runId: string;
      mode: StoreReleaseMode;
      platforms: StoreReleasePlatformTarget[];
      runner: { binPath: string };
      syncedBranch?: string;
      syncedCommit?: string;
      /** Background completion handle (awaited by tests; fire-and-forget from Spool). */
      settled: Promise<StoreReleaseSettledPause | undefined>;
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

export interface RecordStoreNoteInput {
  paseoHome: string;
  target: "lessons" | "app";
  content: string;
  appKey?: string;
  projectRoot?: string;
  projectSlug?: string;
  sync?: boolean;
  vaultRunner?: VaultRunner;
}

export type RecordStoreNoteResult =
  | {
      ok: true;
      target: "lessons" | "app";
      path: string;
      appKey?: string;
      synced: boolean;
      pushed: boolean;
      syncError?: string;
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

export const DEFAULT_RUNNER_TIMEOUT_MS = 75 * 60 * 1000;
export const REMOTE_BUSY_QUEUE_RUNNER_CEILING_MS = 130 * 60 * 1000;
const REMOTE_WATCHDOG_POLL_MS = 30_000;
const QUEUED_REMOTE_STATUSES = new Set(["queued", "waiting", "requested", "pending"]);
export const DEFAULT_RUNNER_GRACE_MS = 5_000;
const DEFAULT_RUNNER_MAX_BUFFER = 8 * 1024 * 1024;
const RUN_START_WINDOW_TOLERANCE_MS = 5_000;
const POST_SIGKILL_SETTLE_TIMEOUT_MS = 2_000;
const NON_FF_ERROR_PATTERN =
  /non-fast-forward|fetch first|tip of your current branch is behind|remote contains work that you do not have/i;

let activeStoreReleaseCount = 0;
const activeStoreReleaseCountBySlug = new Map<string, number>();
const activeStoreReleasesByProject = new Map<
  string,
  { runId: string; action: StoreReleaseAction; status: "queued" | "running" }
>();
const localExecutionChainsByHome = new Map<string, Promise<void>>();
const activeStoreReleaseListeners = new Set<() => void>();

function projectActivityKey(paseoHome: string, projectSlug: string): string {
  return `${normalizeFsPath(paseoHome)}\0${projectSlug}`;
}

/** Returns whether any asynchronous Store release execution (`stage`, `submit`, `resume`) is active. */
export function hasActiveStoreReleases(): boolean {
  return activeStoreReleaseCount > 0;
}

/** Returns whether an asynchronous Store release execution is active in-process for `projectSlug`. */
export function hasActiveStoreReleaseForProject(projectSlug: string): boolean {
  return (activeStoreReleaseCountBySlug.get(projectSlug) ?? 0) > 0;
}

/** Subscribes to changes in the active asynchronous Store release count. */
export function onStoreReleaseActivityChange(listener: () => void): () => void {
  activeStoreReleaseListeners.add(listener);
  return () => {
    activeStoreReleaseListeners.delete(listener);
  };
}

function notifyStoreReleaseActivity(): void {
  for (const listener of [...activeStoreReleaseListeners]) {
    try {
      listener();
    } catch {
      // ignore listener errors so settlement never aborts
    }
  }
}

interface BoundedBufferState {
  chunks: Buffer[];
  bytes: number;
}

function appendBoundedChunk(state: BoundedBufferState, chunk: Buffer, maxBytes: number): void {
  if (chunk.length === 0 || maxBytes <= 0) return;
  if (chunk.length >= maxBytes) {
    state.chunks = [chunk.subarray(chunk.length - maxBytes)];
    state.bytes = maxBytes;
    return;
  }
  state.chunks.push(chunk);
  state.bytes += chunk.length;
  while (state.bytes > maxBytes && state.chunks.length > 0) {
    const excess = state.bytes - maxBytes;
    const head = state.chunks[0]!;
    if (head.length <= excess) {
      state.chunks.shift();
      state.bytes -= head.length;
    } else {
      state.chunks[0] = head.subarray(excess);
      state.bytes -= excess;
    }
  }
}

function decodeBoundedChunks(state: BoundedBufferState): string {
  return state.chunks.length === 0 ? "" : Buffer.concat(state.chunks, state.bytes).toString("utf8");
}

function killRunnerProcessGroup(child: ChildProcess, pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // ESRCH/EPERM fallback to direct child kill below
    }
  }
  try {
    child.kill(signal);
  } catch {
    // child already exited
  }
}

function isRemoteRunCurrentlyQueued(opts: {
  paseoHome: string;
  projectSlug?: string;
  projectRoot: string;
  runStartedAt: number;
  runId?: string;
}): boolean {
  const runsDir = join(opts.paseoHome, "release-lab", "runs");
  const checkRecord = (rec: Record<string, unknown> | null): boolean => {
    if (!rec) return false;
    const dispatch = isPlainRecord(rec.remoteDispatch) ? rec.remoteDispatch : null;
    if (!dispatch || typeof dispatch.status !== "string") return false;
    return QUEUED_REMOTE_STATUSES.has(dispatch.status);
  };
  if (opts.runId && !opts.runId.includes("..") && /^[\w.-]+$/.test(opts.runId)) {
    const direct = readJsonObject(join(runsDir, `${opts.runId}.json`));
    if (direct !== null) return checkRecord(direct);
  }
  let entries: string[];
  try {
    entries = readdirSync(runsDir).filter((name) => name.endsWith(".json"));
  } catch {
    return false;
  }
  const normRoot = normalizeFsPath(opts.projectRoot);
  let best: { updated: number; record: Record<string, unknown> } | null = null;
  for (const name of entries) {
    const rec = readJsonObject(join(runsDir, name));
    if (!rec) continue;
    const recRoot = typeof rec.projectRoot === "string" ? normalizeFsPath(rec.projectRoot) : null;
    if (recRoot !== null) {
      if (recRoot !== normRoot) continue;
    } else if (opts.projectSlug && rec.projectSlug !== opts.projectSlug) {
      continue;
    }
    const created = typeof rec.createdAt === "number" ? rec.createdAt : Date.parse(String(rec.createdAt ?? ""));
    const updated = typeof rec.updatedAt === "number" ? rec.updatedAt : created;
    if (!Number.isFinite(updated) || updated < opts.runStartedAt - RUN_START_WINDOW_TOLERANCE_MS) continue;
    if (best === null || updated > best.updated) {
      best = { updated, record: rec };
    }
  }
  return best !== null ? checkRecord(best.record) : false;
}

export const builtinStoreReleaseRunner: StoreReleaseRunner = (call) =>
  withHostExecution("store", job => spawnStoreRunner(call, job));

function admittedStoreRun(
  input: StoreReleaseInput | PlayOperationInput,
  runner: StoreReleaseRunner,
  call: StoreReleaseRunnerCall,
  prepare?: () => (output: StoreReleaseRunnerOutput) => void,
) {
  const expected = headCommitSync(input.projectRoot);
  return withHostExecution("store", async job => {
    if (readStoreReleaseSettings(input.stateDir, input.projectSlug).mode === "off") {
      throw Error("Store release permission was revoked while waiting for host execution");
    }
    if (headCommitSync(input.projectRoot) !== expected) throw Error("Project HEAD changed while waiting for host execution");
    const blocked = storeRequirementBlock(input);
    if (blocked) throw Error(blocked);
    const cleanup = prepare?.();
    const output = await (runner === builtinStoreReleaseRunner
      ? spawnStoreRunner(call, job)
      : runner({ ...call, env: { ...call.env, ...job.env } }));
    if (cleanup) job.afterDrain(() => cleanup(output));
    return output;
  });
}

const spawnStoreRunner = (call: StoreReleaseRunnerCall, job: Execution) =>
  new Promise<StoreReleaseRunnerOutput>((resolvePromise, reject) => {
    const explicitTimeout =
      typeof call.timeoutMs === "number" && Number.isFinite(call.timeoutMs) && call.timeoutMs >= 0
        ? call.timeoutMs
        : undefined;
    const timeoutMs = explicitTimeout ?? DEFAULT_RUNNER_TIMEOUT_MS;
    const graceMs =
      typeof call.graceMs === "number" && Number.isFinite(call.graceMs) && call.graceMs >= 0
        ? call.graceMs
        : DEFAULT_RUNNER_GRACE_MS;

    const stdoutState: BoundedBufferState = { chunks: [], bytes: 0 };
    const stderrState: BoundedBufferState = { chunks: [], bytes: 0 };

    let child: ChildProcess;
    try {
      child = spawn(process.execPath, [call.binPath, ...call.args], {
        cwd: call.cwd,
        env: { ...process.env, ...call.env, ...job.env },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (err) {
      reject(err);
      return;
    }

    const childPid = child.pid;
    job.track(childPid, process.platform !== "win32");
    let settled = false;
    let timedOut = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let watchdogTimer: ReturnType<typeof setInterval> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let postKillTimer: ReturnType<typeof setTimeout> | undefined;

    const clearAllTimers = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (watchdogTimer !== undefined) {
        clearInterval(watchdogTimer);
        watchdogTimer = undefined;
      }
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      if (postKillTimer !== undefined) {
        clearTimeout(postKillTimer);
        postKillTimer = undefined;
      }
    };

    const triggerTimeout = (): void => {
      if (settled) return;
      clearAllTimers();
      timedOut = true;
      killRunnerProcessGroup(child, childPid, "SIGTERM");
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        if (settled) return;
        killRunnerProcessGroup(child, childPid, "SIGKILL");
        postKillTimer = setTimeout(() => {
          postKillTimer = undefined;
          if (settled) return;
          settled = true;
          child.stdout?.destroy();
          child.stderr?.destroy();
          resolvePromise({
            exitCode: 1,
            stdout: decodeBoundedChunks(stdoutState),
            stderr: decodeBoundedChunks(stderrState),
            timedOut: true,
          });
        }, POST_SIGKILL_SETTLE_TIMEOUT_MS);
        postKillTimer.unref?.();
      }, graceMs);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      appendBoundedChunk(stdoutState, chunk, DEFAULT_RUNNER_MAX_BUFFER);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      appendBoundedChunk(stderrState, chunk, DEFAULT_RUNNER_MAX_BUFFER);
    });
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});

    if (explicitTimeout === undefined && call.executionTarget === "github-actions" && call.paseoHome) {
      const spawnStartedAt = Date.now();
      const queueCeilingMs = call.queueCeilingMs ?? REMOTE_BUSY_QUEUE_RUNNER_CEILING_MS;
      const pollMs = Math.max(50, call.watchdogPollMs ?? REMOTE_WATCHDOG_POLL_MS);
      let activeDeadline = spawnStartedAt + DEFAULT_RUNNER_TIMEOUT_MS;
      let wasQueued = false;
      const paseoHome = call.paseoHome;
      watchdogTimer = setInterval(() => {
        if (settled) return;
        const now = Date.now();
        const queued = isRemoteRunCurrentlyQueued({
          paseoHome,
          projectSlug: call.projectSlug,
          projectRoot: call.cwd,
          runStartedAt: spawnStartedAt,
          runId: call.runId,
        });
        if (queued) {
          wasQueued = true;
          if (now - spawnStartedAt >= queueCeilingMs) {
            triggerTimeout();
          }
          return;
        }
        if (wasQueued) {
          wasQueued = false;
          activeDeadline = now + DEFAULT_RUNNER_TIMEOUT_MS;
        }
        if (now >= activeDeadline) {
          triggerTimeout();
        }
      }, pollMs);
      watchdogTimer.unref?.();
    } else {
      timeoutTimer = setTimeout(() => {
        timeoutTimer = undefined;
        triggerTimeout();
      }, timeoutMs);
    }

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      resolvePromise({
        exitCode: typeof code === "number" ? code : 1,
        stdout: decodeBoundedChunks(stdoutState),
        stderr: decodeBoundedChunks(stderrState),
        timedOut,
      });
    });
  });

/** Queries daemon plugin state and delegates to shared `discoverReleaseLabInstall` discovery. */
export async function resolveReleaseLabWithDaemon(
  paseoHome: string,
  listPlugins: typeof listDaemonPlugins = listDaemonPlugins,
) {
  let listed: DaemonPluginItem | undefined;
  let daemonAnswered = false;
  try {
    const result = await listPlugins(paseoHome);
    if (result.ok) {
      daemonAnswered = true;
      listed = result.plugins.find((plugin) => plugin.id === RELEASE_LAB_PLUGIN_ID);
    }
  } catch {
    // fall back to filesystem discovery when daemon is offline
  }

  return discoverReleaseLabInstall(paseoHome, {
    daemonAnswered,
    daemonEntry: listed
      ? {
          path: listed.path,
          enabled: listed.enabled,
          status: listed.status as ReleaseLabCompanionStatus,
        }
      : null,
  });
}

/**
 * Resolves `<binPath>` for `factory-release-lab` under `<paseoHome>/plugins/factory-release-lab/`,
 * checking `listDaemonPlugins`, `config.json`, and managed versioned subdirectories.
 */
export async function resolveStoreReleaseRunnerBin(
  paseoHome: string,
  listPlugins: typeof listDaemonPlugins = listDaemonPlugins,
): Promise<{ binPath: string } | null> {
  const install = await resolveReleaseLabWithDaemon(paseoHome, listPlugins);
  if (!install.installed || !install.enabled || install.binPath === null) return null;
  return { binPath: install.binPath };
}

function isApprovingResolution(resolution: unknown): boolean {
  if (resolution === undefined) return true;
  if (isPlainRecord(resolution)) {
    if (resolution.approved === true) return true;
    if (resolution.approved === false) return false;
  }
  return false;
}

function missingVaultVariables(paseoHome: string, platforms: readonly StoreReleasePlatformTarget[]): string[] {
  const env = readVaultRuntimeEnv(paseoHome);
  const missing: string[] = [];
  const present = (val: string | undefined): boolean => typeof val === "string" && val.trim() !== "";
  if (platforms.includes("ios")) {
    for (const key of ["ASC_KEY_PATH", "ASC_KEY_ID", "ASC_ISSUER", "APPLE_TEAM_ID"] as const) {
      if (!present(env[key])) missing.push(key);
    }
  }
  if (platforms.includes("android")) {
    if (!present(env.GPLAY_KEY_PATH)) missing.push("GPLAY_KEY_PATH");
  }
  return missing;
}

function pendingRequestMatches(
  pending: StoreReleaseRequest,
  input: Pick<StoreReleaseInput, "action" | "platforms" | "executionTarget" | "runId">,
): boolean {
  if (pending.target === "assets" && input.action !== "assets" && input.action !== "resume") {
    return false;
  }
  if (input.action === "resume" && pending.resumeRunId !== undefined && input.runId !== undefined) {
    if (pending.resumeRunId !== input.runId.trim()) return false;
  }
  if (input.platforms !== undefined && input.platforms.length > 0 && pending.platforms !== undefined) {
    for (const p of input.platforms) {
      if (!pending.platforms.includes(p)) return false;
    }
  }
  if (
    pending.executionTarget !== undefined &&
    input.executionTarget !== undefined &&
    input.executionTarget !== pending.executionTarget
  ) {
    return false;
  }
  return true;
}

interface ParsedRunnerSummary {
  id?: string;
  playbook?: string;
  status?: string;
  executionTarget?: string;
  platforms?: string[];
  error?: string | null;
  failure?: StoreReleaseRunnerFailure | null;
  phases?: Array<{
    id?: string;
    state?: string;
    output?: unknown;
    hole?: string | Record<string, unknown>;
    error?: string;
    failure?: StoreReleaseRunnerFailure;
  }>;
  pausedAtHole?: {
    phase?: string;
    kind?: string;
    payload?: unknown;
    resolutionSpec?: unknown;
    defaultResolution?: unknown;
  } | null;
}

function extractCreatedKeystoreFromContainer(container: unknown): { path: string; alias?: string } | null {
  if (!isPlainRecord(container)) return null;
  const keystore = isPlainRecord(container.keystore) ? container.keystore : null;
  if (keystore === null) return null;
  const created = keystore.created === true || container.keystoreCreated === true;
  if (!created || typeof keystore.path !== "string" || keystore.path.trim() === "") return null;
  return {
    path: keystore.path.trim(),
    ...(typeof keystore.alias === "string" && keystore.alias.trim() !== "" ? { alias: keystore.alias.trim() } : {}),
  };
}

function extractCreatedAndroidKeystore(
  summary: ParsedRunnerSummary | null,
): { path: string; alias?: string } | null {
  if (!summary) return null;
  // Day-0 `day0-store-init` pauses before phase-2 sets `phase.output`, emitting `keystore` in `pausedAtHole.payload`.
  const fromHole = extractCreatedKeystoreFromContainer(summary.pausedAtHole?.payload);
  if (fromHole !== null) return fromHole;
  if (!Array.isArray(summary.phases)) return null;
  const day0 = summary.phases.find((p) => p.id === "phase-2-day0-and-signing");
  return extractCreatedKeystoreFromContainer(day0?.output);
}

function buildCliArgs(input: {
  action: StoreReleaseAction;
  projectRoot: string;
  projectSlug: string;
  platforms?: StoreReleasePlatformTarget[];
  executor?: StoreExecutionTarget;
  runId?: string;
  resolution?: unknown;
}): string[] {
  const explicitPlatforms =
    input.platforms !== undefined && input.platforms.length > 0 ? [...new Set(input.platforms)] : [];
  const platformsArgs = explicitPlatforms.length > 0 ? ["--platforms", explicitPlatforms.join(",")] : [];
  const executorArgs = input.executor !== undefined ? ["--executor", input.executor] : [];
  switch (input.action) {
    case "probe":
      return ["probe", "--project", input.projectRoot, ...platformsArgs];
    case "assets":
      return ["run", "--playbook", "screenshot-studio", "--project", input.projectRoot, "--slug", input.projectSlug, ...platformsArgs, ...executorArgs];
    case "stage":
      return ["run", "--playbook", explicitPlatforms.length === 1 && explicitPlatforms[0] === "ios" ? "testflight" : "stage-release", "--project", input.projectRoot, "--slug", input.projectSlug, ...platformsArgs, ...executorArgs];
    case "submit":
      return [
        "submit-production",
        "--project",
        input.projectRoot,
        "--slug",
        input.projectSlug,
        ...(input.runId !== undefined ? ["--run", input.runId] : []),
        ...platformsArgs,
        "--approve",
      ];
    case "resume":
      return [
        "resume",
        "--run",
        input.runId!,
        ...(input.resolution !== undefined ? ["--resolution", JSON.stringify(input.resolution)] : ["--approve"]),
        ...executorArgs,
      ];
  }
}

interface ValidatedStoreReleaseContext {
  mode: StoreReleaseMode;
  pendingRequest: StoreReleaseRequest | undefined;
  runnerBin: { binPath: string };
  detectedPlatforms: StoreReleasePlatform[];
  effectivePlatforms: StoreReleasePlatformTarget[];
  effectiveExecutionTarget: StoreExecutionTarget;
  explicitExecutor?: StoreExecutionTarget;
  effectiveRunId: string | undefined;
  effectiveResolution: unknown;
  isFinalApprovalResume: boolean;
  runHolePlaybook: string | null;
  syncedRemote?: { branch: string; commit: string };
}

function storeRequirementBlock(input:StoreReleaseInput | PlayOperationInput,head?:string) {
  if(["probe","inspect-store","audit-listing","watch-review","reconcile-store"].includes(input.action)) return undefined;
  const production=["submit","submit-review","prepare-production"].includes(input.action) ||
    (input.action==="resume" && readStoreReleaseRequest(input.stateDir,input.projectSlug)?.target!=="staging");
  return requirementBlock({stateDir:input.stateDir,slug:input.projectSlug,root:input.projectRoot,events:input.factory.ledger.events},
    production?"production":input.action,head ?? headCommitSync(input.projectRoot));
}
const failStoreRelease = (code: string, message: string): StoreReleaseResult => ({ ok: false, code, message });

async function runGitCli(
  runner: VaultRunner,
  args: readonly string[],
  cwd: string,
): Promise<{ ok: true; stdout: string } | { ok: false; message: string }> {
  try {
    const out = await runner({ command: "git", args, cwd });
    return { ok: true, stdout: out.toString("utf8") };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Fast-forward pushes `HEAD` to `origin/<branch>` before `release-lab` runs when
 * `Execution target = github-actions` and `HEAD` is not yet reachable on `origin/*`.
 */
async function syncBranchForRemoteStoreRelease(input: {
  request: StoreReleaseInput;
  projectRoot: string;
  branch: string;
  commit: string;
  runner: VaultRunner;
}): Promise<{ ok: true; synced?: { branch: string; commit: string } } | { ok: false; code: string; message: string }> {
  const originRes = await runGitCli(input.runner, ["remote", "get-url", "origin"], input.projectRoot);
  if (!originRes.ok || originRes.stdout.trim() === "") {
    return {
      ok: false,
      code: "store-release-origin-missing",
      message:
        "git remote 'origin' is not configured — publish or configure origin before running Store release with Execution target github-actions; halt and report to Supervisor/Owner (do not dispatch a Peer repair wave).",
    };
  }

  const fetchRes = await runGitCli(input.runner, ["fetch", "--no-tags", "--quiet", "origin"], input.projectRoot);
  if (!fetchRes.ok) {
    return {
      ok: false,
      code: "store-release-fetch-failed",
      message: `Failed to fetch origin before remote Store release: ${fetchRes.message} — verify git credentials/network and report to Supervisor/Owner (do not dispatch a Peer repair wave).`,
    };
  }

  const containsRes = await runGitCli(
    input.runner,
    ["branch", "-r", "--list", "origin/*", "--contains", input.commit],
    input.projectRoot,
  );
  if (containsRes.ok && containsRes.stdout.trim() !== "") {
    return { ok: true };
  }

  const blocked=storeRequirementBlock(input.request,input.commit);
  if(blocked) return {ok:false,code:"requirements-not-ready",message:blocked};
  const pushRes = await runGitCli(
    input.runner,
    ["push", "origin", `HEAD:refs/heads/${input.branch}`],
    input.projectRoot,
  );
  if (!pushRes.ok) {
    if (NON_FF_ERROR_PATTERN.test(pushRes.message)) {
      return {
        ok: false,
        code: "store-release-push-not-fast-forward",
        message: `Failed to fast-forward push ${input.commit.slice(0, 7)} to origin/${input.branch}: ${pushRes.message} — remote branch has diverged; halt and report to Supervisor/Owner (never force-push or dispatch a Peer repair wave).`,
      };
    }
    return {
      ok: false,
      code: "store-release-push-rejected",
      message: `Failed to push ${input.commit.slice(0, 7)} to origin/${input.branch}: ${pushRes.message} — check remote permissions or branch protection and report to Supervisor/Owner (do not dispatch a Peer repair wave).`,
    };
  }

  return { ok: true, synced: { branch: input.branch, commit: input.commit } };
}

async function validateStoreReleasePreconditions(
  input: StoreReleaseInput,
  vaultRunner: VaultRunner,
): Promise<{ ok: true; ctx: ValidatedStoreReleaseContext } | { ok: false; result: StoreReleaseResult }> {
  // 1. Mode & authorization gates
  const settings = readStoreReleaseSettings(input.stateDir, input.projectSlug);
  if (settings.mode === "off") {
    return {
      ok: false,
      result: failStoreRelease(
        "store-release-not-granted",
        "Store release mode is off for this Project; the Owner must enable on-request or auto-staging in the Store Release card.",
      ),
    };
  }

  const pendingRequest = readStoreReleaseRequest(input.stateDir, input.projectSlug);
  if (input.action !== "probe" && isPlainRecord(pendingRequest?.resolution) && "playAction" in pendingRequest.resolution) {
    return { ok: false, result: failStoreRelease("play-action-only", "A scoped Play approval cannot authorize a legacy release.") };
  }
  if (
    input.action !== "probe" &&
    settings.mode === "on-request" &&
    (pendingRequest === undefined || !pendingRequestMatches(pendingRequest, input))
  ) {
    return {
      ok: false,
      result: failStoreRelease(
        "no-store-release-intent",
        "Store release mode is on-request and there is no matching pending Store release request from the Owner.",
      ),
    };
  }

  if (screenshotRepairsExhausted(input)) {
    return { ok: false, result: failStoreRelease("screenshot-reassessment-required", SCREENSHOT_REASSESSMENT) };
  }
  const effectiveRunId = input.runId?.trim() || pendingRequest?.resumeRunId?.trim() || undefined;
  if (input.action === "resume" && effectiveRunId === undefined) {
    return {
      ok: false,
      result: failStoreRelease(
        "missing-run-id",
        "resume requires `runId` (or a pending Store release request with `resumeRunId`).",
      ),
    };
  }
  const effectiveResolution = input.resolution !== undefined ? input.resolution : pendingRequest?.resolution;

  const runHoleInfo =
    effectiveRunId !== undefined
      ? readStoreReleaseRunHoleInfo(input.paseoHome, effectiveRunId)
      : { holeKind: null, playbook: null, platforms: [] };
  const isFinalApprovalResume =
    input.action === "resume" &&
    runHoleInfo.holeKind !== "store-assets-approval" &&
    runHoleInfo.playbook !== "screenshot-studio" &&
    (runHoleInfo.holeKind === "final-release-approval" ||
      (runHoleInfo.holeKind === null &&
        runHoleInfo.playbook !== "stage-release" &&
        isPlainRecord(effectiveResolution) &&
        effectiveResolution.approved === true)) &&
    isApprovingResolution(effectiveResolution);

  if ((input.action === "submit" || isFinalApprovalResume) && pendingRequest?.target !== "production") {
    return {
      ok: false,
      result: failStoreRelease(
        "production-approval-required",
        "Production rollout / App Store submission requires explicit Owner production approval (Store release request target=production or final-release-approval Hole resolution).",
      ),
    };
  }

  // 2. Runner & Vault gate
  const runnerBin = await resolveStoreReleaseRunnerBin(input.paseoHome, input.listPlugins);
  if (runnerBin === null) {
    return {
      ok: false,
      result: failStoreRelease(
        "runner-not-installed",
        "factory-release-lab companion plugin is not installed or enabled under <paseoHome>/plugins/factory-release-lab/.",
      ),
    };
  }

  const detectedPlatforms = detectMobilePlatforms(input.projectRoot);
  const detectedTargets = detectedPlatforms.filter(
    (p): p is StoreReleasePlatformTarget => p === "android" || p === "ios",
  );
  const effectivePlatforms: StoreReleasePlatformTarget[] =
    input.platforms !== undefined && input.platforms.length > 0
      ? [...new Set(input.platforms)]
      : pendingRequest?.platforms !== undefined && pendingRequest.platforms.length > 0
        ? [...new Set(pendingRequest.platforms)]
        : detectedTargets.length > 0
          ? detectedTargets
          : runHoleInfo.platforms;

  if (input.action === "assets" || input.action === "stage") {
    const decision = screenshotDecision(input.projectRoot, {
      target: input.action === "assets" ? "assets" : "staging", platforms: effectivePlatforms,
      screenshots: pendingRequest?.screenshots,
    });
    if (decision) return { ok: false, result: failStoreRelease("screenshot-plan-required",
      "Send this to Supervisor via lead_report_to_supervisor before staging. No Peer repair or capture needed yet. " + decision) };
    if (pendingRequest?.screenshots && !existsSync(join(runnerBin.binPath, "../../src/screenshot-plan.ts"))) {
      return { ok: false, result: failStoreRelease("screenshot-plan-unsupported", "Update Release Lab before using screenshot plans.") };
    }
  }

  const isAssetsOnlyAction =
    input.action === "assets" ||
    (input.action === "resume" &&
      runHoleInfo.holeKind === "store-assets-approval" &&
      runHoleInfo.playbook === "screenshot-studio");

  const missingCreds = isAssetsOnlyAction ? [] : missingVaultVariables(input.paseoHome, effectivePlatforms);
  if (missingCreds.length > 0) {
    return {
      ok: false,
      result: failStoreRelease(
        "vault-credentials-missing",
        `Missing Private vault store credentials: ${missingCreds.join(", ")}. Import them in Private vault before running Store release.`,
      ),
    };
  }

  // 3. Repo integrity gate (for stage, submit, remote assets, and remote store-assets-approval resume)
  const configuredTarget = readReleaseLabProjectSettings(input.paseoHome, input.projectSlug).executionTarget;
  if (
    input.action !== "probe" &&
    settings.mode === "on-request" &&
    pendingRequest?.executionTarget === undefined &&
    input.executionTarget !== undefined &&
    input.executionTarget !== configuredTarget
  ) {
    return {
      ok: false,
      result: failStoreRelease(
        "no-store-release-intent",
        `Store release mode is on-request and the pending request does not authorize overriding executionTarget from ${configuredTarget} to ${input.executionTarget}.`,
      ),
    };
  }
  const explicitExecutor = input.executionTarget ?? pendingRequest?.executionTarget;
  const executionTarget: StoreExecutionTarget = explicitExecutor ?? configuredTarget;
  const isRemoteStoreAssetsResume =
    input.action === "resume" &&
    runHoleInfo.holeKind === "store-assets-approval" &&
    executionTarget === "github-actions";
  const isRemoteAssetsStart = input.action === "assets" && executionTarget === "github-actions";

  if (isRemoteStoreAssetsResume) {
    const studioConfigPath = join(input.projectRoot, ".store-release", "asset-studio.json");
    let contained = false;
    try {
      contained = assertContainedProjectFile(input.projectRoot, studioConfigPath, ".store-release/asset-studio.json");
    } catch (err) {
      return {
        ok: false,
        result: failStoreRelease(
          err instanceof FactoryError ? err.code : "asset-studio-not-approved",
          err instanceof Error ? err.message : String(err),
        ),
      };
    }
    const studioConfig = contained ? readJsonObject(studioConfigPath) : null;
    if (studioConfig === null || studioConfig.approved !== true) {
      return {
        ok: false,
        result: failStoreRelease(
          "asset-studio-not-approved",
          ".store-release/asset-studio.json is missing or not approved (approved !== true); approve assets in Store Asset Studio on Paseo Desktop before resuming.",
        ),
      };
    }
    const allowedRelPaths = collectStudioAllowedPathsForSafetyNet(input.paseoHome, input.projectRoot, studioConfig);
    const autoCommit = commitApprovedStoreAssetsOnRoot(input.projectRoot, allowedRelPaths);
    if (!autoCommit.ok) {
      const blockedSuffix =
        autoCommit.blockedPaths && autoCommit.blockedPaths.length > 0
          ? ` Blocked paths: ${autoCommit.blockedPaths.join(", ")}.`
          : "";
      return {
        ok: false,
        result: failStoreRelease(
          "root-dirty",
          `${autoCommit.message}.${blockedSuffix} Clean unrelated dirty files on <project-root> before resuming.`,
        ),
      };
    }
  }

  let syncedRemote: { branch: string; commit: string } | undefined;
  if (input.action === "stage" || input.action === "submit" || isRemoteStoreAssetsResume || isRemoteAssetsStart) {
    let preCommitBlockedPaths: string[] | undefined;
    if (!isRemoteStoreAssetsResume) {
      const preCommit = autoCommitStoreReleaseOutputsOnRoot(input.projectRoot, {
        paseoHome: input.paseoHome,
      });
      if (!preCommit.ok && preCommit.blockedPaths && preCommit.blockedPaths.length > 0) {
        preCommitBlockedPaths = preCommit.blockedPaths;
      }
    }
    const integrity = await checkRepoReleaseIntegrity({
      factory: input.factory,
      projectRoot: input.projectRoot,
      runner: vaultRunner,
    });
    if (!integrity.ok) {
      const blockedSuffix =
        integrity.code === "root-dirty" && preCommitBlockedPaths && preCommitBlockedPaths.length > 0
          ? ` Blocked paths: ${preCommitBlockedPaths.join(", ")}.`
          : "";
      const message =
        isRemoteStoreAssetsResume && integrity.code === "root-dirty"
          ? `${integrity.message} Approve in Store Asset Studio or clean unrelated dirty files on <project-root> before resuming.`
          : `${integrity.message}${blockedSuffix}`;
      return { ok: false, result: failStoreRelease(integrity.code, message) };
    }
    if (executionTarget === "github-actions") {
      const syncRes = await syncBranchForRemoteStoreRelease({
    request:input,
        projectRoot: input.projectRoot,
        branch: integrity.branch,
        commit: integrity.commit,
        runner: vaultRunner,
      });
      if (!syncRes.ok) {
        return { ok: false, result: failStoreRelease(syncRes.code, syncRes.message) };
      }
      syncedRemote = syncRes.synced;
    }
  }

  return {
    ok: true,
    ctx: {
      mode: settings.mode,
      pendingRequest,
      runnerBin,
      detectedPlatforms,
      effectivePlatforms,
      effectiveExecutionTarget: executionTarget,
      ...(explicitExecutor !== undefined ? { explicitExecutor } : {}),
      effectiveRunId,
      effectiveResolution,
      isFinalApprovalResume,
      runHolePlaybook: runHoleInfo.playbook,
      ...(syncedRemote !== undefined ? { syncedRemote } : {}),
    },
  };
}

async function runStoreReleaseProbe(
  input: StoreReleaseInput,
  ctx: ValidatedStoreReleaseContext,
  runner: StoreReleaseRunner,
  cliArgs: string[],
  runnerEnv: Record<string, string>,
): Promise<StoreReleaseResult> {
  let out: StoreReleaseRunnerOutput;
  try {
    const blocked=storeRequirementBlock(input);
    if(blocked) throw Error(blocked);
    out = await admittedStoreRun(input, runner, {
      binPath: ctx.runnerBin.binPath,
      args: cliArgs,
      cwd: input.projectRoot,
      env: runnerEnv,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.graceMs !== undefined ? { graceMs: input.graceMs } : {}),
    });
  } catch (error) {
    return failStoreRelease(
      "runner-spawn-failed",
      `failed to execute release-lab probe: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (out.timedOut === true) {
    const effectiveTimeoutMs = input.timeoutMs ?? DEFAULT_RUNNER_TIMEOUT_MS;
    return failStoreRelease("runner-timed-out", `release-lab probe timed out after ${effectiveTimeoutMs}ms`);
  }
  if (out.exitCode !== 0) {
    const errJson = parseJsonObject(out.stderr);
    const parsedErr = parseRunnerFailure(errJson?.failure);
    const detail = parsedErr?.message ?? (trimDiagnosticTail(out.stderr) || `release-lab probe exited with code ${out.exitCode}`);
    return failStoreRelease(parsedErr?.code ?? "probe-failed", detail);
  }
  const probeJson = parseJsonObject(out.stdout) ?? { raw: out.stdout.trim() };
  const extractedGuide = extractConsoleGuidePayload(probeJson);
  const consoleGuideDigest = extractedGuide !== null ? formatConsoleHandoffGuideDigest(extractedGuide) : undefined;
  return {
    ok: true,
    action: "probe",
    mode: ctx.mode,
    vault: readVaultStoreReadiness(input.paseoHome),
    detectedPlatforms: ctx.detectedPlatforms,
    platforms: ctx.effectivePlatforms,
    runner: { binPath: ctx.runnerBin.binPath },
    probe: probeJson,
    ...(consoleGuideDigest !== undefined ? { consoleGuideDigest } : {}),
  };
}

function containerSyncedKeystore(container: unknown): boolean {
  if (!isPlainRecord(container)) return false;
  const vaultSync = isPlainRecord(container.vaultSync) ? container.vaultSync : null;
  return vaultSync?.keystoreWriteback === true;
}

function hasRunnerSyncedKeystore(summary: ParsedRunnerSummary | null): boolean {
  if (!summary) return false;
  if (containerSyncedKeystore(summary.pausedAtHole?.payload)) return true;
  if (!Array.isArray(summary.phases)) return false;
  const day0 = summary.phases.find((p) => p.id === "phase-2-day0-and-signing");
  return containerSyncedKeystore(day0?.output);
}

async function maybeWriteBackAndroidKeystore(
  input: StoreReleaseInput,
  stdoutObj: ParsedRunnerSummary | null,
  vaultRunner: VaultRunner,
): Promise<string | undefined> {
  if (hasRunnerSyncedKeystore(stdoutObj)) return undefined;
  const createdKeystore = extractCreatedAndroidKeystore(stdoutObj);
  if (createdKeystore === null || !existsSync(createdKeystore.path)) return undefined;
  try {
    const wb = await writeBackAndroidKeystore(input.paseoHome, {
      keystorePath: createdKeystore.path,
      projectRoot: input.projectRoot,
      ...(createdKeystore.alias !== undefined ? { keyAlias: createdKeystore.alias } : {}),
      runner: vaultRunner,
    });
    return wb.summary;
  } catch (err) {
    return `keystore write-back warning: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function shouldClearOnRequestCompletion(
  ctx: ValidatedStoreReleaseContext,
  action: Exclude<StoreReleaseAction, "probe">,
  stdoutObj: ParsedRunnerSummary | null,
): boolean {
  if (ctx.pendingRequest === undefined) return false;
  if (stdoutObj?.status === "paused-hole") return false;
  if (action === "submit") return true;
  if (action === "stage" || action === "assets") return ctx.pendingRequest.target !== "production";
  // For `resume`, consume immediately if not production-targeted, or if it completes final approval / production playbook.
  if (ctx.pendingRequest.target !== "production") return true;
  if (ctx.isFinalApprovalResume) return true;
  const playbook = stdoutObj?.playbook ?? ctx.runHolePlaybook;
  return playbook === "submit-production" || playbook === "full-release";
}

interface ParsedConsoleGuideWarning {
  id?: string;
  platform: string;
  title: string;
  lesson: string;
  matchedTraits: string[];
}

interface ParsedReviewPreflightBlocker {
  code: string;
  platform: string;
  guideline?: string;
  message: string;
  hint?: string;
  failureClass?: string;
}

interface ParsedReviewPreflightWarning {
  code: string;
  platform: string;
  message: string;
  hint?: string;
}

interface ParsedReviewPreflight {
  status: string;
  platforms: string[];
  requiresRestorePurchases?: boolean;
  restorePurchasesSources: string[];
  attestations: {
    hasUserAuth?: boolean;
    restorePurchases?: {
      status: string;
      trigger?: string;
      surface?: string;
      accessibleBeforeLogin?: boolean;
      verifiedBy?: string;
      notApplicableReason?: string;
    };
    accountDeletionMethod?: string;
    reviewDemoAccountConfigured?: boolean;
    privacyPolicyUrl?: string;
    supportUrl?: string;
    accountDeletionUrl?: string;
  };
  blockers: ParsedReviewPreflightBlocker[];
  warnings: ParsedReviewPreflightWarning[];
  antiRejectionWarnings: ParsedConsoleGuideWarning[];
}

interface ParsedConsoleCompletedByApiItem {
  platform: string;
  label: string;
  detail?: string;
}

interface ParsedConsoleGuideCopyField {
  label: string;
  value: string;
}

interface ParsedConsoleGuideAnswer {
  question: string;
  answer: string;
  reason?: string;
}

interface ParsedConsoleGuideStep {
  order: number;
  title: string;
  menuPath?: string;
  url?: string;
  instructions: string[];
  copyFields: ParsedConsoleGuideCopyField[];
  answers: ParsedConsoleGuideAnswer[];
}

interface ParsedConsoleGuideSection {
  platform: string;
  title: string;
  steps: ParsedConsoleGuideStep[];
}

interface ParsedConsoleGuide {
  version: string;
  scope?: string;
  appName?: string;
  slug?: string;
  serviceAccountEmail?: string;
  serviceAccountStatus?: string;
  platforms: string[];
  completedByApi: ParsedConsoleCompletedByApiItem[];
  automatedByApi?: ParsedConsoleCompletedByApiItem[];
  antiRejectionWarnings: ParsedConsoleGuideWarning[];
  sections: ParsedConsoleGuideSection[];
}

interface ExtractedConsoleGuide {
  guide: ParsedConsoleGuide;
  guidePath?: string;
  day0KitPath?: string;
  bundleId?: string;
  packageName?: string;
  siblingPayload?: Record<string, unknown>;
}

const OMITTED_GUIDE_PAYLOAD_KEYS = new Set([
  "consoleGuide",
  "consoleChecklist",
  "reviewPreflight",
  "antiRejectionWarnings",
]);

const OMITTED_ASSET_STUDIO_PAYLOAD_KEYS = new Set([
  "rawShots",
  "candidatesFound",
  "locales",
  "projectKind",
  "executionTarget",
  "studioUrl",
  "studioCommandHint",
  "openStudio",
  "recommendedTab",
  "note",
]);

interface ParsedAssetStudioHolePayload {
  rawShots: string[];
  candidatesFound?: number;
  locales: string[];
  projectKind?: string;
  executionTarget?: "local" | "github-actions";
  studioUrl?: string;
  studioCommandHint?: string;
  recommendedTab?: "brand" | "screenshots";
  note?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function nonEmptyStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(nonEmptyString).filter((item): item is string => item !== undefined);
}

function stringifyGuideValue(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? "");
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseConsoleGuideStep(raw: Record<string, unknown>, fallbackOrder: number): ParsedConsoleGuideStep {
  const order = finiteNumber(raw.order) ?? fallbackOrder;
  const menuPath = nonEmptyString(raw.menuPath);
  const url = nonEmptyString(raw.url);
  const copyFields = Array.isArray(raw.copyFields)
    ? raw.copyFields.filter(isPlainRecord).map((field) => ({
        label: nonEmptyString(field.label) ?? nonEmptyString(field.id) ?? "Value",
        value: stringifyGuideValue(field.value),
      }))
    : [];
  const answers = Array.isArray(raw.answers)
    ? raw.answers.filter(isPlainRecord).map((ans) => {
        const reason = nonEmptyString(ans.reason);
        return {
          question: nonEmptyString(ans.question) ?? "Question",
          answer: stringifyGuideValue(ans.answer),
          ...(reason !== undefined ? { reason } : {}),
        };
      })
    : [];
  return {
    order,
    title: nonEmptyString(raw.title) ?? `Step ${order}`,
    ...(menuPath !== undefined ? { menuPath } : {}),
    ...(url !== undefined ? { url } : {}),
    instructions: nonEmptyStrings(raw.instructions),
    copyFields,
    answers,
  };
}

function parseAntiRejectionWarnings(raw: unknown): ParsedConsoleGuideWarning[] {
  if (!Array.isArray(raw)) return [];
  const parsed: ParsedConsoleGuideWarning[] = [];
  for (const item of raw) {
    if (isPlainRecord(item)) {
      const id = nonEmptyString(item.id);
      const title = nonEmptyString(item.title) ?? id ?? "Warning";
      const lesson = nonEmptyString(item.lesson) ?? nonEmptyString(item.message) ?? "";
      parsed.push({
        ...(id !== undefined ? { id } : {}),
        platform: nonEmptyString(item.platform) ?? "shared",
        title,
        lesson,
        matchedTraits: nonEmptyStrings(item.matchedTraits),
      });
    } else if (typeof item === "string" && item.trim() !== "") {
      parsed.push({
        platform: "shared",
        title: "Warning",
        lesson: item.trim(),
        matchedTraits: [],
      });
    }
  }
  return parsed;
}

function parseConsoleGuide(raw: Record<string, unknown>): ParsedConsoleGuide {
  const scope = nonEmptyString(raw.scope);
  const appName = nonEmptyString(raw.appName);
  const slug = nonEmptyString(raw.slug);
  const rawEmail = nonEmptyString(raw.serviceAccountEmail);
  const serviceAccountEmail = rawEmail !== undefined && rawEmail.includes("@") ? rawEmail : undefined;
  const serviceAccountStatus = nonEmptyString(raw.serviceAccountStatus);
  const completedByApi = Array.isArray(raw.completedByApi)
    ? raw.completedByApi.filter(isPlainRecord).map((item) => {
        const detail = nonEmptyString(item.detail);
        return {
          platform: nonEmptyString(item.platform) ?? "shared",
          label: nonEmptyString(item.label) ?? "Completed",
          ...(detail !== undefined ? { detail } : {}),
        };
      })
    : [];
  const automatedByApi = Array.isArray(raw.automatedByApi)
    ? raw.automatedByApi.filter(isPlainRecord).map((item) => {
        const detail = nonEmptyString(item.detail);
        return {
          platform: nonEmptyString(item.platform) ?? "shared",
          label: nonEmptyString(item.label) ?? "Automated",
          ...(detail !== undefined ? { detail } : {}),
        };
      })
    : [];
  const antiRejectionWarnings = parseAntiRejectionWarnings(raw.antiRejectionWarnings);
  const sections = Array.isArray(raw.sections)
    ? raw.sections.filter(isPlainRecord).map((section) => {
        const platform = nonEmptyString(section.platform) ?? "shared";
        const rawSteps = Array.isArray(section.steps) ? section.steps.filter(isPlainRecord) : [];
        const sortedSteps = [...rawSteps].sort(
          (a, b) => (finiteNumber(a.order) ?? Number.MAX_SAFE_INTEGER) - (finiteNumber(b.order) ?? Number.MAX_SAFE_INTEGER),
        );
        return {
          platform,
          title: nonEmptyString(section.title) ?? platform,
          steps: sortedSteps.map((step, idx) => parseConsoleGuideStep(step, idx + 1)),
        };
      })
    : [];
  return {
    version: nonEmptyString(raw.consoleGuideVersion) ?? nonEmptyString(raw.version) ?? "unknown",
    ...(scope !== undefined ? { scope } : {}),
    ...(appName !== undefined ? { appName } : {}),
    ...(slug !== undefined ? { slug } : {}),
    ...(serviceAccountEmail !== undefined ? { serviceAccountEmail } : {}),
    ...(serviceAccountStatus !== undefined ? { serviceAccountStatus } : {}),
    platforms: nonEmptyStrings(raw.platforms),
    completedByApi,
    ...(automatedByApi.length > 0 ? { automatedByApi } : {}),
    antiRejectionWarnings,
    sections,
  };
}

function extractSiblingPayload(
  payload: Record<string, unknown>,
  omittedKeys: ReadonlySet<string> = OMITTED_GUIDE_PAYLOAD_KEYS,
): Record<string, unknown> | undefined {
  const entries = Object.entries(payload).filter(([key, val]) => !omittedKeys.has(key) && val !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function extractAssetStudioHolePayload(
  payload: unknown,
  fallbackExecutionTarget?: string,
): ParsedAssetStudioHolePayload | null {
  if (!isPlainRecord(payload)) return null;
  const rawShots = nonEmptyStrings(payload.rawShots);
  const candidatesFound =
    typeof payload.candidatesFound === "number" &&
    Number.isInteger(payload.candidatesFound) &&
    payload.candidatesFound >= 0
      ? payload.candidatesFound
      : undefined;
  const locales = nonEmptyStrings(payload.locales);
  const projectKind = nonEmptyString(payload.projectKind);
  const rawTarget = payload.executionTarget ?? fallbackExecutionTarget;
  const executionTarget =
    rawTarget === "local" || rawTarget === "github-actions"
      ? rawTarget
      : undefined;
  const studioUrl = nonEmptyString(payload.studioUrl);
  const studioCommandHint = nonEmptyString(payload.studioCommandHint);
  const recommendedTab =
    payload.recommendedTab === "brand" || payload.recommendedTab === "screenshots"
      ? payload.recommendedTab
      : undefined;
  const note = nonEmptyString(payload.note);
  return {
    rawShots,
    ...(candidatesFound !== undefined ? { candidatesFound } : {}),
    locales,
    ...(projectKind !== undefined ? { projectKind } : {}),
    ...(executionTarget !== undefined ? { executionTarget } : {}),
    ...(studioUrl !== undefined ? { studioUrl } : {}),
    ...(studioCommandHint !== undefined ? { studioCommandHint } : {}),
    ...(recommendedTab !== undefined ? { recommendedTab } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

function formatAssetStudioHoleDigest(studio: ParsedAssetStudioHolePayload): string {
  const lines: string[] = ["## Store Asset Studio approval"];
  lines.push(`- Raw shots (${studio.rawShots.length}): ${studio.rawShots.length > 0 ? studio.rawShots.join(", ") : "none"}`);
  lines.push(`- Brand candidates found: ${studio.candidatesFound ?? 0}`);
  lines.push(`- Locales: ${studio.locales.length > 0 ? studio.locales.join(", ") : "default"}`);
  if (studio.projectKind !== undefined) lines.push(`- Project kind: ${studio.projectKind}`);
  lines.push(`- Execution target: ${studio.executionTarget ?? "local"}`);
  if (studio.recommendedTab !== undefined) lines.push(`- Recommended tab: ${studio.recommendedTab}`);
  if (studio.note !== undefined) lines.push(`- Note: ${studio.note}`);
  if (studio.studioUrl !== undefined) lines.push(`- Studio URL: ${studio.studioUrl}`);
  if (studio.studioCommandHint !== undefined) lines.push(`- Studio command: ${studio.studioCommandHint}`);
  return lines.join("\n");
}

function extractConsoleGuidePayload(payload: unknown): ExtractedConsoleGuide | null {
  if (!isPlainRecord(payload) || !isPlainRecord(payload.consoleGuide)) return null;
  const rawGuide = payload.consoleGuide;
  const hasKnownShape =
    nonEmptyString(rawGuide.consoleGuideVersion) !== undefined ||
    nonEmptyString(rawGuide.version) !== undefined ||
    Array.isArray(rawGuide.sections) ||
    Array.isArray(rawGuide.completedByApi) ||
    Array.isArray(rawGuide.antiRejectionWarnings);
  if (!hasKnownShape) return null;
  const guidePath = nonEmptyString(payload.consoleGuidePath) ?? nonEmptyString(payload.guidePath);
  const day0KitPath = nonEmptyString(payload.day0KitPath);
  const bundleId = nonEmptyString(payload.bundleId);
  const packageName = nonEmptyString(payload.packageName);
  const siblingPayload = extractSiblingPayload(payload);
  return {
    guide: parseConsoleGuide(rawGuide),
    ...(guidePath !== undefined ? { guidePath } : {}),
    ...(day0KitPath !== undefined ? { day0KitPath } : {}),
    ...(bundleId !== undefined ? { bundleId } : {}),
    ...(packageName !== undefined ? { packageName } : {}),
    ...(siblingPayload !== undefined ? { siblingPayload } : {}),
  };
}

const MAX_CONSOLE_GUIDE_DIGEST_CHARS = 16000;

function boundConsoleGuideDigest(full: string, guidePath: string | undefined, maxChars = MAX_CONSOLE_GUIDE_DIGEST_CHARS): string {
  if (full.length <= maxChars) return full;
  const notice = `\n... [Console handoff guide truncated at ${maxChars} chars; see full guide at ${guidePath ?? "CONSOLE_GUIDE.md"}]`;
  const budget = Math.max(0, maxChars - notice.length);
  const slice = full.slice(0, budget);
  const lastNewline = full[budget] === "\n" ? budget : slice.lastIndexOf("\n");
  const head = lastNewline > 0 ? slice.slice(0, lastNewline) : slice;
  return `${head}${notice}`;
}

function formatConsoleHandoffGuideDigest(extracted: ExtractedConsoleGuide): string {
  const { guide, guidePath, day0KitPath, bundleId, packageName } = extracted;
  const lines: string[] = [`## Console handoff guide (version ${guide.version})`];
  const meta: string[] = [];
  if (guide.scope !== undefined) meta.push(`Scope: ${guide.scope}`);
  if (guide.appName !== undefined) meta.push(`App: ${guide.appName}${guide.slug !== undefined ? ` (${guide.slug})` : ""}`);
  if (guide.platforms.length > 0) meta.push(`Platforms: ${guide.platforms.join(", ")}`);
  if (bundleId !== undefined) meta.push(`Bundle ID: ${bundleId}`);
  if (packageName !== undefined) meta.push(`Package name: ${packageName}`);
  if (meta.length > 0) lines.push(meta.join(" | "));
  if (guide.serviceAccountEmail !== undefined) {
    const saLabel =
      guide.serviceAccountStatus === "account-admin"
        ? "Service Account Email (Account Admin)"
        : guide.serviceAccountStatus === "active-on-account"
          ? "Service Account Email (Active on Account)"
          : "Service Account Email (Grant Admin)";
    lines.push(`- ${saLabel}: ${guide.serviceAccountEmail}`);
  }
  if (guidePath !== undefined) lines.push(`- CONSOLE_GUIDE.md: ${guidePath}`);
  if (day0KitPath !== undefined) lines.push(`- Day-0 kit: ${day0KitPath}`);

  if (guide.antiRejectionWarnings.length > 0) {
    lines.push("", "### Anti-rejection warnings");
    for (const w of guide.antiRejectionWarnings) {
      const traitSuffix = w.matchedTraits.length > 0 ? ` (matchedTraits: ${w.matchedTraits.join(", ")})` : "";
      lines.push(`- [${w.platform}] ${w.title}: ${w.lesson}${traitSuffix}`);
    }
  }

  if (guide.completedByApi.length > 0) {
    lines.push("", "### Done by API");
    for (const item of guide.completedByApi) {
      lines.push(`- [x] [${item.platform}] ${item.label}${item.detail !== undefined ? ` — ${item.detail}` : ""}`);
    }
  }

  if (guide.automatedByApi !== undefined && guide.automatedByApi.length > 0) {
    lines.push("", "### Automated by API right after unlock");
    for (const item of guide.automatedByApi) {
      lines.push(`- [${item.platform}] ${item.label}${item.detail !== undefined ? ` — ${item.detail}` : ""}`);
    }
  }

  for (const section of guide.sections) {
    lines.push("", `### ${section.title} (${section.platform})`);
    for (const step of section.steps) {
      lines.push(`${step.order}. ${step.title}`);
      if (step.menuPath !== undefined) lines.push(`   - Menu path: ${step.menuPath}`);
      if (step.url !== undefined) lines.push(`   - URL: ${step.url}`);
      for (const instr of step.instructions) {
        lines.push(`   - ${instr}`);
      }
      if (step.copyFields.length > 0) {
        lines.push(`   - Copy values:`);
        for (const field of step.copyFields) {
          lines.push(`     - ${field.label}: ${field.value}`);
        }
      }
      if (step.answers.length > 0) {
        lines.push(`   - Questionnaire answers:`);
        for (const ans of step.answers) {
          lines.push(`     - ${ans.question} -> ${ans.answer}${ans.reason !== undefined ? ` (Reason: ${ans.reason})` : ""}`);
        }
      }
    }
  }

  return boundConsoleGuideDigest(lines.join("\n"), guidePath);
}

const MAX_REVIEW_PREFLIGHT_DIGEST_CHARS = 8000;

function extractReviewPreflightPayload(payload: unknown): ParsedReviewPreflight | null {
  if (!isPlainRecord(payload) || !isPlainRecord(payload.reviewPreflight)) return null;
  const raw = payload.reviewPreflight;
  const hasKnownShape =
    nonEmptyString(raw.status) !== undefined ||
    Array.isArray(raw.blockers) ||
    Array.isArray(raw.warnings) ||
    Array.isArray(raw.antiRejectionWarnings) ||
    isPlainRecord(raw.attestations);
  if (!hasKnownShape) return null;

  const rawAtt = isPlainRecord(raw.attestations) ? raw.attestations : {};
  const rawRestore = isPlainRecord(rawAtt.restorePurchases) ? rawAtt.restorePurchases : null;
  const restoreStatus = rawRestore ? nonEmptyString(rawRestore.status) : undefined;
  const restorePurchases =
    restoreStatus !== undefined
      ? {
          status: restoreStatus,
          ...(nonEmptyString(rawRestore?.trigger) !== undefined ? { trigger: nonEmptyString(rawRestore?.trigger) } : {}),
          ...(nonEmptyString(rawRestore?.surface) !== undefined ? { surface: nonEmptyString(rawRestore?.surface) } : {}),
          ...(typeof rawRestore?.accessibleBeforeLogin === "boolean"
            ? { accessibleBeforeLogin: rawRestore.accessibleBeforeLogin }
            : {}),
          ...(nonEmptyString(rawRestore?.verifiedBy) !== undefined
            ? { verifiedBy: nonEmptyString(rawRestore?.verifiedBy) }
            : {}),
          ...(nonEmptyString(rawRestore?.notApplicableReason) !== undefined
            ? { notApplicableReason: nonEmptyString(rawRestore?.notApplicableReason) }
            : {}),
        }
      : undefined;

  const blockers: ParsedReviewPreflightBlocker[] = Array.isArray(raw.blockers)
    ? raw.blockers.filter(isPlainRecord).map((b) => {
        const guideline = nonEmptyString(b.guideline);
        const hint = nonEmptyString(b.hint);
        const failureClass = nonEmptyString(b.failureClass);
        return {
          code: nonEmptyString(b.code) ?? "blocker",
          platform: nonEmptyString(b.platform) ?? "shared",
          ...(guideline !== undefined ? { guideline } : {}),
          message: nonEmptyString(b.message) ?? "",
          ...(hint !== undefined ? { hint } : {}),
          ...(failureClass !== undefined ? { failureClass } : {}),
        };
      })
    : [];

  const warnings: ParsedReviewPreflightWarning[] = Array.isArray(raw.warnings)
    ? raw.warnings.filter(isPlainRecord).map((w) => {
        const hint = nonEmptyString(w.hint);
        return {
          code: nonEmptyString(w.code) ?? "warning",
          platform: nonEmptyString(w.platform) ?? "shared",
          message: nonEmptyString(w.message) ?? "",
          ...(hint !== undefined ? { hint } : {}),
        };
      })
    : [];

  return {
    status: nonEmptyString(raw.status) ?? "unknown",
    platforms: nonEmptyStrings(raw.platforms),
    ...(typeof raw.requiresRestorePurchases === "boolean"
      ? { requiresRestorePurchases: raw.requiresRestorePurchases }
      : {}),
    restorePurchasesSources: nonEmptyStrings(raw.restorePurchasesSources),
    attestations: {
      ...(typeof rawAtt.hasUserAuth === "boolean" ? { hasUserAuth: rawAtt.hasUserAuth } : {}),
      ...(restorePurchases !== undefined ? { restorePurchases } : {}),
      ...(nonEmptyString(rawAtt.accountDeletionMethod) !== undefined
        ? { accountDeletionMethod: nonEmptyString(rawAtt.accountDeletionMethod) }
        : {}),
      ...(typeof rawAtt.reviewDemoAccountConfigured === "boolean"
        ? { reviewDemoAccountConfigured: rawAtt.reviewDemoAccountConfigured }
        : {}),
      ...(nonEmptyString(rawAtt.privacyPolicyUrl) !== undefined
        ? { privacyPolicyUrl: nonEmptyString(rawAtt.privacyPolicyUrl) }
        : {}),
      ...(nonEmptyString(rawAtt.supportUrl) !== undefined
        ? { supportUrl: nonEmptyString(rawAtt.supportUrl) }
        : {}),
      ...(nonEmptyString(rawAtt.accountDeletionUrl) !== undefined
        ? { accountDeletionUrl: nonEmptyString(rawAtt.accountDeletionUrl) }
        : {}),
    },
    blockers,
    warnings,
    antiRejectionWarnings: parseAntiRejectionWarnings(raw.antiRejectionWarnings),
  };
}

function extractTopLevelAntiRejectionWarnings(payload: unknown): ParsedConsoleGuideWarning[] {
  if (!isPlainRecord(payload)) return [];
  return parseAntiRejectionWarnings(payload.antiRejectionWarnings);
}

function warningIdKey(w: ParsedConsoleGuideWarning): string | undefined {
  return w.id !== undefined ? `id:${w.platform.toLowerCase()}:${w.id.toLowerCase()}` : undefined;
}

function warningTextKey(w: ParsedConsoleGuideWarning): string {
  return `text:${w.platform.toLowerCase()}:${w.title.trim().toLowerCase()}:${w.lesson.trim().toLowerCase()}`;
}

function deduplicateAntiRejectionWarnings(
  candidates: readonly ParsedConsoleGuideWarning[],
  alreadyRendered: readonly ParsedConsoleGuideWarning[] = [],
): ParsedConsoleGuideWarning[] {
  const seen = new Set<string>();
  for (const w of alreadyRendered) {
    const idKey = warningIdKey(w);
    if (idKey !== undefined) seen.add(idKey);
    seen.add(warningTextKey(w));
  }
  const deduped: ParsedConsoleGuideWarning[] = [];
  for (const w of candidates) {
    const idKey = warningIdKey(w);
    const textKey = warningTextKey(w);
    if ((idKey !== undefined && seen.has(idKey)) || seen.has(textKey)) continue;
    if (idKey !== undefined) seen.add(idKey);
    seen.add(textKey);
    deduped.push(w);
  }
  return deduped;
}

function formatAntiRejectionWarningsLines(warnings: readonly ParsedConsoleGuideWarning[]): string[] {
  if (warnings.length === 0) return [];
  const lines = ["### Anti-rejection warnings"];
  for (const w of warnings) {
    const idPrefix = w.id !== undefined && !w.title.includes(w.id) ? `${w.id} — ` : "";
    const traitSuffix = w.matchedTraits.length > 0 ? ` (matchedTraits: ${w.matchedTraits.join(", ")})` : "";
    lines.push(`- [${w.platform}] ${idPrefix}${w.title}: ${w.lesson}${traitSuffix}`);
  }
  return lines;
}

function boundPreflightDigest(full: string, maxChars = MAX_REVIEW_PREFLIGHT_DIGEST_CHARS): string {
  if (full.length <= maxChars) return full;
  const notice = `\n... [Review preflight truncated at ${maxChars} chars; run release-lab probe for full details]`;
  const budget = Math.max(0, maxChars - notice.length);
  const slice = full.slice(0, budget);
  const lastNewline = full[budget] === "\n" ? budget : slice.lastIndexOf("\n");
  const head = lastNewline > 0 ? slice.slice(0, lastNewline) : slice;
  return `${head}${notice}`;
}

function formatReviewPreflightDigest(
  preflight: ParsedReviewPreflight,
  extraWarnings: readonly ParsedConsoleGuideWarning[] = [],
): string {
  const lines: string[] = [`## Review preflight (status: ${preflight.status})`];
  const meta: string[] = [];
  if (preflight.platforms.length > 0) meta.push(`Platforms: ${preflight.platforms.join(", ")}`);
  if (preflight.requiresRestorePurchases !== undefined) {
    meta.push(`requiresRestorePurchases: ${preflight.requiresRestorePurchases}`);
  }
  if (preflight.restorePurchasesSources.length > 0) {
    meta.push(`sources: ${preflight.restorePurchasesSources.join(", ")}`);
  }
  if (meta.length > 0) lines.push(meta.join(" | "));

  const { attestations } = preflight;
  const attLines: string[] = [];
  if (attestations.hasUserAuth !== undefined) attLines.push(`- hasUserAuth: ${attestations.hasUserAuth}`);
  if (attestations.restorePurchases !== undefined) {
    const rp = attestations.restorePurchases;
    if (rp.status === "supported") {
      const parts = [
        `trigger=${rp.trigger ?? "unknown"}`,
        `surface=${rp.surface ?? "unspecified"}`,
        ...(rp.accessibleBeforeLogin !== undefined ? [`accessibleBeforeLogin=${rp.accessibleBeforeLogin}`] : []),
        `verifiedBy=${rp.verifiedBy ?? "unverified"}`,
      ];
      attLines.push(`- restorePurchases: supported (${parts.join(", ")})`);
    } else {
      attLines.push(
        `- restorePurchases: ${rp.status}${rp.notApplicableReason !== undefined ? ` (${rp.notApplicableReason})` : ""}`,
      );
    }
  }
  if (attestations.accountDeletionMethod !== undefined) {
    attLines.push(`- accountDeletionMethod: ${attestations.accountDeletionMethod}`);
  }
  if (attestations.reviewDemoAccountConfigured !== undefined) {
    attLines.push(`- reviewDemoAccountConfigured: ${attestations.reviewDemoAccountConfigured}`);
  }
  if (attestations.privacyPolicyUrl !== undefined) attLines.push(`- privacyPolicyUrl: ${attestations.privacyPolicyUrl}`);
  if (attestations.supportUrl !== undefined) attLines.push(`- supportUrl: ${attestations.supportUrl}`);
  if (attestations.accountDeletionUrl !== undefined) {
    attLines.push(`- accountDeletionUrl: ${attestations.accountDeletionUrl}`);
  }
  if (attLines.length > 0) {
    lines.push("", "### Attestations", ...attLines);
  }

  if (preflight.blockers.length > 0) {
    lines.push("", "### Blockers");
    for (const b of preflight.blockers) {
      const guideline = b.guideline !== undefined ? ` (${b.guideline})` : "";
      const fc = b.failureClass !== undefined ? ` [${b.failureClass}]` : "";
      const hint = b.hint !== undefined ? ` Hint: ${b.hint}` : "";
      lines.push(`- [${b.platform}] ${b.code}${guideline}${fc}: ${b.message}${hint}`);
    }
  }

  if (preflight.warnings.length > 0) {
    lines.push("", "### Preflight warnings");
    for (const w of preflight.warnings) {
      const hint = w.hint !== undefined ? ` Hint: ${w.hint}` : "";
      lines.push(`- [${w.platform}] ${w.code}: ${w.message}${hint}`);
    }
  }

  if (extraWarnings.length > 0) {
    lines.push("", ...formatAntiRejectionWarningsLines(extraWarnings));
  }

  return boundPreflightDigest(lines.join("\n"));
}

function normalizeFsPath(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

interface TimedOutRunContext {
  id: string;
  runningPhase?: string;
}

function extractTimedOutPhaseId(record: Record<string, unknown>): string | undefined {
  const phases = Array.isArray(record.phases) ? record.phases.filter(isPlainRecord) : [];
  const runningIds = phases
    .filter((phase) => phase.state === "running")
    .map((phase) => nonEmptyString(phase.id))
    .filter((phaseId): phaseId is string => phaseId !== undefined);
  if (runningIds.length > 0) return runningIds.join(", ");

  // Fallback when `release-lab` caught SIGTERM during grace and marked the stalled phase `failed`.
  if (record.status === "failed") {
    const failurePhase = isPlainRecord(record.failure) ? nonEmptyString(record.failure.phase) : undefined;
    if (failurePhase !== undefined) return failurePhase;
    const sigtermPhase = phases.find(
      (phase) =>
        phase.state === "failed" &&
        typeof phase.error === "string" &&
        phase.error.startsWith("signal-terminated"),
    );
    const sigtermId = sigtermPhase ? nonEmptyString(sigtermPhase.id) : undefined;
    if (sigtermId !== undefined) return sigtermId;
  }
  return undefined;
}

/**
 * Inspects `<paseoHome>/release-lab/runs/*.json` strictly read-only to find the
 * newest matching `Release run` overlapping the run start window and extract
 * its `id` and any `running` `Phase`.
 */
function findTimedOutRunContext(params: {
  paseoHome: string;
  projectSlug: string;
  projectRoot: string;
  runStartedAt: number;
  preferredRunIds: readonly string[];
}): TimedOutRunContext | null {
  const runsDir = join(params.paseoHome, "release-lab", "runs");
  let entries: string[];
  try {
    entries = readdirSync(runsDir).filter((name) => name.endsWith(".json"));
  } catch {
    return null;
  }
  if (entries.length === 0) return null;

  const normalizedProjectRoot = normalizeFsPath(params.projectRoot);
  const preferredSet = new Set(params.preferredRunIds);
  const windowFloorMs = params.runStartedAt - RUN_START_WINDOW_TOLERANCE_MS;
  const candidates: Array<{
    preferred: boolean;
    isRunning: boolean;
    sortUpdated: number;
    sortCreated: number;
    id: string;
    runningPhase?: string;
  }> = [];

  for (const file of entries) {
    const filePath = join(runsDir, file);
    const record = readJsonObject(filePath);
    if (record === null) continue;
    const id = nonEmptyString(record.id);
    if (id === undefined) continue;

    const runRoot = nonEmptyString(record.projectRoot);
    if (runRoot !== undefined) {
      if (normalizeFsPath(runRoot) !== normalizedProjectRoot) continue;
    } else if (nonEmptyString(record.projectSlug) !== params.projectSlug) {
      continue;
    }

    const preferred = preferredSet.has(id);
    const status = nonEmptyString(record.status);
    if (!preferred && (status === "completed" || status === "paused-hole")) continue;

    const createdMs = parseTimestampMs(record.createdAt);
    const updatedMs = parseTimestampMs(record.updatedAt);
    let mtimeMs: number | null = null;
    if (createdMs === null && updatedMs === null) {
      try {
        mtimeMs = statSync(filePath).mtimeMs;
      } catch {
        mtimeMs = null;
      }
    }
    const activityMs = updatedMs ?? createdMs ?? mtimeMs;
    if (!preferred && (activityMs === null || activityMs < windowFloorMs)) continue;

    const runningPhase = extractTimedOutPhaseId(record);
    candidates.push({
      preferred,
      isRunning: status === "running",
      sortUpdated: activityMs ?? 0,
      sortCreated: createdMs ?? 0,
      id,
      ...(runningPhase !== undefined ? { runningPhase } : {}),
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
    if (b.sortUpdated !== a.sortUpdated) return b.sortUpdated - a.sortUpdated;
    if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
    if (b.sortCreated !== a.sortCreated) return b.sortCreated - a.sortCreated;
    return b.id.localeCompare(a.id);
  });

  const winner = candidates[0]!;
  return {
    id: winner.id,
    ...(winner.runningPhase !== undefined ? { runningPhase: winner.runningPhase } : {}),
  };
}

const SCREENSHOT_REASSESSMENT =
  "Stop screenshot repairs. Report the last failing step to Supervisor, reassess the capture method and runner prerequisites, and request a new assets directive before retrying.";

// Initial capture plus two repairs. A new run ID or a different error code
// does not start a new repair budget. Studio review ends a capture sequence.
function screenshotRepairsExhausted(input: StoreReleaseInput): boolean {
  if (input.action !== "assets") return false;
  const request = readStoreReleaseRequest(input.stateDir, input.projectSlug);
  const since = request?.target === "assets" ? Date.parse(request.requestedAt) : 0;
  const events = input.factory.ledger.events;
  let failures = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.event === "store_release_completed" && event.action === "assets") break;
    if (event.event === "store_release_paused" && event.holeKind === "store-assets-approval") break;
    if (event.event !== "store_release_failed" || event.action !== "assets") continue;
    if (Date.parse(event.ts) < since) break;
    if (++failures >= 3) return true;
  }
  return false;
}

async function recordAndNotifyStoreReleaseFailure(params: {
  input: StoreReleaseInput;
  action: Exclude<StoreReleaseAction, "probe">;
  runId: string;
  failureClass: StoreReleaseFailureClass;
  code: string;
  detail: string;
  hint?: string;
  upstreamIssuePath?: string;
  diagnosticTail?: string;
  keystoreWriteBackNote?: string;
}): Promise<void> {
  const { input, action, runId, failureClass, code, detail, hint, upstreamIssuePath, diagnosticTail, keystoreWriteBackNote } = params;
  await input.factory.history.runOperation(() => {
    input.factory.ledger.append({
      event: "store_release_failed",
      runId,
      action,
      failureClass,
      code,
      detail,
      ...(upstreamIssuePath !== undefined ? { upstreamIssuePath } : {}),
    });
  });

  const routePolicy = screenshotRepairsExhausted(input)
    ? SCREENSHOT_REASSESSMENT
    : failureClass === "app-repo"
      ? "Policy: app-repo — dispatch a bounded Peer repair wave (max 2 repair attempts per store release) through Gate before retrying."
      : `Policy: ${failureClass} — halt immediately, do NOT dispatch an app Peer to work around the runner, and report directly to Supervisor.`;
  const normalizedHint = typeof hint === "string" ? hint.trim() : "";

  await input.notifyLead?.({
    slug: input.projectSlug,
    text: [
      `[Store release failed] action=${action} runId=${runId} failureClass=${failureClass} code=${code}`,
      `Detail: ${detail}`,
      ...(normalizedHint !== "" ? [`Hint: ${normalizedHint}`] : []),
      ...(upstreamIssuePath !== undefined ? [`Upstream issue: ${upstreamIssuePath}`] : []),
      ...(diagnosticTail !== undefined && diagnosticTail !== "" ? [`Diagnostic tail:\n${diagnosticTail}`] : []),
      ...(keystoreWriteBackNote ? [`Vault write-back: ${keystoreWriteBackNote}`] : []),
      routePolicy,
    ].join("\n"),
  });
}

function formatStoreReleaseNoteDigest(rawNotes: unknown): { line?: string; fallbackLocales: string[] } {
  if (!Array.isArray(rawNotes) || rawNotes.length === 0) return { fallbackLocales: [] };
  const parts: string[] = [];
  const fallbackLocales: string[] = [];
  for (const item of rawNotes) {
    if (!isPlainRecord(item)) continue;
    const lang =
      typeof item.language === "string" && item.language.trim() !== ""
        ? item.language.trim()
        : typeof item.locale === "string" && item.locale.trim() !== ""
          ? item.locale.trim()
          : undefined;
    const text = typeof item.text === "string" ? item.text.replace(/\s+/g, " ").trim() : undefined;
    const source = typeof item.source === "string" && item.source.trim() !== "" ? item.source.trim() : undefined;
    if (!lang) continue;
    if (source === "fallback" && !fallbackLocales.includes(lang)) {
      fallbackLocales.push(lang);
    }
    const clipped = text !== undefined ? (text.length > 160 ? `${text.slice(0, 157)}...` : text) : "";
    parts.push(`${lang}${source ? ` [${source}]` : ""}${clipped ? ` "${clipped}"` : ""}`);
  }
  return {
    ...(parts.length > 0 ? { line: parts.join("; ") } : {}),
    fallbackLocales,
  };
}

function formatStoreReleaseCompletionDigest(stdoutObj: ParsedRunnerSummary | null): string[] {
  if (!stdoutObj || !Array.isArray(stdoutObj.phases)) return [];
  const phase7 = stdoutObj.phases.find((p) => p.id === "phase-7-final-release-gate" && p.state === "green");
  const phase6 = stdoutObj.phases.find((p) => p.id === "phase-6-upload-and-staging" && p.state === "green");
  const p7Out = isPlainRecord(phase7?.output) ? phase7.output : null;
  const p6Out = isPlainRecord(phase6?.output) ? phase6.output : null;

  const lines: string[] = [];
  const fallbackLocales: string[] = [];
  const addFallbackLocales = (locales: readonly string[]) => {
    for (const locale of locales) {
      if (!fallbackLocales.includes(locale)) fallbackLocales.push(locale);
    }
  };

  const p7Gplay = p7Out && isPlainRecord(p7Out.gplay) && p7Out.gplay.skipped !== true ? p7Out.gplay : null;
  const p6Android = p6Out && isPlainRecord(p6Out.android) ? p6Out.android : null;
  const gplaySource = p7Gplay ?? p6Android;
  if (gplaySource) {
    const parts: string[] = [];
    if (typeof gplaySource.track === "string" && gplaySource.track.trim() !== "") {
      parts.push(`track=${gplaySource.track.trim()}`);
    }
    if (typeof gplaySource.status === "string" && gplaySource.status.trim() !== "") {
      parts.push(`status=${gplaySource.status.trim()}`);
    }
    if (typeof gplaySource.releaseName === "string" && gplaySource.releaseName.trim() !== "") {
      parts.push(`releaseName="${gplaySource.releaseName.trim()}"`);
    }
    const versionCode =
      typeof gplaySource.bundleVersionCode === "number"
        ? gplaySource.bundleVersionCode
        : typeof gplaySource.versionCode === "number"
          ? gplaySource.versionCode
          : undefined;
    if (versionCode !== undefined && versionCode > 0) {
      parts.push(`versionCode=${versionCode}`);
    }
    if (typeof gplaySource.bundleSha256 === "string" && gplaySource.bundleSha256.trim() !== "") {
      parts.push(`sha256=${gplaySource.bundleSha256.trim().slice(0, 12)}`);
    }
    if (gplaySource.draftFallback === true) {
      parts.push("draftFallback=true");
    }
    if (parts.length > 0) {
      lines.push(`Google Play: ${parts.join(" ")}`);
    }
    const notesDigest = formatStoreReleaseNoteDigest(gplaySource.releaseNotes);
    addFallbackLocales(notesDigest.fallbackLocales);
    if (notesDigest.line) {
      lines.push(`Google Play releaseNotes: ${notesDigest.line}`);
    } else if (Array.isArray(gplaySource.releaseNotesLocales) && gplaySource.releaseNotesLocales.length > 0) {
      const locales = gplaySource.releaseNotesLocales.filter((x): x is string => typeof x === "string" && x.trim() !== "");
      if (locales.length > 0) lines.push(`Google Play releaseNotesLocales: ${locales.join(", ")}`);
    }
  }

  const p7Asc = p7Out && isPlainRecord(p7Out.asc) && p7Out.asc.skipped !== true ? p7Out.asc : null;
  const p6Ios =
    p6Out && isPlainRecord(p6Out.ios)
      ? p6Out.ios
      : p6Out && p6Out.ipaUploaded === true
        ? p6Out
        : null;
  if (p7Asc || p6Ios) {
    const ascParts: string[] = [];
    if (p7Asc && typeof p7Asc.submitted === "boolean") {
      ascParts.push(`submitted=${String(p7Asc.submitted)}`);
    }
    if (p6Ios && typeof p6Ios.buildNumber === "number" && p6Ios.buildNumber > 0) {
      ascParts.push(`buildNumber=${p6Ios.buildNumber}`);
    }
    if (p6Ios && typeof p6Ios.buildId === "string" && p6Ios.buildId.trim() !== "") {
      ascParts.push(`buildId=${p6Ios.buildId.trim()}`);
    }
    if (p7Asc && typeof p7Asc.versionId === "string" && p7Asc.versionId.trim() !== "") {
      ascParts.push(`versionId=${p7Asc.versionId.trim()}`);
    }
    if (ascParts.length > 0) {
      lines.push(`App Store: ${ascParts.join(" ")}`);
    }
    const iosNotesDigest = formatStoreReleaseNoteDigest(p7Asc?.whatsNew ?? p6Ios?.whatsNew);
    addFallbackLocales(iosNotesDigest.fallbackLocales);
    if (iosNotesDigest.line) {
      lines.push(`App Store whatsNew: ${iosNotesDigest.line}`);
    } else if (typeof p6Ios?.whatsNewSkippedReason === "string" && p6Ios.whatsNewSkippedReason.trim() !== "") {
      lines.push(`App Store whatsNew skipped: ${p6Ios.whatsNewSkippedReason.trim()}`);
    } else if (Array.isArray(p6Ios?.whatsNewLocales) && p6Ios.whatsNewLocales.length > 0) {
      const locales = p6Ios.whatsNewLocales.filter((x): x is string => typeof x === "string" && x.trim() !== "");
      if (locales.length > 0) lines.push(`App Store whatsNewLocales: ${locales.join(", ")}`);
    }
  }

  if (fallbackLocales.length > 0) {
    lines.push(
      `Release notes warning: generic fallback text was used for ${fallbackLocales.join(", ")} — set releaseNotes in .store-release/manifest.json for custom What's New.`,
    );
  }
  return lines;
}

async function maybeSyncCompletedStoreReleaseBranch(params: {
  input: StoreReleaseInput;
  ctx: ValidatedStoreReleaseContext;
  postCommitRes: CommitStoreAssetsResult;
  vaultRunner: VaultRunner;
}): Promise<string | undefined> {
  const { input, ctx, postCommitRes, vaultRunner } = params;
  const releaseSettings = readReleaseSettings(input.stateDir, input.projectSlug);
  const shouldSync =
    releaseSettings.mode === "auto" ||
    (ctx.effectiveExecutionTarget === "github-actions" && postCommitRes.ok && postCommitRes.committed);
  if (!shouldSync) return undefined;

  const integrity = await checkRepoReleaseIntegrity({
    factory: input.factory,
    projectRoot: input.projectRoot,
    runner: vaultRunner,
  });
  if (!integrity.ok) {
    return `Remote branch sync skipped (${integrity.code}): ${integrity.message}`;
  }
  const pinnedBranch = releaseSettings.branch?.trim();
  if (pinnedBranch && integrity.branch !== pinnedBranch) {
    return `Remote branch sync skipped: checked-out branch ${integrity.branch} does not match configured release branch ${pinnedBranch}`;
  }
  const syncRes = await syncBranchForRemoteStoreRelease({
    request:input,
    projectRoot: input.projectRoot,
    branch: integrity.branch,
    commit: integrity.commit,
    runner: vaultRunner,
  });
  if (!syncRes.ok) {
    return `Remote branch sync skipped (${syncRes.code}): ${syncRes.message}`;
  }
  if (syncRes.synced) {
    return `Remote branch sync: pushed ${syncRes.synced.commit.slice(0, 7)} -> origin/${syncRes.synced.branch}`;
  }
  return undefined;
}

async function settleStoreReleaseRun(params: {
  input: StoreReleaseInput;
  ctx: ValidatedStoreReleaseContext;
  action: Exclude<StoreReleaseAction, "probe">;
  trackingRunId: string;
  runner: StoreReleaseRunner;
  vaultRunner: VaultRunner;
  cliArgs: string[];
  runnerEnv: Record<string, string>;
  runStartedAt: number;
}): Promise<StoreReleaseSettledPause | undefined> {
  const { input, ctx, action, trackingRunId, runner, vaultRunner, cliArgs, runnerEnv, runStartedAt } = params;
  const isLocalRun = ctx.effectiveExecutionTarget === "local";
  let restoredLeakedBuildFiles: string[] = [];
  const prepare = () => {
    const settings = readStoreReleaseSettings(input.stateDir, input.projectSlug);
    const request = readStoreReleaseRequest(input.stateDir, input.projectSlug);
    if (settings.mode !== ctx.mode || JSON.stringify(request) !== JSON.stringify(ctx.pendingRequest)) {
      throw Error("Store authorization changed while waiting for host execution");
    }
    // Take the backup boundary after waiting. An edit made during the wait
    // belongs to the user and must never be rolled back as build residue.
    const preExistingDirtyPaths = isLocalRun ? listTrackedDirtyPathsOnRoot(input.projectRoot) : null;
    const headBefore = isLocalRun ? headCommitSync(input.projectRoot) : undefined;
    return (output: StoreReleaseRunnerOutput) => {
      if (!preExistingDirtyPaths) return;
      const stdoutObj = parseJsonObject(output.stdout) as ParsedRunnerSummary | null;
      const isDay0Hole =
        stdoutObj?.status === "paused-hole" &&
        (stdoutObj.pausedAtHole?.kind === "day0-store-init" ||
          stdoutObj.phases?.some(
            (p) =>
              p.state === "paused-hole" &&
              (p.hole === "day0-store-init" || (isPlainRecord(p.hole) && p.hole.kind === "day0-store-init")),
          ));
      restoredLeakedBuildFiles = restoreEphemeralStoreBuildMutationsOnRoot(input.projectRoot, {
        preExistingDirtyPaths,
        ...(headBefore !== undefined ? { headBefore } : {}),
        pbxprojOnly: !output.timedOut && Boolean(isDay0Hole),
      }).restoredPaths;
    };
  };
  let out: StoreReleaseRunnerOutput;
  try {
    const blocked=storeRequirementBlock(input);
    if(blocked) throw Error(blocked);
    out = await admittedStoreRun(input, runner, {
      binPath: ctx.runnerBin.binPath,
      args: cliArgs,
      cwd: input.projectRoot,
      env: runnerEnv,
      executionTarget: ctx.effectiveExecutionTarget,
      paseoHome: input.paseoHome,
      projectSlug: input.projectSlug,
      runId: trackingRunId,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.graceMs !== undefined ? { graceMs: input.graceMs } : {}),
    }, prepare);
  } catch (error) {
    await recordAndNotifyStoreReleaseFailure({
      input,
      action,
      runId: trackingRunId,
      failureClass: "tool-bug",
      code: "runner-spawn-failed",
      detail: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }

  const stdoutObj = parseJsonObject(out.stdout) as ParsedRunnerSummary | null;
  const stderrObj = parseJsonObject(out.stderr);
  const settledRunId =
    typeof stdoutObj?.id === "string" && stdoutObj.id.trim() !== "" ? stdoutObj.id.trim() : trackingRunId;

  if (out.timedOut === true) {
    const restoredOnTimeout = restoredLeakedBuildFiles;
    const effectiveTimeoutMs = input.timeoutMs ?? DEFAULT_RUNNER_TIMEOUT_MS;
    const preferredRunIds = [
      ...(typeof stdoutObj?.id === "string" && stdoutObj.id.trim() !== "" ? [stdoutObj.id.trim()] : []),
      ...(ctx.effectiveRunId !== undefined ? [ctx.effectiveRunId] : []),
    ];
    const timedOutRun = findTimedOutRunContext({
      paseoHome: input.paseoHome,
      projectSlug: input.projectSlug,
      projectRoot: input.projectRoot,
      runStartedAt,
      preferredRunIds,
    });
    const detailContext: string[] = [];
    if (timedOutRun !== null) {
      detailContext.push(`run ${timedOutRun.id}`);
      if (timedOutRun.runningPhase !== undefined) {
        detailContext.push(`phase ${timedOutRun.runningPhase}`);
      }
    }
    const detailSuffix = detailContext.length > 0 ? ` (${detailContext.join(", ")})` : "";
    const restoredNote =
      restoredOnTimeout.length > 0
        ? ` · restored ephemeral build file(s): ${restoredOnTimeout.join(", ")}`
        : "";
    await recordAndNotifyStoreReleaseFailure({
      input,
      action,
      runId: settledRunId,
      failureClass: "tool-bug",
      code: "runner-timed-out",
      detail: `release-lab ${action} timed out after ${effectiveTimeoutMs}ms${detailSuffix}${restoredNote}`,
      diagnosticTail: trimDiagnosticTail(out.stderr || out.stdout),
    });
    return undefined;
  }

  const settledPlatforms = Array.isArray(stdoutObj?.platforms)
    ? stdoutObj.platforms.filter((p): p is string => typeof p === "string" && p.trim() !== "")
    : ctx.effectivePlatforms;

  // Day-0 Android keystore write-back on both `paused-hole` (day0-store-init) and `completed`
  const keystoreWriteBackNote = await maybeWriteBackAndroidKeystore(input, stdoutObj, vaultRunner);
  const restoredBuildFilesNote =
    restoredLeakedBuildFiles.length > 0
      ? `Restored ephemeral build file(s): ${restoredLeakedBuildFiles.join(", ")}`
      : undefined;
  const postCommitRes = autoCommitStoreReleaseOutputsOnRoot(input.projectRoot, {
    paseoHome: input.paseoHome,
  });
  const autoCommitNote =
    postCommitRes.ok && postCommitRes.committed
      ? `Store release auto-commit: committed ${postCommitRes.commitSha.slice(0, 7)} (${postCommitRes.committedPaths.length} file(s))`
      : !postCommitRes.ok
        ? `Store release auto-commit skipped (${postCommitRes.reason}): ${postCommitRes.message}`
        : undefined;
  const postCommitNote = [restoredBuildFilesNote, autoCommitNote].filter(Boolean).join(" · ") || undefined;

  if (stdoutObj?.status === "paused-hole") {
    const pausedHole = stdoutObj.pausedAtHole;
    const pausedPhase = stdoutObj.phases?.find((p) => p.state === "paused-hole");
    const phaseHoleObj = isPlainRecord(pausedPhase?.hole) ? pausedPhase.hole : null;
    const phaseHoleKind =
      typeof pausedPhase?.hole === "string" && pausedPhase.hole.trim() !== ""
        ? pausedPhase.hole.trim()
        : phaseHoleObj !== null && typeof phaseHoleObj.kind === "string" && phaseHoleObj.kind.trim() !== ""
          ? phaseHoleObj.kind.trim()
          : undefined;
    const holePhase =
      (typeof pausedHole?.phase === "string" && pausedHole.phase.trim() !== "" ? pausedHole.phase.trim() : undefined) ??
      pausedPhase?.id ??
      "unknown-phase";
    const holeKind =
      (typeof pausedHole?.kind === "string" && pausedHole.kind.trim() !== "" ? pausedHole.kind.trim() : undefined) ??
      phaseHoleKind ??
      "unknown-hole";
    const explicitPayload =
      pausedHole?.payload ?? (isPlainRecord(phaseHoleObj?.payload) ? phaseHoleObj.payload : undefined);
    const extractedGuide = extractConsoleGuidePayload(explicitPayload);
    const extractedPreflight = extractReviewPreflightPayload(explicitPayload);
    const extractedAssetStudio =
      holeKind === "store-assets-approval"
        ? extractAssetStudioHolePayload(explicitPayload ?? phaseHoleObj ?? pausedHole, stdoutObj.executionTarget)
        : null;
    const topLevelWarnings = extractTopLevelAntiRejectionWarnings(explicitPayload);
    const remainingWarnings = deduplicateAntiRejectionWarnings(
      [...(extractedPreflight?.antiRejectionWarnings ?? []), ...topLevelWarnings],
      extractedGuide?.guide.antiRejectionWarnings ?? [],
    );
    const hasStructuredDigest =
      extractedGuide !== null ||
      extractedPreflight !== null ||
      extractedAssetStudio !== null ||
      remainingWarnings.length > 0;
    const omittedKeys =
      extractedAssetStudio !== null
        ? new Set([...OMITTED_GUIDE_PAYLOAD_KEYS, ...OMITTED_ASSET_STUDIO_PAYLOAD_KEYS])
        : OMITTED_GUIDE_PAYLOAD_KEYS;
    const siblingPayload = isPlainRecord(explicitPayload)
      ? extractSiblingPayload(explicitPayload, omittedKeys)
      : undefined;
    const legacySanitizedPayload =
      !hasStructuredDigest && explicitPayload !== undefined
        ? isPlainRecord(explicitPayload)
          ? extractSiblingPayload(explicitPayload, omittedKeys)
          : explicitPayload
        : undefined;

    await input.factory.history.runOperation(() => {
      input.factory.ledger.append({
        event: "store_release_paused",
        runId: settledRunId,
        holeKind,
        phase: holePhase,
        ...(extractedGuide !== null ? { hasConsoleGuide: true } : {}),
        ...(extractedGuide?.guidePath !== undefined ? { guidePath: extractedGuide.guidePath } : {}),
      });
    });

    const nextGuidance =
      extractedAssetStudio !== null
        ? extractedAssetStudio.executionTarget === "github-actions"
          ? `Next: Relay this Store Asset Studio summary${extractedAssetStudio.studioUrl ? ` (${extractedAssetStudio.studioUrl})` : ""} to Supervisor so the Owner can approve assets in Store Asset Studio on Paseo Desktop (approving in Studio auto-commits, pushes, and wakes Supervisor to resume runId=${settledRunId}).`
          : `Next: Relay this Store Asset Studio summary${extractedAssetStudio.studioUrl ? ` (${extractedAssetStudio.studioUrl})` : ""} to Supervisor so the Owner can approve assets in Store Asset Studio on Paseo Desktop (approving in Studio auto-commits and wakes Supervisor to resume runId=${settledRunId}).`
        : extractedGuide !== null && (extractedPreflight !== null || remainingWarnings.length > 0)
        ? `Next: Relay the full Console handoff guide facts, Review preflight summary, and anti-rejection warnings to Supervisor so Supervisor guides the Owner in the Owner's language (3 concise blocks: automated/API-synced, minimal Owner-only Console steps with exact backticked values/URLs/.aab path, 1-line resume reply; no raw JSON or raw English CONSOLE_GUIDE.md dump) and confirm to resume (runId=${settledRunId}).`
        : extractedGuide !== null
          ? `Next: Relay the full Console handoff guide facts (including exact URLs, values, service account status, automatedByApi, and .aab path) to Supervisor so Supervisor guides the Owner in the Owner's language (3 concise blocks: automated/API-synced, minimal Owner-only Console steps with exact backticked values, 1-line resume reply; no raw JSON or raw English CONSOLE_GUIDE.md dump) and confirm to resume (runId=${settledRunId}).`
          : extractedPreflight !== null || remainingWarnings.length > 0
            ? `Next: Relay this Review preflight summary and any anti-rejection warnings verbatim to Supervisor so the Owner can review/approve it (in Supervisor chat or Release Lab UI) and dispatch resume (runId=${settledRunId}).`
            : `Next: Report this Hole summary to Supervisor so the Owner can approve/resolve it (in Supervisor chat or Release Lab UI) and dispatch resume.`;

    const holeSummaryLines = [
      `[Store release paused at Hole] action=${action} runId=${settledRunId} phase=${holePhase} holeKind=${holeKind}`,
      ...(extractedAssetStudio !== null ? [formatAssetStudioHoleDigest(extractedAssetStudio)] : []),
      ...(extractedGuide !== null ? [formatConsoleHandoffGuideDigest(extractedGuide)] : []),
      ...(extractedPreflight !== null
        ? [formatReviewPreflightDigest(extractedPreflight, remainingWarnings)]
        : remainingWarnings.length > 0
          ? [boundPreflightDigest(formatAntiRejectionWarningsLines(remainingWarnings).join("\n"))]
          : []),
      ...(hasStructuredDigest && siblingPayload !== undefined
        ? [`Payload context: ${JSON.stringify(siblingPayload)}`]
        : !hasStructuredDigest && legacySanitizedPayload !== undefined
          ? [`Payload: ${JSON.stringify(legacySanitizedPayload)}`]
          : []),
      ...(extractedGuide === null && pausedHole?.resolutionSpec !== undefined
        ? [`Resolution spec: ${JSON.stringify(pausedHole.resolutionSpec)}`]
        : []),
      ...(keystoreWriteBackNote ? [`Vault write-back: ${keystoreWriteBackNote}`] : []),
      ...(postCommitNote ? [postCommitNote] : []),
      nextGuidance,
    ];
    await input.notifyLead?.({
      slug: input.projectSlug,
      text: holeSummaryLines.join("\n"),
    });
    return {
      status: "paused-hole",
      runId: settledRunId,
      holeKind,
      phase: holePhase,
      hasConsoleGuide: extractedGuide !== null,
      ...(extractedGuide?.guidePath !== undefined ? { guidePath: extractedGuide.guidePath } : {}),
    };
  }

  if (out.exitCode === 0 && (stdoutObj?.status === "completed" || stdoutObj === null)) {
    const summary = `Store release ${action} completed (${settledPlatforms.join(", ") || "default"})`;
    await input.factory.history.runOperation(() => {
      if (shouldClearOnRequestCompletion(ctx, action, stdoutObj)) {
        clearStoreReleaseRequest(input.stateDir, input.projectSlug);
      }
      input.factory.ledger.append({
        event: "store_release_completed",
        projectSlug:input.projectSlug,
        trackingRunId,
        runId: settledRunId,
        action,
        platforms: settledPlatforms,
        summary,
      });
    });
    const postSyncNote = await maybeSyncCompletedStoreReleaseBranch({
      input,
      ctx,
      postCommitRes,
      vaultRunner,
    });
    const completionDigest = formatStoreReleaseCompletionDigest(stdoutObj);
    await input.notifyLead?.({
      slug: input.projectSlug,
      text: [
        `[Store release completed] action=${action} runId=${settledRunId} platforms=${settledPlatforms.join(",") || "default"}`,
        ...completionDigest,
        ...(keystoreWriteBackNote ? [`Vault write-back: ${keystoreWriteBackNote}`] : []),
        ...(postCommitNote ? [postCommitNote] : []),
        ...(postSyncNote ? [postSyncNote] : []),
        `Next: Update per-app Store notebook card if appropriate and report completion to Supervisor.`,
      ].join("\n"),
    });
    return undefined;
  }

  // Failed outcome (either stdout run status="failed" or non-zero exit with stderr JSON / text)
  const failure =
    parseRunnerFailure(stdoutObj?.failure) ??
    parseRunnerFailure(stdoutObj?.phases?.find((p) => p.failure)?.failure) ??
    parseRunnerFailure(stderrObj?.failure);

  const failureClass: StoreReleaseFailureClass = failure?.failureClass ?? "tool-bug";
  const code = failure?.code ?? (out.exitCode !== 0 ? "runner-exited-nonzero" : "store-release-failed");
  const detail =
    failure?.message ??
    (typeof stdoutObj?.error === "string" && stdoutObj.error.trim() !== "" ? stdoutObj.error.trim() : undefined) ??
    (typeof stderrObj?.error === "string" && stderrObj.error.trim() !== "" ? stderrObj.error.trim() : undefined) ??
    (trimDiagnosticTail(out.stderr) || `release-lab ${action} exited with code ${out.exitCode}`);
  const hint = failure?.hint;
  const upstreamIssuePath = failure?.upstreamIssuePath;
  const diagnosticTail = failure?.logTail ?? trimDiagnosticTail(out.stderr || out.stdout);

  const failureVaultAndCommitNote = [keystoreWriteBackNote, postCommitNote].filter(Boolean).join(" · ") || undefined;
  await recordAndNotifyStoreReleaseFailure({
    input,
    action,
    runId: settledRunId,
    failureClass,
    code,
    detail,
    ...(hint !== undefined ? { hint } : {}),
    ...(upstreamIssuePath !== undefined ? { upstreamIssuePath } : {}),
    diagnosticTail,
    ...(failureVaultAndCommitNote !== undefined ? { keystoreWriteBackNote: failureVaultAndCommitNote } : {}),
  });
  return undefined;
}

const activePlayEdits = new Set<string>();
type PlayOperationInput = Omit<StoreReleaseInput, "action"> & { action: PlayAction };

/** Play plans run in the plugin with Vault credentials. Only Supervisor's recorded
 * request can authorize a write. A Lead-supplied resolution never grants access. */
export async function playOperationProject(input: PlayOperationInput) {
  if (["inspect-store", "reconcile-store", "watch-review"].includes(input.action)) return runPlayAction(input);
  const slug = input.projectSlug;
  if (activePlayEdits.has(slug) || hasActiveStoreReleaseForProject(slug)) {
    return { ok: false as const, code: "play-edit-busy", message: "Wait for the active store operation before opening another Play edit." };
  }
  activePlayEdits.add(slug);
  try {
    return await runPlayAction(input);
  } finally {
    activePlayEdits.delete(slug);
  }
}

async function runPlayAction(input: PlayOperationInput) {
  const { action, stateDir, projectSlug, projectRoot, paseoHome } = input;
  const fail = (code: string, message: string) => ({ ok: false as const, code, message });
  if (input.platforms && (input.platforms.length !== 1 || input.platforms[0] !== "android")) {
    return fail("play-platform-invalid", "Specify Android only.");
  }
  const runId = input.runId?.trim();
  if (runId && (!/^[\w-][\w.-]*$/.test(runId) || runId.includes(".."))) {
    return fail("play-run-invalid", "Invalid staged run ID.");
  }
  if (!runId && !["inspect-store", "audit-listing", "sync-listing"].includes(action)) {
    return fail("play-run-required", "Specify the Android upload run ID.");
  }
  const blocked=storeRequirementBlock(input);
  if(blocked) return fail("requirements-not-ready",blocked);
  const checked = await validateStoreReleasePreconditions(
    { ...input, action: "probe", platforms: ["android"] }, input.vaultRunner ?? builtinVaultRunner,
  );
  if (!checked.ok) {
    const result = checked.result;
    return result.ok ? fail("play-preflight", "Play preflight failed.") : result;
  }
  const args = [action, "--project", projectRoot, "--platforms", "android", ...(runId ? ["--run", runId] : [])];
  if (["sync-listing", "create-draft", "submit-review"].includes(action)) {
    const target = action === "submit-review" ? "production" : "staging";
    const plan = await input.factory.history.runOperation(() => {
      if(storeRequirementBlock(input)) return undefined;
      const req = readStoreReleaseRequest(stateDir, projectSlug);
      if (!req || req.target !== target || req.platforms?.length !== 1 || req.platforms[0] !== "android" ||
          req.resumeRunId !== runId || !isPlainRecord(req.resolution) || req.resolution.playAction !== action ||
          req.resolution.approved !== true || typeof req.resolution.plan !== "string" ||
          !/^[a-f0-9]{64}$/.test(req.resolution.plan)) return undefined;
      return clearStoreReleaseRequest(stateDir, projectSlug) ? req.resolution.plan : undefined;
    });
    if (!plan) return fail("play-approval-required",
      `Request a fresh ${target} intent for Android, matching resumeRunId and resolution {playAction:"${action}", plan, approved:true}.`);
    args.push("--approved-plan", plan);
  }
  const runner = input.runner ?? builtinStoreReleaseRunner;
  try {
    const changed=storeRequirementBlock(input);
    if(changed) return fail("requirements-not-ready",changed);
    const out = await admittedStoreRun(input, runner, {
      binPath: checked.ctx.runnerBin.binPath, cwd: projectRoot, args,
      env: { PASEO_HOME: paseoHome, PATH: buildVaultPath(process.env.PATH ?? "") },
      timeoutMs: input.timeoutMs ?? DEFAULT_RUNNER_TIMEOUT_MS,
    });
    const report = parseJsonObject(out.stdout);
    if (out.timedOut || out.exitCode !== 0 || !report || report.action !== action || report.runId !== runId) {
      const failure = parseJsonObject(out.stderr)?.failure;
      return fail("play-operation-failed", out.timedOut ? "Timed out. Inspect Play before retrying." :
        isPlainRecord(failure) && typeof failure.message === "string" ? failure.message :
        "Invalid response. Check Release Lab version and inspect Play before retrying.");
    }
    return { ok: true as const, action, report };
  } catch (err) {
    return fail("play-operation-failed", err instanceof Error ? err.message : String(err));
  }
}

export async function storeReleaseProject(input: StoreReleaseInput): Promise<StoreReleaseResult> {
  const runner = input.runner ?? builtinStoreReleaseRunner;
  const vaultRunner = input.vaultRunner ?? builtinVaultRunner;

  const blocked=storeRequirementBlock(input);
  if(blocked) return failStoreRelease("requirements-not-ready",blocked);
  const validated = await validateStoreReleasePreconditions(input, vaultRunner);
  if (!validated.ok) return validated.result;
  const ctx = validated.ctx;

  const runnerEnv: Record<string, string> = {
    PASEO_HOME: input.paseoHome,
    PATH: buildVaultPath(process.env.PATH ?? ""),
  };
  const cliArgs = buildCliArgs({
    action: input.action,
    projectRoot: input.projectRoot,
    projectSlug: input.projectSlug,
    platforms: input.action === "probe" ? input.platforms :
      input.action === "stage" && ctx.effectivePlatforms.length === 1 && ctx.effectivePlatforms[0] === "ios"
        ? ["ios"] : (input.platforms ?? ctx.pendingRequest?.platforms),
    executor: ctx.explicitExecutor,
    runId: ctx.effectiveRunId,
    resolution: ctx.effectiveResolution,
  });

  if ((input.action === "assets" || input.action === "stage") && ctx.pendingRequest?.screenshots) {
    cliArgs.push("--screenshot-plan", JSON.stringify(ctx.pendingRequest.screenshots));
  }
  if (input.action === "probe") {
    return runStoreReleaseProbe(input, ctx, runner, cliArgs, runnerEnv);
  }

  const activityKey = projectActivityKey(input.paseoHome, input.projectSlug);
  const existingActive = activeStoreReleasesByProject.get(activityKey);
  if (existingActive !== undefined) {
    return failStoreRelease(
      "store-release-busy",
      `Store release ${existingActive.action} (${existingActive.runId}) is already ${existingActive.status} for ${input.projectSlug}; wait for it to finish or pause at a Hole.`,
    );
  }
  if (activePlayEdits.has(input.projectSlug) && ctx.effectivePlatforms.includes("android")) {
    return failStoreRelease("play-edit-busy", "Wait for the active Play edit before starting an Android release.");
  }
  const action = input.action;
  const changed=storeRequirementBlock(input);
  if(changed) return failStoreRelease("requirements-not-ready",changed);
  const trackingRunId = ctx.effectiveRunId ?? `store-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;

  input.factory.ledger.append({
    event: "store_release_started",
    projectSlug:input.projectSlug, requirementRevisions:receiptRevisions(input.stateDir,input.projectSlug,action),
    runId: trackingRunId,
    action,
    platforms: ctx.effectivePlatforms,
    mode: ctx.mode,
    ...(ctx.syncedRemote !== undefined
      ? { syncedBranch: ctx.syncedRemote.branch, syncedCommit: ctx.syncedRemote.commit }
      : {}),
  });

  const isLocalQueue = ctx.effectiveExecutionTarget === "local";
  activeStoreReleasesByProject.set(activityKey, {
    runId: trackingRunId,
    action,
    status: isLocalQueue ? "queued" : "running",
  });
  activeStoreReleaseCount += 1;
  activeStoreReleaseCountBySlug.set(
    input.projectSlug,
    (activeStoreReleaseCountBySlug.get(input.projectSlug) ?? 0) + 1,
  );
  notifyStoreReleaseActivity();

  const executeSettle = async (): Promise<StoreReleaseSettledPause | undefined> => {
    const active = activeStoreReleasesByProject.get(activityKey);
    if (active) active.status = "running";
    const runStartedAt = Date.now();
    return settleStoreReleaseRun({
      input,
      ctx,
      action,
      trackingRunId,
      runner,
      vaultRunner,
      cliArgs,
      runnerEnv,
      runStartedAt,
    });
  };

  let settled: Promise<StoreReleaseSettledPause | undefined>;
  if (isLocalQueue) {
    const homeKey = normalizeFsPath(input.paseoHome);
    const prev = localExecutionChainsByHome.get(homeKey) ?? Promise.resolve();
    let releaseLocal!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      releaseLocal = resolveGate;
    });
    const chained = prev.catch(() => {}).then(() => gate);
    localExecutionChainsByHome.set(homeKey, chained);
    settled = prev
      .catch(() => {})
      .then(() => executeSettle())
      .finally(() => {
        releaseLocal();
        if (localExecutionChainsByHome.get(homeKey) === chained) {
          localExecutionChainsByHome.delete(homeKey);
        }
      });
  } else {
    settled = executeSettle();
  }

  settled = settled
    .catch((err) => {
      void input.notifyLead?.({
        slug: input.projectSlug,
        text: `[Store release internal error] action=${action} runId=${trackingRunId}: ${err instanceof Error ? err.message : String(err)}`,
      });
      return undefined;
    })
    .finally(() => {
      activeStoreReleasesByProject.delete(activityKey);
      activeStoreReleaseCount = Math.max(0, activeStoreReleaseCount - 1);
      const remaining = (activeStoreReleaseCountBySlug.get(input.projectSlug) ?? 0) - 1;
      if (remaining > 0) activeStoreReleaseCountBySlug.set(input.projectSlug, remaining);
      else activeStoreReleaseCountBySlug.delete(input.projectSlug);
      notifyStoreReleaseActivity();
    });

  return {
    ok: true,
    started: true,
    action,
    runId: trackingRunId,
    mode: ctx.mode,
    platforms: ctx.effectivePlatforms,
    runner: { binPath: ctx.runnerBin.binPath },
    ...(ctx.syncedRemote !== undefined
      ? { syncedBranch: ctx.syncedRemote.branch, syncedCommit: ctx.syncedRemote.commit }
      : {}),
    settled,
  };
}

function resolveAppKeyForStoreNote(input: RecordStoreNoteInput): string | null {
  if (typeof input.appKey === "string" && input.appKey.trim() !== "") {
    return input.appKey.trim();
  }
  const manifest = readPreferredVaultManifest(input.paseoHome);

  if (input.projectRoot !== undefined && input.projectRoot.trim() !== "") {
    const storeManifestPath = join(input.projectRoot, ".store-release", "manifest.json");
    const storeManifest = assertContainedProjectFile(input.projectRoot, storeManifestPath, ".store-release/manifest.json")
      ? readJsonObject(storeManifestPath)
      : null;
    if (typeof storeManifest?.appKey === "string" && storeManifest.appKey.trim() !== "") {
      return storeManifest.appKey.trim();
    }
    const bundleId = typeof storeManifest?.bundleId === "string" ? storeManifest.bundleId.trim() : null;
    const packageName = typeof storeManifest?.packageName === "string" ? storeManifest.packageName.trim() : null;
    for (const [key, entry] of Object.entries(manifest)) {
      if (bundleId && entry.bundleId === bundleId) return key;
      if (packageName && entry.packageName === packageName) return key;
    }
  }
  if (typeof input.projectSlug === "string" && input.projectSlug.trim() !== "") {
    return input.projectSlug.trim();
  }
  if (typeof input.projectRoot === "string" && input.projectRoot.trim() !== "") {
    return basename(input.projectRoot.trim());
  }
  return null;
}

/**
 * Server-side Store notebook write act (ADR 0066 §5):
 * writes exclusively to `<paseoHome>/vault-runtime/store-memory/` (`0o400`),
 * enforces the `<= 120`-line cap on `lessons.md`, and stages/pushes to Private
 * vault when configured — never touching `<project-root>`.
 */
export async function recordStoreNote(input: RecordStoreNoteInput): Promise<RecordStoreNoteResult> {
  try {
    let writtenPath: string;
    let resolvedAppKey: string | undefined;
    if (input.target === "lessons") {
      writtenPath = writeStoreLessons(input.paseoHome, input.content);
    } else if (input.target === "app") {
      const key = resolveAppKeyForStoreNote(input);
      if (key === null || key === "") {
        return {
          ok: false,
          code: "store-notebook-app-key-required",
          message: "target=app requires `appKey` or a resolvable Project workspace/slug.",
        };
      }
      resolvedAppKey = key;
      writtenPath = writeStoreAppNotebook(input.paseoHome, key, input.content);
    } else {
      return {
        ok: false,
        code: "invalid-store-notebook-target",
        message: `Store notebook target must be "lessons" or "app".`,
      };
    }

    const config = loadVaultConfig(input.paseoHome);
    const vaultConfigured = config !== null && config.repo.trim() !== "";
    if (!vaultConfigured || input.sync === false) {
      return {
        ok: true,
        target: input.target,
        path: writtenPath,
        ...(resolvedAppKey !== undefined ? { appKey: resolvedAppKey } : {}),
        synced: false,
        pushed: false,
      };
    }

    try {
      const pushResult = await pushVault(input.paseoHome, { runner: input.vaultRunner ?? builtinVaultRunner });
      return {
        ok: true,
        target: input.target,
        path: writtenPath,
        ...(resolvedAppKey !== undefined ? { appKey: resolvedAppKey } : {}),
        synced: true,
        pushed: pushResult.pushed,
      };
    } catch (err) {
      return {
        ok: true,
        target: input.target,
        path: writtenPath,
        ...(resolvedAppKey !== undefined ? { appKey: resolvedAppKey } : {}),
        synced: false,
        pushed: false,
        syncError: err instanceof Error ? err.message : String(err),
      };
    }
  } catch (err) {
    if (err instanceof FactoryError) {
      return { ok: false, code: err.code, message: err.message };
    }
    return {
      ok: false,
      code: "store-notebook-write-failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export type StudioCopyWarningReason =
  | "missing-locale-copy"
  | "boilerplate-headline"
  | "boilerplate-subheadline"
  | "unlocalized-ascii-filename"
  | "identical-to-english";

export interface StudioCopyWarning {
  locale: string;
  scope: "featureGraphic" | "slide";
  slideId?: string;
  field: "tagline" | "subtitle" | "headline" | "subheadline";
  reason: StudioCopyWarningReason;
  value: string;
  message: string;
}

export interface StudioEventContext {
  tab?: "brand" | "screenshots";
  locale?: string;
  slideId?: string;
  archetype?: string;
  config?: Record<string, unknown>;
}

export interface StudioEventIconWiringRecord {
  required: boolean;
  bundleHash: string;
  platforms: Array<"ios" | "android">;
  exportDir?: string;
  manifestPath?: string;
}

export interface StudioEventRecord {
  schemaVersion: 1;
  id: string;
  kind: "approved" | "changes-requested";
  projectRoot: string;
  projectSlug: string;
  runId?: string;
  executionTarget: "local" | "github-actions";
  writtenFiles: string[];
  unwiredTargets: Array<"ios" | "android">;
  iconWiring?: StudioEventIconWiringRecord;
  copyWarnings: StudioCopyWarning[];
  syncAppLauncherIcon?: boolean;
  resumedLocally?: boolean;
  note?: string;
  context?: StudioEventContext;
  createdAt: string;
}

export interface StudioEventsSweepDeps {
  paseoHome: string;
  stateDir: string;
  ensureSupervisorWakeup?: (input: { projectSlug: string; projectRoot: string }) => Promise<unknown> | unknown;
  notifySupervisor: (input: { projectSlug: string; requestId: string; text: string }) => Promise<void>;
  onLog?: (message: string) => void;
}

export interface StudioEventsSweepResult {
  processed: number;
  skipped: number;
  errors: number;
}

const STUDIO_EVENTS_DIR_NAME = "studio-events";
const STUDIO_EVENTS_PROCESSED_DIR_NAME = "processed";
const STUDIO_COPY_WARNING_REASONS = new Set<StudioCopyWarningReason>([
  "missing-locale-copy",
  "boilerplate-headline",
  "boilerplate-subheadline",
  "unlocalized-ascii-filename",
  "identical-to-english",
]);
const STUDIO_COPY_WARNING_FIELDS = new Set<StudioCopyWarning["field"]>([
  "tagline",
  "subtitle",
  "headline",
  "subheadline",
]);

function normalizeSafeStudioRelPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let normalized = raw.trim().replace(/\\/g, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  if (normalized === "" || normalized.startsWith("/") || normalized.includes("\0") || /^[A-Za-z]:\//.test(normalized)) {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  if (normalized === ".scratch" || normalized.startsWith(".scratch/")) return null;
  return normalized;
}

function parseStudioCopyWarnings(raw: unknown): StudioCopyWarning[] {
  if (!Array.isArray(raw)) return [];
  const warnings: StudioCopyWarning[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const locale = nonEmptyString(item.locale);
    const scope = item.scope === "featureGraphic" || item.scope === "slide" ? item.scope : null;
    const field =
      typeof item.field === "string" && STUDIO_COPY_WARNING_FIELDS.has(item.field as StudioCopyWarning["field"])
        ? (item.field as StudioCopyWarning["field"])
        : null;
    const reason =
      typeof item.reason === "string" && STUDIO_COPY_WARNING_REASONS.has(item.reason as StudioCopyWarningReason)
        ? (item.reason as StudioCopyWarningReason)
        : null;
    const value = typeof item.value === "string" ? item.value : "";
    const message = nonEmptyString(item.message) ?? (reason ?? "copy-warning");
    if (locale === undefined || scope === null || field === null || reason === null) continue;
    const slideId = nonEmptyString(item.slideId);
    warnings.push({
      locale,
      scope,
      ...(slideId !== undefined ? { slideId } : {}),
      field,
      reason,
      value,
      message,
    });
  }
  return warnings;
}

function parseStudioEventContext(raw: unknown): StudioEventContext | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const tab = raw.tab === "brand" || raw.tab === "screenshots" ? raw.tab : undefined;
  const locale = nonEmptyString(raw.locale);
  const slideId = nonEmptyString(raw.slideId);
  const archetype = nonEmptyString(raw.archetype);
  const config = isPlainRecord(raw.config) ? raw.config : undefined;
  if (tab === undefined && locale === undefined && slideId === undefined && archetype === undefined && config === undefined) {
    return undefined;
  }
  return {
    ...(tab !== undefined ? { tab } : {}),
    ...(locale !== undefined ? { locale } : {}),
    ...(slideId !== undefined ? { slideId } : {}),
    ...(archetype !== undefined ? { archetype } : {}),
    ...(config !== undefined ? { config } : {}),
  };
}

function parseStudioEventIconWiring(raw: unknown): StudioEventIconWiringRecord | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw.required !== "boolean") return undefined;
  const bundleHash = nonEmptyString(raw.bundleHash);
  if (bundleHash === undefined || !/^[0-9a-f]{16,64}$/.test(bundleHash)) return undefined;
  if (!Array.isArray(raw.platforms)) return undefined;
  const platformsSet = new Set<"ios" | "android">();
  for (const entry of raw.platforms) {
    if (entry === "ios" || entry === "android") platformsSet.add(entry);
  }
  if (platformsSet.size === 0) return undefined;
  const cleanHostPath = (val: unknown): string | undefined => {
    const s = nonEmptyString(val);
    if (s === undefined || s.includes("\0")) return undefined;
    return s;
  };
  const exportDir = cleanHostPath(raw.exportDir);
  const manifestPath = cleanHostPath(raw.manifestPath);
  return {
    required: raw.required,
    bundleHash,
    platforms: [...platformsSet],
    ...(exportDir !== undefined ? { exportDir } : {}),
    ...(manifestPath !== undefined ? { manifestPath } : {}),
  };
}

/** Parses and validates a `StudioEvent` JSON payload from `<paseoHome>/release-lab/studio-events/`. */
export function parseStudioEventRecord(raw: unknown): StudioEventRecord | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) return null;
  const id = nonEmptyString(raw.id);
  const kind = raw.kind === "approved" || raw.kind === "changes-requested" ? raw.kind : null;
  const projectRoot = nonEmptyString(raw.projectRoot);
  if (id === undefined || kind === null || projectRoot === undefined) return null;

  const projectSlug = nonEmptyString(raw.projectSlug) ?? basename(projectRoot);
  const runId = nonEmptyString(raw.runId);
  const executionTarget = raw.executionTarget === "github-actions" ? "github-actions" : "local";
  const writtenFilesSet = new Set<string>();
  if (Array.isArray(raw.writtenFiles)) {
    for (const entry of raw.writtenFiles) {
      const norm = normalizeSafeStudioRelPath(entry);
      if (norm !== null) writtenFilesSet.add(norm);
    }
  }
  const unwiredSet = new Set<"ios" | "android">();
  if (Array.isArray(raw.unwiredTargets)) {
    for (const entry of raw.unwiredTargets) {
      if (entry === "ios" || entry === "android") unwiredSet.add(entry);
    }
  }
  const copyWarnings = parseStudioCopyWarnings(raw.copyWarnings);
  const iconWiring = parseStudioEventIconWiring(raw.iconWiring);
  const syncAppLauncherIcon = typeof raw.syncAppLauncherIcon === "boolean" ? raw.syncAppLauncherIcon : undefined;
  const resumedLocally = typeof raw.resumedLocally === "boolean" ? raw.resumedLocally : undefined;
  const note = typeof raw.note === "string" && raw.note.trim() !== "" ? raw.note.trim() : undefined;
  const context = parseStudioEventContext(raw.context);
  const createdAt = nonEmptyString(raw.createdAt) ?? new Date(0).toISOString();

  return {
    schemaVersion: 1,
    id,
    kind,
    projectRoot,
    projectSlug,
    ...(runId !== undefined ? { runId } : {}),
    executionTarget,
    writtenFiles: [...writtenFilesSet],
    unwiredTargets: [...unwiredSet],
    ...(iconWiring !== undefined ? { iconWiring } : {}),
    copyWarnings,
    ...(syncAppLauncherIcon !== undefined ? { syncAppLauncherIcon } : {}),
    ...(resumedLocally !== undefined ? { resumedLocally } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(context !== undefined ? { context } : {}),
    createdAt,
  };
}

function findIosAppIconsetPaths(projectRoot: string): string[] {
  const iosDir = join(projectRoot, "ios");
  if (!existsSync(iosDir)) return [];
  const results: string[] = [];
  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (depth > 3) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const nextRel = `${relPrefix}/${entry.name}`;
      if (entry.name === "AppIcon.appiconset") {
        results.push(`${nextRel}/AppIcon-1024.png`, `${nextRel}/Contents.json`);
      } else {
        walk(join(dir, entry.name), nextRel, depth + 1);
      }
    }
  };
  walk(iosDir, "ios", 0);
  return results;
}

function readExpoAppJsonIconPaths(projectRoot: string): string[] {
  const appJsonPath = join(projectRoot, "app.json");
  let contained = false;
  try {
    contained = assertContainedProjectFile(projectRoot, appJsonPath, "app.json");
  } catch {
    return [];
  }
  if (!contained) return [];
  const parsed = readJsonObject(appJsonPath);
  const expo = parsed && isPlainRecord(parsed.expo) ? parsed.expo : null;
  if (expo === null) return [];
  const out: string[] = [];
  const addIfPng = (val: unknown): void => {
    const norm = normalizeSafeStudioRelPath(val);
    if (norm !== null && norm.toLowerCase().endsWith(".png")) out.push(norm);
  };
  addIfPng(expo.icon);
  const ios = isPlainRecord(expo.ios) ? expo.ios : null;
  if (ios !== null) addIfPng(ios.icon);
  const android = isPlainRecord(expo.android) ? expo.android : null;
  const adaptiveIcon = android && isPlainRecord(android.adaptiveIcon) ? android.adaptiveIcon : null;
  if (adaptiveIcon !== null) addIfPng(adaptiveIcon.foregroundImage);
  return out;
}

function collectConfiguredScreenshotOutputPngPaths(projectRoot: string): string[] {
  const dirRel = readConfiguredScreenshotOutputDir(projectRoot);
  if (dirRel === null) return [];
  const dirAbs = join(projectRoot, dirRel);
  const collected = new Set<string>();
  const walk = (absDir: string, relPrefix: string, depth: number): void => {
    if (depth > 8 || !existsSync(absDir)) return;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childAbs = join(absDir, entry.name);
      try {
        if (lstatSync(childAbs).isSymbolicLink()) continue;
      } catch {
        continue;
      }
      const nextRel = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(childAbs, nextRel, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".png")) {
        collected.add(nextRel);
      }
    }
  };
  walk(dirAbs, dirRel, 0);

  // Include deleted or renamed tracked PNGs under dirRel so deletions/renames also commit cleanly.
  const gitStatus = spawnSync("git", ["status", "--porcelain", "--", dirRel], {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 5_000,
  });
  if (gitStatus.status === 0 && typeof gitStatus.stdout === "string") {
    for (const rawLine of gitStatus.stdout.split(/\r?\n/)) {
      if (rawLine.trim() === "") continue;
      const raw = rawLine.slice(3).trim();
      const parts = raw.includes(" -> ") ? raw.split(" -> ").map((p) => p.trim()) : [raw];
      for (const part of parts) {
        const clean = part.replace(/^"(.*)"$/, "$1").replace(/\\/g, "/");
        if (clean.startsWith(`${dirRel}/`) && clean.toLowerCase().endsWith(".png")) {
          collected.add(clean);
        }
      }
    }
  }
  return [...collected];
}

function collectStudioAllowedPathsForSafetyNet(
  paseoHome: string | undefined,
  projectRoot: string,
  studioConfig: Record<string, unknown>,
): string[] {
  const allowed = new Set<string>();
  const canonicalRoot = normalizeFsPath(projectRoot);
  if (paseoHome !== undefined && paseoHome.trim() !== "") {
    const eventsDir = join(paseoHome, "release-lab", STUDIO_EVENTS_DIR_NAME);
    for (const dir of [eventsDir, join(eventsDir, STUDIO_EVENTS_PROCESSED_DIR_NAME)]) {
      let entries: string[];
      try {
        entries = readdirSync(dir).filter((name) => name.endsWith(".json") && !name.startsWith("."));
      } catch {
        continue;
      }
      for (const file of entries) {
        const raw = readJsonObject(join(dir, file));
        const evt = parseStudioEventRecord(raw);
        if (evt === null) continue;
        if (normalizeFsPath(evt.projectRoot) !== canonicalRoot) continue;
        for (const rel of evt.writtenFiles) allowed.add(rel);
      }
    }
  }
  for (const rel of collectConfiguredScreenshotOutputPngPaths(projectRoot)) {
    allowed.add(rel);
  }

  const brand = isPlainRecord(studioConfig.brand) ? studioConfig.brand : null;
  const preserveExistingIcon = brand?.preserveExistingIcon === true;
  const syncAppLauncherIconDisabled = brand?.syncAppLauncherIcon === false;
  if (!preserveExistingIcon && !syncAppLauncherIconDisabled) {
    for (const rel of readExpoAppJsonIconPaths(projectRoot)) allowed.add(rel);
    for (const rel of [
      "assets/icon.png",
      "assets/adaptive-icon.png",
      "assets/images/icon.png",
      "assets/images/adaptive-icon.png",
    ]) {
      allowed.add(rel);
    }
    for (const rel of findIosAppIconsetPaths(projectRoot)) allowed.add(rel);
    for (const resBase of ["app/src/main/res", "android/app/src/main/res"]) {
      allowed.add(`${resBase}/drawable-nodpi/ic_launcher_studio_foreground.png`);
      allowed.add(`${resBase}/drawable-nodpi/ic_launcher_studio_background.png`);
      allowed.add(`${resBase}/mipmap-anydpi-v26/ic_launcher.xml`);
      allowed.add(`${resBase}/mipmap-anydpi-v26/ic_launcher_round.xml`);
      for (const density of ["mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"]) {
        allowed.add(`${resBase}/mipmap-${density}/ic_launcher.png`);
        allowed.add(`${resBase}/mipmap-${density}/ic_launcher_round.png`);
      }
    }
  }
  return [...allowed];
}

/**
 * Fail-closed auto-commit for Store release outputs (`.store-release/**`,
 * `.gitignore`, Studio icon targets, and `toolchain.screenshotOutputDir/*.png`)
 * on `<project-root>`. Never commits ephemeral build/render outputs or secret
 * files, and refuses cleanly if any unrelated file is dirty.
 */
export function autoCommitStoreReleaseOutputsOnRoot(
  projectRoot: string,
  opts?: {
    paseoHome?: string;
    excludePaths?: ReadonlySet<string>;
    commitMessage?: string;
  },
): CommitStoreAssetsResult {
  let studioConfig: Record<string, unknown> = {};
  const studioConfigPath = join(projectRoot, ".store-release", "asset-studio.json");
  try {
    if (assertContainedProjectFile(projectRoot, studioConfigPath, ".store-release/asset-studio.json")) {
      studioConfig = readJsonObject(studioConfigPath) ?? {};
    }
  } catch {
    studioConfig = {};
  }
  const allowedRelPaths = collectStudioAllowedPathsForSafetyNet(opts?.paseoHome, projectRoot, studioConfig);
  return commitApprovedStoreAssetsOnRoot(projectRoot, allowedRelPaths, {
    commitMessage: opts?.commitMessage ?? TRUSTED_STORE_RELEASE_SYNC_COMMIT_SUBJECT,
    ...(opts?.excludePaths ? { excludePaths: opts.excludePaths } : {}),
  });
}

function matchRegisteredProjectForStudioEvent(
  stateDir: string,
  event: StudioEventRecord,
): ProjectRegistration | null {
  const registrations = listProjectRegistrations(stateDir);
  const canonicalEventRoot = normalizeFsPath(event.projectRoot);
  for (const reg of registrations) {
    if (normalizeFsPath(reg.root) === canonicalEventRoot) {
      return reg;
    }
  }
  const bySlug = registrations.find((reg) => reg.slug === event.projectSlug);
  if (bySlug !== undefined) {
    const regRoot = normalizeFsPath(bySlug.root);
    if (regRoot === canonicalEventRoot || !existsSync(bySlug.root) || !existsSync(event.projectRoot)) {
      return bySlug;
    }
  }
  return null;
}

function formatStudioCopyWarningsSummary(warnings: readonly StudioCopyWarning[]): string {
  if (warnings.length === 0) return "";
  const locales = [...new Set(warnings.map((w) => w.locale))];
  const sample = warnings[0]!;
  const slideTag = sample.slideId ? `(${sample.slideId})` : "";
  return `Copy warnings (${warnings.length}, approved anyway by Owner; locales: ${locales.join(", ")}) — e.g. [${sample.locale}] ${sample.scope}${slideTag}.${sample.field}: ${sample.message}`;
}

function formatCommitOutcomeSummary(res: CommitStoreAssetsResult): string {
  if (res.ok && res.committed) {
    return `committed ${res.commitSha.slice(0, 7)} (${res.committedPaths.length} file(s))`;
  }
  if (res.ok) {
    return `already clean${res.headSha ? ` (${res.headSha.slice(0, 7)})` : ""}`;
  }
  return `auto-commit failed (${res.reason}): ${res.message}`;
}

function buildStudioEventWakeupText(params: {
  paseoHome: string;
  project: ProjectRegistration;
  event: StudioEventRecord;
  commitRes: CommitStoreAssetsResult;
}): string {
  const { paseoHome, project, event, commitRes } = params;
  const copyWarningsLine =
    event.copyWarnings.length > 0 ? formatStudioCopyWarningsSummary(event.copyWarnings) : undefined;
  const commitSummary = formatCommitOutcomeSummary(commitRes);

  if (event.kind === "changes-requested") {
    const ctxParts: string[] = [];
    if (event.context?.tab !== undefined) ctxParts.push(`tab=${event.context.tab}`);
    if (event.context?.locale !== undefined) ctxParts.push(`locale=${event.context.locale}`);
    if (event.context?.slideId !== undefined) ctxParts.push(`slideId=${event.context.slideId}`);
    const lines = [
      `[Store Asset Studio changes requested] project=${project.slug}${event.runId !== undefined ? ` runId=${event.runId}` : ""} eventId=${event.id}`,
      `Owner note: ${event.note ?? "(no note provided)"}`,
      ...(ctxParts.length > 0 ? [`Context: ${ctxParts.join(", ")}`] : []),
      ...(event.context?.archetype !== undefined ? [`- Slide archetype: ${event.context.archetype}`] : []),
      ...(copyWarningsLine !== undefined ? [copyWarningsLine] : []),
      `Draft state on <project-root>: ${commitSummary}.`,
    ];
    if (!commitRes.ok) {
      if (commitRes.blockedPaths && commitRes.blockedPaths.length > 0) {
        lines.push(`Blocked dirty paths on <project-root>: ${commitRes.blockedPaths.join(", ")}`);
      }
      lines.push(
        "Action: Ask the Owner to resolve the unrelated dirty files on <project-root> before dispatching Lead -> Peer to revise Store Asset Studio assets and refresh Studio.",
      );
    } else {
      lines.push(
        `Action: Dispatch Lead -> Peer (workspace: ${JSON.stringify(project.root)}) to address the Owner's Store Asset Studio feedback (authoring 100% localized copy across manifest.locales and verifying with studio-preview) and refresh Store Asset Studio.`,
      );
    }
    return lines.join("\n");
  }

  // event.kind === "approved"
  if (!commitRes.ok) {
    const lines = [
      `[Store Asset Studio approved — blocked] project=${project.slug}${event.runId !== undefined ? ` runId=${event.runId}` : ""} eventId=${event.id}`,
      `Auto-commit blocked: ${commitRes.message}`,
    ];
    if (commitRes.blockedPaths && commitRes.blockedPaths.length > 0) {
      lines.push(`Blocked paths on <project-root>: ${commitRes.blockedPaths.join(", ")}`);
    }
    if (copyWarningsLine !== undefined) lines.push(copyWarningsLine);
    lines.push(
      "Action: Do NOT resume automatically. Explain these exact blockers to the Owner and ask how they want to proceed (clean blocked paths before resuming).",
    );
    return lines.join("\n");
  }

  const runHole =
    event.runId !== undefined ? readStoreReleaseRunHoleInfo(paseoHome, event.runId) : null;
  const isPausedOnStoreAssets =
    event.runId !== undefined && runHole !== null && runHole.holeKind === "store-assets-approval";
  const dispatchTarget = runHole?.playbook === "screenshot-studio" ? "assets" : "staging";

  // New canonical host-side Brand export bundle contract (ADR 0099):
  // automatically dispatch Lead -> Peer wiring wave without pausing to ask the Owner.
  if (event.iconWiring?.required === true) {
    const wiring = event.iconWiring;
    const platformsJson = JSON.stringify(wiring.platforms);
    const shouldResumeAfterWire = isPausedOnStoreAssets && event.resumedLocally !== true;
    const dispatchStoreReleaseArg = shouldResumeAfterWire
      ? `, storeRelease: { target: ${JSON.stringify(dispatchTarget)}, resumeRunId: ${JSON.stringify(event.runId!)}, resolution: { approved: true } }`
      : "";
    const resumeClause = shouldResumeAfterWire
      ? ` Immediately after the wiring wave passes Gate and lands cleanly on <project-root>, Lead calls \`lead_store_release({ action: "resume", runId: ${JSON.stringify(event.runId!)}, resolution: { approved: true } })\` and posts a concise confirmation to the Owner.`
      : ` Once the wiring wave passes Gate and lands cleanly on <project-root>, post a concise confirmation to the Owner (do NOT call resume).`;
    const lines = [
      `[Store Asset Studio approved — icon wiring required] project=${project.slug}${event.runId !== undefined ? ` runId=${event.runId}` : ""} executionTarget=${event.executionTarget} eventId=${event.id}`,
      `Assets on <project-root>: ${commitSummary}.`,
      `Brand export bundle: ${wiring.exportDir ?? "(missing exportDir)"} (manifest: ${wiring.manifestPath ?? "manifest.json"}, bundleHash=${wiring.bundleHash}, platforms=${wiring.platforms.join(",")}).`,
      ...(copyWarningsLine !== undefined ? [copyWarningsLine] : []),
      `Action: Immediately dispatch Lead via \`supervisor_dispatch_lead({ message: "Wire approved App Launcher Icon bundle from ${wiring.exportDir ?? "<exportDir>"} into native/Expo targets (Launcher icon wiring wave), record brand.launcherIconWiring in .store-release/asset-studio.json, verify via Gate, and land cleanly.${shouldResumeAfterWire ? ` Then call lead_store_release({ action: \\"resume\\", runId: \\"${event.runId!}\\", resolution: { approved: true } }).` : ""}", workspace: ${JSON.stringify(project.root)}${dispatchStoreReleaseArg} })\` for ONE bounded \`engineer\` wave (\`skills: ["mobile-store-release"]\`). Strict scope: wire **App Launcher Icon ONLY** for ${platformsJson} (Expo \`app.json\`/\`app.config.*\` + committed \`ios/\`/\`android/\` if bare/prebuild; pure or nested Native iOS \`AppIcon.appiconset\` + \`Contents.json\` removing orphaned renamed icon files; Native Android \`res/drawable-nodpi\` + \`mipmap-anydpi-v26\` + legacy \`mipmap-*\` / flavors; Flutter/other) — do NOT touch splash screens, notification icons, extension icons, or in-app UI logos. Record \`brand.launcherIconWiring: { bundleHash: "${wiring.bundleHash}", platforms: ${platformsJson}, wiredPaths: [<repo-relative wired files>], wiredAt: "<ISO-8601>" }\` in \`.store-release/asset-studio.json\`.${resumeClause} Only escalate to the Owner if Peer/Gate fails or cannot safely resolve a target conflict.`,
    ];
    return lines.join("\n");
  }

  // Legacy fallback compatibility for older factory-release-lab events without iconWiring.
  if (event.unwiredTargets.length > 0) {
    const lines = [
      `[Store Asset Studio approved — blocked] project=${project.slug}${event.runId !== undefined ? ` runId=${event.runId}` : ""} eventId=${event.id}`,
      `Assets on <project-root>: ${commitSummary}.`,
      `Unwired native icon targets: ${event.unwiredTargets.join(", ")}. Studio wrote fallback icons under .store-release/brand/export/ because the native target layout was not automatically wired.`,
    ];
    if (copyWarningsLine !== undefined) lines.push(copyWarningsLine);
    lines.push(
      "Action: Do NOT resume automatically. Explain these exact blockers to the Owner and ask how they want to proceed (clean blocked paths or wire `.store-release/brand/export/` icons).",
    );
    return lines.join("\n");
  }

  if (isPausedOnStoreAssets && event.resumedLocally !== true) {
    const lines = [
      `[Store Asset Studio approved] project=${project.slug} runId=${event.runId} executionTarget=${event.executionTarget} eventId=${event.id}`,
      `Assets on <project-root>: ${commitSummary}.`,
      ...(copyWarningsLine !== undefined ? [copyWarningsLine] : []),
      `Action: Immediately dispatch Lead via \`supervisor_dispatch_lead({ message: "Store Asset Studio assets approved and committed; resume Store release run.", workspace: ${JSON.stringify(project.root)}, storeRelease: { target: ${JSON.stringify(dispatchTarget)}, resumeRunId: ${JSON.stringify(event.runId!)}, resolution: { approved: true } } })\` so Lead calls \`lead_store_release({ action: "resume", runId: ${JSON.stringify(event.runId!)}, resolution: { approved: true } })\`, and post a concise 1-line confirmation to the Owner.`,
    ];
    return lines.join("\n");
  }

  const reasonNote =
    event.resumedLocally === true
      ? `Run ${event.runId ?? ""} was already resumed locally by Store Asset Studio — do NOT dispatch another resume.`
      : event.runId !== undefined
        ? `Run ${event.runId} is no longer paused on store-assets-approval — do NOT dispatch another resume.`
        : "Standalone Store Asset Studio approval (no active paused release run).";
  return [
    `[Store Asset Studio approved] project=${project.slug}${event.runId !== undefined ? ` runId=${event.runId}` : ""} executionTarget=${event.executionTarget} eventId=${event.id}`,
    `Assets on <project-root>: ${commitSummary}.`,
    reasonNote,
    ...(copyWarningsLine !== undefined ? [copyWarningsLine] : []),
    `Action: Post a concise 1-line confirmation to the Owner that the approved assets were committed (${commitRes.ok && commitRes.committed ? commitRes.commitSha.slice(0, 7) : "already clean"}).`,
  ].join("\n");
}

const studioSweepLocks = new Map<string, Promise<void>>();
const claimedStudioEventKeys = new Set<string>();

async function withStudioSweepLock<T>(canonicalHome: string, fn: () => Promise<T>): Promise<T> {
  const prev = studioSweepLocks.get(canonicalHome) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  const chained = prev.catch(() => {}).then(() => gate);
  studioSweepLocks.set(canonicalHome, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (studioSweepLocks.get(canonicalHome) === chained) {
      studioSweepLocks.delete(canonicalHome);
    }
  }
}

/**
 * Idempotently sweeps `<paseoHome>/release-lab/studio-events/*.json` in
 * lexical order, claiming each event atomically into `processed/` before
 * committing Store Asset Studio files on `<project-root>` and waking `Supervisor`.
 */
export async function consumeStudioEventsSweep(
  deps: StudioEventsSweepDeps,
): Promise<StudioEventsSweepResult> {
  const canonicalHome = normalizeFsPath(deps.paseoHome);
  return withStudioSweepLock(canonicalHome, async () => {
    const eventsDir = join(deps.paseoHome, "release-lab", STUDIO_EVENTS_DIR_NAME);
    const processedDir = join(eventsDir, STUDIO_EVENTS_PROCESSED_DIR_NAME);
    let entries;
    try {
      entries = readdirSync(eventsDir, { withFileTypes: true });
    } catch {
      return { processed: 0, skipped: 0, errors: 0 };
    }

    const pendingFiles = entries
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith(".json") &&
          !entry.name.startsWith(".") &&
          !entry.name.endsWith(".tmp") &&
          !entry.name.endsWith(".lock"),
      )
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    let processed = 0;
    let skipped = 0;
    let errors = 0;

    for (const file of pendingFiles) {
      const claimKey = `${canonicalHome}\0${file}`;
      if (claimedStudioEventKeys.has(claimKey)) {
        skipped += 1;
        continue;
      }
      claimedStudioEventKeys.add(claimKey);
      try {
        const pendingPath = join(eventsDir, file);
        const processedPath = join(processedDir, file);
        mkdirSync(processedDir, { recursive: true });
        try {
          renameSync(pendingPath, processedPath);
        } catch (err) {
          const code = (err as { code?: unknown }).code;
          if (code === "ENOENT") {
            skipped += 1;
            continue;
          }
          throw err;
        }

        let rawText: string;
        try {
          rawText = readFileSync(processedPath, "utf8");
        } catch (err) {
          errors += 1;
          deps.onLog?.(`studio-events: failed reading claimed ${file} — ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }

        const parsedJson = parseJsonObject(rawText);
        const event = parseStudioEventRecord(parsedJson);
        if (event === null) {
          errors += 1;
          deps.onLog?.(`studio-events: ignoring malformed event ${file} (left in processed/)`);
          continue;
        }

        const project = matchRegisteredProjectForStudioEvent(deps.stateDir, event);
        if (project === null) {
          errors += 1;
          deps.onLog?.(
            `studio-events: no registered Project matched event ${event.id} (root=${event.projectRoot}, slug=${event.projectSlug})`,
          );
          continue;
        }

        const commitRes =
          event.kind === "changes-requested"
            ? commitApprovedStoreAssetsOnRoot(project.root, event.writtenFiles, {
                commitMessage: "chore(store-assets): save Store Asset Studio draft",
              })
            : commitApprovedStoreAssetsOnRoot(project.root, event.writtenFiles);

        const text = buildStudioEventWakeupText({
          paseoHome: deps.paseoHome,
          project,
          event,
          commitRes,
        });

        try {
          await deps.ensureSupervisorWakeup?.({
            projectSlug: project.slug,
            projectRoot: project.root,
          });
        } catch (err) {
          deps.onLog?.(
            `studio-events: Supervisor ensure deferred for ${project.slug} (${event.id}) — ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        await deps.notifySupervisor({
          projectSlug: project.slug,
          requestId: `studio-event:${event.id}`,
          text,
        });
        processed += 1;
      } catch (err) {
        errors += 1;
        deps.onLog?.(
          `studio-events: failed processing ${file} — ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        claimedStudioEventKeys.delete(claimKey);
      }
    }

    return { processed, skipped, errors };
  });
}
