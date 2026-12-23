import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { DocsAlignmentView } from "../shared/view.ts";
import {
  DOCS_ALIGNMENT_ALIGN_COMMIT_SUBJECT,
  DOCS_ALIGNMENT_ALLOWED_RELATIVE_FILES,
  DOCS_ALIGNMENT_BOOTSTRAP_COMMIT_SUBJECT,
  DOCS_ALIGNMENT_BRANCH_PREFIX,
  DOCS_ALIGNMENT_DEFAULT_TIMEOUT_MS,
  DOCS_ALIGNMENT_MAX_ATTEMPTS,
  REPO_MANIFEST_PATH,
  buildDocsAlignmentWorkerPrompt,
  docsAlignmentWorktreeDir,
  docsAlignmentWorktreePath,
  inspectProjectDocsAlignment,
  parseRepoManifest,
  readDocsAlignmentState,
  recoverInterruptedDocsAlignmentState,
  renderBootstrapDocs,
  runMechanicalDocsGate,
  scanRepoForDocsAlignment,
  stampRepoManifestProvenance,
  writeDocsAlignmentState,
  type DocsAlignmentErrorCode,
  type DocsAlignmentInspection,
  type DocsAlignmentRunRecord,
  type DocsAlignmentState,
  type DocsAlignmentStatus,
} from "./core/docs-alignment.ts";
import { isReadOnlyPeerDisposition } from "./core/events.ts";
import type { Factory } from "./core/factory.ts";
import { findCatalogProviderEntry, migrateLegacyZcodeLane, parseLane, providerCatalogAlias } from "./core/lanes.ts";
import { listProjectRegistrations, readProjectRegistration, resolveProject } from "./core/project.ts";
import { readProjectSettings, setProjectSkillPacks } from "./core/project-settings.ts";
import { projectSkillPackInventory } from "./core/skill-hub.ts";
import { findDirtyNonSeatDocPaths, reapWorktreeProcesses } from "./core/workspace.ts";
import { cleanupDaemonWorkspacesAndProjectsViaWs, stopAgentViaCli } from "./daemon-cli.ts";
import { projectPeersInFlight, taskFactoryOf } from "./peer-in-flight.ts";
import { resolveTargetProject, type FactoryRegistry } from "./projects.ts";
import { laneProviderConfig, resolveRoleLane, type ProviderCatalogEntry } from "./provider-lanes.ts";
import type { SurfaceAgentSnapshot } from "./surface-rpc.ts";
import type { TurnTimelineSource } from "./turn-timeline.ts";

const execFileAsync = promisify(execFile);

export interface DocsAlignmentDaemonApi {
  agents: {
    list(options?: {
      includeBackground?: boolean;
      filter?: { labels?: Record<string, string>; includeArchived?: boolean; includeBackground?: boolean };
    }): Promise<{ entries: { agent: SurfaceAgentSnapshot }[] }>;
    create(options: {
      config: { provider: string; thinkingOptionId?: string; featureValues?: Record<string, unknown> };
      cwd: string;
      title: string;
      labels: Record<string, string>;
      prompt?: string;
      parent?: string;
      workspaceId?: string;
    }): Promise<{ id: string }>;
    ref(id: string): {
      send(text: string): Promise<void>;
      archive(): Promise<unknown>;
      timeline?: Pick<TurnTimelineSource, "refetch">;
    };
  };
  providers?: {
    listAvailable(): Promise<{ providers: { provider: string; available: boolean }[] }>;
    listModels?(provider: string): Promise<{
      models: {
        id: string;
        label?: string | null;
        thinkingOptions?: { id: string; label?: string | null }[] | null;
        defaultThinkingOptionId?: string | null;
      }[];
    }>;
  };
}

export interface DocsAlignmentRunInput {
  projectRoot?: string;
  project?: string;
  reason?: string;
  timeoutMs?: number;
  awaitCompletion?: boolean;
}

export type DocsAlignmentRunResult =
  | {
      ok: true;
      started: boolean;
      project: string;
      projectRoot: string;
      state: DocsAlignmentState;
      inspection: DocsAlignmentInspection;
    }
  | {
      ok: false;
      code: DocsAlignmentErrorCode;
      error: string;
      project?: string;
      projectRoot?: string;
      runId?: string;
      gateFailures?: string[];
      state?: DocsAlignmentState;
      inspection?: DocsAlignmentInspection;
    };

export interface DocsAlignmentRunnerDeps {
  stateDir: string;
  home: string;
  userHome?: string;
  factory: Factory;
  registry?: FactoryRegistry;
  daemon: () => DocsAlignmentDaemonApi | undefined;
  onLog?: (message: string) => void;
  onStateChange?: (event: { projectSlug: string; projectRoot: string; status: DocsAlignmentStatus }) => void;
  stopAgent?: (agentId: string, home?: string) => Promise<unknown>;
  cleanupWorkspaces?: typeof cleanupDaemonWorkspacesAndProjectsViaWs;
  awaitTurnCompletion?: (input: {
    agentId: string;
    timeoutMs: number;
  }) => Promise<{ outcome: "completed" | "error" | "cancelled" | "timeout"; error?: string }>;
}

export interface DocsAlignmentTurnEndedInput {
  agentId: string;
  outcome: {
    kind: "completed" | "failed" | "canceled";
    error?: { message: string; code?: string };
    reason?: string;
  };
}

export interface DocsAlignmentRunner {
  run(input: DocsAlignmentRunInput): Promise<DocsAlignmentRunResult>;
  inspect(input: { projectRoot?: string; project?: string }): DocsAlignmentInspection;
  cancelForProject(slug: string): Promise<void>;
  recoverInterruptedRuns(): Promise<void>;
  notifyTurnAfter(input: DocsAlignmentTurnEndedInput): void;
  isRunActive(slug: string, runId: string): boolean;
  isWorktreeCwd(cwd: string): boolean;
}

interface ActiveRunHandle {
  runId: string;
  projectRoot: string;
  worktreePath?: string;
  branchName?: string;
  agentId?: string;
  cancel: () => void;
  promise: Promise<DocsAlignmentRunResult>;
}

interface TurnOutcome {
  outcome: "completed" | "error" | "cancelled" | "timeout";
  error?: string;
}

interface WorkerSummary {
  merged: string[];
  removed: string[];
  warnings: string[];
  notes: string[];
}

const DEFAULT_GIT_AUTHOR = [
  "-c",
  "user.name=Paseo Factory",
  "-c",
  "user.email=factory@paseo.local",
] as const;

const ALLOWED_RELATIVE_FILE_SET = new Set<string>(DOCS_ALIGNMENT_ALLOWED_RELATIVE_FILES);

export function docsAlignmentInspectionToView(inspection: DocsAlignmentInspection): DocsAlignmentView {
  const mode = inspection.manifest?.mode ?? inspection.state?.activeRun?.mode ?? inspection.state?.lastRun?.mode ?? null;
  const alignedAt = inspection.manifest?.alignedAt ?? null;
  const commitSha =
    inspection.status === "running"
      ? inspection.state?.lastRun?.commitSha ?? null
      : inspection.state?.lastRun?.commitSha ?? inspection.preScan.headSha ?? null;
  const docsDigest = inspection.manifest?.docsDigest ?? inspection.preScan.computedDocsDigest ?? null;
  const error =
    inspection.status === "failed"
      ? inspection.state?.lastRun?.error ?? inspection.manifestError ?? null
      : inspection.manifestError ?? null;
  return {
    status: inspection.status,
    mode,
    alignedAt,
    commitSha,
    docsDigest,
    driftReasons: [...inspection.driftReasons],
    warnings: [...inspection.warnings],
    notes: inspection.notes,
    error,
    bootstrapHint: inspection.bootstrapHint,
    summary: inspection.summary,
  };
}

async function runGit(
  cwd: string,
  args: readonly string[],
): Promise<{ ok: true; stdout: string; stderr: string } | { ok: false; message: string; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync("git", [...args], { cwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 30_000 });
    return { ok: true, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as { message?: string; stdout?: string; stderr?: string };
    const stderr = typeof e.stderr === "string" ? e.stderr.trim() : "";
    const stdout = typeof e.stdout === "string" ? e.stdout.trim() : "";
    return {
      ok: false,
      message: stderr || (typeof e.message === "string" ? e.message : String(err)),
      stdout,
      stderr,
    };
  }
}

async function gitAuthorPrefix(cwd: string): Promise<string[]> {
  const name = await runGit(cwd, ["config", "user.name"]);
  const email = await runGit(cwd, ["config", "user.email"]);
  if (name.ok && name.stdout.trim() !== "" && email.ok && email.stdout.trim() !== "") {
    return [];
  }
  return [...DEFAULT_GIT_AUTHOR];
}

function readPackageScripts(projectRoot: string): Record<string, string> {
  const pkgPath = join(projectRoot, "package.json");
  if (!existsSync(pkgPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const scripts = (parsed as Record<string, unknown>).scripts;
    if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(scripts)) {
      if (typeof v === "string" && v.trim() !== "") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseWorkerSummaryFromText(text: string): WorkerSummary | undefined {
  const matches = [...text.matchAll(/\{[\s\S]*?\}/g)];
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const candidate = matches[i]?.[0];
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      if (!("merged" in obj) && !("removed" in obj) && !("warnings" in obj) && !("notes" in obj)) continue;
      const toArr = (v: unknown): string[] =>
        Array.isArray(v) ? v.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((s) => s.trim()) : [];
      return {
        merged: toArr(obj.merged),
        removed: toArr(obj.removed),
        warnings: toArr(obj.warnings),
        notes: toArr(obj.notes),
      };
    } catch {
      // keep scanning
    }
  }
  return undefined;
}

function extractTimelineTexts(entries: readonly unknown[]): string[] {
  const texts: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const obj = entry as Record<string, unknown>;
    if (typeof obj.text === "string" && obj.text.trim() !== "") texts.push(obj.text);
    if (typeof obj.content === "string" && obj.content.trim() !== "") texts.push(obj.content);
  }
  return texts;
}

function listChangedFilesNullDelimited(stdout: string): string[] {
  if (stdout === "") return [];
  const files: string[] = [];
  for (const entry of stdout.split("\0")) {
    if (entry === "") continue;
    if (entry.length > 3 && entry[2] === " ") {
      const pathPart = entry.slice(3).replace(/\\/g, "/");
      if (pathPart.includes(" -> ")) {
        const parts = pathPart.split(" -> ");
        if (parts[1]) files.push(parts[1]);
      } else {
        files.push(pathPart);
      }
    } else {
      files.push(entry.replace(/\\/g, "/"));
    }
  }
  return dedupeStrings(files);
}

async function resolveProviderCatalog(
  daemon: DocsAlignmentDaemonApi | undefined,
  providerId: string,
): Promise<{ catalog: ProviderCatalogEntry[]; availableKnown: boolean; providerAvailable: boolean }> {
  const catalog: ProviderCatalogEntry[] = [];
  if (!daemon?.providers) {
    return { catalog, availableKnown: false, providerAvailable: true };
  }
  try {
    const listed = await daemon.providers.listAvailable();
    const providers = listed?.providers ?? [];
    if (providers.length === 0) {
      return { catalog, availableKnown: false, providerAvailable: true };
    }
    const targetEntry =
      findCatalogProviderEntry(providerId, providers)?.entry ??
      providers.find((p) => providerCatalogAlias(p.provider) === providerId);
    for (const p of providers) {
      let models: ProviderCatalogEntry["models"] = null;
      if (p.available && typeof daemon.providers.listModels === "function") {
        try {
          const listedModels = await daemon.providers.listModels(p.provider);
          models = listedModels.models ?? null;
        } catch {
          models = null;
        }
      }
      catalog.push({ provider: p.provider, models });
    }
    if (targetEntry !== undefined) {
      return { catalog, availableKnown: true, providerAvailable: targetEntry.available };
    }
    return { catalog, availableKnown: true, providerAvailable: false };
  } catch {
    return { catalog, availableKnown: false, providerAvailable: true };
  }
}

export function createDocsAlignmentRunner(deps: DocsAlignmentRunnerDeps): DocsAlignmentRunner {
  const log = deps.onLog ?? (() => {});
  const cleanupWorkspaces = deps.cleanupWorkspaces ?? cleanupDaemonWorkspacesAndProjectsViaWs;
  const activeRuns = new Map<string, ActiveRunHandle>();
  const reservedSlugs = new Set<string>();
  const turnWaiters = new Map<string, { settle: (res: TurnOutcome) => void }>();

  const sweepRetiredDocsAlignmentWorkspaces = async (
    slug: string,
    targetWorktreePath?: string,
  ): Promise<void> => {
    try {
      await cleanupWorkspaces(deps.home, {
        worktreesDir: docsAlignmentWorktreeDir(deps.stateDir, slug),
        ...(targetWorktreePath !== undefined ? { targetWorktreePath } : {}),
      });
    } catch {
      // best-effort daemon workspace sweep
    }
  };

  const emitState = (projectSlug: string, projectRoot: string, status: DocsAlignmentStatus): void => {
    deps.onStateChange?.({ projectSlug, projectRoot, status });
  };

  const isRunActive = (slug: string, runId: string): boolean => {
    const active = activeRuns.get(slug);
    return active !== undefined && active.runId === runId;
  };

  const isWorktreeCwd = (cwd: string): boolean => {
    if (typeof cwd !== "string" || cwd.trim() === "") return false;
    const normalized = cwd.replace(/\\/g, "/");
    if (normalized.includes("/docs-alignment-worktrees/")) return true;
    for (const active of activeRuns.values()) {
      if (active.worktreePath !== undefined) {
        const wt = active.worktreePath.replace(/\\/g, "/");
        if (normalized === wt || normalized.startsWith(`${wt}/`)) return true;
      }
    }
    return false;
  };

  const resolveProjectTarget = (input: {
    projectRoot?: string;
    project?: string;
  }): { ok: true; slug: string; projectRoot: string } | { ok: false; code: DocsAlignmentErrorCode; error: string } => {
    if (deps.registry !== undefined) {
      const target = resolveTargetProject(deps.registry, {
        ...(input.project !== undefined ? { project: input.project } : {}),
        ...(input.projectRoot !== undefined ? { workspace: input.projectRoot } : {}),
      });
      if (target.ok) {
        const regRoot = readProjectRegistration(deps.stateDir, target.slug)?.root;
        if (regRoot !== undefined && regRoot !== "") {
          return { ok: true, slug: target.slug, projectRoot: regRoot };
        }
      }
    }
    if (input.project !== undefined && input.project.trim() !== "") {
      const reg = readProjectRegistration(deps.stateDir, input.project.trim());
      if (reg !== undefined) {
        return { ok: true, slug: reg.slug, projectRoot: reg.root };
      }
      const byName = listProjectRegistrations(deps.stateDir).find(
        (r) => r.slug === input.project!.trim() || r.root === input.project!.trim(),
      );
      if (byName !== undefined) {
        return { ok: true, slug: byName.slug, projectRoot: byName.root };
      }
    }
    if (input.projectRoot !== undefined && input.projectRoot.trim() !== "") {
      const candidateRoot = resolve(input.projectRoot.trim());
      const byRoot = listProjectRegistrations(deps.stateDir).find((r) => resolve(r.root) === candidateRoot);
      if (byRoot !== undefined) {
        return { ok: true, slug: byRoot.slug, projectRoot: byRoot.root };
      }
      if (!existsSync(candidateRoot)) {
        return { ok: false, code: "not-git-repo", error: `Project root does not exist: ${candidateRoot}` };
      }
      const resolved = resolveProject(candidateRoot);
      if (resolved.ok) {
        return { ok: true, slug: resolved.slug, projectRoot: resolved.root };
      }
      return { ok: false, code: "not-git-repo", error: `Directory is not a git repository: ${candidateRoot}` };
    }
    return { ok: false, code: "not-git-repo", error: "Project root or slug is required for docs alignment" };
  };

  const cleanupWorktreeLocal = (worktreePath: string): void => {
    try {
      reapWorktreeProcesses(worktreePath);
    } catch {
      // best-effort process cleanup
    }
    if (existsSync(worktreePath)) {
      try {
        rmSync(worktreePath, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
  };

  const cleanupWorktreeAndBranch = async (
    projectRoot: string,
    worktreePath: string,
    branchName: string,
  ): Promise<void> => {
    cleanupWorktreeLocal(worktreePath);
    if (existsSync(projectRoot)) {
      await runGit(projectRoot, ["worktree", "remove", "--force", worktreePath]);
    }
    cleanupWorktreeLocal(worktreePath);
    if (existsSync(projectRoot)) {
      await runGit(projectRoot, ["worktree", "prune"]);
      await runGit(projectRoot, ["branch", "-D", branchName]);
    }
  };

  const stopAndArchiveWorker = async (agentId: string | undefined): Promise<void> => {
    if (!agentId) return;
    const stopFn = deps.stopAgent ?? stopAgentViaCli;
    try {
      await stopFn(agentId, deps.home);
    } catch {
      // best-effort stop
    }
    const daemon = deps.daemon();
    try {
      await daemon?.agents?.ref(agentId).archive();
    } catch {
      // best-effort archive
    }
  };

  const prepareTurnWaiter = (
    agentId: string,
    timeoutMs: number,
    isCancelled: () => boolean,
    registerCancelHook: (hook: () => void) => void,
  ): { promise: Promise<TurnOutcome>; cancel: () => void } => {
    if (isCancelled()) {
      return { promise: Promise.resolve({ outcome: "cancelled" }), cancel: () => {} };
    }

    if (deps.awaitTurnCompletion !== undefined) {
      let cancelFn = () => {};
      const promise = new Promise<TurnOutcome>((resolveTurn) => {
        let settled = false;
        const done = (res: TurnOutcome) => {
          if (settled) return;
          settled = true;
          resolveTurn(res);
        };
        cancelFn = () => done({ outcome: "cancelled" });
        registerCancelHook(cancelFn);
        deps.awaitTurnCompletion!({ agentId, timeoutMs }).then(done, (err) =>
          done({ outcome: "error", error: err instanceof Error ? err.message : String(err) }),
        );
      });
      return { promise, cancel: cancelFn };
    }

    let cancelFn = () => {};
    const promise = new Promise<TurnOutcome>((resolveTurn) => {
      let settled = false;
      let sawRunning = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let idleGraceTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = (res: TurnOutcome) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (pollTimer !== undefined) clearInterval(pollTimer);
        if (idleGraceTimer !== undefined) clearTimeout(idleGraceTimer);
        if (turnWaiters.get(agentId)?.settle === finish) {
          turnWaiters.delete(agentId);
        }
        resolveTurn(res);
      };

      cancelFn = () => finish({ outcome: "cancelled" });
      registerCancelHook(cancelFn);
      turnWaiters.set(agentId, { settle: finish });

      timer = setTimeout(() => {
        finish({ outcome: "timeout", error: `Docs alignment worker timed out after ${timeoutMs}ms` });
      }, timeoutMs);

      pollTimer = setInterval(() => {
        if (settled) return;
        if (isCancelled()) {
          finish({ outcome: "cancelled" });
          return;
        }
        const daemon = deps.daemon();
        if (!daemon?.agents?.list) return;
        void daemon.agents
          .list({ filter: { includeArchived: true, includeBackground: true } })
          .then((listed) => {
            if (settled) return;
            const found = listed.entries.find((e) => e.agent.id === agentId)?.agent;
            if (!found || found.archivedAt !== null) {
              finish({ outcome: "error", error: "Docs alignment worker was archived before finishing" });
              return;
            }
            if (found.status === "running" || found.status === "initializing") {
              sawRunning = true;
              return;
            }
            if (found.status === "error") {
              finish({ outcome: "error", error: found.lastError ?? "Docs alignment worker entered error state" });
              return;
            }
            if (sawRunning && found.status === "idle" && idleGraceTimer === undefined) {
              idleGraceTimer = setTimeout(() => {
                finish({ outcome: "completed" });
              }, 250);
            }
          })
          .catch(() => {
            // ignore transient list poll failures
          });
      }, 1_500);
    });
    return { promise, cancel: cancelFn };
  };

  const notifyTurnAfter = (input: DocsAlignmentTurnEndedInput): void => {
    const waiter = turnWaiters.get(input.agentId);
    if (!waiter) return;
    if (input.outcome.kind === "completed") {
      waiter.settle({ outcome: "completed" });
    } else if (input.outcome.kind === "canceled") {
      waiter.settle({ outcome: "cancelled", error: input.outcome.reason });
    } else {
      waiter.settle({
        outcome: "error",
        error: input.outcome.error?.message ?? input.outcome.reason ?? "Docs alignment worker turn failed",
      });
    }
  };

  const inspect = (input: { projectRoot?: string; project?: string }): DocsAlignmentInspection => {
    const target = resolveProjectTarget(input);
    if (!target.ok) {
      const rootFallback = input.projectRoot ?? "";
      return {
        status: "not-aligned",
        projectRoot: rootFallback,
        stateDir: deps.stateDir,
        projectSlug: null,
        manifest: null,
        manifestError: target.error,
        state: null,
        preScan: {
          projectRoot: rootFallback,
          isGitRepo: false,
          hasCommits: false,
          headSha: null,
          hasCodeOrBuildManifest: false,
          hasContextMd: false,
          hasArchitectureMd: false,
          hasProductSpecMd: false,
          agentsLines: null,
          claudeShimValid: false,
          legacyVendorDocs: [],
          warnings: [],
          manifest: null,
          manifestError: target.error,
          computedDocsDigest: null,
          driftReasons: [],
        },
        driftReasons: [],
        warnings: [],
        notes: null,
        bootstrapHint: null,
        summary: "Docs: Not aligned (no git repo)",
      };
    }
    return inspectProjectDocsAlignment(target.projectRoot, deps.stateDir, target.slug, {
      isRunActive: (runId) => isRunActive(target.slug, runId),
    });
  };

  const cleanupWorktreeAndBranchSync = (
    projectRoot: string,
    worktreePath: string,
    branchName: string,
  ): void => {
    cleanupWorktreeLocal(worktreePath);
    if (existsSync(projectRoot)) {
      try {
        execFileSync("git", ["worktree", "remove", "--force", worktreePath], { cwd: projectRoot, stdio: "ignore" });
      } catch {
        // best-effort git worktree remove
      }
    }
    cleanupWorktreeLocal(worktreePath);
    if (existsSync(projectRoot)) {
      try {
        execFileSync("git", ["worktree", "prune"], { cwd: projectRoot, stdio: "ignore" });
      } catch {
        // best-effort
      }
      try {
        execFileSync("git", ["branch", "-D", branchName], { cwd: projectRoot, stdio: "ignore" });
      } catch {
        // best-effort
      }
    }
  };

  const recoverInterruptedRuns = async (): Promise<void> => {
    const nowIso = new Date().toISOString();
    for (const reg of listProjectRegistrations(deps.stateDir)) {
      try {
        let shouldSweep = false;
        const existing = readDocsAlignmentState(deps.stateDir, reg.slug);
        if (existing?.activeRun?.status === "running" && !isRunActive(reg.slug, existing.activeRun.runId)) {
          recoverInterruptedDocsAlignmentState(deps.stateDir, reg.slug, nowIso);
          emitState(reg.slug, reg.root, "failed");
          shouldSweep = true;
        }
        const wtDir = docsAlignmentWorktreeDir(deps.stateDir, reg.slug);
        if (existsSync(wtDir)) {
          shouldSweep = true;
          for (const entry of readdirSync(wtDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            if (isRunActive(reg.slug, entry.name)) continue;
            const wtPath = join(wtDir, entry.name);
            const branchName = `${DOCS_ALIGNMENT_BRANCH_PREFIX}${entry.name}`;
            cleanupWorktreeAndBranchSync(reg.root, wtPath, branchName);
          }
        }
        if (shouldSweep) {
          await sweepRetiredDocsAlignmentWorkspaces(reg.slug);
        }
      } catch (err) {
        log(`docs-alignment: boot recovery failed for ${reg.slug}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  const cancelForProject = async (slug: string): Promise<void> => {
    const active = activeRuns.get(slug);
    if (active) {
      active.cancel();
      await active.promise.catch(() => {});
    }
  };

  const persistFailedState = (
    slug: string,
    projectRoot: string,
    record: DocsAlignmentRunRecord,
  ): DocsAlignmentState => {
    const nextState: DocsAlignmentState = {
      schemaVersion: 1,
      lastRun: record,
    };
    const written = writeDocsAlignmentState(deps.stateDir, slug, nextState);
    emitState(slug, projectRoot, "failed");
    return written;
  };

  const run = async (input: DocsAlignmentRunInput): Promise<DocsAlignmentRunResult> => {
    const target = resolveProjectTarget(input);
    if (!target.ok) {
      return { ok: false, code: target.code, error: target.error };
    }
    const { slug, projectRoot } = target;

    if (activeRuns.has(slug) || reservedSlugs.has(slug)) {
      return {
        ok: false,
        code: "docs-alignment-busy",
        error: `Docs alignment is already running for Project "${slug}".`,
        project: slug,
        projectRoot,
      };
    }

    reservedSlugs.add(slug);
    let handedOffToPipeline = false;
    try {
      const insideGit = await runGit(projectRoot, ["rev-parse", "--is-inside-work-tree"]);
      if (!insideGit.ok || insideGit.stdout.trim() !== "true") {
        return {
          ok: false,
          code: "not-git-repo",
          error: `Directory is not inside a git working tree: ${projectRoot}`,
          project: slug,
          projectRoot,
        };
      }

      // Clear any stale crashed activeRun left on disk before starting a fresh check.
      const existingDiskState = readDocsAlignmentState(deps.stateDir, slug);
      if (existingDiskState?.activeRun?.status === "running" && !isRunActive(slug, existingDiskState.activeRun.runId)) {
        recoverInterruptedDocsAlignmentState(deps.stateDir, slug);
      }

    // Check writable in-flight Peers (exact quiet-point predicate from factory-setup-runner).
    const daemon = deps.daemon();
    const rootFactory = deps.registry?.root ?? deps.factory;
    if (daemon?.agents?.list !== undefined) {
      const listed = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
      const live = listed.entries.map((entry) => entry.agent).filter((agent) => agent.archivedAt === null);
      const source = { factory: rootFactory, ...(deps.registry === undefined ? {} : { registry: deps.registry }) };
      const inFlight = projectPeersInFlight({
        stateDir: deps.stateDir,
        slug,
        root: projectRoot,
        source,
        live,
        law: "quiet-point",
      });
      const writable = inFlight.find((round) => {
        const contract = taskFactoryOf(source, slug, round.task).contractFor(round.task);
        return !isReadOnlyPeerDisposition(contract?.disposition);
      });
      if (writable !== undefined) {
        return {
          ok: false,
          code: "peers-live",
          error: `Cannot align docs while writable Peer task "${writable.task}" is in flight; let it settle first.`,
          project: slug,
          projectRoot,
        };
      }
    }

    // Fail closed if projectRoot has dirty non-seat-doc files (using shared install-artifact exclusions).
    const dirtyNonDoc = findDirtyNonSeatDocPaths(projectRoot);
    if (!dirtyNonDoc.ok) {
      return {
        ok: false,
        code: "not-git-repo",
        error: dirtyNonDoc.error,
        project: slug,
        projectRoot,
      };
    }
    if (dirtyNonDoc.dirtyPaths.length > 0) {
      return {
        ok: false,
        code: "project-root-dirty",
        error: `Project root has uncommitted non-doc changes: ${dirtyNonDoc.dirtyPaths.slice(0, 5).join(", ")}`,
        project: slug,
        projectRoot,
      };
    }

    const preScan = scanRepoForDocsAlignment(projectRoot);
    const runId = randomUUID().slice(0, 12);
    const startedAt = new Date().toISOString();

    // Path A: Deterministic greenfield bootstrap (0 LLM tokens, handles unborn repos).
    if (!preScan.hasCodeOrBuildManifest) {
      const rendered = renderBootstrapDocs(projectRoot, slug);
      for (const [relPath, content] of Object.entries(rendered.files)) {
        const absPath = join(projectRoot, relPath);
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, "utf8");
      }
      const addRes = await runGit(projectRoot, [
        "add",
        "--",
        "AGENTS.md",
        "CLAUDE.md",
        REPO_MANIFEST_PATH,
      ]);
      if (!addRes.ok) {
        return {
          ok: false,
          code: "land-failed",
          error: `Failed to stage bootstrap docs: ${addRes.message}`,
          project: slug,
          projectRoot,
          runId,
        };
      }
      const stagedCheck = await runGit(projectRoot, ["diff", "--cached", "--name-only"]);
      let commitSha: string | null = null;
      if (stagedCheck.ok && stagedCheck.stdout.trim() !== "") {
        const authorArgs = await gitAuthorPrefix(projectRoot);
        const commitRes = await runGit(projectRoot, [
          ...authorArgs,
          "commit",
          "--no-verify",
          "-m",
          DOCS_ALIGNMENT_BOOTSTRAP_COMMIT_SUBJECT,
        ]);
        if (!commitRes.ok) {
          return {
            ok: false,
            code: "land-failed",
            error: `Failed to commit bootstrap docs: ${commitRes.message}`,
            project: slug,
            projectRoot,
            runId,
          };
        }
      }
      const headAfter = await runGit(projectRoot, ["rev-parse", "--verify", "HEAD"]);
      if (headAfter.ok) commitSha = headAfter.stdout.trim();

      const finishedAt = new Date().toISOString();
      const nextState: DocsAlignmentState = {
        schemaVersion: 1,
        lastRun: {
          runId,
          status: "succeeded",
          mode: "bootstrap",
          startedAt,
          finishedAt,
          attempts: 0,
          ...(commitSha !== null ? { commitSha } : {}),
          lane: "deterministic-bootstrap",
          warnings: [...preScan.warnings],
        },
      };
      const writtenState = writeDocsAlignmentState(deps.stateDir, slug, nextState);
      emitState(slug, projectRoot, "bootstrap");
      const inspection = inspectProjectDocsAlignment(projectRoot, deps.stateDir, slug);
      return {
        ok: true,
        started: false,
        project: slug,
        projectRoot,
        state: writtenState,
        inspection,
      };
    }

    // Path B: Code/build manifest present -> isolated worktree + worker + 3-attempt Gate.
    if (!preScan.hasCommits) {
      return {
        ok: false,
        code: "worktree-failed",
        error: "Unborn git repository has no HEAD commit; create an initial commit first.",
        project: slug,
        projectRoot,
      };
    }

    const rawLeadLane = resolveRoleLane(deps.stateDir, slug, "lead");
    const leadLane = rawLeadLane ? migrateLegacyZcodeLane(rawLeadLane) : undefined;
    if (!leadLane || parseLane(leadLane) === undefined) {
      return {
        ok: false,
        code: "missing-lead-lane",
        error: `No valid Lead lane configured for Project "${slug}". Configure a Lead model lane before aligning docs.`,
        project: slug,
        projectRoot,
      };
    }

    const parsedLane = parseLane(leadLane)!;
    const providerInfo = await resolveProviderCatalog(daemon, parsedLane.provider);
    if (providerInfo.availableKnown && !providerInfo.providerAvailable) {
      return {
        ok: false,
        code: "provider-unavailable",
        error: `Lead lane provider "${parsedLane.provider}" is not available on the daemon.`,
        project: slug,
        projectRoot,
      };
    }
    let laneConfig: { provider: string; model: string; thinkingOptionId?: string };
    try {
      laneConfig = laneProviderConfig(leadLane, providerInfo.catalog);
    } catch (err) {
      return {
        ok: false,
        code: "missing-lead-lane",
        error: err instanceof Error ? err.message : String(err),
        project: slug,
        projectRoot,
      };
    }

    if (!daemon?.agents?.create) {
      return {
        ok: false,
        code: "provider-unavailable",
        error: "Daemon agent runtime is unavailable to spawn a Docs Alignment worker.",
        project: slug,
        projectRoot,
      };
    }

    const baseHeadRes = await runGit(projectRoot, ["rev-parse", "--verify", "HEAD"]);
    if (!baseHeadRes.ok || baseHeadRes.stdout.trim() === "") {
      return {
        ok: false,
        code: "worktree-failed",
        error: `Could not resolve HEAD commit in ${projectRoot}: ${baseHeadRes.ok ? "empty HEAD" : baseHeadRes.message}`,
        project: slug,
        projectRoot,
      };
    }
    const baseSha = baseHeadRes.stdout.trim();
    const branchName = `${DOCS_ALIGNMENT_BRANCH_PREFIX}${runId}`;
    const worktreePath = docsAlignmentWorktreePath(deps.stateDir, slug, runId);
    mkdirSync(dirname(worktreePath), { recursive: true });

    const wtRes = await runGit(projectRoot, ["worktree", "add", "-b", branchName, worktreePath, baseSha]);
    if (!wtRes.ok) {
      return {
        ok: false,
        code: "worktree-failed",
        error: `Failed to create isolated docs alignment worktree: ${wtRes.message}`,
        project: slug,
        projectRoot,
      };
    }

    const activeRunRecord: DocsAlignmentRunRecord = {
      runId,
      status: "running",
      mode: "aligned",
      startedAt,
      attempts: 1,
      lane: leadLane,
      warnings: [...preScan.warnings],
    };
    let runningState: DocsAlignmentState;
    try {
      runningState = writeDocsAlignmentState(deps.stateDir, slug, {
        schemaVersion: 1,
        activeRun: activeRunRecord,
        ...(existingDiskState?.lastRun ? { lastRun: existingDiskState.lastRun } : {}),
      });
    } catch (err) {
      await cleanupWorktreeAndBranch(projectRoot, worktreePath, branchName);
      throw err;
    }

    let cancelled = false;
    let cancelTurnHook: (() => void) | undefined;
    const handle: ActiveRunHandle = {
      runId,
      projectRoot,
      worktreePath,
      branchName,
      cancel: () => {
        cancelled = true;
        cancelTurnHook?.();
        if (handle.agentId) {
          void (deps.stopAgent ?? stopAgentViaCli)(handle.agentId, deps.home).catch(() => {});
        }
      },
      promise: Promise.resolve({
        ok: false,
        code: "cancelled",
        error: "uninitialized",
      }),
    };
    activeRuns.set(slug, handle);
    emitState(slug, projectRoot, "running");

    const timeoutMs = input.timeoutMs ?? DOCS_ALIGNMENT_DEFAULT_TIMEOUT_MS;
    const userHome = deps.userHome ?? deps.home;
    const availableSkillPackIds = projectSkillPackInventory({
      stateDir: deps.stateDir,
      paseoHome: deps.home,
      userHome,
      projectRoot,
    }).map((p) => p.id);

    const runPipeline = async (): Promise<DocsAlignmentRunResult> => {
      let currentAttempt = 1;
      let workerSummary: WorkerSummary | undefined;
      let lastGateFailures: string[] | undefined;

      const failRun = (
        code: DocsAlignmentErrorCode,
        error: string,
        gateFailures?: string[],
      ): DocsAlignmentRunResult => {
        const finishedAt = new Date().toISOString();
        const failedRecord: DocsAlignmentRunRecord = {
          runId,
          status: "failed",
          mode: "aligned",
          startedAt,
          finishedAt,
          attempts: currentAttempt,
          lane: leadLane,
          errorCode: code,
          error,
          ...(gateFailures && gateFailures.length > 0 ? { gateFailures } : {}),
          warnings: [...preScan.warnings],
        };
        const written = persistFailedState(slug, projectRoot, failedRecord);
        const inspection = inspectProjectDocsAlignment(projectRoot, deps.stateDir, slug);
        return {
          ok: false,
          code,
          error,
          project: slug,
          projectRoot,
          runId,
          ...(gateFailures && gateFailures.length > 0 ? { gateFailures } : {}),
          state: written,
          inspection,
        };
      };

      try {
        if (cancelled) {
          return failRun("cancelled", "Docs alignment was cancelled before spawning worker.");
        }

        const created = await daemon.agents.create({
          config: {
            provider: `${laneConfig.provider}/${laneConfig.model}`,
            ...(laneConfig.thinkingOptionId !== undefined ? { thinkingOptionId: laneConfig.thinkingOptionId } : {}),
            featureValues: { auto_accept: true },
          },
          cwd: worktreePath,
          title: "Docs Alignment",
          labels: {
            factoryInternal: "docs-alignment",
            project: slug,
            runId,
          },
        });
        handle.agentId = created.id;

        if (cancelled) {
          return failRun("cancelled", "Docs alignment was cancelled.");
        }

        let passedGate = false;
        while (currentAttempt <= DOCS_ALIGNMENT_MAX_ATTEMPTS) {
          const attemptState = writeDocsAlignmentState(deps.stateDir, slug, {
            schemaVersion: 1,
            activeRun: {
              ...activeRunRecord,
              attempts: currentAttempt,
            },
            ...(existingDiskState?.lastRun ? { lastRun: existingDiskState.lastRun } : {}),
          });
          void attemptState;

          const prompt =
            currentAttempt === 1
              ? buildDocsAlignmentWorkerPrompt({
                  projectSlug: slug,
                  projectRoot,
                  worktreePath,
                  branchName,
                  preScan,
                  availableSkillPackIds,
                  packageScripts: readPackageScripts(worktreePath),
                })
              : [
                  `Mechanical Docs Gate failed on attempt ${currentAttempt - 1}/${DOCS_ALIGNMENT_MAX_ATTEMPTS}.`,
                  `Fix ONLY these gate violations inside your worktree (${worktreePath}) and keep your response brief:`,
                  ...(lastGateFailures ?? []).map((err) => `- ${err}`),
                ].join("\n");

          const turnWaiter = prepareTurnWaiter(
            created.id,
            timeoutMs,
            () => cancelled,
            (hook) => {
              cancelTurnHook = hook;
            },
          );

          try {
            await daemon.agents.ref(created.id).send(prompt);
          } catch (err) {
            turnWaiter.cancel();
            cancelTurnHook = undefined;
            return failRun(
              "worker-failed",
              `Failed to send prompt to Docs Alignment worker: ${err instanceof Error ? err.message : String(err)}`,
            );
          }

          const turnOutcome = await turnWaiter.promise;
          cancelTurnHook = undefined;

          if (cancelled || turnOutcome.outcome === "cancelled") {
            return failRun("cancelled", "Docs alignment was cancelled.");
          }
          if (turnOutcome.outcome === "timeout") {
            return failRun("worker-timeout", turnOutcome.error ?? `Docs alignment timed out after ${timeoutMs}ms.`);
          }
          if (turnOutcome.outcome === "error") {
            return failRun("worker-failed", turnOutcome.error ?? "Docs alignment worker turn failed.");
          }

          // Best-effort extraction of worker's summary JSON from its timeline.
          try {
            const timeline = daemon.agents.ref(created.id).timeline;
            if (timeline?.refetch) {
              const page = await timeline.refetch({ direction: "tail", limit: 12 });
              const texts = extractTimelineTexts(page.entries ?? []);
              for (let idx = texts.length - 1; idx >= 0; idx -= 1) {
                const parsed = parseWorkerSummaryFromText(texts[idx]!);
                if (parsed !== undefined) {
                  workerSummary = parsed;
                  break;
                }
              }
            }
          } catch {
            // optional timeline extraction
          }

          const gate = runMechanicalDocsGate({
            worktreePath,
            baseSha,
            hadContextMdAtBase: preScan.hasContextMd,
          });
          if (gate.ok) {
            passedGate = true;
            break;
          }

          lastGateFailures = gate.errors;
          if (currentAttempt >= DOCS_ALIGNMENT_MAX_ATTEMPTS) {
            return failRun(
              "gate-failed",
              `Mechanical Docs Gate failed after ${DOCS_ALIGNMENT_MAX_ATTEMPTS} attempts: ${gate.errors.join("; ")}`,
              gate.errors,
            );
          }
          currentAttempt += 1;
        }

        if (!passedGate) {
          return failRun(
            "gate-failed",
            `Mechanical Docs Gate failed: ${(lastGateFailures ?? ["unknown gate failure"]).join("; ")}`,
            lastGateFailures,
          );
        }

        // Server-side provenance stamping (single source of truth for alignedAt & docsDigest).
        const rawManifestPath = join(worktreePath, REPO_MANIFEST_PATH);
        let parsedManifestRes;
        try {
          const parsedJson = JSON.parse(readFileSync(rawManifestPath, "utf8")) as unknown;
          parsedManifestRes = parseRepoManifest(parsedJson, { allowPlaceholderProvenance: true });
        } catch (err) {
          return failRun(
            "gate-failed",
            `Failed to parse manifest before stamping: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (!parsedManifestRes.ok) {
          return failRun(
            "gate-failed",
            `Manifest invalid before stamping: ${parsedManifestRes.errors.join("; ")}`,
            parsedManifestRes.errors,
          );
        }

        const stampedManifest = stampRepoManifestProvenance(parsedManifestRes.manifest, worktreePath);
        writeFileSync(rawManifestPath, `${JSON.stringify(stampedManifest, null, 2)}\n`, "utf8");

        // Re-verify gate with strict provenance before committing & landing.
        const postStampGate = runMechanicalDocsGate({
          worktreePath,
          baseSha,
          hadContextMdAtBase: preScan.hasContextMd,
        });
        if (!postStampGate.ok) {
          return failRun(
            "gate-failed",
            `Post-stamp Mechanical Docs Gate failed: ${postStampGate.errors.join("; ")}`,
            postStampGate.errors,
          );
        }

        // Stage only changed/untracked allowed doc files and commit on the worktree branch.
        const statusRes = await runGit(worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
        if (!statusRes.ok) {
          return failRun("land-failed", `Could not inspect worktree git status: ${statusRes.message}`);
        }
        const toStage = listChangedFilesNullDelimited(statusRes.stdout).filter((f) => ALLOWED_RELATIVE_FILE_SET.has(f));
        if (toStage.length > 0) {
          const addRes = await runGit(worktreePath, ["add", "--", ...toStage]);
          if (!addRes.ok) {
            return failRun("land-failed", `Failed to stage aligned docs in worktree: ${addRes.message}`);
          }
          const commitBodyLines: string[] = [];
          if (workerSummary?.merged.length) commitBodyLines.push(`Merged: ${workerSummary.merged.join(", ")}`);
          if (workerSummary?.removed.length) commitBodyLines.push(`Removed: ${workerSummary.removed.join(", ")}`);
          const authorArgs = await gitAuthorPrefix(worktreePath);
          const commitArgs = [
            ...authorArgs,
            "commit",
            "--no-verify",
            "-m",
            DOCS_ALIGNMENT_ALIGN_COMMIT_SUBJECT,
            ...(commitBodyLines.length > 0 ? ["-m", commitBodyLines.join("\n")] : []),
          ];
          const commitRes = await runGit(worktreePath, commitArgs);
          if (!commitRes.ok) {
            return failRun("land-failed", `Failed to commit aligned docs in worktree: ${commitRes.message}`);
          }
        }

        if (cancelled) {
          return failRun("cancelled", "Docs alignment was cancelled before landing.");
        }

        // Re-verify <project-root> cleanliness right before landing.
        const dirtyBeforeLand = findDirtyNonSeatDocPaths(projectRoot);
        if (!dirtyBeforeLand.ok) {
          return failRun("land-failed", `Could not check project root cleanliness: ${dirtyBeforeLand.error}`);
        }
        if (dirtyBeforeLand.dirtyPaths.length > 0) {
          return failRun(
            "land-failed",
            `Project root became dirty before landing: ${dirtyBeforeLand.dirtyPaths.slice(0, 5).join(", ")}`,
          );
        }

        const rootHeadRes = await runGit(projectRoot, ["rev-parse", "--verify", "HEAD"]);
        const currentRootHead = rootHeadRes.ok ? rootHeadRes.stdout.trim() : "";
        if (currentRootHead === baseSha) {
          const ffRes = await runGit(projectRoot, ["merge", "--ff-only", branchName]);
          if (!ffRes.ok) {
            return failRun("land-failed", `Failed to fast-forward merge ${branchName}: ${ffRes.message}`);
          }
        } else {
          const authorArgs = await gitAuthorPrefix(projectRoot);
          const mergeRes = await runGit(projectRoot, [
            ...authorArgs,
            "merge",
            "--no-edit",
            "-m",
            DOCS_ALIGNMENT_ALIGN_COMMIT_SUBJECT,
            branchName,
          ]);
          if (!mergeRes.ok) {
            await runGit(projectRoot, ["merge", "--abort"]);
            return failRun(
              "land-failed",
              `Merge conflict landing ${branchName} onto project root: ${mergeRes.message}`,
            );
          }
        }

        const finalHeadRes = await runGit(projectRoot, ["rev-parse", "--verify", "HEAD"]);
        const finalCommitSha = finalHeadRes.ok ? finalHeadRes.stdout.trim() : undefined;

        // Strictly non-overwriting skill-pack recommendation apply (ADR 0100 Q8).
        const existingSettings = readProjectSettings(deps.stateDir, slug);
        const recommended = stampedManifest.defaults.recommendedSkillPacks ?? [];
        if (existingSettings.skillPacks === undefined && recommended.length > 0) {
          const validIds = new Set(availableSkillPackIds);
          const filtered = dedupeStrings(recommended.filter((id) => validIds.has(id)));
          if (filtered.length > 0) {
            setProjectSkillPacks(deps.stateDir, slug, filtered);
          }
        }

        const combinedWarnings = dedupeStrings([
          ...preScan.warnings,
          ...(workerSummary?.warnings ?? []),
        ]);
        const notesParts = dedupeStrings([
          ...(workerSummary?.notes ?? []),
          ...(workerSummary?.merged.length ? [`Merged context from: ${workerSummary.merged.join(", ")}`] : []),
        ]);
        const notes = notesParts.length > 0 ? notesParts.join(" · ") : undefined;

        const finishedAt = new Date().toISOString();
        const succeededRecord: DocsAlignmentRunRecord = {
          runId,
          status: "succeeded",
          mode: "aligned",
          startedAt,
          finishedAt,
          attempts: currentAttempt,
          ...(finalCommitSha ? { commitSha: finalCommitSha } : {}),
          lane: leadLane,
          warnings: combinedWarnings,
          ...(notes !== undefined ? { notes } : {}),
        };
        const written = writeDocsAlignmentState(deps.stateDir, slug, {
          schemaVersion: 1,
          lastRun: succeededRecord,
        });
        // Clear activeRuns entry before final inspection so status evaluates from manifest/lastRun cleanly.
        if (activeRuns.get(slug) === handle) activeRuns.delete(slug);
        emitState(slug, projectRoot, "aligned");
        const inspection = inspectProjectDocsAlignment(projectRoot, deps.stateDir, slug);
        return {
          ok: true,
          started: false,
          project: slug,
          projectRoot,
          state: written,
          inspection,
        };
      } catch (err) {
        return failRun(
          cancelled ? "cancelled" : "worker-failed",
          err instanceof Error ? err.message : String(err),
        );
      } finally {
        if (activeRuns.get(slug) === handle) {
          activeRuns.delete(slug);
        }
        reservedSlugs.delete(slug);
        await stopAndArchiveWorker(handle.agentId);
        await cleanupWorktreeAndBranch(projectRoot, worktreePath, branchName);
        await sweepRetiredDocsAlignmentWorkspaces(slug, worktreePath);
      }
    };

    handle.promise = runPipeline();
    handle.promise.catch((err) => {
      log(`docs-alignment: run ${runId} rejected unexpectedly: ${err instanceof Error ? err.message : String(err)}`);
    });
    handedOffToPipeline = true;

    if (input.awaitCompletion !== true) {
      const inspection = inspectProjectDocsAlignment(projectRoot, deps.stateDir, slug, {
        isRunActive: (id) => isRunActive(slug, id),
      });
      return {
        ok: true,
        started: true,
        project: slug,
        projectRoot,
        state: runningState,
        inspection,
      };
    }

    return await handle.promise;
    } finally {
      if (!handedOffToPipeline) {
        reservedSlugs.delete(slug);
      }
    }
  };

  return {
    run,
    inspect,
    cancelForProject,
    recoverInterruptedRuns,
    notifyTurnAfter,
    isRunActive,
    isWorktreeCwd,
  };
}
