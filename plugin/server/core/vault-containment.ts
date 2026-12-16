import { FactoryError } from "./errors.ts";
import { lstatSync, mkdirSync, realpathSync, statSync, chmodSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

/** A vault path is `/`-separated relative segments, none of them `.`/`..`/empty — traversal is refused. */
export function assertSafeVaultPath(vaultPath: string): void {
  const segments = vaultPath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new FactoryError("vault-invalid-path", `refusing unsafe vault path "${vaultPath}"`);
  }
}

export function isPathStrictlyInside(parentReal: string, childReal: string): boolean {
  const rel = relative(parentReal, childReal);
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
}

export function assertContainedNonSymlinkEntry(
  parentReal: string,
  targetPath: string,
  expectedKind: "dir" | "file",
  vaultLabel: string,
  rootLabel?: string,
): string | null {
  const st = lstatSync(targetPath, { throwIfNoEntry: false });
  if (st === undefined) return null;
  const rootSuffix = rootLabel !== undefined && rootLabel !== "" ? ` (root: ${rootLabel})` : "";
  if (st.isSymbolicLink()) {
    throw new FactoryError("vault-invalid-path", `refusing symlink at "${vaultLabel}"${rootSuffix}`);
  }
  if (expectedKind === "dir" && !st.isDirectory()) {
    throw new FactoryError("vault-invalid-path", `refusing non-directory at "${vaultLabel}"${rootSuffix}`);
  }
  if (expectedKind === "file" && !st.isFile()) {
    throw new FactoryError("vault-invalid-path", `refusing non-regular file at "${vaultLabel}"${rootSuffix}`);
  }
  const targetReal = realpathSync(targetPath);
  if (!isPathStrictlyInside(parentReal, targetReal)) {
    throw new FactoryError("vault-invalid-path", `refusing path escaping containment at "${vaultLabel}"${rootSuffix}`);
  }
  return targetReal;
}

export function assertContainedDirectoryRoot(rootPath: string, label: string): string | null {
  const st = lstatSync(rootPath, { throwIfNoEntry: false });
  if (st === undefined) return null;
  if (st.isSymbolicLink()) {
    throw new FactoryError("vault-invalid-path", `refusing symlink at "${label}"`);
  }
  if (!st.isDirectory()) {
    throw new FactoryError("vault-invalid-path", `refusing non-directory at "${label}"`);
  }
  return realpathSync(rootPath);
}

export function assertContainedSubpathEntry(
  rootPath: string,
  rootLabel: string,
  relPath: string,
  expectedKind: "dir" | "file",
): string | null {
  assertSafeVaultPath(relPath);
  const rootReal = assertContainedDirectoryRoot(rootPath, rootLabel);
  if (rootReal === null) return null;
  const segments = relPath.split("/");
  let currentParentReal = rootReal;
  let currentPath = rootReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    currentPath = join(currentPath, segments[i]!);
    const segLabel = segments.slice(0, i + 1).join("/");
    const segReal = assertContainedNonSymlinkEntry(currentParentReal, currentPath, "dir", segLabel, rootLabel);
    if (segReal === null) return null;
    currentParentReal = segReal;
  }
  const leafPath = join(currentPath, segments[segments.length - 1]!);
  return assertContainedNonSymlinkEntry(currentParentReal, leafPath, expectedKind, relPath, rootLabel);
}

export function assertContainedRuntimeRoot(paseoHome: string): string | null {
  return assertContainedDirectoryRoot(join(paseoHome, "vault-runtime"), "vault-runtime");
}

export function assertContainedRuntimeEntry(
  paseoHome: string,
  vaultRelPath: string,
  expectedKind: "dir" | "file",
): string | null {
  return assertContainedSubpathEntry(join(paseoHome, "vault-runtime"), "vault-runtime", vaultRelPath, expectedKind);
}

export function assertContainedProjectFile(projectRoot: string, targetPath: string, label: string): boolean {
  const st = lstatSync(targetPath, { throwIfNoEntry: false });
  if (st === undefined) return false;
  let rootReal: string;
  let targetReal: string;
  try {
    rootReal = realpathSync(projectRoot);
    targetReal = realpathSync(targetPath);
  } catch {
    throw new FactoryError("vault-invalid-path", `refusing unresolvable path at "${label}"`);
  }
  if (!isPathStrictlyInside(rootReal, targetReal)) {
    throw new FactoryError("vault-invalid-path", `refusing escaping symlink at "${label}"`);
  }
  if (!statSync(targetReal).isFile()) {
    throw new FactoryError("vault-invalid-path", `refusing non-regular file at "${label}"`);
  }
  return true;
}

function assertContainedWritableTargetFromResolvedRoot(
  rootReal: string,
  relPath: string,
  label = relPath,
  rootLabel = rootReal,
  expectedKind: "file" | "dir" = "file",
): string {
  assertSafeVaultPath(relPath);
  const segments = relPath.split("/");
  let currentParentReal = rootReal;
  let currentPath = rootReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    currentPath = join(currentPath, segments[i]!);
    const segLabel = segments.slice(0, i + 1).join("/");
    const segReal = assertContainedNonSymlinkEntry(currentParentReal, currentPath, "dir", segLabel, rootLabel);
    if (segReal === null) {
      return join(rootReal, relPath);
    }
    currentParentReal = segReal;
  }
  const leafPath = join(currentPath, segments[segments.length - 1]!);
  assertContainedNonSymlinkEntry(currentParentReal, leafPath, expectedKind, label, rootLabel);
  return leafPath;
}

export function assertContainedProjectWritableTarget(
  projectRoot: string,
  projectRel: string,
  label = projectRel,
): string {
  assertSafeVaultPath(projectRel);
  let rootReal: string;
  try {
    rootReal = realpathSync(projectRoot);
  } catch {
    throw new FactoryError("vault-invalid-path", `refusing unresolvable root for "${label}" (root: ${projectRoot})`);
  }
  if (!statSync(rootReal).isDirectory()) {
    throw new FactoryError("vault-invalid-path", `refusing non-directory root for "${label}" (root: ${projectRoot})`);
  }
  return assertContainedWritableTargetFromResolvedRoot(rootReal, projectRel, label, projectRoot);
}

/**
 * Validates that `relPath` under `rootDir` has no symlinked or escaping ancestor/leaf entries.
 * Unlike `assertContainedDirectoryRoot`, `rootDir` itself may be a symlinked alias (e.g. `stateDir`).
 */
export function assertContainedStateWritableTarget(
  rootDir: string,
  relPath: string,
  label = relPath,
  options?: { expectedKind?: "file" | "dir"; rootLabel?: string },
): string {
  assertSafeVaultPath(relPath);
  const rootLabel = options?.rootLabel ?? rootDir;
  const expectedKind = options?.expectedKind ?? "file";
  const st = lstatSync(rootDir, { throwIfNoEntry: false });
  if (st === undefined) {
    return join(rootDir, relPath);
  }
  let rootReal: string;
  try {
    rootReal = realpathSync(rootDir);
  } catch {
    throw new FactoryError("vault-invalid-path", `refusing unresolvable directory for "${label}" (root: ${rootLabel})`);
  }
  if (!statSync(rootReal).isDirectory()) {
    throw new FactoryError("vault-invalid-path", `refusing non-directory root for "${label}" (root: ${rootLabel})`);
  }
  return assertContainedWritableTargetFromResolvedRoot(rootReal, relPath, label, rootLabel, expectedKind);
}

export function assertContainedRuntimeWritableTarget(
  runtimeRoot: string,
  rootLabel: string,
  relPath: string,
): string {
  assertSafeVaultPath(relPath);
  const rootReal = assertContainedDirectoryRoot(runtimeRoot, rootLabel);
  if (rootReal === null) {
    return join(runtimeRoot, relPath);
  }
  return assertContainedWritableTargetFromResolvedRoot(rootReal, relPath, relPath, rootLabel);
}

export function prepareContainedRuntimeWritableFile(
  runtimeRoot: string,
  rootLabel: string,
  relPath: string,
  dirMode?: number,
): string {
  assertSafeVaultPath(relPath);
  let rootReal = assertContainedDirectoryRoot(runtimeRoot, rootLabel);
  if (rootReal === null) {
    mkdirSync(runtimeRoot, { recursive: true });
    rootReal = realpathSync(runtimeRoot);
  }
  const segments = relPath.split("/");
  let currentParentReal = rootReal;
  let currentPath = rootReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    currentPath = join(currentPath, segments[i]!);
    const segLabel = segments.slice(0, i + 1).join("/");
    let segReal = assertContainedNonSymlinkEntry(currentParentReal, currentPath, "dir", segLabel, rootLabel);
    if (segReal === null) {
      mkdirSync(currentPath, { recursive: true, ...(dirMode !== undefined ? { mode: dirMode } : {}) });
      segReal = realpathSync(currentPath);
      if (!isPathStrictlyInside(currentParentReal, segReal)) {
        throw new FactoryError(
          "vault-invalid-path",
          `refusing path escaping containment at "${segLabel}" (root: ${rootLabel})`,
        );
      }
    }
    if (dirMode !== undefined) chmodSync(segReal, dirMode);
    currentParentReal = segReal;
  }
  const leafPath = join(currentPath, segments[segments.length - 1]!);
  assertContainedNonSymlinkEntry(currentParentReal, leafPath, "file", relPath, rootLabel);
  return leafPath;
}
