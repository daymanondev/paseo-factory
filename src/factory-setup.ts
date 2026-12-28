/**
 * Pure core Factory setup policy, validation, canonicalization, hashing,
 * diagnostic scrubbing, out-of-ledger persistence, and interrupted-apply
 * recovery (ADR 0073).
 *
 * Zero `plugin/` or `@getpaseo/*` imports so `scripts/sync-plugin-core.mjs`
 * mirrors this file verbatim into `plugin/server/core/factory-setup.ts`.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { FactoryError } from "./errors.ts";
import { makeDurableDirectory } from "./history-stage.ts";
import { atomicJson, readOptionalJson, stateMutation } from "./json-store.ts";
import { projectStateDir } from "./project.ts";
import { PROJECT_RELEASE_MODES, PROJECT_STORE_RELEASE_MODES } from "./project-settings.ts";
import type { ProjectReleaseMode, ProjectStoreReleaseMode } from "./project-settings.ts";
import { STORE_EXECUTION_TARGETS, isValidStoreExecutionTarget } from "./release-lab-settings.ts";
import type { StoreExecutionTarget } from "./release-lab-settings.ts";
import { normalizeContractPaths } from "./product-contracts.ts";
import { MCP_NAME_MAX_CHARS, normalizeMcpName, safeId } from "./safe-id.ts";

export const FACTORY_SETUP_TIER1_COMPANIONS = ["factory-skills-pack"] as const;
export const FACTORY_SETUP_TIER2_COMPANIONS = ["factory-release-lab"] as const;
export const FACTORY_SETUP_COMPANION_IDS = [
  ...FACTORY_SETUP_TIER1_COMPANIONS,
  ...FACTORY_SETUP_TIER2_COMPANIONS,
] as const;

export const FACTORY_SETUP_MAX_ACTIONS = 16;
export const FACTORY_SETUP_MAX_REASON_CHARS = 500;
export const FACTORY_SETUP_MAX_HELPER_MCP_NAME_CHARS = MCP_NAME_MAX_CHARS;
export const FACTORY_SETUP_MAX_DIAGNOSTIC_CHARS = 500;
export const FACTORY_SETUP_RECOVERED_APPLYING_ERROR =
  "Daemon restarted while applying setup proposal — safe to Retry or Dismiss";

export const FACTORY_SETUP_CANONICAL_ORDER = [
  "vault_hydrate",
  "install_companion",
  "publish_github_private",
  "connect_github_origin",
  "set_release_mode",
  "set_store_release_mode",
  "set_store_execution_target",
  "set_skill_pack",
  "set_helper_mcp",
  "set_project_helper_mcp",
  "approve_repo_mcp",
  "sync_open_design",
  "set_product_member_contract",
  "align_project_docs",
] as const;

export type FactorySetupTier = 1 | 2;
export type FactorySetupCompanionId = (typeof FACTORY_SETUP_COMPANION_IDS)[number];

export type FactorySetupAction =
  | { kind: "install_companion"; id: FactorySetupCompanionId }
  | { kind: "publish_github_private"; owner: string; name: string; description?: string }
  | { kind: "connect_github_origin"; owner: string; name: string }
  | { kind: "set_release_mode"; mode: ProjectReleaseMode; branch?: string | null }
  | { kind: "set_store_release_mode"; mode: ProjectStoreReleaseMode }
  | { kind: "set_store_execution_target"; target: StoreExecutionTarget }
  | { kind: "set_skill_pack"; pack: string; enabled: boolean }
  | { kind: "set_helper_mcp"; name: string; enabled: boolean }
  | { kind: "set_project_helper_mcp"; name: string; enabled: boolean }
  | { kind: "approve_repo_mcp"; name: string; sha256: string }
  | { kind: "sync_open_design"; projectId: string }
  | {
      kind: "set_product_member_contract";
      project: string;
      role?: string;
      dependsOn?: string[];
      contractPaths?: string[];
      contractPolicy?: "read-only";
    }
  | { kind: "vault_hydrate" }
  | { kind: "align_project_docs" };

export type FactorySetupActionKind = FactorySetupAction["kind"];
export type FactorySetupActionScope = "machine-wide" | "project-scoped" | "product-scoped";
export type SetupProposalStatus = "pending" | "applying" | "failed";
export type SetupActionStepStatus = "pending" | "done" | "failed" | "skipped";
export type SetupAuditActor = "supervisor" | "owner-approved" | "owner-declined" | "owner-dismissed";

export interface SetupActionStepResult {
  index: number;
  action: FactorySetupAction;
  tier: FactorySetupTier;
  status: SetupActionStepStatus;
  summary?: string;
  error?: string;
}

export interface SetupProposalRecord {
  schemaVersion: 1;
  id: string;
  actionsHash: string;
  projectSlug: string;
  status: SetupProposalStatus;
  reason: string;
  warnings?: string[];
  supervisorHandoffAgentId?: string;
  actions: FactorySetupAction[];
  steps: SetupActionStepResult[];
  createdAt: string;
  updatedAt: string;
}

export interface SetupAuditEntry {
  timestamp: string;
  projectSlug: string;
  proposalId?: string;
  actionsHash?: string;
  tier: FactorySetupTier;
  actor: SetupAuditActor;
  reason: string;
  steps: SetupActionStepResult[];
}

export interface ValidatedFactorySetupInput {
  actions: FactorySetupAction[];
  canonicalActions: FactorySetupAction[];
  actionsHash: string;
  tier: FactorySetupTier;
  reason: string;
}

const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const ASCII_CONTROL_GLOBAL_RE = /[\u0000-\u001f\u007f]/g;
const NON_NEWLINE_REASON_CONTROL_GLOBAL_RE = /[\u0000-\u0008\u000b-\u001f\u007f\u0085]/g;
const MULTI_PARAGRAPH_RE = /\n[ \t]*\n/;
const FORBIDDEN_GIT_BRANCH_CHARS_RE = /[~^:?*\[]/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const GITHUB_OWNER_RE = /^(?!.*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_NAME_RE = /^[A-Za-z0-9._-]+$/;
const GITHUB_DESCRIPTION_MAX_CHARS = 350;

const CANONICAL_ORDER_RANK: Record<FactorySetupActionKind, number> = {
  vault_hydrate: 0,
  install_companion: 1,
  publish_github_private: 2,
  connect_github_origin: 3,
  set_release_mode: 4,
  set_store_release_mode: 5,
  set_store_execution_target: 6,
  set_skill_pack: 7,
  set_helper_mcp: 8,
  set_project_helper_mcp: 9,
  approve_repo_mcp: 10,
  sync_open_design: 11,
  set_product_member_contract: 12,
  align_project_docs: 13,
};

const ALLOWED_KEYS_BY_KIND: Record<FactorySetupActionKind, ReadonlySet<string>> = {
  install_companion: new Set(["kind", "id"]),
  publish_github_private: new Set(["kind", "owner", "name", "description"]),
  connect_github_origin: new Set(["kind", "owner", "name"]),
  set_release_mode: new Set(["kind", "mode", "branch"]),
  set_store_release_mode: new Set(["kind", "mode"]),
  set_store_execution_target: new Set(["kind", "target"]),
  set_skill_pack: new Set(["kind", "pack", "enabled"]),
  set_helper_mcp: new Set(["kind", "name", "enabled"]),
  set_project_helper_mcp: new Set(["kind", "name", "enabled"]),
  approve_repo_mcp: new Set(["kind", "name", "sha256"]),
  sync_open_design: new Set(["kind", "projectId"]),
  set_product_member_contract: new Set(["kind", "project", "role", "dependsOn", "contractPaths", "contractPolicy"]),
  vault_hydrate: new Set(["kind"]),
  align_project_docs: new Set(["kind"]),
};

const PROPOSAL_STATUSES: ReadonlySet<string> = new Set(["pending", "applying", "failed"]);
const STEP_STATUSES: ReadonlySet<string> = new Set(["pending", "done", "failed", "skipped"]);
const AUDIT_ACTORS: ReadonlySet<string> = new Set([
  "supervisor",
  "owner-approved",
  "owner-declined",
  "owner-dismissed",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => compareCodeUnits(a, b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`;
}

/**
 * Validates a git branch name using strict `git check-ref-format --branch`
 * safety rules. Accepts single-level (`main`) and hierarchical (`release/v1.0`)
 * branch names; rejects whitespace, control chars, leading `-`, bare `@`,
 * `HEAD`, `@{`, `..`, `\`, `~`, `^`, `:`, `?`, `*`, `[`, leading/trailing `/`,
 * `//`, trailing `.`, and path components starting with `.` or ending with `.lock`.
 */
export function isValidGitBranchRef(branch: string): boolean {
  if (typeof branch !== "string" || branch.length === 0) return false;
  if (ASCII_CONTROL_RE.test(branch)) return false;
  if (/\s/.test(branch)) return false;
  if (branch.startsWith("-")) return false;
  if (branch === "@") return false;
  if (branch === "HEAD") return false;
  if (branch.includes("@{")) return false;
  if (branch.includes("..")) return false;
  if (branch.includes("\\")) return false;
  if (FORBIDDEN_GIT_BRANCH_CHARS_RE.test(branch)) return false;
  if (branch.startsWith("/") || branch.endsWith("/") || branch.includes("//")) return false;
  if (branch.endsWith(".")) return false;
  const parts = branch.split("/");
  for (const part of parts) {
    if (part.length === 0 || part.startsWith(".") || part.endsWith(".lock")) {
      return false;
    }
  }
  return true;
}

export const isValidSetupBranchName = isValidGitBranchRef;

export function isValidGithubOwner(owner: string): boolean {
  if (typeof owner !== "string") return false;
  if (ASCII_CONTROL_RE.test(owner)) return false;
  const trimmed = owner.trim();
  if (trimmed.length === 0 || trimmed.length > 39) return false;
  return GITHUB_OWNER_RE.test(trimmed);
}

export function isValidGithubRepoName(name: string): boolean {
  if (typeof name !== "string") return false;
  if (ASCII_CONTROL_RE.test(name)) return false;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 100) return false;
  if (trimmed === "." || trimmed === ".." || trimmed.endsWith(".git")) return false;
  return GITHUB_REPO_NAME_RE.test(trimmed);
}

function sanitizeSetupReason(rawReason: unknown): string {
  if (typeof rawReason !== "string") {
    throw new FactoryError("invalid-setup-reason", "reason must be a string");
  }
  const normalized = rawReason
    .replace(/\r\n?/g, "\n")
    .replace(NON_NEWLINE_REASON_CONTROL_GLOBAL_RE, "");
  if (MULTI_PARAGRAPH_RE.test(normalized)) {
    throw new FactoryError("invalid-setup-reason", "reason must be a single paragraph");
  }
  const cleaned = normalized
    .replace(/[\n\t]+/g, " ")
    .trim();
  if (cleaned.length === 0) {
    throw new FactoryError("invalid-setup-reason", "reason must not be empty");
  }
  if (cleaned.length > FACTORY_SETUP_MAX_REASON_CHARS) {
    throw new FactoryError(
      "invalid-setup-reason",
      `reason must be at most ${FACTORY_SETUP_MAX_REASON_CHARS} characters`,
    );
  }
  return cleaned;
}

function assertNoUnexpectedDefinedKeys(
  raw: Record<string, unknown>,
  kind: FactorySetupActionKind,
  index: number,
): void {
  const allowed = ALLOWED_KEYS_BY_KIND[kind];
  for (const [key, value] of Object.entries(raw)) {
    if (allowed.has(key)) continue;
    if (value !== undefined && value !== null) {
      throw new FactoryError(
        "invalid-setup-action",
        `actions[${index}]: unexpected field "${key}" for ${kind}`,
      );
    }
  }
}

function validateActionAtIndex(raw: unknown, index: number): FactorySetupAction {
  const prefix = `actions[${index}]: `;
  if (!isPlainObject(raw)) {
    throw new FactoryError("invalid-setup-action", `${prefix}must be an object`);
  }
  const kind = raw.kind;
  if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(ALLOWED_KEYS_BY_KIND, kind)) {
    throw new FactoryError("invalid-setup-action", `${prefix}unknown or missing kind "${String(kind)}"`);
  }
  const typedKind = kind as FactorySetupActionKind;
  assertNoUnexpectedDefinedKeys(raw, typedKind, index);

  switch (typedKind) {
    case "install_companion": {
      if (typeof raw.id !== "string" || raw.id.trim() === "") {
        throw new FactoryError("invalid-setup-action", `${prefix}install_companion requires non-empty string id`);
      }
      if (!(FACTORY_SETUP_COMPANION_IDS as readonly string[]).includes(raw.id)) {
        throw new FactoryError(
          "setup-action-forbidden",
          `${prefix}companion "${raw.id}" is not in the setup whitelist`,
        );
      }
      return { kind: "install_companion", id: raw.id as FactorySetupCompanionId };
    }
    case "publish_github_private": {
      if (typeof raw.owner !== "string" || raw.owner.trim() === "") {
        throw new FactoryError("invalid-setup-action", `${prefix}publish_github_private.owner must be a non-empty string`);
      }
      const owner = raw.owner.trim();
      if (!isValidGithubOwner(raw.owner)) {
        throw new FactoryError(
          "invalid-github-owner",
          `${prefix}publish_github_private.owner "${owner}" is not a valid GitHub user or organization login`,
        );
      }
      if (typeof raw.name !== "string" || !isValidGithubRepoName(raw.name)) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}publish_github_private.name must be a valid GitHub repository name (1..100 chars, [A-Za-z0-9._-])`,
        );
      }
      const name = raw.name.trim();
      let description: string | undefined;
      if (raw.description !== undefined && raw.description !== null) {
        if (typeof raw.description !== "string" || ASCII_CONTROL_RE.test(raw.description)) {
          throw new FactoryError(
            "invalid-setup-action",
            `${prefix}publish_github_private.description must be a string without control characters`,
          );
        }
        const trimmedDescription = raw.description.trim();
        if (trimmedDescription.length > GITHUB_DESCRIPTION_MAX_CHARS) {
          throw new FactoryError(
            "invalid-setup-action",
            `${prefix}publish_github_private.description must be at most ${GITHUB_DESCRIPTION_MAX_CHARS} characters`,
          );
        }
        if (trimmedDescription !== "") {
          description = trimmedDescription;
        }
      }
      return {
        kind: "publish_github_private",
        owner,
        name,
        ...(description !== undefined ? { description } : {}),
      };
    }
    case "connect_github_origin": {
      if (typeof raw.owner !== "string" || raw.owner.trim() === "") {
        throw new FactoryError("invalid-setup-action", `${prefix}connect_github_origin.owner must be a non-empty string`);
      }
      const owner = raw.owner.trim();
      if (!isValidGithubOwner(raw.owner)) {
        throw new FactoryError(
          "invalid-github-owner",
          `${prefix}connect_github_origin.owner "${owner}" is not a valid GitHub user or organization login`,
        );
      }
      if (typeof raw.name !== "string" || !isValidGithubRepoName(raw.name)) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}connect_github_origin.name must be a valid GitHub repository name (1..100 chars, [A-Za-z0-9._-])`,
        );
      }
      return {
        kind: "connect_github_origin",
        owner,
        name: raw.name.trim(),
      };
    }
    case "set_release_mode": {
      if (typeof raw.mode !== "string" || !(PROJECT_RELEASE_MODES as readonly string[]).includes(raw.mode)) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}set_release_mode.mode must be one of ${PROJECT_RELEASE_MODES.join(", ")}`,
        );
      }
      if (raw.branch === undefined) {
        return { kind: "set_release_mode", mode: raw.mode as ProjectReleaseMode };
      }
      if (raw.branch === null) {
        return { kind: "set_release_mode", mode: raw.mode as ProjectReleaseMode, branch: null };
      }
      if (typeof raw.branch !== "string" || !isValidGitBranchRef(raw.branch)) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}invalid release branch "${String(raw.branch)}"`,
        );
      }
      return { kind: "set_release_mode", mode: raw.mode as ProjectReleaseMode, branch: raw.branch };
    }
    case "set_store_release_mode": {
      if (typeof raw.mode !== "string" || !(PROJECT_STORE_RELEASE_MODES as readonly string[]).includes(raw.mode)) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}set_store_release_mode.mode must be one of ${PROJECT_STORE_RELEASE_MODES.join(", ")}`,
        );
      }
      return { kind: "set_store_release_mode", mode: raw.mode as ProjectStoreReleaseMode };
    }
    case "set_store_execution_target": {
      if (!isValidStoreExecutionTarget(raw.target)) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}set_store_execution_target.target must be one of ${STORE_EXECUTION_TARGETS.join(", ")}`,
        );
      }
      return { kind: "set_store_execution_target", target: raw.target };
    }
    case "set_skill_pack": {
      if (typeof raw.pack !== "string" || !safeId(raw.pack)) {
        throw new FactoryError("invalid-setup-action", `${prefix}set_skill_pack.pack must be a safe identifier`);
      }
      if (typeof raw.enabled !== "boolean") {
        throw new FactoryError("invalid-setup-action", `${prefix}set_skill_pack.enabled must be a boolean`);
      }
      return { kind: "set_skill_pack", pack: raw.pack, enabled: raw.enabled };
    }
    case "set_helper_mcp": {
      if (typeof raw.name !== "string" || ASCII_CONTROL_RE.test(raw.name)) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}set_helper_mcp.name must be a string without control characters`,
        );
      }
      const normalizedName = normalizeMcpName(raw.name);
      if (normalizedName === null) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}set_helper_mcp.name must be a safe MCP identifier (1..${FACTORY_SETUP_MAX_HELPER_MCP_NAME_CHARS} chars)`,
        );
      }
      if (typeof raw.enabled !== "boolean") {
        throw new FactoryError("invalid-setup-action", `${prefix}set_helper_mcp.enabled must be a boolean`);
      }
      return { kind: "set_helper_mcp", name: normalizedName, enabled: raw.enabled };
    }
    case "set_project_helper_mcp": {
      if (typeof raw.name !== "string" || ASCII_CONTROL_RE.test(raw.name)) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}set_project_helper_mcp.name must be a string without control characters`,
        );
      }
      const normalizedName = normalizeMcpName(raw.name);
      if (normalizedName === null) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}set_project_helper_mcp.name must be a safe MCP identifier (1..${FACTORY_SETUP_MAX_HELPER_MCP_NAME_CHARS} chars)`,
        );
      }
      if (typeof raw.enabled !== "boolean") {
        throw new FactoryError("invalid-setup-action", `${prefix}set_project_helper_mcp.enabled must be a boolean`);
      }
      return { kind: "set_project_helper_mcp", name: normalizedName, enabled: raw.enabled };
    }
    case "approve_repo_mcp": {
      if (typeof raw.name !== "string" || ASCII_CONTROL_RE.test(raw.name)) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}approve_repo_mcp.name must be a string without control characters`,
        );
      }
      const normalizedName = normalizeMcpName(raw.name);
      if (normalizedName === null) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}approve_repo_mcp.name must be a safe MCP identifier (1..${FACTORY_SETUP_MAX_HELPER_MCP_NAME_CHARS} chars)`,
        );
      }
      if (typeof raw.sha256 !== "string" || ASCII_CONTROL_RE.test(raw.sha256)) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}approve_repo_mcp.sha256 must be a 64-character hex SHA-256 digest`,
        );
      }
      const sha256 = raw.sha256.trim().toLowerCase();
      if (!SHA256_HEX_RE.test(sha256)) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}approve_repo_mcp.sha256 must be a 64-character hex SHA-256 digest`,
        );
      }
      return { kind: "approve_repo_mcp", name: normalizedName, sha256 };
    }
    case "sync_open_design": {
      if (typeof raw.projectId !== "string" || !safeId(raw.projectId)) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}sync_open_design.projectId must be a safe identifier`,
        );
      }
      return { kind: "sync_open_design", projectId: raw.projectId };
    }
    case "set_product_member_contract": {
      if (typeof raw.project !== "string" || !safeId(raw.project)) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}set_product_member_contract.project must be a safe Project slug`,
        );
      }
      let role: string | undefined;
      if (raw.role !== undefined && raw.role !== null) {
        if (typeof raw.role !== "string" || ASCII_CONTROL_RE.test(raw.role) || raw.role.trim() === "" || raw.role.trim().length > 64) {
          throw new FactoryError(
            "invalid-setup-action",
            `${prefix}set_product_member_contract.role must be a non-empty string (<= 64 chars)`,
          );
        }
        role = raw.role.trim();
      }
      let dependsOn: string[] | undefined;
      if (raw.dependsOn !== undefined && raw.dependsOn !== null) {
        if (!Array.isArray(raw.dependsOn)) {
          throw new FactoryError(
            "invalid-setup-action",
            `${prefix}set_product_member_contract.dependsOn must be an array of Project slugs`,
          );
        }
        dependsOn = [];
        for (const dep of raw.dependsOn) {
          if (typeof dep !== "string" || !safeId(dep)) {
            throw new FactoryError(
              "invalid-setup-action",
              `${prefix}set_product_member_contract.dependsOn contains invalid slug "${String(dep)}"`,
            );
          }
          if (dep === raw.project) {
            throw new FactoryError(
              "product-dependency-cycle",
              `${prefix}set_product_member_contract member "${raw.project}" cannot depend on itself`,
            );
          }
          if (!dependsOn.includes(dep)) dependsOn.push(dep);
        }
      }
      let contractPaths: string[] | undefined;
      if (raw.contractPaths !== undefined && raw.contractPaths !== null) {
        contractPaths = normalizeContractPaths(raw.contractPaths);
      }
      let contractPolicy: "read-only" | undefined;
      if (raw.contractPolicy !== undefined && raw.contractPolicy !== null) {
        if (raw.contractPolicy !== "read-only") {
          throw new FactoryError(
            "invalid-setup-action",
            `${prefix}set_product_member_contract.contractPolicy must be "read-only"`,
          );
        }
        contractPolicy = "read-only";
      }
      if (role === undefined && dependsOn === undefined && contractPaths === undefined) {
        throw new FactoryError(
          "invalid-setup-action",
          `${prefix}set_product_member_contract requires at least one of role, dependsOn, or contractPaths`,
        );
      }
      return {
        kind: "set_product_member_contract",
        project: raw.project,
        ...(role !== undefined ? { role } : {}),
        ...(dependsOn !== undefined ? { dependsOn } : {}),
        ...(contractPaths !== undefined ? { contractPaths } : {}),
        ...(contractPolicy !== undefined ? { contractPolicy } : {}),
      };
    }
    case "vault_hydrate": {
      return { kind: "vault_hydrate" };
    }
    case "align_project_docs": {
      return { kind: "align_project_docs" };
    }
  }
}

function actionTargetKey(action: FactorySetupAction): string {
  switch (action.kind) {
    case "vault_hydrate":
      return "vault_hydrate";
    case "install_companion":
      return `install_companion:${action.id}`;
    case "publish_github_private":
    case "connect_github_origin":
      return "github_origin";
    case "set_release_mode":
      return "set_release_mode";
    case "set_store_release_mode":
      return "set_store_release_mode";
    case "set_store_execution_target":
      return "set_store_execution_target";
    case "set_skill_pack":
      return `set_skill_pack:${action.pack}`;
    case "set_helper_mcp":
      return `set_helper_mcp:${action.name}`;
    case "set_project_helper_mcp":
      return `set_project_helper_mcp:${action.name}`;
    case "approve_repo_mcp":
      return `approve_repo_mcp:${action.name}`;
    case "sync_open_design":
      return "sync_open_design";
    case "set_product_member_contract":
      return `set_product_member_contract:${action.project}`;
    case "align_project_docs":
      return "align_project_docs";
  }
}

function actionTieBreakKey(action: FactorySetupAction): string {
  switch (action.kind) {
    case "install_companion":
      return action.id;
    case "set_skill_pack":
      return action.pack;
    case "set_helper_mcp":
    case "set_project_helper_mcp":
    case "approve_repo_mcp":
      return action.name;
    case "sync_open_design":
      return action.projectId;
    case "set_product_member_contract":
      return action.project;
    default:
      return canonicalJson(action);
  }
}

function normalizeSetupAction(action: FactorySetupAction): FactorySetupAction {
  switch (action.kind) {
    case "install_companion":
      return { kind: "install_companion", id: action.id };
    case "publish_github_private": {
      const description = action.description?.trim();
      return {
        kind: "publish_github_private",
        owner: action.owner.trim(),
        name: action.name.trim(),
        ...(description !== undefined && description !== "" ? { description } : {}),
      };
    }
    case "connect_github_origin":
      return {
        kind: "connect_github_origin",
        owner: action.owner.trim(),
        name: action.name.trim(),
      };
    case "set_release_mode":
      return action.branch === undefined
        ? { kind: "set_release_mode", mode: action.mode }
        : { kind: "set_release_mode", mode: action.mode, branch: action.branch };
    case "set_store_release_mode":
      return { kind: "set_store_release_mode", mode: action.mode };
    case "set_store_execution_target":
      return { kind: "set_store_execution_target", target: action.target };
    case "set_skill_pack":
      return { kind: "set_skill_pack", pack: action.pack, enabled: action.enabled };
    case "set_helper_mcp":
      return { kind: "set_helper_mcp", name: action.name, enabled: action.enabled };
    case "set_project_helper_mcp":
      return { kind: "set_project_helper_mcp", name: action.name, enabled: action.enabled };
    case "approve_repo_mcp":
      return { kind: "approve_repo_mcp", name: action.name, sha256: action.sha256 };
    case "sync_open_design":
      return { kind: "sync_open_design", projectId: action.projectId };
    case "set_product_member_contract":
      return {
        kind: "set_product_member_contract",
        project: action.project,
        ...(action.role !== undefined ? { role: action.role } : {}),
        ...(action.dependsOn !== undefined ? { dependsOn: [...action.dependsOn] } : {}),
        ...(action.contractPaths !== undefined ? { contractPaths: [...action.contractPaths] } : {}),
        ...(action.contractPolicy !== undefined ? { contractPolicy: action.contractPolicy } : {}),
      };
    case "vault_hydrate":
      return { kind: "vault_hydrate" };
    case "align_project_docs":
      return { kind: "align_project_docs" };
  }
}

/**
 * Validates and normalizes `actions` (1..16 items, per-index errors, strict
 * whitelist/branch/safeId checks, duplicate/conflicting target rejection) and
 * `reason` (trimmed single paragraph, control chars stripped, 1..500 chars).
 */
export function validateFactorySetupInput(rawActions: unknown, rawReason: unknown): ValidatedFactorySetupInput {
  if (!Array.isArray(rawActions)) {
    throw new FactoryError("invalid-setup-actions", "actions must be an array");
  }
  if (rawActions.length === 0) {
    throw new FactoryError("invalid-setup-actions", "actions must contain at least 1 action");
  }
  if (rawActions.length > FACTORY_SETUP_MAX_ACTIONS) {
    throw new FactoryError(
      "invalid-setup-actions",
      `actions must contain at most ${FACTORY_SETUP_MAX_ACTIONS} actions`,
    );
  }

  const reason = sanitizeSetupReason(rawReason);
  const actions: FactorySetupAction[] = [];
  const seenTargets = new Set<string>();

  for (let i = 0; i < rawActions.length; i += 1) {
    const validated = validateActionAtIndex(rawActions[i], i);
    const target = actionTargetKey(validated);
    if (seenTargets.has(target)) {
      throw new FactoryError(
        "setup-action-conflict",
        `actions[${i}]: duplicate or conflicting action for "${target}"`,
      );
    }
    seenTargets.add(target);
    actions.push(validated);
  }

  const canonicalActions = canonicalizeSetupActions(actions);
  const tier = classifySetupBundleTier(canonicalActions);
  const actionsHash = computeSetupActionsHash(canonicalActions);

  return { actions, canonicalActions, actionsHash, tier, reason };
}

/**
 * Sorts a bundle into canonical dependency order with deterministic
 * intra-kind tie-breaking and stripped `undefined` optional fields.
 */
export function canonicalizeSetupActions(actions: readonly FactorySetupAction[]): FactorySetupAction[] {
  return actions
    .map(normalizeSetupAction)
    .sort((a, b) => {
      const rankDiff = CANONICAL_ORDER_RANK[a.kind] - CANONICAL_ORDER_RANK[b.kind];
      if (rankDiff !== 0) return rankDiff;
      const keyDiff = compareCodeUnits(actionTieBreakKey(a), actionTieBreakKey(b));
      if (keyDiff !== 0) return keyDiff;
      return compareCodeUnits(canonicalJson(a), canonicalJson(b));
    });
}

export function classifySetupActionTier(action: FactorySetupAction): FactorySetupTier {
  switch (action.kind) {
    case "vault_hydrate":
    case "set_skill_pack":
    case "set_project_helper_mcp":
    case "sync_open_design":
    case "align_project_docs":
      return 1;
    case "install_companion":
      return action.id === "factory-skills-pack" ? 1 : 2;
    case "publish_github_private":
    case "connect_github_origin":
    case "set_release_mode":
    case "set_store_release_mode":
    case "set_store_execution_target":
    case "set_helper_mcp":
    case "approve_repo_mcp":
    case "set_product_member_contract":
      return 2;
  }
}

export function classifySetupBundleTier(actions: readonly FactorySetupAction[]): FactorySetupTier {
  return actions.some((action) => classifySetupActionTier(action) === 2) ? 2 : 1;
}

export function classifySetupActionScope(action: FactorySetupAction): FactorySetupActionScope {
  switch (action.kind) {
    case "install_companion":
    case "set_helper_mcp":
      return "machine-wide";
    case "set_product_member_contract":
      return "product-scoped";
    case "vault_hydrate":
    case "publish_github_private":
    case "connect_github_origin":
    case "set_release_mode":
    case "set_store_release_mode":
    case "set_store_execution_target":
    case "set_skill_pack":
    case "set_project_helper_mcp":
    case "approve_repo_mcp":
    case "sync_open_design":
    case "align_project_docs":
      return "project-scoped";
  }
}

export function isSetupActionMachineWide(action: FactorySetupAction): boolean {
  return classifySetupActionScope(action) === "machine-wide";
}

export function formatSetupActionLabel(action: FactorySetupAction): string {
  switch (action.kind) {
    case "install_companion":
      return action.id === "factory-release-lab"
        ? "Install Release Lab (factory-release-lab)"
        : "Install Core Skill Pack (factory-skills-pack)";
    case "publish_github_private":
      return `Publish Private GitHub repo "${action.owner}/${action.name}"`;
    case "connect_github_origin":
      return `Connect Private GitHub origin "${action.owner}/${action.name}"`;
    case "set_release_mode":
      return `Set Release mode -> ${action.mode}${action.branch ? ` (branch ${action.branch})` : ""}`;
    case "set_store_release_mode":
      return `Set Store release mode -> ${action.mode}`;
    case "set_store_execution_target":
      return `Set Store execution target -> ${action.target === "github-actions" ? "GitHub Actions" : "Local"}`;
    case "set_skill_pack":
      return `${action.enabled ? "Enable" : "Disable"} skill pack "${action.pack}"`;
    case "set_helper_mcp":
      return `${action.enabled ? "Enable" : "Disable"} Helper MCP "${action.name}"`;
    case "set_project_helper_mcp":
      return `${action.enabled ? "Enable" : "Disable"} Project Helper MCP "${action.name}"`;
    case "approve_repo_mcp":
      return `Approve Repo MCP "${action.name}" (${action.sha256.slice(0, 12)})`;
    case "sync_open_design":
      return `Sync Open Design (${action.projectId})`;
    case "set_product_member_contract": {
      const parts: string[] = [];
      if (action.role !== undefined) parts.push(`role=${action.role}`);
      if (action.dependsOn !== undefined) parts.push(`dependsOn=[${action.dependsOn.join(", ")}]`);
      if (action.contractPaths !== undefined) parts.push(`${action.contractPaths.length} contract path(s)`);
      return `Set Product member "${action.project}" contract${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`;
    }
    case "vault_hydrate":
      return "Hydrate Private Vault (project-scoped)";
    case "align_project_docs":
      return "Align repository docs & .paseo-factory/manifest.json";
  }
}

export function computeSetupActionsHash(actions: readonly FactorySetupAction[]): string {
  const canonical = canonicalizeSetupActions(actions);
  return createHash("sha256").update(canonicalJson(canonical)).digest("hex");
}

export type SetupSecretPatternPhase = "pre-collapse" | "post-collapse";

export interface SetupSecretPatternRule {
  readonly id: string;
  readonly label: string;
  readonly phase: SetupSecretPatternPhase;
  /** Non-global RegExp (no `g` flag) so callers never share mutable `lastIndex`. */
  readonly pattern: RegExp;
  readonly replacement: string;
}

export interface SecretPatternHit {
  readonly id: string;
  readonly label: string;
  readonly count: number;
}

/**
 * Ordered secret-detection rules shared between `scrubSetupDiagnostic` and Watch's
 * deterministic `secret_regex_hits` pre-scanner (ADR 0075 Decision 3).
 * Patterns intentionally omit the `g` flag so shared rule definitions remain stateless.
 */
export const SETUP_SECRET_PATTERNS: readonly SetupSecretPatternRule[] = [
  {
    id: "pem-private-key",
    label: "PEM private key",
    phase: "pre-collapse",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    id: "pem-private-key-truncated",
    label: "Truncated PEM private key",
    phase: "pre-collapse",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    id: "url-userpass",
    label: "URL user:pass credentials",
    phase: "post-collapse",
    // Only the first letter in a run of valid scheme characters can
    // start a match. Retrying every suffix makes long tool output quadratic.
    pattern: /([a-zA-Z](?<![a-zA-Z][0-9+.-]*[a-zA-Z])[a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/,
    replacement: "$1[REDACTED]@",
  },
  {
    id: "http-userinfo",
    label: "HTTP URL userinfo",
    phase: "post-collapse",
    pattern: /(https?:\/\/)([^/\s:@]+)@/i,
    replacement: "$1[REDACTED]@",
  },
  {
    id: "query-secret",
    label: "URL query secret",
    phase: "post-collapse",
    pattern: /([?&](?:api[_-]?key|token|secret|password|passphrase|auth|access_token)=)([^&\s]+)/i,
    replacement: "$1[REDACTED]",
  },
  {
    id: "auth-header",
    label: "Bearer/Basic auth header",
    phase: "post-collapse",
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/i,
    replacement: "$1 [REDACTED]",
  },
  {
    id: "github-token",
    label: "GitHub token",
    phase: "post-collapse",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/,
    replacement: "[REDACTED_TOKEN]",
  },
  {
    id: "provider-api-key",
    label: "Provider/Cloud API key",
    phase: "post-collapse",
    pattern: /\b(?:sk-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16})\b/,
    replacement: "[REDACTED_KEY]",
  },
  {
    id: "env-secret-assignment",
    label: "Environment secret assignment",
    phase: "post-collapse",
    pattern:
      /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSPHRASE|API_KEY|AUTH_KEY|ASC_KEY[A-Z0-9_]*|PRIVATE_KEY)[A-Z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/i,
    replacement: "$1=[REDACTED]",
  },
] as const;

const REDACTED_PLACEHOLDER_LITERALS = new Set([
  "[REDACTED]",
  "[REDACTED_TOKEN]",
  "[REDACTED_KEY]",
  "[REDACTED_PRIVATE_KEY]",
]);

function cloneGlobalPattern(pattern: RegExp): RegExp {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags);
}

function stripAnsiEscapes(text: string): string {
  return text
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b[@-_]/g, "");
}

function isPlaceholderMatch(ruleId: string, match: RegExpMatchArray): boolean {
  const whole = match[0];
  if (REDACTED_PLACEHOLDER_LITERALS.has(whole)) return true;
  switch (ruleId) {
    case "url-userpass":
      return REDACTED_PLACEHOLDER_LITERALS.has(match[2] ?? "") && REDACTED_PLACEHOLDER_LITERALS.has(match[3] ?? "");
    case "http-userinfo":
    case "query-secret":
      return REDACTED_PLACEHOLDER_LITERALS.has(match[2] ?? "");
    case "auth-header": {
      const rest = whole.replace(/^(?:Bearer|Basic)\s+/i, "").trim();
      return REDACTED_PLACEHOLDER_LITERALS.has(rest);
    }
    case "env-secret-assignment": {
      const eq = whole.indexOf("=");
      if (eq === -1) return false;
      let rhs = whole.slice(eq + 1).trim();
      if ((rhs.startsWith('"') && rhs.endsWith('"')) || (rhs.startsWith("'") && rhs.endsWith("'"))) {
        rhs = rhs.slice(1, -1).trim();
      }
      return REDACTED_PLACEHOLDER_LITERALS.has(rhs);
    }
    default:
      return false;
  }
}

/**
 * Statelessly scans `text` for matches against `SETUP_SECRET_PATTERNS` without
 * sharing `/g` `lastIndex` state or returning raw matched secret strings.
 * Guards against double-counting complete PEM blocks as truncated PEMs and
 * ignores exact `[REDACTED*]` literal placeholders.
 */
export function scanSecretPatterns(text: string): SecretPatternHit[] {
  const raw = String(text);
  if (raw === "") return [];

  const ansiCleaned = stripAnsiEscapes(raw);
  const hits: SecretPatternHit[] = [];

  let preScanText = ansiCleaned;
  for (const rule of SETUP_SECRET_PATTERNS) {
    if (rule.phase !== "pre-collapse") continue;
    const matches = [...preScanText.matchAll(cloneGlobalPattern(rule.pattern))].filter(
      (m) => !isPlaceholderMatch(rule.id, m),
    );
    if (matches.length > 0) {
      hits.push({ id: rule.id, label: rule.label, count: matches.length });
      // Prevent complete PEM blocks from also counting as truncated PEM blocks,
      // and avoid re-scanning matched PEM interiors in post-collapse env checks.
      preScanText = preScanText.replace(cloneGlobalPattern(rule.pattern), rule.replacement);
    }
  }

  const collapsed = preScanText
    .replace(/[\r\n\t]+/g, " ")
    .replace(ASCII_CONTROL_GLOBAL_RE, "");

  for (const rule of SETUP_SECRET_PATTERNS) {
    if (rule.phase !== "post-collapse") continue;
    const matches = [...collapsed.matchAll(cloneGlobalPattern(rule.pattern))].filter(
      (m) => !isPlaceholderMatch(rule.id, m),
    );
    if (matches.length > 0) {
      hits.push({ id: rule.id, label: rule.label, count: matches.length });
    }
  }

  return hits;
}

/**
 * Strips ANSI escape sequences and control characters, redacts common secret
 * patterns (PEM private keys, Bearer/Basic auth, URL credentials, GitHub/API
 * tokens, env secret assignments), and caps length at `<= maxChars` (default 500).
 */
export function scrubSetupDiagnostic(text: string, maxChars = FACTORY_SETUP_MAX_DIAGNOSTIC_CHARS): string {
  const limit = Number.isFinite(maxChars) && maxChars >= 1 ? Math.floor(maxChars) : FACTORY_SETUP_MAX_DIAGNOSTIC_CHARS;
  let cleaned = stripAnsiEscapes(String(text));
  for (const rule of SETUP_SECRET_PATTERNS) {
    if (rule.phase === "pre-collapse") {
      cleaned = cleaned.replace(cloneGlobalPattern(rule.pattern), rule.replacement);
    }
  }
  cleaned = cleaned
    .replace(/[\r\n\t]+/g, " ")
    .replace(ASCII_CONTROL_GLOBAL_RE, "");
  for (const rule of SETUP_SECRET_PATTERNS) {
    if (rule.phase === "post-collapse") {
      cleaned = cleaned.replace(cloneGlobalPattern(rule.pattern), rule.replacement);
    }
  }
  cleaned = cleaned.replace(/\s+/g, " ").trim();

  if (cleaned.length <= limit) return cleaned;
  if (limit === 1) return "…";
  let cut = limit - 1;
  const lastCode = cleaned.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1;
  }
  return `${cleaned.slice(0, cut)}…`;
}

function sanitizeStepResult(step: SetupActionStepResult): SetupActionStepResult {
  const sanitized: SetupActionStepResult = {
    index: step.index,
    action: normalizeSetupAction(step.action),
    tier: step.tier,
    status: step.status,
  };
  if (step.summary !== undefined) {
    sanitized.summary = scrubSetupDiagnostic(step.summary);
  }
  if (step.error !== undefined) {
    sanitized.error = scrubSetupDiagnostic(step.error);
  }
  return sanitized;
}

function isStepResult(value: unknown): value is SetupActionStepResult {
  if (!isPlainObject(value)) return false;
  if (!Number.isSafeInteger(value.index) || (value.index as number) < 0) return false;
  if (value.tier !== 1 && value.tier !== 2) return false;
  if (typeof value.status !== "string" || !STEP_STATUSES.has(value.status)) return false;
  if (value.summary !== undefined && typeof value.summary !== "string") return false;
  if (value.error !== undefined && typeof value.error !== "string") return false;
  try {
    validateActionAtIndex(value.action, value.index as number);
  } catch {
    return false;
  }
  return true;
}

function isSetupProposalRecord(value: unknown): value is SetupProposalRecord {
  if (!isPlainObject(value)) return false;
  if (value.schemaVersion !== 1) return false;
  if (typeof value.id !== "string" || value.id.trim() === "") return false;
  if (typeof value.actionsHash !== "string" || !/^[a-f0-9]{64}$/.test(value.actionsHash)) return false;
  if (typeof value.projectSlug !== "string" || !safeId(value.projectSlug)) return false;
  if (typeof value.status !== "string" || !PROPOSAL_STATUSES.has(value.status)) return false;
  if (typeof value.reason !== "string" || value.reason.trim() === "") return false;
  if (typeof value.createdAt !== "string" || value.createdAt.trim() === "") return false;
  if (typeof value.updatedAt !== "string" || value.updatedAt.trim() === "") return false;
  if (
    value.warnings !== undefined &&
    (!Array.isArray(value.warnings) || !value.warnings.every((warning) => typeof warning === "string"))
  ) {
    return false;
  }
  if (
    value.supervisorHandoffAgentId !== undefined &&
    (typeof value.supervisorHandoffAgentId !== "string" || value.supervisorHandoffAgentId.trim() === "")
  ) {
    return false;
  }
  if (!Array.isArray(value.actions) || value.actions.length === 0) return false;
  for (let i = 0; i < value.actions.length; i += 1) {
    try {
      validateActionAtIndex(value.actions[i], i);
    } catch {
      return false;
    }
  }
  if (!Array.isArray(value.steps) || !value.steps.every(isStepResult)) return false;
  return true;
}

function isSetupAuditEntry(value: unknown): value is SetupAuditEntry {
  if (!isPlainObject(value)) return false;
  if (typeof value.timestamp !== "string" || value.timestamp.trim() === "") return false;
  if (typeof value.projectSlug !== "string" || !safeId(value.projectSlug)) return false;
  if (value.proposalId !== undefined && (typeof value.proposalId !== "string" || value.proposalId.trim() === "")) {
    return false;
  }
  if (value.actionsHash !== undefined && (typeof value.actionsHash !== "string" || !/^[a-f0-9]{64}$/.test(value.actionsHash))) {
    return false;
  }
  if (value.tier !== 1 && value.tier !== 2) return false;
  if (typeof value.actor !== "string" || !AUDIT_ACTORS.has(value.actor)) return false;
  if (typeof value.reason !== "string" || value.reason.trim() === "") return false;
  if (!Array.isArray(value.steps) || !value.steps.every(isStepResult)) return false;
  return true;
}

export function setupProposalPath(stateDir: string, slug: string): string {
  if (!safeId(slug)) throw new FactoryError("invalid-project-slug", slug);
  return join(projectStateDir(stateDir, slug), "setup-proposal.json");
}

export function setupAuditPath(stateDir: string, slug: string): string {
  if (!safeId(slug)) throw new FactoryError("invalid-project-slug", slug);
  return join(projectStateDir(stateDir, slug), "setup-audit.jsonl");
}

export function readSetupProposal(stateDir: string, slug: string): SetupProposalRecord | undefined {
  const path = setupProposalPath(stateDir, slug);
  const raw = readOptionalJson(path, "setup-proposal-invalid");
  if (raw === undefined) return undefined;
  if (!isSetupProposalRecord(raw) || raw.projectSlug !== slug) {
    throw new FactoryError("setup-proposal-invalid", `setup-proposal-invalid: ${path}`);
  }
  return raw;
}

export function writeSetupProposal(
  stateDir: string,
  slug: string,
  record: SetupProposalRecord,
): SetupProposalRecord {
  const path = setupProposalPath(stateDir, slug);
  if (!isSetupProposalRecord(record) || record.projectSlug !== slug) {
    throw new FactoryError("setup-proposal-invalid", `setup-proposal-invalid: ${path}`);
  }
  const normalized: SetupProposalRecord = {
    schemaVersion: 1,
    id: record.id,
    actionsHash: record.actionsHash,
    projectSlug: record.projectSlug,
    status: record.status,
    reason: record.reason,
    ...(record.warnings !== undefined ? { warnings: [...record.warnings] } : {}),
    ...(record.supervisorHandoffAgentId !== undefined
      ? { supervisorHandoffAgentId: record.supervisorHandoffAgentId }
      : {}),
    actions: record.actions.map(normalizeSetupAction),
    steps: record.steps.map(sanitizeStepResult),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  return stateMutation(stateDir, () => {
    atomicJson(path, normalized);
    return normalized;
  });
}

export function clearSetupProposal(stateDir: string, slug: string): boolean {
  const path = setupProposalPath(stateDir, slug);
  return stateMutation(stateDir, () => {
    const existed = existsSync(path);
    rmSync(path, { force: true });
    return existed;
  });
}

export function appendSetupAudit(
  stateDir: string,
  slug: string,
  entry: Omit<SetupAuditEntry, "timestamp"> & { timestamp?: string },
): SetupAuditEntry {
  const path = setupAuditPath(stateDir, slug);
  const normalized: SetupAuditEntry = {
    timestamp: entry.timestamp?.trim() || new Date().toISOString(),
    projectSlug: entry.projectSlug,
    ...(entry.proposalId !== undefined ? { proposalId: entry.proposalId } : {}),
    ...(entry.actionsHash !== undefined ? { actionsHash: entry.actionsHash } : {}),
    tier: entry.tier,
    actor: entry.actor,
    reason: entry.reason,
    steps: entry.steps.map(sanitizeStepResult),
  };
  if (!isSetupAuditEntry(normalized) || normalized.projectSlug !== slug) {
    throw new FactoryError("setup-audit-invalid", `setup-audit-invalid: ${path}`);
  }
  return stateMutation(stateDir, () => {
    makeDurableDirectory(dirname(path));
    const fd = openSync(path, "a", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(normalized)}\n`, undefined, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return normalized;
  });
}

export function readSetupAudit(stateDir: string, slug: string): SetupAuditEntry[] {
  const path = setupAuditPath(stateDir, slug);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new FactoryError("setup-audit-invalid", `setup-audit-invalid: ${path}: ${String(error)}`);
  }
  const entries: SetupAuditEntry[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new FactoryError("setup-audit-invalid", `setup-audit-invalid: ${path}:${i + 1}: ${String(error)}`);
    }
    if (!isSetupAuditEntry(parsed) || parsed.projectSlug !== slug) {
      throw new FactoryError("setup-audit-invalid", `setup-audit-invalid: ${path}:${i + 1}`);
    }
    entries.push(parsed);
  }
  return entries;
}

export function clearSetupAudit(stateDir: string, slug: string): boolean {
  const path = setupAuditPath(stateDir, slug);
  return stateMutation(stateDir, () => {
    const existed = existsSync(path);
    rmSync(path, { force: true });
    return existed;
  });
}

function isProposalRunActive(
  activeProposalRuns: ReadonlySet<string> | ReadonlyMap<string, unknown> | undefined,
  slug: string,
  proposalId: string,
): boolean {
  if (activeProposalRuns === undefined) return false;
  if ("get" in activeProposalRuns && typeof activeProposalRuns.get === "function") {
    const bySlug = activeProposalRuns.get(slug);
    if (bySlug !== undefined && bySlug !== false && bySlug !== null) {
      return typeof bySlug === "string" ? bySlug === proposalId : true;
    }
    const byId = activeProposalRuns.get(proposalId);
    return byId !== undefined && byId !== false && byId !== null;
  }
  return activeProposalRuns.has(slug) || activeProposalRuns.has(proposalId);
}

/**
 * Recovers an orphaned `"applying"` setup proposal (no active single-flight
 * runner in `activeProposalRuns`) into `"failed"` so `Retry` or `Dismiss`
 * remains available and `setup-proposal-busy` never wedges after a crash.
 */
export function recoverInterruptedSetupProposal(
  stateDir: string,
  slug: string,
  activeProposalRuns?: ReadonlySet<string> | ReadonlyMap<string, unknown>,
  now: () => string = () => new Date().toISOString(),
): SetupProposalRecord | undefined {
  const initial = readSetupProposal(stateDir, slug);
  if (initial === undefined || initial.status !== "applying") return initial;
  if (isProposalRunActive(activeProposalRuns, slug, initial.id)) return initial;

  return stateMutation(stateDir, () => {
    const current = readSetupProposal(stateDir, slug);
    if (current === undefined || current.status !== "applying") return current;
    if (isProposalRunActive(activeProposalRuns, slug, current.id)) return current;

    let markedFailure = false;
    const nextSteps: SetupActionStepResult[] = current.steps.map((step) => {
      if (step.status === "done") return step;
      if (!markedFailure) {
        markedFailure = true;
        return {
          ...step,
          status: "failed",
          error: FACTORY_SETUP_RECOVERED_APPLYING_ERROR,
        };
      }
      const { error: _staleError, ...rest } = step;
      return {
        ...rest,
        status: "skipped",
      };
    });
    if (!markedFailure && nextSteps.length > 0) {
      const lastIndex = nextSteps.length - 1;
      nextSteps[lastIndex] = {
        ...nextSteps[lastIndex],
        status: "failed",
        error: FACTORY_SETUP_RECOVERED_APPLYING_ERROR,
      };
    }

    const recovered: SetupProposalRecord = {
      ...current,
      status: "failed",
      steps: nextSteps,
      updatedAt: now(),
    };
    atomicJson(setupProposalPath(stateDir, slug), recovered);
    return recovered;
  });
}
