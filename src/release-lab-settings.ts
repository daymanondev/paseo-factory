/**
 * Pure core bridge for host-local Release Lab settings
 * (`<paseoHome>/release-lab/settings.json`).
 *
 * Preserves `version: 1`, all top-level Hub/runner keys, and all sibling
 * project entries and fields atomically via temp-file + `renameSync`.
 * Zero `plugin/` or `@getpaseo/*` imports so `scripts/sync-plugin-core.mjs`
 * mirrors this file verbatim into `plugin/server/core/release-lab-settings.ts`.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FactoryError } from "./errors.ts";

export const STORE_EXECUTION_TARGETS = ["local", "github-actions"] as const;
export type StoreExecutionTarget = (typeof STORE_EXECUTION_TARGETS)[number];

const UNSAFE_PROJECT_SLUGS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidStoreExecutionTarget(value: unknown): value is StoreExecutionTarget {
  return value === "local" || value === "github-actions";
}

export function releaseLabSettingsPath(paseoHome: string): string {
  return join(paseoHome, "release-lab", "settings.json");
}

function loadRawReleaseLabSettings(paseoHome: string): Record<string, unknown> {
  const path = releaseLabSettingsPath(paseoHome);
  if (!existsSync(path)) return { version: 1, projects: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { version: 1, projects: {} };
  }
  if (!isPlainRecord(parsed)) return { version: 1, projects: {} };
  if (parsed.version !== undefined && parsed.version !== 1) return { version: 1, projects: {} };
  return parsed;
}

function nonEmptyTrimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Reads a Project's effective `executionTarget` and `remoteDispatchRepo` from
 * host-local `<paseoHome>/release-lab/settings.json` without mutating disk.
 */
export function readReleaseLabProjectSettings(
  paseoHome: string,
  projectSlug: string,
): { executionTarget: StoreExecutionTarget; remoteDispatchRepo: string | null } {
  const slug = projectSlug.trim();
  if (slug === "" || UNSAFE_PROJECT_SLUGS.has(slug)) {
    return { executionTarget: "local", remoteDispatchRepo: null };
  }
  const settings = loadRawReleaseLabSettings(paseoHome);
  const topHub = nonEmptyTrimmedString(settings.remoteDispatchRepo);
  const projects = isPlainRecord(settings.projects) ? settings.projects : null;
  const entry = projects && Object.hasOwn(projects, slug) && isPlainRecord(projects[slug]) ? projects[slug] : null;
  const executionTarget: StoreExecutionTarget =
    entry && entry.executionTarget === "github-actions" ? "github-actions" : "local";
  const projectHub = entry ? nonEmptyTrimmedString(entry.remoteDispatchRepo) : null;
  return {
    executionTarget,
    remoteDispatchRepo: projectHub ?? topHub,
  };
}

/**
 * Atomically updates `projects[projectSlug].executionTarget` in
 * `<paseoHome>/release-lab/settings.json`, strictly preserving `version: 1`,
 * all top-level keys (`remoteDispatchRepo`, `runnerLabels`,
 * `androidOnlyRunnerLabels`, `cleanupMode`), and all sibling project entries
 * and per-project fields.
 */
export function writeReleaseLabProjectExecutionTarget(
  paseoHome: string,
  projectSlug: string,
  executionTarget: StoreExecutionTarget,
): { executionTarget: StoreExecutionTarget; remoteDispatchRepo: string | null } {
  const slug = projectSlug.trim();
  if (slug === "" || UNSAFE_PROJECT_SLUGS.has(slug)) {
    throw new FactoryError(
      "invalid-project-slug",
      `Invalid projectSlug "${projectSlug}" for Release Lab settings`,
    );
  }
  if (!isValidStoreExecutionTarget(executionTarget)) {
    throw new FactoryError(
      "invalid-store-execution-target",
      `Store executionTarget must be "local" or "github-actions" (got ${String(executionTarget)})`,
    );
  }

  const current = loadRawReleaseLabSettings(paseoHome);
  const nextProjects: Record<string, Record<string, unknown>> = {};
  if (isPlainRecord(current.projects)) {
    for (const [key, value] of Object.entries(current.projects)) {
      const trimmedKey = key.trim();
      if (trimmedKey === "" || UNSAFE_PROJECT_SLUGS.has(trimmedKey)) continue;
      if (!isPlainRecord(value)) continue;
      nextProjects[trimmedKey] = { ...value };
    }
  }

  const existingEntry = Object.hasOwn(nextProjects, slug) ? nextProjects[slug] : undefined;
  nextProjects[slug] = {
    ...(existingEntry ?? {}),
    executionTarget,
  };

  const next: Record<string, unknown> = {
    ...current,
    version: 1,
    projects: nextProjects,
  };

  const path = releaseLabSettingsPath(paseoHome);
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    renameSync(tempPath, path);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }

  return readReleaseLabProjectSettings(paseoHome, slug);
}
