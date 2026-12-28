import { execFile } from "node:child_process";
import { execFileSync } from "node:child_process";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { isFactoryInfrastructureProcess } from "./process-policy.ts";
import { resolveProject, syncLegacyScratchNotebook } from "./project.ts";
import { hydrateTaskWorktree } from "./worktree-policy.ts";
import { PACKAGE_LOCKFILES, scopeCoversFile } from "./scope-policy.ts";
export { scopeCoversFile, scopeRecoveryCommands, normalizeScopePath } from "./scope-policy.ts";

const execFileAsync = promisify(execFile);

/** Git plumbing calls are facts about the workspace, so they get their own short leash. */
const GIT_TIMEOUT_MS = 10_000;
/** Failure reasons become gate notes; keep them one glance long. */
const REASON_MAX_CHARS = 200;

export type CommitResolution =
  | { ok: true; full: string }
  | { ok: false; reason: string };

export type TreeCheck =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * Resolves the Agent's claimed sha to one full commit object — ADR 0002: the
 * Verdict is about the claimed commit, never about whatever is on disk. An
 * empty, unknown, or ambiguous sha resolves to nothing; the caller turns that
 * into a red Verdict, never a fallback to HEAD.
 */
export function resolveClaimedCommit(cwd: string, sha: string): Promise<CommitResolution> {
  const claimed = sha.trim();
  if (claimed === "") {
    return Promise.resolve({ ok: false, reason: "claimed sha is empty" });
  }
  return git(cwd, ["rev-parse", "--verify", `${claimed}^{commit}`]).then(
    ({ stdout }) => {
      const full = stdout.trim();
      // A ref like a branch name also resolves; only a 40-hex object id attests a commit.
      if (!/^[0-9a-f]{40}$/i.test(full)) {
        return { ok: false as const, reason: cap(`"${claimed}" does not resolve to a commit object`) };
      }
      return { ok: true as const, full };
    },
    (err: unknown) => ({ ok: false as const, reason: cap(`"${claimed}" cannot be resolved: ${gitDetail(err)}`) }),
  );
}


const DEPENDENCY_STAGING_ROOT_PREFIX = ".factory-dependencies-";
const DEPENDENCY_STAGING_GIT_PREFIX = "factory-dependencies-";
const UNTRACKED_ARTIFACT_EXCLUDES = [
  "node_modules",
  "playwright-report",
  "test-results",
  "coverage",
  ".nyc_output",
  "*-snapshots",
  "supabase/.temp",
  `${DEPENDENCY_STAGING_ROOT_PREFIX}*`,
] as const;

export function untrackedExcludePathspecs(): string[] {
  return UNTRACKED_ARTIFACT_EXCLUDES.map((directory) => `:(top,exclude,glob)**/${directory}/**`);
}

export function isUntrackedInstallArtifact(porcelainLine: string): boolean {
  if (!porcelainLine.startsWith("?? ")) return false;
  const rel = porcelainLine
    .slice(3)
    .trim()
    .replace(/^"(.*)"$/, "$1");
  if (
    rel === "node_modules" ||
    rel === "node_modules/" ||
    rel.endsWith("/node_modules") ||
    rel.endsWith("/node_modules/")
  ) {
    return true;
  }
  const segments = rel.replace(/\/$/, "").split("/");
  const directorySegments = rel.endsWith("/") ? segments : segments.slice(0, -1);
  if (directorySegments.some((name) => name.startsWith(DEPENDENCY_STAGING_ROOT_PREFIX))) {
    return true;
  }
  const directories = segments.slice(0, -1);
  if (directories.some((name) => ["playwright-report", "test-results", "coverage", ".nyc_output"].includes(name) || name.endsWith("-snapshots"))) {
    return true;
  }
  if (directorySegments.some((name, idx) => name === "supabase" && directorySegments[idx + 1] === ".temp")) {
    return true;
  }
  const slashIdx = rel.lastIndexOf("/");
  const baseName = slashIdx === -1 ? rel : rel.slice(slashIdx + 1);
  return PACKAGE_LOCKFILES.has(baseName);
}

const COMMITTABLE_SEAT_ROOT_FILES = new Set([
  "AGENTS.md",
  "CLAUDE.md",
  "CONTEXT.md",
  "ARCHITECTURE.md",
  "GLOSSARY.md",
  ".gitignore",
  ".worktreeinclude",
  ".paseo-factory/manifest.json",
]);

function normalizeSafeRepoRelativePath(rawPath: string): string | null {
  let normalized = rawPath.trim().replace(/^"(.*)"$/, "$1").replace(/\\/g, "/");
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

export function isCommittableSeatDocPath(relativePath: string): boolean {
  let normalized = relativePath.trim().replace(/^"(.*)"$/, "$1");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  if (normalized === "" || normalized.startsWith("/") || normalized.split("/").includes("..")) return false;
  if (COMMITTABLE_SEAT_ROOT_FILES.has(normalized)) return true;
  if (normalized === "docs" || normalized.startsWith("docs/")) return true;
  return false;
}

export function findDirtyNonSeatDocPaths(
  projectRoot: string,
): { ok: true; dirtyPaths: string[] } | { ok: false; error: string } {
  const tracked = gitIn(projectRoot, ["status", "--porcelain", "--untracked-files=no"]);
  if (tracked.error !== undefined || tracked.status !== 0) {
    return {
      ok: false,
      error: cap(`could not inspect tracked status: ${firstLine(tracked.stderr ?? tracked.error?.message ?? "")}`),
    };
  }
  const expanded = gitIn(projectRoot, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    ":(top,glob)**",
    ...untrackedExcludePathspecs(),
  ]);
  if (expanded.error !== undefined || expanded.status !== 0) {
    return {
      ok: false,
      error: cap(`could not inspect untracked status: ${firstLine(expanded.stderr ?? expanded.error?.message ?? "")}`),
    };
  }
  const untracked = expanded.stdout.split("\n").filter((line) => line.startsWith("?? "));
  const lines = [tracked.stdout.trimEnd(), ...untracked]
    .filter(Boolean)
    .join("\n")
    .split("\n")
    .filter((line) => line.trim() !== "" && !isUntrackedInstallArtifact(line));
  const dirty: string[] = [];
  for (const line of lines) {
    const raw = line.slice(3).trim();
    const parts = raw.includes(" -> ") ? raw.split(" -> ").map((p) => p.trim()) : [raw];
    for (const part of parts) {
      const clean = part.replace(/^"(.*)"$/, "$1");
      if (!isCommittableSeatDocPath(clean)) {
        dirty.push(clean);
      }
    }
  }
  return { ok: true, dirtyPaths: [...new Set(dirty)] };
}

export type CommitStoreAssetsResult =
  | { ok: true; committed: true; commitSha: string; committedPaths: string[] }
  | { ok: true; committed: false; reason: "nothing-to-commit"; headSha?: string }
  | {
      ok: false;
      committed: false;
      reason: "unrelated-dirty-files" | "git-error";
      blockedPaths?: string[];
      message: string;
    };

export interface CommitStoreAssetsOptions {
  commitMessage?: string;
  excludePaths?: ReadonlySet<string>;
}

const DEFAULT_STORE_ASSETS_COMMIT_MESSAGE = "chore(store-assets): approve Store Asset Studio assets";

export const EPHEMERAL_STORE_RELEASE_DIRS = [
  ".store-release/build",
  ".store-release/screenshots/framed",
  ".store-release/screenshots/staged",
  ".store-release/screenshots/preview",
] as const;

const FORBIDDEN_STORE_ASSET_SECRET_PATTERN =
  /\.(?:jks|keystore|p8|p12|key|pem|mobileprovision)$|(?:^|\/)(?:service-account[^/]*\.json|google-services\.json|GoogleService-Info\.plist|keystore\.properties)$/i;

/** Returns true for ephemeral `.store-release/` render/build outputs or credential files that must never be committed. */
export function isDisallowedStoreAssetPath(normalizedPath: string): boolean {
  for (const dir of EPHEMERAL_STORE_RELEASE_DIRS) {
    if (normalizedPath === dir || normalizedPath.startsWith(`${dir}/`)) return true;
  }
  return FORBIDDEN_STORE_ASSET_SECRET_PATTERN.test(normalizedPath);
}

function matchingEphemeralStoreReleaseDir(normalizedPath: string): (typeof EPHEMERAL_STORE_RELEASE_DIRS)[number] | null {
  for (const dir of EPHEMERAL_STORE_RELEASE_DIRS) {
    if (normalizedPath === dir || normalizedPath.startsWith(`${dir}/`)) return dir;
  }
  return null;
}

function ensureRootGitignoreEntries(projectRoot: string, entries: readonly string[]): boolean {
  if (entries.length === 0) return false;
  const gitignorePath = join(projectRoot, ".gitignore");
  const existingRaw = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : "";
  const eol = existingRaw.includes("\r\n") ? "\r\n" : "\n";
  const normalizeEntry = (line: string) => line.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  const existingNormalized = new Set(
    existingRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
      .map(normalizeEntry),
  );
  const missing = entries.filter((entry) => !existingNormalized.has(normalizeEntry(entry)));
  if (missing.length === 0) return false;
  let prefix = existingRaw;
  if (prefix.length > 0 && !prefix.endsWith("\n")) {
    prefix += eol;
  }
  writeFileSync(gitignorePath, `${prefix}${missing.join(eol)}${eol}`, "utf8");
  return true;
}

/**
 * Lists tracked dirty paths (relative POSIX paths) on `<project-root>` using
 * NUL-delimited `git status --porcelain -z --untracked-files=no`. Returns `null`
 * if git fails.
 */
export function listTrackedDirtyPathsOnRoot(projectRoot: string): Set<string> | null {
  const res = gitIn(projectRoot, ["status", "--porcelain", "-z", "--untracked-files=no"]);
  if (res.error !== undefined || res.status !== 0) return null;
  const dirty = new Set<string>();
  const tokens = res.stdout.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.length < 4) continue;
    const statusX = token[0];
    const statusY = token[1];
    const norm = normalizeSafeRepoRelativePath(token.slice(3));
    if (norm !== null) dirty.add(norm);
    if (statusX === "R" || statusX === "C" || statusY === "R" || statusY === "C") {
      i += 1;
      const origToken = tokens[i];
      if (origToken !== undefined && origToken.length > 0) {
        const origNorm = normalizeSafeRepoRelativePath(origToken);
        if (origNorm !== null) dirty.add(origNorm);
      }
    }
  }
  return dirty;
}

function isEphemeralStoreBuildMutationPath(relPath: string, pbxprojOnly: boolean): boolean {
  if (/(?:^|\/)[^/]+\.xcodeproj\/project\.pbxproj$/.test(relPath)) return true;
  if (pbxprojOnly) return false;
  return (
    /(?:^|\/)Info\.plist$/.test(relPath) ||
    /^(?:android\/)?app\/build\.gradle(?:\.kts)?$/.test(relPath)
  );
}

/**
 * Defense-in-depth rollback for ephemeral store-build version mutations left
 * behind on `<project-root>` by a `local` `release-lab` run (e.g. after SIGKILL
 * timeout or an older runner binary). Never touches paths that were already
 * dirty before the run, and skips rollback if `HEAD` moved during the run.
 */
export function restoreEphemeralStoreBuildMutationsOnRoot(
  projectRoot: string,
  opts: {
    preExistingDirtyPaths: ReadonlySet<string>;
    headBefore?: string;
    pbxprojOnly?: boolean;
  },
): { restoredPaths: string[] } {
  if (opts.headBefore !== undefined && headCommitSync(projectRoot) !== opts.headBefore) {
    return { restoredPaths: [] };
  }
  const currentDirty = listTrackedDirtyPathsOnRoot(projectRoot);
  if (currentDirty === null || currentDirty.size === 0) {
    return { restoredPaths: [] };
  }
  const pbxprojOnly = opts.pbxprojOnly === true;
  const matched = [...currentDirty]
    .filter((p) => !opts.preExistingDirtyPaths.has(p) && isEphemeralStoreBuildMutationPath(p, pbxprojOnly))
    .sort();
  if (matched.length === 0) {
    return { restoredPaths: [] };
  }
  const checkout = gitIn(projectRoot, ["checkout", "HEAD", "--", ...matched]);
  if (checkout.error !== undefined || checkout.status !== 0) {
    return { restoredPaths: [] };
  }
  return { restoredPaths: matched };
}

/**
 * Trusted server-side auto-commit for Store Asset Studio exports on
 * `<project-root>` (ADR 0094). Validates that 100% of dirty/untracked paths
 * (ignoring untracked install/test artifacts via `isUntrackedInstallArtifact`)
 * belong to `.gitignore`, `.store-release/**`, or sanitized `allowedRelPaths`.
 * Fails closed without staging or committing if any unrelated file or
 * `.scratch/**` path is dirty.
 */
export function commitApprovedStoreAssetsOnRoot(
  projectRoot: string,
  allowedRelPaths?: readonly string[],
  opts?: CommitStoreAssetsOptions,
): CommitStoreAssetsResult {
  try {
    const sanitizedAllowed = new Set<string>();
    if (allowedRelPaths !== undefined) {
      for (const entry of allowedRelPaths) {
        if (typeof entry !== "string") continue;
        const norm = normalizeSafeRepoRelativePath(entry);
        if (norm !== null) sanitizedAllowed.add(norm);
      }
    }

    const tracked = gitIn(projectRoot, ["status", "--porcelain", "--untracked-files=no"]);
    if (tracked.error !== undefined || tracked.status !== 0) {
      return {
        ok: false,
        committed: false,
        reason: "git-error",
        message: cap(`could not inspect tracked status: ${firstLine(tracked.stderr ?? tracked.error?.message ?? "")}`),
      };
    }
    const expanded = gitIn(projectRoot, [
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--",
      ":(top,glob)**",
      ...untrackedExcludePathspecs(),
    ]);
    if (expanded.error !== undefined || expanded.status !== 0) {
      return {
        ok: false,
        committed: false,
        reason: "git-error",
        message: cap(`could not inspect untracked status: ${firstLine(expanded.stderr ?? expanded.error?.message ?? "")}`),
      };
    }

    const untracked = expanded.stdout.split("\n").filter((line) => line.startsWith("?? "));
    const lines = [tracked.stdout.trimEnd(), ...untracked]
      .filter(Boolean)
      .join("\n")
      .split("\n")
      .filter((line) => line.trim() !== "" && !isUntrackedInstallArtifact(line));
    if (lines.length === 0) {
      const headSha = headCommitSync(projectRoot);
      return {
        ok: true,
        committed: false,
        reason: "nothing-to-commit",
        ...(headSha !== undefined ? { headSha } : {}),
      };
    }

    const pathsToCommit: string[] = [];
    const pathsToAdd: string[] = [];
    const blockedPaths: string[] = [];
    const ephemeralUntrackedDirs = new Set<string>();
    for (const line of lines) {
      if (line.startsWith("?? ")) {
        const clean = line.slice(3).trim().replace(/^"(.*)"$/, "$1");
        const norm = normalizeSafeRepoRelativePath(clean);
        if (norm !== null && !FORBIDDEN_STORE_ASSET_SECRET_PATTERN.test(norm)) {
          const ephDir = matchingEphemeralStoreReleaseDir(norm);
          if (ephDir !== null) {
            ephemeralUntrackedDirs.add(`${ephDir}/`);
            continue;
          }
        }
      }
      const raw = line.slice(3).trim();
      const isRename = raw.includes(" -> ");
      const parts = isRename ? raw.split(" -> ").map((p) => p.trim()) : [raw];
      const normalizedParts: string[] = [];
      let lineAllowed = true;
      for (const part of parts) {
        const clean = part.replace(/^"(.*)"$/, "$1");
        const norm = normalizeSafeRepoRelativePath(clean);
        const allowed =
          norm !== null &&
          !isDisallowedStoreAssetPath(norm) &&
          !opts?.excludePaths?.has(norm) &&
          (norm === ".gitignore" ||
            norm === ".store-release" ||
            norm.startsWith(".store-release/") ||
            sanitizedAllowed.has(norm));
        if (!allowed) {
          lineAllowed = false;
          blockedPaths.push(norm ?? clean);
        } else {
          normalizedParts.push(norm);
        }
      }
      if (lineAllowed && normalizedParts.length > 0) {
        if (isRename && normalizedParts.length === 2) {
          pathsToCommit.push(normalizedParts[0]!, normalizedParts[1]!);
          pathsToAdd.push(normalizedParts[1]!);
          if (existsSync(join(projectRoot, normalizedParts[0]!))) {
            pathsToAdd.push(normalizedParts[0]!);
          }
        } else {
          for (const norm of normalizedParts) {
            pathsToCommit.push(norm);
            pathsToAdd.push(norm);
          }
        }
      }
    }

    if (ephemeralUntrackedDirs.size > 0) {
      if (opts?.excludePaths?.has(".gitignore")) {
        blockedPaths.push(".gitignore");
      } else {
        const gitignorePath = join(projectRoot, ".gitignore");
        if (existsSync(gitignorePath) && lstatSync(gitignorePath).isSymbolicLink()) {
          blockedPaths.push(".gitignore");
        }
      }
    }

    if (blockedPaths.length > 0) {
      const uniqueBlocked = [...new Set(blockedPaths)];
      return {
        ok: false,
        committed: false,
        reason: "unrelated-dirty-files",
        blockedPaths: uniqueBlocked,
        message: cap(`refused store asset auto-commit: unrelated dirty files (${uniqueBlocked.slice(0, 5).join(", ")})`),
      };
    }

    if (ephemeralUntrackedDirs.size > 0) {
      const gitignoreUpdated = ensureRootGitignoreEntries(projectRoot, [...ephemeralUntrackedDirs].sort());
      if (gitignoreUpdated) {
        pathsToCommit.push(".gitignore");
        pathsToAdd.push(".gitignore");
      }
    }

    const uniqueCommitPaths = [...new Set(pathsToCommit)];
    const uniqueAddPaths = [...new Set(pathsToAdd)];
    if (uniqueCommitPaths.length === 0) {
      const headSha = headCommitSync(projectRoot);
      return {
        ok: true,
        committed: false,
        reason: "nothing-to-commit",
        ...(headSha !== undefined ? { headSha } : {}),
      };
    }

    if (uniqueAddPaths.length > 0) {
      const added = gitIn(projectRoot, ["add", "-A", "--", ...uniqueAddPaths]);
      if (added.error !== undefined || added.status !== 0) {
        return {
          ok: false,
          committed: false,
          reason: "git-error",
          message: cap(`git add failed for store assets: ${firstLine(added.stderr ?? added.error?.message ?? "")}`),
        };
      }
    }

    const diffCached = gitIn(projectRoot, ["diff", "--cached", "--quiet", "--", ...uniqueCommitPaths]);
    const hasWorktreeDiff = gitIn(projectRoot, ["diff", "--quiet", "--", ...uniqueCommitPaths]);
    if (diffCached.status === 0 && hasWorktreeDiff.status === 0) {
      const headSha = headCommitSync(projectRoot);
      return {
        ok: true,
        committed: false,
        reason: "nothing-to-commit",
        ...(headSha !== undefined ? { headSha } : {}),
      };
    }

    const customMsg = opts?.commitMessage?.trim();
    const commitMessage =
      customMsg !== undefined && customMsg !== "" ? customMsg : DEFAULT_STORE_ASSETS_COMMIT_MESSAGE;
    const hasConfiguredAuthor =
      (process.env.GIT_AUTHOR_NAME?.trim() ||
        gitIn(projectRoot, ["config", "--get", "user.name"]).stdout.trim()) !== "" &&
      (process.env.GIT_AUTHOR_EMAIL?.trim() ||
        gitIn(projectRoot, ["config", "--get", "user.email"]).stdout.trim()) !== "";
    let committed = hasConfiguredAuthor
      ? gitIn(projectRoot, ["commit", "-m", commitMessage, "--", ...uniqueCommitPaths])
      : gitIn(projectRoot, [
          "-c",
          "user.name=Paseo Factory",
          "-c",
          "user.email=factory@paseo.local",
          "commit",
          "-m",
          commitMessage,
          "--",
          ...uniqueCommitPaths,
        ]);
    if (hasConfiguredAuthor && committed.status !== 0) {
      committed = gitIn(projectRoot, [
        "-c",
        "user.name=Paseo Factory",
        "-c",
        "user.email=factory@paseo.local",
        "commit",
        "-m",
        commitMessage,
        "--",
        ...uniqueCommitPaths,
      ]);
    }
    if (committed.error !== undefined || committed.status !== 0) {
      return {
        ok: false,
        committed: false,
        reason: "git-error",
        message: cap(`git commit failed for store assets: ${firstLine(committed.stderr ?? committed.error?.message ?? "")}`),
      };
    }

    const commitSha = headCommitSync(projectRoot);
    if (commitSha === undefined) {
      return {
        ok: false,
        committed: false,
        reason: "git-error",
        message: "git commit succeeded but HEAD could not be resolved",
      };
    }
    return {
      ok: true,
      committed: true,
      commitSha,
      committedPaths: uniqueCommitPaths,
    };
  } catch (err) {
    return {
      ok: false,
      committed: false,
      reason: "git-error",
      message: cap(`store asset auto-commit error: ${gitDetail(err)}`),
    };
  }
}

export const DEFAULT_DESIGN_STUDIO_COMMIT_MESSAGE = "chore(design): update Factory Design Studio files";

/**
 * Safely auto-commits dirty/untracked files strictly inside `design/` on
 * `<project-root>` for Factory Design Studio (`approve`, `request-changes`,
 * `brand-style`, `adopt`, `discard-draft`). Fails closed without staging or
 * committing if ANY file outside `design/` (or any `.scratch/**` / secret path)
 * is dirty.
 */
export function commitDesignStudioFilesOnRoot(
  projectRoot: string,
  opts?: { commitMessage?: string },
): CommitStoreAssetsResult {
  try {
    const tracked = gitIn(projectRoot, ["status", "--porcelain", "--untracked-files=no"]);
    if (tracked.error !== undefined || tracked.status !== 0) {
      return {
        ok: false,
        committed: false,
        reason: "git-error",
        message: cap(`could not inspect tracked status: ${firstLine(tracked.stderr ?? tracked.error?.message ?? "")}`),
      };
    }
    const expanded = gitIn(projectRoot, [
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--",
      ":(top,glob)**",
      ...untrackedExcludePathspecs(),
    ]);
    if (expanded.error !== undefined || expanded.status !== 0) {
      return {
        ok: false,
        committed: false,
        reason: "git-error",
        message: cap(`could not inspect untracked status: ${firstLine(expanded.stderr ?? expanded.error?.message ?? "")}`),
      };
    }

    const untracked = expanded.stdout.split("\n").filter((line) => line.startsWith("?? "));
    const lines = [tracked.stdout.trimEnd(), ...untracked]
      .filter(Boolean)
      .join("\n")
      .split("\n")
      .filter((line) => line.trim() !== "" && !isUntrackedInstallArtifact(line));
    if (lines.length === 0) {
      const headSha = headCommitSync(projectRoot);
      return {
        ok: true,
        committed: false,
        reason: "nothing-to-commit",
        ...(headSha !== undefined ? { headSha } : {}),
      };
    }

    const pathsToCommit: string[] = [];
    const pathsToAdd: string[] = [];
    const blockedPaths: string[] = [];
    for (const line of lines) {
      const raw = line.slice(3).trim();
      const isRename = raw.includes(" -> ");
      const parts = isRename ? raw.split(" -> ").map((p) => p.trim()) : [raw];
      const normalizedParts: string[] = [];
      let lineAllowed = true;
      for (const part of parts) {
        const clean = part.replace(/^"(.*)"$/, "$1");
        const norm = normalizeSafeRepoRelativePath(clean);
        const allowed =
          norm !== null &&
          !FORBIDDEN_STORE_ASSET_SECRET_PATTERN.test(norm) &&
          !norm.startsWith(".scratch/") &&
          norm !== ".scratch" &&
          (norm === "design" || norm.startsWith("design/"));
        if (!allowed) {
          lineAllowed = false;
          blockedPaths.push(norm ?? clean);
        } else {
          const full = join(projectRoot, norm);
          if (existsSync(full) && lstatSync(full).isSymbolicLink()) {
            lineAllowed = false;
            blockedPaths.push(norm);
          } else {
            normalizedParts.push(norm);
          }
        }
      }
      if (lineAllowed && normalizedParts.length > 0) {
        for (const norm of normalizedParts) {
          pathsToCommit.push(norm);
          if (existsSync(join(projectRoot, norm)) || !isRename) {
            pathsToAdd.push(norm);
          }
        }
      }
    }

    if (blockedPaths.length > 0) {
      const uniqueBlocked = [...new Set(blockedPaths)];
      return {
        ok: false,
        committed: false,
        reason: "unrelated-dirty-files",
        blockedPaths: uniqueBlocked,
        message: cap(`refused design studio auto-commit: unrelated dirty files (${uniqueBlocked.slice(0, 5).join(", ")})`),
      };
    }

    const uniqueCommitPaths = [...new Set(pathsToCommit)];
    const uniqueAddPaths = [...new Set(pathsToAdd)];
    if (uniqueCommitPaths.length === 0) {
      const headSha = headCommitSync(projectRoot);
      return {
        ok: true,
        committed: false,
        reason: "nothing-to-commit",
        ...(headSha !== undefined ? { headSha } : {}),
      };
    }

    const added = gitIn(projectRoot, ["add", "-A", "--", ...uniqueAddPaths]);
    if (added.error !== undefined || added.status !== 0) {
      return {
        ok: false,
        committed: false,
        reason: "git-error",
        message: cap(`git add failed for design files: ${firstLine(added.stderr ?? added.error?.message ?? "")}`),
      };
    }

    const diffCached = gitIn(projectRoot, ["diff", "--cached", "--quiet", "--", ...uniqueCommitPaths]);
    if (diffCached.status === 0) {
      const headSha = headCommitSync(projectRoot);
      return {
        ok: true,
        committed: false,
        reason: "nothing-to-commit",
        ...(headSha !== undefined ? { headSha } : {}),
      };
    }

    const commitMessage = opts?.commitMessage?.trim() || DEFAULT_DESIGN_STUDIO_COMMIT_MESSAGE;
    const committed = gitIn(projectRoot, [
      "-c",
      "user.name=Paseo Factory",
      "-c",
      "user.email=factory@paseo.local",
      "commit",
      "--only",
      "-m",
      commitMessage,
      "--",
      ...uniqueCommitPaths,
    ]);
    if (committed.error !== undefined || committed.status !== 0) {
      return {
        ok: false,
        committed: false,
        reason: "git-error",
        message: cap(`git commit failed for design files: ${firstLine(committed.stderr ?? committed.error?.message ?? "")}`),
      };
    }

    const commitSha = headCommitSync(projectRoot);
    if (commitSha === undefined) {
      return {
        ok: false,
        committed: false,
        reason: "git-error",
        message: "git commit succeeded but HEAD could not be resolved",
      };
    }
    return {
      ok: true,
      committed: true,
      commitSha,
      committedPaths: uniqueCommitPaths,
    };
  } catch (err) {
    return {
      ok: false,
      committed: false,
      reason: "git-error",
      message: cap(`design studio auto-commit error: ${gitDetail(err)}`),
    };
  }
}

/**
 * Auto-commits dirty or untracked whitelisted Seat memory/docs (`AGENTS.md`,
 * `CLAUDE.md`, `CONTEXT.md`, `GLOSSARY.md`, `.gitignore`, `.worktreeinclude`,
 * `docs/**`) on `<project-root>` when Supervisor dispatches Lead or before
 * accepting a Task worktree, so Supervisor's `grilling` / `domain-modeling`
 * artifacts (`GLOSSARY.md`, `docs/adr/**`) never leave `<project-root>` dirty
 * under `supervisor-git-fence` and never block `landTaskWorktree` with
 * `pending-conflict`. Never commits `.scratch/**` (local tracker state stays
 * untracked) or any path in `excludePaths`, and refuses if `<project-root>`
 * has any non-seat-doc dirty file.
 */
export function commitSeatMemoryOnRoot(
  projectRoot: string,
  excludePaths?: ReadonlySet<string>,
): boolean {
  try {
    const tracked = gitIn(projectRoot, ["status", "--porcelain", "--untracked-files=no"]);
    if (tracked.error !== undefined || tracked.status !== 0) return false;
    const expanded = gitIn(projectRoot, [
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--",
      ":(top,glob)**",
      ...untrackedExcludePathspecs(),
    ]);
    if (expanded.error !== undefined || expanded.status !== 0) return false;
    const untracked = expanded.stdout.split("\n").filter((line) => line.startsWith("?? "));
    const lines = [tracked.stdout.trimEnd(), ...untracked]
      .filter(Boolean)
      .join("\n")
      .split("\n")
      .filter((line) => line.trim() !== "" && !isUntrackedInstallArtifact(line));
    if (lines.length === 0) return false;

    const pathsToStage: string[] = [];
    for (const line of lines) {
      const raw = line.slice(3).trim();
      const parts = raw.includes(" -> ") ? raw.split(" -> ").map((p) => p.trim()) : [raw];
      for (const part of parts) {
        const clean = part.replace(/^"(.*)"$/, "$1");
        if (!isCommittableSeatDocPath(clean)) return false;
        if (excludePaths !== undefined && excludePaths.has(clean)) return false;
        pathsToStage.push(clean);
      }
    }
    if (pathsToStage.length === 0) return false;

    const uniquePaths = [...new Set(pathsToStage)];
    const added = gitIn(projectRoot, ["add", "--", ...uniquePaths]);
    if (added.error !== undefined || added.status !== 0) return false;
    let committed = gitIn(projectRoot, [
      "commit",
      "-m",
      "chore(factory): commit seat memory and docs on project root",
      "--",
      ...uniquePaths,
    ]);
    if (committed.status !== 0) {
      committed = gitIn(projectRoot, [
        "-c",
        "user.name=Paseo Factory",
        "-c",
        "user.email=factory@paseo.local",
        "commit",
        "-m",
        "chore(factory): commit seat memory and docs on project root",
        "--",
        ...uniquePaths,
      ]);
    }
    return committed.error === undefined && committed.status === 0;
  } catch {
    return false;
  }
}

/**
 * Expand untracked paths so collapsed parent directories cannot hide transient
 * outputs. Exclude install and test-output trees from expansion to keep them
 * out of the child-process buffer; tracked-only status still catches edits to
 * any tracked dependency files.
 */
async function workspaceStatus(cwd: string): Promise<{ stdout: string }> {
  const tracked = await git(cwd, ["status", "--porcelain", "--untracked-files=no"]);
  const expanded = await git(cwd, [
    "status", "--porcelain", "--untracked-files=all", "--", ":(top,glob)**",
    ...untrackedExcludePathspecs(),
  ]);
  const untracked = expanded.stdout.split("\n").filter((line) => line.startsWith("?? "));
  return { stdout: [tracked.stdout.trimEnd(), ...untracked].filter(Boolean).join("\n") };
}

/**
 * The Workspace must sit clean with HEAD at the claimed commit — checked before
 * the Gate starts and again after it ends (ADR 0002). Anything else means the
 * Verdict would attest a moving target.
 */
export function checkCleanAt(cwd: string, expectedFull: string): Promise<TreeCheck> {
  return git(cwd, ["rev-parse", "HEAD"]).then(
    ({ stdout }) => {
      const head = stdout.trim();
      if (head !== expectedFull) {
        return { ok: false as const, reason: cap(`HEAD is ${shortSha(head)}, not the claimed ${shortSha(expectedFull)}`) };
      }
      return workspaceStatus(cwd).then(
        ({ stdout: status }) => {
          const changes = status
            .split("\n")
            .filter((line) => line.trim() !== "" && !isUntrackedInstallArtifact(line));
          if (changes.length > 0) {
            return { ok: false as const, reason: cap(`tree not clean (${changes.length} change${changes.length === 1 ? "" : "s"}): ${changes[0]}`) };
          }
          return { ok: true as const };
        },
        (err: unknown) => ({ ok: false as const, reason: cap(`could not read tree status: ${gitDetail(err)}`) }),
      );
    },
    (err: unknown) => ({ ok: false as const, reason: cap(`could not read HEAD: ${gitDetail(err)}`) }),
  );
}

/**
 * HEAD of the workspace, synchronously — recorded as a scoped Contract's diff
 * base at the moment the Contract is set. Returns undefined when git cannot
 * answer; setContract turns that into a refusal, never a silent null base.
 */
export function headCommitSync(cwd: string, ref = "HEAD"): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--verify", `${ref.trim() || "HEAD"}^{commit}`], {
      cwd,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return /^[0-9a-f]{40}$/i.test(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

function git(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", args, { cwd, timeout: GIT_TIMEOUT_MS });
}

/**
 * The files the Attempt changed between two commits — the raw list the scope
 * check filters (ticket 14) and the memory write fence scans (v0.0.14, ADR
 * 0010 §6). Facts only; policies live with their callers.
 */
export function changedFiles(
  cwd: string,
  base: string,
  claimed: string,
): Promise<{ ok: true; files: string[] } | { ok: false; reason: string }> {
  return git(cwd, ["diff", "--name-only", base, claimed]).then(
    ({ stdout }) => ({
      ok: true as const,
      files: stdout.split("\n").map((line) => line.trim()).filter((line) => line !== ""),
    }),
    (err: unknown) => ({ ok: false as const, reason: gitDetail(err) }),
  );
}

/**
 * Files the Attempt changed between the Contract's base commit and the claimed
 * commit that fall outside every declared scope prefix (ticket 14): the task
 * boundary is mechanical, not polite — an overreaching diff is never stamped
 * green. A prefix owns itself and everything under it as a directory.
 */
export function changesOutsideScope(
  cwd: string,
  base: string,
  claimed: string,
  scope: readonly string[],
): Promise<{ ok: true } | { ok: false; files: string[]; reason?: string }> {
  return changedFiles(cwd, base, claimed).then((diff) => {
    if (!diff.ok) return { ok: false as const, files: [], reason: diff.reason };
    const outside = diff.files.filter((file) => !scopeCoversFile(scope, file));
    return outside.length === 0 ? { ok: true as const } : { ok: false as const, files: outside };
  });
}

/** Full change summary followed by the source patch, without package lockfile churn. */
export async function diffBetween(
  cwd: string,
  base: string,
  claimed: string,
): Promise<{ ok: true; diff: string } | { ok: false; reason: string }> {
  try {
    const { stdout: stat } = await git(cwd, ["diff", "--stat", base, claimed]);
    const { stdout: patch } = await git(cwd, ["diff", base, claimed, "--", ".", ...[...PACKAGE_LOCKFILES].map((file) => `:(exclude,glob)**/${file}`)]);
    return { ok: true, diff: stat && patch ? `${stat}\n\n${patch}` : stat || patch };
  } catch (err) {
    return { ok: false, reason: cap(gitDetail(err)) };
  }
}

/**
 * The landing outcome on Accept (v0.0.14, ADR 0010 §4): `landed` means the
 * verified commit is in `<project-root>`'s local branch history and the
 * temporary worktree is gone (a cleanup failure rides `note` — the work IS
 * in); `pending-conflict` means the acceptance recorded while the root was
 * dirty or the integration conflicted — branch `factory/<task>` and the
 * worktree both survive, and `note` names the reason for the Lead or
 * Supervisor to resolve. `git push` never happens — remote landing stays a
 * human act (ADR 0002 / ADR 0010).
 */
export type LandingResult =
  | { landing: "landed"; note?: string }
  | { landing: "pending-conflict"; note: string };

/**
 * A git call that resolves with the exit status instead of throwing on it —
 * the landing's door reads `merge-base --is-ancestor`, whose exit 1 is an
 * answer ("not an ancestor"), not an error.
 */
function gitExit(
  cwd: string,
  args: string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return execFileAsync("git", args, { cwd, timeout: GIT_TIMEOUT_MS }).then(
    ({ stdout, stderr }) => ({ status: 0, stdout, stderr }),
    (err: unknown) => {
      const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown };
      return {
        status: typeof e.code === "number" ? e.code : null,
        stdout: typeof e.stdout === "string" ? e.stdout : "",
        stderr: typeof e.stderr === "string" ? e.stderr : "",
      };
    },
  );
}

export async function landTaskWorktree(options: {
  projectRoot: string;
  worktree: string;
  claimedCommit: string;
  /** The Contract's base — the fast-forward test HEAD compares against. */
  base?: string;
  branch: string;
  /** A pending acceptance may have accumulated conflict-resolution commits. */
  retry?: boolean;
  /**
   * The factory `stateDir` plus the Project's slug (v0.5.0, ADR 0052
   * Decision 1): when both are known, a legacy untracked
   * `<project-root>/.scratch/notebook.md` is promoted into
   * `<projectStateDir>/notebook.md` and unlinked BEFORE the clean-tree
   * check — the OS-sandboxed Lead's scratch copy never reads as a
   * `pending-conflict`. Omitted: the landing behaves exactly as before.
   */
  stateDir?: string;
  projectSlug?: string;
}): Promise<LandingResult> {
  const { projectRoot, worktree, base, branch } = options;
  let claimedCommit = options.claimedCommit;
  if (options.retry === true) {
    const tips = [headCommitSync(worktree), headCommitSync(projectRoot, branch)].filter((tip): tip is string => tip !== undefined);
    if (tips.length === 0) return { landing: "pending-conflict", note: `cannot resolve the pending task tip for ${branch}; preserve the worktree and repair its branch` };
    for (const tip of tips) {
      if (tip === claimedCommit) continue;
      const advanced = await gitExit(projectRoot, ["merge-base", "--is-ancestor", claimedCommit, tip]);
      if (advanced.status === 0) claimedCommit = tip;
      else {
        const behind = await gitExit(projectRoot, ["merge-base", "--is-ancestor", tip, claimedCommit]);
        if (behind.status !== 0) return { landing: "pending-conflict", note: `pending task tip for ${branch} diverged from its verified claim; preserve both histories and resolve manually` };
      }
    }
  }
  // Idempotency door: exit 0 means the claimed commit is ALREADY in the
  // root's history (a crash between merge and attempt_accepted, or a manual
  // land) — finish the cleanup and land as done. Exit 1 (not an ancestor) is
  // the ordinary clean path; any other failure falls through to landCleanly,
  // whose own first git call reports the honest reason.
  const already = await gitExit(projectRoot, ["merge-base", "--is-ancestor", claimedCommit, "HEAD"]);
  if (already.status === 0) return finishLanding(projectRoot, worktree);
  return landCleanly(projectRoot, worktree, claimedCommit, base, branch, options.stateDir, options.projectSlug);
}

/**
 * The landing's clean path, split from the reachability door: the root must
 * sit clean — uncommitted edits make any integration untrustworthy, and
 * touching them is never the factory's act — then fast-forward at the base
 * or `merge --no-ff` of the attempt's whole range above it. A failed merge
 * is aborted so the root never lives inside a conflict.
 */
async function landCleanly(
  projectRoot: string,
  worktree: string,
  claimedCommit: string,
  base: string | undefined,
  branch: string,
  stateDir?: string,
  projectSlug?: string,
): Promise<LandingResult> {
  const conflict = (note: string): LandingResult => ({ landing: "pending-conflict", note: cap(note) });
  // The legacy notebook promotion (v0.5.0, ADR 0052 Decision 1) runs BEFORE
  // the clean-tree check: an untracked `.scratch/notebook.md` is the
  // OS-sandboxed Lead's honest fallback, not an owner edit — promote it into
  // `<projectStateDir>/notebook.md` and unlink the working-tree copy so the
  // status read below never sees it.
  if (stateDir !== undefined && projectSlug !== undefined && projectSlug !== "") {
    syncLegacyScratchNotebook(stateDir, projectSlug, projectRoot);
  }
  cleanupStaleDependencyStaging(projectRoot);
  let status: { stdout: string };
  try {
    status = await workspaceStatus(projectRoot);
  } catch (err) {
    return conflict(`could not read the project root's status: ${gitDetail(err)}`);
  }
  const changes = status.stdout.split("\n").filter((line) => line.trim() !== "" && !isUntrackedInstallArtifact(line));
  if (changes.length > 0) {
    return conflict(
      `project root not clean (${changes.length} change${changes.length === 1 ? "" : "s"}): ${changes[0]!.trim()} — commit or stash before landing branch ${branch}`,
    );
  }
  const head = await gitExit(projectRoot, ["rev-parse", "HEAD"]);
  if (head.status !== 0) return conflict(`could not read the project root's HEAD: ${gitDetail(head)}`);
  const headSha = head.stdout.trim();
  const mergeArgs =
    base !== undefined && headSha === base
      ? ["merge", "--ff-only", claimedCommit]
      : ["merge", "--no-ff", claimedCommit, "-m", `factory: land ${branch} (${shortSha(claimedCommit)})`];
  let merged = await gitExit(projectRoot, mergeArgs);
  if (
    merged.status !== 0 &&
    /identity unknown|unable to auto-detect email|please tell me who you are/i.test(merged.stderr)
  ) {
    merged = await gitExit(projectRoot, ["-c", "user.name=Factory", "-c", "user.email=factory@local", ...mergeArgs]);
  }
  if (merged.status !== 0) {
    await gitExit(projectRoot, ["merge", "--abort"]); // best-effort: the root returns to its own commit, never mid-conflict
    return conflict(
      `merge of ${branch} into <project-root> conflicted: ${firstStderrLine(merged) ?? "no reason given"} — resolve manually from branch ${branch}`,
    );
  }
  return finishLanding(projectRoot, worktree);
}

function resolveGitDir(projectRoot: string): string | undefined {
  try {
    const result = gitIn(projectRoot, ["rev-parse", "--absolute-git-dir"]);
    if (result.error !== undefined || result.status !== 0) return undefined;
    const dir = result.stdout.trim();
    if (dir === "" || !statSync(dir).isDirectory()) return undefined;
    return dir;
  } catch {
    return undefined;
  }
}

/**
 * Removes leftover dependency hydration staging directories in both `<projectRoot>`
 * and `<gitDir>`. Preserves any staging directory that holds a `previous/` backup
 * while `<projectRoot>/node_modules` is missing, so retained failure backups are
 * never discarded before recovery.
 */
function cleanupStaleDependencyStaging(projectRoot: string): void {
  const rootDepsExist = lstatSync(join(projectRoot, "node_modules"), { throwIfNoEntry: false }) !== undefined;
  const targets: Array<{ parent: string; prefix: string }> = [
    { parent: projectRoot, prefix: DEPENDENCY_STAGING_ROOT_PREFIX },
  ];
  const gitDir = resolveGitDir(projectRoot);
  if (gitDir !== undefined) {
    targets.push({ parent: gitDir, prefix: DEPENDENCY_STAGING_GIT_PREFIX });
  }
  for (const { parent, prefix } of targets) {
    let entries;
    try {
      entries = readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
      const entryPath = join(parent, entry.name);
      const hasBackup = lstatSync(join(entryPath, "previous"), { throwIfNoEntry: false }) !== undefined;
      if (hasBackup && !rootDepsExist) continue;
      try {
        rmSync(entryPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // Best-effort cleanup: a locked leftover never blocks landing.
      }
    }
  }
}

function createDependencyStagingDir(projectRoot: string): string {
  const gitDir = resolveGitDir(projectRoot);
  if (gitDir !== undefined) {
    try {
      if (statSync(gitDir).dev === statSync(projectRoot).dev) {
        return mkdtempSync(join(gitDir, DEPENDENCY_STAGING_GIT_PREFIX));
      }
    } catch {
      // Fall back to projectRoot when gitDir is on another filesystem or unwritable.
    }
  }
  return mkdtempSync(join(projectRoot, DEPENDENCY_STAGING_ROOT_PREFIX));
}

/** Keep the verified installation alive until it is safely available in the root. */
function hydrateDependencies(projectRoot: string, worktree: string): void {
  cleanupStaleDependencyStaging(projectRoot);
  const source = join(worktree, "node_modules");
  const destination = join(projectRoot, "node_modules");
  if (!existsSync(join(projectRoot, "package.json")) || !existsSync(source) || !lstatSync(source).isDirectory()) return;
  const destinationExists = existsSync(destination) || lstatSync(destination, { throwIfNoEntry: false }) !== undefined;
  if (existsSync(destination)) {
    const installed = statSync(destination);
    if (!installed.isDirectory()) throw new Error("root node_modules is obstructed by a non-directory");
    if (installed.mtimeMs >= statSync(join(projectRoot, "package.json")).mtimeMs) return;
  }
  const staging = createDependencyStagingDir(projectRoot);
  let retainBackup = false;
  try {
    // Copy into the destination filesystem; source and root may be on different volumes.
    cpSync(source, join(staging, "installation"), { recursive: true, verbatimSymlinks: true });
    const backup = join(staging, "previous");
    if (destinationExists) renameSync(destination, backup);
    try {
      renameSync(join(staging, "installation"), destination);
    } catch (err) {
      if (destinationExists) {
        try {
          renameSync(backup, destination);
        } catch (restoreError) {
          retainBackup = true;
          throw new Error(`could not restore prior dependencies; backup retained at ${backup}`, { cause: restoreError });
        }
      }
      throw err;
    }
  } finally {
    if (!retainBackup) {
      try {
        rmSync(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // Destination is already swapped; any locked backup entry is swept on the next landing.
      }
    }
  }
}

/** OS boundaries are injectable so process cleanup also has deterministic cross-platform coverage. */
export interface WorktreeProcessDependencies {
  inspect(): string;
  signal(pid: number, signal: NodeJS.Signals | 0): void;
  wait(ms: number): void;
}

/** Stop leaked test services before deleting the directory named in their command line. */
export function reapWorktreeProcesses(worktreePath: string, dependencies?: WorktreeProcessDependencies): number {
  if (process.platform === "win32" && dependencies === undefined) return 0;
  const os = dependencies ?? {
    inspect: () => execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8", timeout: 1_500 }),
    signal: (pid: number, signal: NodeJS.Signals | 0) => { process.kill(pid, signal); },
    wait: (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); },
  };
  const paths = new Set([resolve(worktreePath)]);
  try { paths.add(realpathSync(worktreePath)); } catch { /* stale path still needs cleanup */ }
  const matchers = [...paths].map((path) => {
    const escaped = path.replace(/\\/g, "/").replace(/\/$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[\\s"'=])${escaped}(?=$|[\\s"'/])`);
  });
  let table: string;
  try { table = os.inspect(); } catch { return 0; }
  const targets = new Set<number>();
  for (const row of table.split("\n")) {
    const parsed = row.trim().match(/^(\d+)\s+(.+)$/);
    if (!parsed) continue;
    const pid = Number(parsed[1]);
    const command = parsed[2]!.replace(/\\/g, "/");
    if (pid <= 1 || pid === process.pid || pid === process.ppid || isFactoryInfrastructureProcess(command)) continue;
    if (!matchers.some((matcher) => matcher.test(command))) continue;
    try { os.signal(pid, "SIGTERM"); targets.add(pid); } catch { /* already exited or not ours */ }
  }
  const alive = (pid: number) => { try { os.signal(pid, 0); return true; } catch { return false; } };
  if ([...targets].some(alive)) {
    os.wait(150);
    for (const pid of targets) {
      if (alive(pid)) { try { os.signal(pid, "SIGKILL"); } catch { /* exited during grace */ } }
    }
  }
  return targets.size;
}

/** Hydrates dependencies before either worktree cleanup path can delete them. */
async function finishLanding(projectRoot: string, worktree: string): Promise<LandingResult> {
  try {
    hydrateDependencies(projectRoot, worktree);
  } catch (err) {
    return { landing: "pending-conflict", note: cap(`dependency hydration failed; worktree retained: ${err instanceof Error ? err.message : String(err)}`) };
  }
  await removeTaskWorktree(projectRoot, worktree);
  return { landing: "landed" };
}

/**
 * The landing's cleanup half alone (ADR 0053 §3, ticket 05): reaps the
 * worktree's processes and removes the directory — `git worktree remove
 * --force`, then the stale-directory fallback plus `prune`. The read-only
 * disposition's merge-free acceptance calls this WITHOUT the merge: nothing
 * of the task ever lands on `<project-root>`, but the Task worktree still
 * closes cleanly. Best-effort, never throws — a cleanup failure must not
 * fail an acceptance whose work is already verified.
 */
export async function removeTaskWorktree(projectRoot: string, worktree: string): Promise<void> {
  reapWorktreeProcesses(worktree);
  const removed = await gitExit(projectRoot, ["worktree", "remove", "--force", worktree]);
  if (removed.status === 0) return;
  // A stale or unregistered directory: best-effort remove, then prune.
  try {
    rmSync(worktree, { recursive: true, force: true });
  } catch {
    // nothing more to try — on the landed path the commit is already in
    // history; on the read-only path there is nothing to land.
  }
  await gitExit(projectRoot, ["worktree", "prune"]);
}

/**
 * The close path's other half (v0.5.0, ADR 0054 §5, ticket 05): deletes the
 * `factory/<task>` branch the Task worktree ran on. Deliberately OUTSIDE
 * `removeTaskWorktree` — the acceptance landing keeps the branch (the landed
 * range's own history, and a pending-conflict's preserved repair work), while
 * a clean retirement owes the repo the branch back. Best-effort, never
 * throws: a Task that never spawned has no branch to delete.
 */
export async function deleteTaskWorktreeBranch(projectRoot: string, task: string): Promise<void> {
  await gitExit(projectRoot, ["branch", "-D", taskWorktreeBranch(task)]);
}

// ---- the Task worktree allocation (v0.0.14 ADR 0010 §4, promoted from plugin/bin/task-worktree.mjs in v0.0.18) ----

/**
 * Where one task's worktree lives — the ONE
 * `<stateDir>/projects/<slug>/worktrees/<task>` encoding, ported verbatim from
 * `plugin/shared/worktree-shape.mjs` (template strings, not `join`, so build
 * and parse stay the same pure-string pair and cannot drift; the plugin's
 * shared/ copy remains the client-bundle's own encoding).
 */
export function taskWorktreePath(stateDir: string, projectSlug: string, task: string): string {
  return `${stateDir}/projects/${projectSlug}/worktrees/${task}`;
}

/**
 * Recognizes a managed Task worktree cwd — or a directory inside one — and
 * names its project and task from the shape alone. Anything else is null:
 * not ours to inject.
 */
export function parseTaskWorktreePath(stateDir: string, cwd: string): { slug: string; task: string } | null {
  const prefix = `${stateDir}/projects/`;
  if (!cwd.startsWith(prefix)) return null;
  const segments = cwd.slice(prefix.length).split("/");
  if (segments.length < 3) return null;
  const [slug, worktrees, task] = segments;
  if (slug === "" || worktrees !== "worktrees" || task === "") return null;
  return { slug, task };
}

/** The branch every task worktree runs on — `factory/<task>`, never a shared name. */
export function taskWorktreeBranch(task: string): string {
  return `factory/${task}`;
}

/** The allocation's inputs — the driver's shape plus the companion-facing v0.0.18 options. */
export interface PrepareTaskWorktreeOptions {
  stateDir: string;
  workspace: string;
  task: string;
  /** The Contract's base commit — 40-hex, or anything else falls back to the root's HEAD. */
  base?: string | null;
  /** Optional explicit worktree directory override (used by companion Best-of-N arenas). Defaults to taskWorktreePath(stateDir, project.slug, task). */
  worktreePath?: string;
  /** Optional explicit branch name override. Defaults to taskWorktreeBranch(task) (`factory/<task>`). */
  branchName?: string;
  /**
   * Unless explicitly false, when `<projectRoot>/node_modules` exists, creates a directory
   * symlink (`junction` on win32, `dir` on POSIX) in the worktree and excludes
   * `node_modules` in the per-worktree `factory-excludes` file so
   * `checkCleanAt` stays clean.
   */
  symlinkNodeModules?: boolean;
}

/** The allocation's outcome: the worktree that exists, or a named refusal — the driver's own exit-2 shape. */
export type PrepareTaskWorktreeResult =
  | { ok: true; path: string; branch: string; reset: boolean }
  | { ok: false; reason: string };

/**
 * Allocates or resets one task's linked worktree (ADR 0010 §4), the core
 * promotion of the driver's proven `plugin/bin/task-worktree.mjs` allocator:
 * resolves the workspace to a Project, tears down any previous registration
 * at the path, then `git worktree add -B <branch> <path> <base>` — `-B`
 * resets an existing branch to base, so a re-run always starts the attempt
 * at the Contract's base commit (a deliberate reset, never a way to lose
 * verified work: landing preserves `factory/<task>` on every path).
 * `<project-root>` is never touched (no branch switch, no checkout);
 * `.worktreeinclude`-matched untracked files are copied over and per-worktree
 * excluded so `git status` in the worktree stays clean. Beyond the port,
 * companions may override `worktreePath` / `branchName` (Best-of-N arenas)
 * and ask for a `node_modules` directory symlink instead of a fresh install.
 */
export function prepareTaskWorktree(options: PrepareTaskWorktreeOptions): PrepareTaskWorktreeResult {
  const { stateDir, workspace, task, base, worktreePath, branchName, symlinkNodeModules } = options;
  const project = resolveProject(workspace);
  if (!project.ok) {
    return { ok: false, reason: cap(`workspace "${workspace}" does not resolve to a git Project — ${project.reason}`) };
  }
  const root = project.root;
  const commit = base !== undefined && base !== null && /^[0-9a-f]{40}$/i.test(base) ? base : headCommitSync(root);
  if (commit === undefined) {
    return { ok: false, reason: cap(`cannot resolve a base commit for the worktree of ${task} — ${workspace} has no HEAD`) };
  }
  const path = worktreePath ?? taskWorktreePath(stateDir, project.slug, task);
  const reset = existsSync(path);
  if (reset) {
    reapWorktreeProcesses(path);
    const removed = gitIn(root, ["worktree", "remove", "--force", path]);
    if (removed.error !== undefined || removed.status !== 0) {
      // A stale directory git does not own (a wiped registration) still has to
      // go before `worktree add` will take the path.
      rmSync(path, { recursive: true, force: true });
      gitIn(root, ["worktree", "prune"]);
    }
  } else {
    gitIn(root, ["worktree", "prune"]);
  }
  const branch = branchName ?? taskWorktreeBranch(task);
  const added = gitIn(root, ["-c", "core.autocrlf=false", "worktree", "add", "-B", branch, path, commit]);
  if (added.error !== undefined || added.status !== 0) {
    return { ok: false, reason: cap(`could not create the task worktree at ${path} on ${branch}: ${firstLine(added.stderr ?? added.error?.message ?? "")}`) };
  }
  const extension = gitIn(root, ["config", "extensions.worktreeConfig", "true"]);
  const lineEndings = extension.status === 0 ? gitIn(path, ["config", "--worktree", "core.autocrlf", "false"]) : extension;
  if (lineEndings.status !== 0) return { ok: false, reason: "could not disable autocrlf in Task worktree" };
  hydrateTaskWorktree(root, path, { inheritNodeModules: symlinkNodeModules !== false });
  return { ok: true, path, branch, reset };
}

/** One git fact as a sync child — the allocation is a pre-spawn act, so it runs before any await exists. */
function gitIn(cwd: string, args: string[]): SpawnSyncReturns<string> {
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
}

function firstLine(text: string): string {
  return text.trim() !== "" ? text.trim().split("\n")[0]! : "unknown git failure";
}

function firstStderrLine(result: { stderr?: unknown }): string | undefined {
  const text = result.stderr;
  if (typeof text !== "string" || text.trim() === "") return undefined;
  return text.trim().split("\n")[0];
}

function gitDetail(err: unknown): string {
  const stderr = (err as { stderr?: unknown }).stderr;
  const first = typeof stderr === "string" && stderr.trim() !== "" ? stderr.trim().split("\n")[0] : "";
  if (first !== "") return first;
  return err instanceof Error ? err.message : String(err);
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function cap(reason: string): string {
  return reason.slice(0, REASON_MAX_CHARS);
}
