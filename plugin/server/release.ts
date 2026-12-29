import { withHostExecution } from "./core/host-execution.ts";
import { requirementBlock, receiptRevisions } from "./requirements.ts";
import { trackRelease } from "./release-progress.ts";
/**
 * Lead-owned Release runner (v0.14.0, ADR 0061):
 * runs inside the plugin server (never inside bridge.mjs), resolving `git` and
 * `gh` through `VaultRunner` + `buildVaultPath` so Finder-launched daemons and
 * hermetic tests share one injection seam.
 *
 * Preconditions run strictly before any external mutation (and record no
 * `release_failed` line); failures during the four idempotent steps record
 * `release_failed` with the failing step and error code so retries can resume
 * safely without re-tagging or re-pushing already-landed commits.
 */
import { integrationTarget, checkUpstream, requireCheckpoint } from "./core/integration.ts";
import { pendingLandings } from "./core/task-state.ts";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { isSeatMemoryRelativePathAllowed } from "./core/choke.ts";
import { TRUSTED_DESIGN_COMMIT_PREFIX, isTrustedDesignStudioCommitPath } from "./core/design-lead.ts";
import {
  DOCS_ALIGNMENT_ALIGN_COMMIT_SUBJECT,
  DOCS_ALIGNMENT_ALLOWED_RELATIVE_FILES,
  DOCS_ALIGNMENT_BOOTSTRAP_COMMIT_SUBJECT,
} from "./core/docs-alignment.ts";
import { isReadOnlyPeerDisposition, type LedgerEvent } from "./core/events.ts";
import type { Factory } from "./core/factory.ts";
import { clearReleaseRequest, readReleaseRequest, readReleaseSettings, readStoreReleaseSettings } from "./core/project-settings.ts";
import type { ProjectReleaseMode } from "./core/project-settings.ts";
import { detectMobilePlatforms } from "./core/store-release-probe.ts";
import { builtinVaultRunner, isGhMissingError, isGhUnauthenticatedError } from "./core/vault-transport.ts";
import type { VaultRunner } from "./core/vault-transport.ts";
import { isDisallowedStoreAssetPath } from "./core/workspace.ts";

export type ReleaseStep = "preconditions" | "tag" | "push-branch" | "push-tag" | "github-release";

export interface ReleaseProjectInput {
  factory: Factory;
  stateDir: string;
  projectSlug: string;
  projectRoot: string;
  version: string;
  runner?: VaultRunner;
}

export type ReleaseProjectResult =
  | {
      ok: true;
      version: string;
      tag: string;
      commit: string;
      branch: string;
      url: string | null;
      mode: ProjectReleaseMode;
      skipped: string[];
      storeReleaseAutoStaging?: boolean;
    }
  | {
      ok: false;
      step: ReleaseStep;
      code: string;
      message: string;
    };

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const IDENTITY_ERROR_PATTERN = /identity unknown|unable to auto-detect email|please tell me who you are/i;
const NON_FF_ERROR_PATTERN = /non-fast-forward|fetch first|tip of your current branch is behind|remote contains work that you do not have/i;

function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v(?=\d)/, "");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractChangelogSection(changelog: string, version: string): string | undefined {
  const lines = changelog.split(/\r?\n/);
  const heading = new RegExp(`^##\\s+\\[?v?${escapeRegExp(version)}\\]?(?:\\s|$|[-–—])`);
  const start = lines.findIndex((line) => heading.test(line.trim()));
  if (start === -1) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i]!.trim())) {
      end = i;
      break;
    }
  }
  const body = lines.slice(start + 1, end).join("\n").trim();
  return body !== "" ? body : lines[start]!.trim();
}

function hasRunningGateInLedger(events: readonly LedgerEvent[]): boolean {
  const resetIdx = events.findLastIndex((e) => (e as { event: string }).event === "project_reset");
  const active = events.slice(resetIdx + 1);
  const contracts = new Map<string, number>();
  const finished = new Set<string>();
  const started: Array<{ task: string; attempt: number; seq: number }> = [];
  for (const evt of active) {
    if (evt.event === "contract_set") {
      contracts.set(evt.task, evt.seq);
    } else if (evt.event === "gate_queued" || evt.event === "gate_started") {
      started.push({ task: evt.task, attempt: evt.attempt, seq: evt.seq });
    } else if (evt.event === "gate_finished") {
      finished.add(`${evt.task}:${evt.attempt}:${contracts.get(evt.task) ?? 0}`);
    } else if (evt.event === "task_closed") {
      for (const s of started) {
        if (s.task === evt.task) finished.add(`${s.task}:${s.attempt}:${contracts.get(s.task) ?? 0}`);
      }
    }
  }
  return started.some((s) => {
    const contractSeq = contracts.get(s.task) ?? 0;
    return s.seq >= contractSeq && !finished.has(`${s.task}:${s.attempt}:${contractSeq}`);
  });
}

function lastAcceptedLandingSha(events: readonly LedgerEvent[]): string | undefined {
  const resetIdx = events.findLastIndex((e) => (e as { event: string }).event === "project_reset");
  const active = events.slice(resetIdx + 1);
  const latestContractByTask = new Map<string, Extract<LedgerEvent, { event: "contract_set" }>>();
  const gateShaByKey = new Map<string, string>();
  let lastLandedSha: string | undefined;

  for (const evt of active) {
    if (evt.event === "contract_set") {
      latestContractByTask.set(evt.task, evt);
    } else if (evt.event === "gate_finished" && evt.verdict === "green" && typeof evt.sha === "string" && evt.sha !== "") {
      const contractSeq = latestContractByTask.get(evt.task)?.seq ?? 0;
      gateShaByKey.set(`${evt.task}:${evt.attempt}:${contractSeq}`, evt.sha);
    } else if (evt.event === "attempt_accepted") {
      if (evt.landing === "pending-conflict") continue;
      const contract = latestContractByTask.get(evt.task);
      if (contract !== undefined && isReadOnlyPeerDisposition(contract.disposition)) continue;
      const key = `${evt.task}:${evt.attempt}:${contract?.seq ?? 0}`;
      const sha = gateShaByKey.get(key);
      if (sha !== undefined) lastLandedSha = sha;
    }
  }
  return lastLandedSha;
}

async function runCli(
  runner: VaultRunner,
  command: string,
  args: readonly string[],
  cwd: string,
): Promise<{ ok: true; stdout: string } | { ok: false; error: unknown; message: string }> {
  try {
    const out = await runner({ command, args, cwd });
    return { ok: true, stdout: out.toString("utf8") };
  } catch (error) {
    return { ok: false, error, message: error instanceof Error ? error.message : String(error) };
  }
}

async function resolveLandingCommit(
  runner: VaultRunner,
  projectRoot: string,
  claimedCommit: string,
  headCommit: string,
): Promise<string | undefined> {
  const ancestor = await runCli(runner, "git", ["merge-base", "--is-ancestor", claimedCommit, headCommit], projectRoot);
  if (!ancestor.ok) return undefined;
  if (claimedCommit === headCommit) return claimedCommit;

  const merges = await runCli(runner, "git", ["rev-list", "--merges", "--parents", headCommit], projectRoot);
  if (merges.ok) {
    for (const line of merges.stdout.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 3 && parts.slice(1).includes(claimedCommit)) {
        return parts[0]!;
      }
    }
  }
  return claimedCommit;
}

async function resolveEffectiveBranch(
  runner: VaultRunner,
  projectRoot: string,
  configuredBranch: string | undefined,
  checkedOutBranch: string,
): Promise<string> {
  if (configuredBranch !== undefined && configuredBranch.trim() !== "") return configuredBranch.trim();

  const ghView = await runCli(runner, "gh", ["repo", "view", "--json", "defaultBranchRef"], projectRoot);
  if (ghView.ok) {
    try {
      const parsed = JSON.parse(ghView.stdout) as { defaultBranchRef?: { name?: unknown } | null };
      if (typeof parsed.defaultBranchRef?.name === "string" && parsed.defaultBranchRef.name.trim() !== "") {
        return parsed.defaultBranchRef.name.trim();
      }
    } catch {
      // fall through
    }
  }

  const originHead = await runCli(runner, "git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], projectRoot);
  if (originHead.ok && originHead.stdout.trim() !== "") {
    const trimmed = originHead.stdout.trim();
    return trimmed.startsWith("origin/") ? trimmed.slice("origin/".length) : trimmed;
  }

  return checkedOutBranch;
}

export type RepoIntegrityResult =
  | { ok: true; branch: string; commit: string }
  | { ok: false; code: string; message: string };

export const TRUSTED_STORE_RELEASE_SYNC_COMMIT_SUBJECT =
  "chore(store-release): sync Store release manifest and raw screenshots";

const TRUSTED_STORE_ASSET_COMMIT_SUBJECTS = new Set([
  "chore(store-assets): approve Store Asset Studio assets",
  "chore(store-assets): save Store Asset Studio draft",
  TRUSTED_STORE_RELEASE_SYNC_COMMIT_SUBJECT,
]);

const TRUSTED_DOCS_ALIGNMENT_COMMIT_SUBJECTS: ReadonlySet<string> = new Set([
  DOCS_ALIGNMENT_BOOTSTRAP_COMMIT_SUBJECT,
  DOCS_ALIGNMENT_ALIGN_COMMIT_SUBJECT,
]);

const TRUSTED_DOCS_ALIGNMENT_FILES = new Set<string>(DOCS_ALIGNMENT_ALLOWED_RELATIVE_FILES);

export function normalizeSafeScreenshotOutputDir(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let normalized = raw.trim().replace(/\\/g, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  while (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  if (
    normalized === "" ||
    normalized === "." ||
    normalized.startsWith("/") ||
    normalized.includes("\0") ||
    /^[A-Za-z]:\//.test(normalized)
  ) {
    return null;
  }
  const segments = normalized.split("/");
  if (
    segments.some(
      (seg) =>
        seg === "" ||
        seg === "." ||
        seg === ".." ||
        seg === ".git" ||
        seg === "node_modules",
    )
  ) {
    return null;
  }
  if (normalized === ".scratch" || normalized.startsWith(".scratch/")) return null;
  return normalized;
}

function isPathContainedInRoot(canonicalRoot: string, candidateAbs: string): boolean {
  let cursor = candidateAbs;
  const missing: string[] = [];
  while (true) {
    let exists = false;
    try {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) return false;
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      let realCursor: string;
      try {
        realCursor = realpathSync(cursor);
      } catch {
        return false;
      }
      if (realCursor !== canonicalRoot && !realCursor.startsWith(canonicalRoot + sep)) {
        return false;
      }
      const resolved = missing.length > 0 ? join(realCursor, ...missing.reverse()) : realCursor;
      return resolved === canonicalRoot || resolved.startsWith(canonicalRoot + sep);
    }
    const parent = dirname(cursor);
    if (parent === cursor) return false;
    missing.push(cursor.slice(parent.length).replace(/^[/\\]+/, ""));
    cursor = parent;
  }
}

export function readConfiguredScreenshotOutputDir(projectRoot: string): string | null {
  if (!existsSync(projectRoot)) return null;
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(projectRoot);
  } catch {
    return null;
  }
  const manifestPath = join(projectRoot, ".store-release", "manifest.json");
  if (!isPathContainedInRoot(canonicalRoot, manifestPath) || !existsSync(manifestPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      toolchain?: { screenshotOutputDir?: unknown };
    };
    const dir = normalizeSafeScreenshotOutputDir(parsed?.toolchain?.screenshotOutputDir);
    if (dir === null) return null;
    if (!isPathContainedInRoot(canonicalRoot, join(projectRoot, dir))) return null;
    return dir;
  } catch {
    return null;
  }
}

const IOS_APPICONSET_PATTERN = /^(?:.+\/)?AppIcon\.appiconset\/(?:AppIcon-1024\.png|Contents\.json)$/;
const ANDROID_RES_ICON_PATTERN =
  /^(?:app|android\/app)\/src\/main\/res\/(?:drawable-nodpi\/ic_launcher_studio_[^/]+\.(?:png|xml)|mipmap-anydpi-v26\/ic_launcher(?:_round)?\.xml|mipmap-[a-z]+\/ic_launcher(?:_round)?\.png)$/;
const EXPO_ASSETS_PNG_PATTERN = /^assets\/(?:[^/]+\/)*[^/]+\.png$/i;

function normalizeSafePngRepoPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let normalized = raw.trim().replace(/\\/g, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (normalized.endsWith("/")) return null;
  if (normalized === "" || normalized.startsWith("/") || normalized.includes("\0") || /^[A-Za-z]:\//.test(normalized)) {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  if (normalized === ".scratch" || normalized.startsWith(".scratch/")) return null;
  if (!normalized.toLowerCase().endsWith(".png")) return null;
  return normalized;
}

function readCustomExpoIconPaths(projectRoot: string): ReadonlySet<string> {
  const paths = new Set<string>();
  const appJsonPath = join(projectRoot, "app.json");
  if (!existsSync(appJsonPath)) return paths;
  try {
    const parsed = JSON.parse(readFileSync(appJsonPath, "utf8")) as {
      expo?: {
        icon?: unknown;
        android?: { adaptiveIcon?: { foregroundImage?: unknown } };
      };
    };
    if (parsed && typeof parsed === "object" && parsed.expo && typeof parsed.expo === "object") {
      const iconPath = normalizeSafePngRepoPath(parsed.expo.icon);
      if (iconPath !== null) paths.add(iconPath);
      const fgPath = normalizeSafePngRepoPath(parsed.expo.android?.adaptiveIcon?.foregroundImage);
      if (fgPath !== null) paths.add(fgPath);
    }
  } catch {
    // Ignore malformed or unreadable app.json.
  }
  return paths;
}

export function isTrustedStoreAssetCommitPath(
  file: string,
  customExpoIconPaths: ReadonlySet<string> = new Set(),
  screenshotOutputDir: string | null = null,
): boolean {
  let normalized = file.trim().replace(/\\/g, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  if (normalized === "" || normalized.startsWith("/") || normalized.includes("\0") || /^[A-Za-z]:\//.test(normalized)) {
    return false;
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  if (normalized === ".scratch" || normalized.startsWith(".scratch/")) return false;
  if (isDisallowedStoreAssetPath(normalized)) return false;
  if (normalized === ".gitignore") return true;
  if (normalized === ".store-release" || normalized.startsWith(".store-release/")) return true;
  if (EXPO_ASSETS_PNG_PATTERN.test(normalized)) return true;
  if (normalized.toLowerCase().endsWith(".png") && customExpoIconPaths.has(normalized)) return true;
  if (IOS_APPICONSET_PATTERN.test(normalized)) return true;
  if (ANDROID_RES_ICON_PATTERN.test(normalized)) return true;
  if (screenshotOutputDir !== null) {
    const safeDir = normalizeSafeScreenshotOutputDir(screenshotOutputDir);
    if (safeDir !== null && normalized.toLowerCase().endsWith(".png") && normalized.startsWith(`${safeDir}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies `<project-root>` is clean, non-detached, has no running Contract
 * Gate, and `HEAD` equals the last accepted landing or descends from it only
 * through seat-memory commits or trusted Store Asset Studio auto-commits.
 * Shared by `releaseProject` and `storeReleaseProject`.
 */
export async function checkRepoReleaseIntegrity(input: {
  factory: Factory;
  projectRoot: string;
  runner?: VaultRunner;
}): Promise<RepoIntegrityResult> {
  const runner = input.runner ?? builtinVaultRunner;

  if (pendingLandings(input.factory.ledger.events).length) return {ok:false,code:"merge-blocked",message:"Integrate all pending approvals before release."};
  const statusRes = await runCli(runner, "git", ["status", "--porcelain"], input.projectRoot);
  if (!statusRes.ok) {
    return { ok: false, code: "root-dirty", message: `could not read repository status: ${statusRes.message}` };
  }
  if (statusRes.stdout.trim() !== "") {
    return { ok: false, code: "root-dirty", message: "<project-root> has uncommitted or untracked changes — clean the tree before releasing." };
  }

  const branchRes = await runCli(runner, "git", ["symbolic-ref", "--short", "HEAD"], input.projectRoot);
  if (!branchRes.ok || branchRes.stdout.trim() === "") {
    return { ok: false, code: "root-detached", message: "<project-root> HEAD is detached — check out a branch before releasing." };
  }
  const checkedOutBranch = branchRes.stdout.trim();

  const headRes = await runCli(runner, "git", ["rev-parse", "HEAD"], input.projectRoot);
  if (!headRes.ok || headRes.stdout.trim() === "") {
    return { ok: false, code: "root-detached", message: "could not resolve HEAD commit" };
  }
  const headCommit = headRes.stdout.trim();

  if (hasRunningGateInLedger(input.factory.ledger.events)) {
    return { ok: false, code: "gate-running", message: "a Contract Gate is currently running for this Project — wait for its verdict before releasing." };
  }

  const claimedCommit = lastAcceptedLandingSha(input.factory.ledger.events);
  if (claimedCommit === undefined) {
    return { ok: false, code: "head-not-accepted", message: "no accepted wave landing exists in this Project's Ledger — land an engineer wave first." };
  }
  const landingCommit = await resolveLandingCommit(runner, input.projectRoot, claimedCommit, headCommit);
  if (landingCommit === undefined) {
    return {
      ok: false,
      code: "head-not-accepted",
      message: `HEAD (${headCommit.slice(0, 7)}) does not descend from the last accepted landing (${claimedCommit.slice(0, 7)}).`,
    };
  }
  if (landingCommit !== headCommit) {
    const postCommits = await runCli(
      runner,
      "git",
      ["log", "--format=%H%x09%s", "--name-only", `${landingCommit}..${headCommit}`],
      input.projectRoot,
    );
    if (!postCommits.ok) {
      return { ok: false, code: "head-not-accepted", message: `could not inspect commits since last landing: ${postCommits.message}` };
    }
    const customExpoIconPaths = readCustomExpoIconPaths(input.projectRoot);
    const configuredScreenshotDir = readConfiguredScreenshotOutputDir(input.projectRoot);
    const commits: Array<{ sha: string; subject: string; files: string[] }> = [];
    let current: { sha: string; subject: string; files: string[] } | undefined;
    for (const rawLine of postCommits.stdout.split(/\r?\n/)) {
      const cleanLine = rawLine.replace(/\r$/, "");
      if (cleanLine.trim() === "") continue;
      const headerMatch = /^([0-9a-f]{40})\t(.*)$/i.exec(cleanLine);
      if (headerMatch) {
        current = { sha: headerMatch[1]!, subject: headerMatch[2]!, files: [] };
        commits.push(current);
        continue;
      }
      if (current !== undefined) {
        current.files.push(cleanLine.trim().replace(/^"(.*)"$/, "$1"));
      }
    }
    const nonAccepted: string[] = [];
    for (const commit of commits) {
      if (commit.files.every((file) => isSeatMemoryRelativePathAllowed(file))) continue;
      if (
        TRUSTED_DOCS_ALIGNMENT_COMMIT_SUBJECTS.has(commit.subject) &&
        commit.files.every((file) => TRUSTED_DOCS_ALIGNMENT_FILES.has(file))
      ) {
        continue;
      }
      const isTrustedDesignSubject = commit.subject.startsWith(TRUSTED_DESIGN_COMMIT_PREFIX);
      if (isTrustedDesignSubject && commit.files.every((file) => isTrustedDesignStudioCommitPath(file))) {
        continue;
      }
      const trustedSubject = TRUSTED_STORE_ASSET_COMMIT_SUBJECTS.has(commit.subject);
      if (
        trustedSubject &&
        commit.files.every((file) => isTrustedStoreAssetCommitPath(file, customExpoIconPaths, configuredScreenshotDir))
      ) {
        continue;
      }
      for (const file of commit.files) {
        if (isTrustedDesignSubject) {
          if (!isTrustedDesignStudioCommitPath(file)) nonAccepted.push(file);
        } else if (trustedSubject) {
          if (!isTrustedStoreAssetCommitPath(file, customExpoIconPaths, configuredScreenshotDir)) nonAccepted.push(file);
        } else if (!isSeatMemoryRelativePathAllowed(file)) {
          nonAccepted.push(file);
        }
      }
    }
    if (nonAccepted.length > 0) {
      const uniqueNonAccepted = [...new Set(nonAccepted)];
      return {
        ok: false,
        code: "head-not-accepted",
        message: `HEAD has unaccepted product changes since the last landing: ${uniqueNonAccepted.slice(0, 5).join(", ")}`,
      };
    }
  }

  return { ok: true, branch: checkedOutBranch, commit: headCommit };
}

export async function releaseProject(input: ReleaseProjectInput): Promise<ReleaseProjectResult> {
  return trackRelease(input.stateDir, input.projectSlug, phase =>
    withHostExecution("release", job => {
      const runner = input.runner ?? builtinVaultRunner;
      return publish({ ...input, runner: call => {
        job.scanDescendants();
        return runner({ ...call, env: { ...call.env, ...job.env } });
      } }, phase);
    }));
}

async function publish(input: ReleaseProjectInput, phase: (name: "Tagging" | "Pushing branch" | "Pushing tag" | "Publishing GitHub release") => void): Promise<ReleaseProjectResult> {
  const runner = input.runner ?? builtinVaultRunner;
  const cleanVersion = normalizeVersion(input.version);
  if (!SEMVER_PATTERN.test(cleanVersion)) {
    return {
      ok: false,
      step: "preconditions",
      code: "invalid-release-version",
      message: `invalid semver version "${input.version}" — expected X.Y.Z`,
    };
  }
  const tag = `v${cleanVersion}`;

  const preFail = (code: string, message: string): ReleaseProjectResult => ({
    ok: false,
    step: "preconditions",
    code,
    message,
  });

  // 1. Release mode & pending Request
  const settings = readReleaseSettings(input.stateDir, input.projectSlug);
  if (settings.mode === "off") {
    return preFail("release-not-granted", "Release mode is off for this Project; the Owner must enable on-request or auto in Project settings.");
  }
  const pending = readReleaseRequest(input.stateDir, input.projectSlug);
  if (settings.mode === "on-request" && pending === undefined) {
    return preFail("no-release-intent", "Release mode is on-request and there is no pending Release request from the Owner.");
  }
  if (pending !== undefined && pending.version !== undefined && normalizeVersion(pending.version) !== cleanVersion) {
    return preFail(
      "version-mismatch",
      `pending Release request pins version ${pending.version}, which does not match requested ${cleanVersion}`,
    );
  }

  const context = {stateDir:input.stateDir,slug:input.projectSlug,root:input.projectRoot};
  const readiness = (head?:string) => requirementBlock({...context,events:input.factory.ledger.events},"publish",head);
  const blocked=readiness();
  if(blocked) return preFail("requirements-not-ready",blocked);
  const requirementRevisions=receiptRevisions(input.stateDir,input.projectSlug,"publish");
  let managed: ReturnType<typeof integrationTarget>;
  try {
    managed = integrationTarget(context);
    if (managed) {
      if (settings.branch && settings.branch !== managed.branch) return preFail("branch-mismatch","The configured branch differs from the integration target.");
      await checkUpstream(context,managed);
      const proof = requireCheckpoint(input.factory,managed);
      if (proof.task.startsWith("release-check-") && !input.factory.ledger.eventsFor(proof.task).some(
        e => e.event === "attempt_accepted" && e.attempt === proof.attempt && e.landing !== "pending-conflict"))
        return preFail("integration-not-ready", "Wait for the release checkpoint verdict and acceptance.");
      input = {...input,projectRoot:managed.path};
    }
  } catch (err) {
    return preFail("integration-not-ready",err instanceof Error ? err.message : "Check integration.");
  }

  // 2. origin exists
  const originRes = await runCli(runner, "git", ["remote", "get-url", "origin"], input.projectRoot);
  if (!originRes.ok || originRes.stdout.trim() === "") {
    return preFail("no-origin", "Project has no `origin` remote — publish it to GitHub from the panel first.");
  }

  // 3–5. Repo clean, non-detached, no running gate, accepted HEAD
  const integrity = await checkRepoReleaseIntegrity({ factory: input.factory, projectRoot: input.projectRoot, runner });
  if (!integrity.ok) {
    return preFail(integrity.code, integrity.message);
  }
  const checkedOutBranch = integrity.branch;
  const headCommit = integrity.commit;

  // 6. CHANGELOG.md, if present, has ## [x.y.z]
  let notes: string | undefined;
  const changelogPath = join(input.projectRoot, "CHANGELOG.md");
  if (existsSync(changelogPath)) {
    const changelogText = readFileSync(changelogPath, "utf8");
    notes = extractChangelogSection(changelogText, cleanVersion);
    if (notes === undefined) {
      return preFail("changelog-missing-section", `CHANGELOG.md exists but has no \`## [${cleanVersion}]\` section.`);
    }
  }

  // 7. In auto mode, product paths must have changed since the last v* tag
  if (settings.mode === "auto") {
    const tagsRes = await runCli(runner, "git", ["tag", "--list", "v*", "--merged", headCommit, "--sort=-v:refname"], input.projectRoot);
    const prevTag = tagsRes.ok
      ? tagsRes.stdout.split(/\r?\n/).map((t) => t.trim()).find((t) => t !== "" && t !== tag)
      : undefined;
    let changedFiles: string[] = [];
    if (prevTag !== undefined) {
      const diffRes = await runCli(runner, "git", ["diff", "--name-only", `${prevTag}..${headCommit}`], input.projectRoot);
      if (diffRes.ok) {
        changedFiles = diffRes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      }
    } else {
      const lsRes = await runCli(runner, "git", ["ls-files"], input.projectRoot);
      if (lsRes.ok) {
        changedFiles = lsRes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      }
    }
    const productChanges = changedFiles.filter((file) => !isSeatMemoryRelativePathAllowed(file));
    if (productChanges.length === 0) {
      return preFail(
        "nothing-to-release",
        prevTag !== undefined
          ? `no product changes landed since tag ${prevTag}`
          : "no product changes exist to release",
      );
    }
  }

  if (managed && headCommit!==managed.head) return preFail("base-moved","Integration moved during release preflight.");
  const branch = managed?.branch ?? await resolveEffectiveBranch(runner, input.projectRoot, settings.branch, checkedOutBranch);
  const skipped: string[] = [];

  const recordStepFailure = (step: Exclude<ReleaseStep, "preconditions">, code: string, message: string): ReleaseProjectResult => {
    input.factory.ledger.append({
      event: "release_failed",
      version: cleanVersion,
      step,
      code,
      detail: message,
    });
    return { ok: false, step, code, message };
  };

  phase("Tagging");
  // Step 1: annotated tag vX.Y.Z on HEAD
  const verifyLocalTag = await runCli(runner, "git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], input.projectRoot);
  if (verifyLocalTag.ok && verifyLocalTag.stdout.trim() !== "") {
    const taggedCommitRes = await runCli(runner, "git", ["rev-list", "-n", "1", tag], input.projectRoot);
    const taggedCommit = taggedCommitRes.ok ? taggedCommitRes.stdout.trim() : "";
    if (taggedCommit === headCommit) {
      skipped.push("tag");
    } else {
      return recordStepFailure("tag", "tag-conflict", `tag ${tag} already exists on commit ${taggedCommit || "unknown"}, not HEAD (${headCommit})`);
    }
  } else {
    if (readiness(headCommit)) return preFail("requirements-not-ready","Recheck requirements before publication.");
    let tagRes = await runCli(runner, "git", ["tag", "-a", tag, "-m", `Release ${tag}`, ...(managed ? [headCommit] : [])], input.projectRoot);
    if (!tagRes.ok && IDENTITY_ERROR_PATTERN.test(tagRes.message)) {
      if (readiness(headCommit)) return preFail("requirements-not-ready","Recheck requirements before publication.");
      tagRes = await runCli(
        runner,
        "git",
        ["-c", "user.name=Factory", "-c", "user.email=factory@local", "tag", "-a", tag, "-m", `Release ${tag}`, ...(managed ? [headCommit] : [])],
        input.projectRoot,
      );
    }
    if (!tagRes.ok) {
      return recordStepFailure("tag", "tag-conflict", `failed to create tag ${tag}: ${tagRes.message}`);
    }
  }

  phase("Pushing branch");
  // Step 2: fast-forward push HEAD to Release branch on origin
  const remoteBranchRes = await runCli(runner, "git", ["ls-remote", "--heads", "origin", `refs/heads/${branch}`], input.projectRoot);
  const remoteBranchSha = remoteBranchRes.ok
    ? remoteBranchRes.stdout.trim().split(/\s+/)[0] ?? ""
    : "";
  if (remoteBranchSha === headCommit) {
    skipped.push("push-branch");
  } else {
    if (readiness(headCommit)) return preFail("requirements-not-ready","Recheck requirements before publication.");
    const pushBranchRes = await runCli(runner, "git", ["push", "origin", `${managed ? headCommit : "HEAD"}:refs/heads/${branch}`], input.projectRoot);
    if (!pushBranchRes.ok) {
      const code = NON_FF_ERROR_PATTERN.test(pushBranchRes.message) ? "release-not-fast-forward" : "push-rejected";
      return recordStepFailure("push-branch", code, `failed to push HEAD to ${branch}: ${pushBranchRes.message}`);
    }
  }

  phase("Pushing tag");
  // Step 3: push tag to origin
  const remoteTagRes = await runCli(
    runner,
    "git",
    ["ls-remote", "--tags", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`],
    input.projectRoot,
  );
  let remoteTagCommit = "";
  if (remoteTagRes.ok && remoteTagRes.stdout.trim() !== "") {
    const lines = remoteTagRes.stdout.trim().split(/\r?\n/);
    const peeled = lines.find((line) => line.endsWith("^{}"));
    const chosen = peeled ?? lines[0];
    remoteTagCommit = chosen?.trim().split(/\s+/)[0] ?? "";
  }
  if (remoteTagCommit !== "") {
    if (remoteTagCommit === headCommit) {
      skipped.push("push-tag");
    } else {
      return recordStepFailure(
        "push-tag",
        "tag-conflict",
        `remote tag ${tag} already exists on commit ${remoteTagCommit}, not HEAD (${headCommit})`,
      );
    }
  } else {
    if (readiness(headCommit)) return preFail("requirements-not-ready","Recheck requirements before publication.");
    const pushTagRes = await runCli(runner, "git", ["push", "origin", `refs/tags/${tag}`], input.projectRoot);
    if (!pushTagRes.ok) {
      const code = /already exists|cannot lock ref/i.test(pushTagRes.message) ? "tag-conflict" : "push-rejected";
      return recordStepFailure("push-tag", code, `failed to push tag ${tag}: ${pushTagRes.message}`);
    }
  }

  phase("Publishing GitHub release");
  // Step 4: gh release create
  let releaseUrl: string | null = null;
  const viewRes = await runCli(runner, "gh", ["release", "view", tag, "--json", "url"], input.projectRoot);
  if (viewRes.ok) {
    skipped.push("github-release");
    try {
      const parsed = JSON.parse(viewRes.stdout) as { url?: unknown };
      if (typeof parsed.url === "string" && parsed.url.trim() !== "") {
        releaseUrl = parsed.url.trim();
      }
    } catch {
      // ignore unparseable URL
    }
  } else if (isGhMissingError(viewRes.error)) {
    return recordStepFailure("github-release", "gh-unavailable", `gh CLI is unavailable: ${viewRes.message}`);
  } else if (isGhUnauthenticatedError(viewRes.error)) {
    return recordStepFailure("github-release", "gh-unauthenticated", `gh CLI is not authenticated: ${viewRes.message}`);
  } else {
    const createArgs = [
      "release",
      "create",
      tag,
      "--title",
      tag,
      ...(notes !== undefined ? ["--notes", notes] : ["--generate-notes"]),
    ];
    if (readiness(headCommit)) return preFail("requirements-not-ready","Recheck requirements before publication.");
    const createRes = await runCli(runner, "gh", createArgs, input.projectRoot);
    if (!createRes.ok) {
      const code = isGhMissingError(createRes.error)
        ? "gh-unavailable"
        : isGhUnauthenticatedError(createRes.error)
          ? "gh-unauthenticated"
          : "release-create-failed";
      return recordStepFailure("github-release", code, `gh release create failed: ${createRes.message}`);
    }
    const urlLine = createRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("http"))
      .at(-1);
    releaseUrl = urlLine ?? null;
  }

  clearReleaseRequest(input.stateDir, input.projectSlug);
  input.factory.ledger.append({
    event: "release_published",
    projectSlug:input.projectSlug, requirementRevisions,
    version: cleanVersion,
    tag,
    commit: headCommit,
    branch,
    url: releaseUrl,
    mode: settings.mode,
    skipped,
  });

  const storeSettings = readStoreReleaseSettings(input.stateDir, input.projectSlug);
  const isMobileProject =
    detectMobilePlatforms(input.projectRoot).length > 0 ||
    existsSync(join(input.projectRoot, ".store-release", "manifest.json"));
  const storeReleaseAutoStaging = storeSettings.mode === "auto-staging" && isMobileProject;

  return {
    ok: true,
    version: cleanVersion,
    tag,
    commit: headCommit,
    branch,
    url: releaseUrl,
    mode: settings.mode,
    skipped,
    ...(storeReleaseAutoStaging ? { storeReleaseAutoStaging: true } : {}),
  };
}
