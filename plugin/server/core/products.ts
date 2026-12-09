/**
 * Multi-repo Product registry and state-path helpers (ADR 0085).
 *
 * A Product groups 1..N registered Member Projects on the same Paseo daemon
 * under a single shared `Product Supervisor` anchored at a chosen
 * `Primary Project`. All Product state lives under `<stateDir>/products/<slug>/`,
 * strictly isolated from `<stateDir>/projects/<member>/` so `projectReset` or
 * `projectDelete` on one member never corrupts sibling state.
 *
 * Zero Paseo imports — synced verbatim into `plugin/server/core/products.ts`.
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FactoryError } from "./errors.ts";
import { atomicJson, readOptionalJson } from "./json-store.ts";
import { listProjectRegistrations, readProjectRegistration } from "./project.ts";
import { safeId } from "./safe-id.ts";

export type ProductContractPolicy = "read-only";

export const PRODUCT_SLUG_MAX_CHARS = 64;
export const PRODUCT_ROTATION_STATES = ["rotation_requested", "rotation_in_progress"] as const;
export type ProductRotationState = (typeof PRODUCT_ROTATION_STATES)[number];

export interface ProductMember {
  /** Registered Project slug (must satisfy safeId(slug)). */
  slug: string;
  /** Optional descriptive role within the Product (e.g., "mobile", "backend", "api", "shared"). */
  role?: string;
  /** Slugs of upstream sibling members in this Product this member depends on (acyclic DAG). */
  dependsOn: string[];
  /** Workspace-relative path prefixes or globs readable read-only by Product siblings, Leads, Peers, & Supervisor. */
  contractPaths: string[];
  /** Access policy for contractPaths; always "read-only" in v1. */
  contractPolicy: ProductContractPolicy;
}

export interface ReleasedSupervisorRecord {
  agentId: string;
  waitingOnLeads: string[];
  releasedAt: string;
  reason: string;
}

export interface ProductRegistration {
  schemaVersion: 1;
  slug: string;
  name: string;
  primaryProject: string;
  members: ProductMember[];
  topologyRevision: number;
  /** Shared Product Supervisor binding & rotation state (migrated from Primary Project). */
  supervisor?: string;
  workspaceId?: string;
  releasedSupervisors?: ReleasedSupervisorRecord[];
  rotationState?: ProductRotationState | null;
  handoffRequestedAt?: string;
  createdAt: string;
  updatedAt: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidProductSlug(value: unknown): value is string {
  return safeId(value) && value.length >= 1 && value.length <= PRODUCT_SLUG_MAX_CHARS;
}

export function assertValidProductSlug(value: unknown): string {
  if (!isValidProductSlug(value)) {
    throw new FactoryError(
      "invalid-product-slug",
      `Product slug "${String(value)}" must be 1..${PRODUCT_SLUG_MAX_CHARS} safe identifier characters`,
    );
  }
  return value;
}

/** Derives a safe Product slug from a human display name. */
export function productSlugFromName(name: string): string {
  const normalized = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, PRODUCT_SLUG_MAX_CHARS)
    .replace(/[^a-z0-9]+$/g, "");
  return isValidProductSlug(normalized) ? normalized : "product";
}

export function productsDir(stateDir: string): string {
  return join(stateDir, "products");
}

export function productDir(stateDir: string, productSlug: string): string {
  return join(productsDir(stateDir), assertValidProductSlug(productSlug));
}

export function productRegistrationPath(stateDir: string, productSlug: string): string {
  return join(productDir(stateDir, productSlug), "product.json");
}

export function productLanesPath(stateDir: string, productSlug: string): string {
  return join(productDir(stateDir, productSlug), "lanes.json");
}

export function productMailboxPath(stateDir: string, productSlug: string): string {
  return join(productDir(stateDir, productSlug), "supervisor-mailbox.jsonl");
}

export function productHandoffPath(stateDir: string, productSlug: string): string {
  return join(productDir(stateDir, productSlug), "supervisor-handoff.md");
}

export function productHandoffExtractionPath(stateDir: string, productSlug: string): string {
  return join(productDir(stateDir, productSlug), "supervisor-handoff-extraction.json");
}

export function productHandoffProgressPath(stateDir: string, productSlug: string): string {
  return join(productDir(stateDir, productSlug), "handoff-supervisor.json");
}

export function productDispatchDepsPath(stateDir: string, productSlug: string): string {
  return join(productDir(stateDir, productSlug), "dispatch-deps.json");
}

/**
 * Validates member uniqueness, `dependsOn` references within the same Product,
 * and acyclic DAG structure via 3-color DFS (`0` unvisited, `1` visiting, `2` visited).
 */
export function validateProductMemberDependencies(members: readonly ProductMember[]): void {
  const memberSlugs = new Set<string>();
  for (const member of members) {
    if (!safeId(member.slug)) {
      throw new FactoryError("invalid-product-member", `Invalid member Project slug "${String(member.slug)}"`);
    }
    if (memberSlugs.has(member.slug)) {
      throw new FactoryError("duplicate-product-member", `Duplicate Product member "${member.slug}"`);
    }
    memberSlugs.add(member.slug);
  }

  const adj = new Map<string, string[]>();
  for (const member of members) {
    const deps: string[] = [];
    for (const dep of member.dependsOn) {
      if (dep === member.slug) {
        throw new FactoryError(
          "product-dependency-cycle",
          `Product member "${member.slug}" cannot depend on itself`,
        );
      }
      if (!memberSlugs.has(dep)) {
        throw new FactoryError(
          "invalid-product-dependency",
          `Product member "${member.slug}" depends on unknown sibling "${dep}"`,
        );
      }
      if (!deps.includes(dep)) deps.push(dep);
    }
    adj.set(member.slug, deps);
  }

  // 3-color DFS cycle detection: 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Map<string, 0 | 1 | 2>();
  for (const slug of memberSlugs) color.set(slug, 0);

  const stack: string[] = [];
  const visit = (slug: string): void => {
    color.set(slug, 1);
    stack.push(slug);
    for (const dep of adj.get(slug) ?? []) {
      const state = color.get(dep) ?? 0;
      if (state === 1) {
        const cycleStart = stack.indexOf(dep);
        const cyclePath = [...stack.slice(cycleStart), dep].join(" -> ");
        throw new FactoryError(
          "product-dependency-cycle",
          `Product member dependency cycle detected: ${cyclePath}`,
        );
      }
      if (state === 0) {
        visit(dep);
      }
    }
    stack.pop();
    color.set(slug, 2);
  };

  for (const slug of memberSlugs) {
    if (color.get(slug) === 0) visit(slug);
  }
}

function normalizeMember(raw: ProductMember): ProductMember {
  if (!safeId(raw.slug)) {
    throw new FactoryError("invalid-product-member", `Invalid member Project slug "${String(raw.slug)}"`);
  }
  if (raw.contractPolicy !== undefined && raw.contractPolicy !== "read-only") {
    throw new FactoryError(
      "invalid-contract-policy",
      `Member "${raw.slug}" contractPolicy must be "read-only"`,
    );
  }
  const dependsOn: string[] = [];
  if (Array.isArray(raw.dependsOn)) {
    for (const dep of raw.dependsOn) {
      if (typeof dep !== "string" || !safeId(dep)) {
        throw new FactoryError(
          "invalid-product-dependency",
          `Member "${raw.slug}" has invalid dependsOn entry "${String(dep)}"`,
        );
      }
      if (!dependsOn.includes(dep)) dependsOn.push(dep);
    }
  }
  const contractPaths: string[] = [];
  if (Array.isArray(raw.contractPaths)) {
    for (const p of raw.contractPaths) {
      if (typeof p !== "string" || p.trim() === "") {
        throw new FactoryError(
          "invalid-contract-paths",
          `Member "${raw.slug}" contractPaths must contain non-empty strings`,
        );
      }
      if (!contractPaths.includes(p)) contractPaths.push(p);
    }
  }
  const role = typeof raw.role === "string" && raw.role.trim() !== "" ? raw.role.trim() : undefined;
  return {
    slug: raw.slug,
    ...(role !== undefined ? { role } : {}),
    dependsOn,
    contractPaths,
    contractPolicy: "read-only",
  };
}

function normalizeReleasedSupervisors(raw: unknown): ReleasedSupervisorRecord[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ReleasedSupervisorRecord[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const agentId = typeof entry.agentId === "string" ? entry.agentId.trim() : "";
    const releasedAt = typeof entry.releasedAt === "string" ? entry.releasedAt.trim() : "";
    const reason = typeof entry.reason === "string" ? entry.reason : "released";
    const waitingRaw = Array.isArray(entry.waitingOnLeads)
      ? entry.waitingOnLeads
      : typeof entry.waitingOnLead === "string" && entry.waitingOnLead !== ""
        ? [entry.waitingOnLead]
        : [];
    const waitingOnLeads = [...new Set(waitingRaw.filter((id): id is string => typeof id === "string" && id !== ""))];
    if (agentId !== "" && releasedAt !== "" && !out.some((item) => item.agentId === agentId)) {
      out.push({ agentId, waitingOnLeads, releasedAt, reason });
    }
  }
  return out.length > 0 ? out : undefined;
}

export function validateProductRegistration(record: ProductRegistration): ProductRegistration {
  const slug = assertValidProductSlug(record.slug);
  if (record.schemaVersion !== 1) {
    throw new FactoryError("invalid-product", `Product "${slug}" schemaVersion must be 1`);
  }
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (name === "") {
    throw new FactoryError("invalid-product", `Product "${slug}" name must be non-empty`);
  }
  if (!Array.isArray(record.members) || record.members.length === 0) {
    throw new FactoryError("invalid-product", `Product "${slug}" must have at least 1 member`);
  }
  const members = record.members.map(normalizeMember);
  validateProductMemberDependencies(members);
  if (typeof record.primaryProject !== "string" || !members.some((m) => m.slug === record.primaryProject)) {
    throw new FactoryError(
      "invalid-primary-project",
      `Primary project "${String(record.primaryProject)}" must be one of the Product's members`,
    );
  }
  if (!Number.isInteger(record.topologyRevision) || record.topologyRevision < 1) {
    throw new FactoryError("invalid-product", `Product "${slug}" topologyRevision must be an integer >= 1`);
  }
  const createdAt = typeof record.createdAt === "string" && record.createdAt.trim() !== ""
    ? record.createdAt
    : new Date().toISOString();
  const updatedAt = typeof record.updatedAt === "string" && record.updatedAt.trim() !== ""
    ? record.updatedAt
    : createdAt;
  const releasedSupervisors = normalizeReleasedSupervisors(record.releasedSupervisors);
  const rotationState =
    record.rotationState === "rotation_requested" || record.rotationState === "rotation_in_progress"
      ? record.rotationState
      : record.rotationState === null
        ? null
        : undefined;

  return {
    schemaVersion: 1,
    slug,
    name,
    primaryProject: record.primaryProject,
    members,
    topologyRevision: record.topologyRevision,
    ...(typeof record.supervisor === "string" && record.supervisor.trim() !== ""
      ? { supervisor: record.supervisor.trim() }
      : {}),
    ...(typeof record.workspaceId === "string" && record.workspaceId.trim() !== ""
      ? { workspaceId: record.workspaceId.trim() }
      : {}),
    ...(releasedSupervisors !== undefined ? { releasedSupervisors } : {}),
    ...(rotationState !== undefined ? { rotationState } : {}),
    ...(typeof record.handoffRequestedAt === "string" && record.handoffRequestedAt.trim() !== ""
      ? { handoffRequestedAt: record.handoffRequestedAt.trim() }
      : {}),
    createdAt,
    updatedAt,
  };
}

/**
 * Enforces the single-Product membership invariant across both all
 * `<stateDir>/products/<star>/product.json` files and `<stateDir>/projects/<slug>/project.json`.
 */
export function assertProjectsAvailableForProduct(
  stateDir: string,
  memberSlugs: readonly string[],
  currentProductSlug?: string,
): void {
  const existingProducts = listProductRegistrations(stateDir);
  for (const slug of memberSlugs) {
    for (const product of existingProducts) {
      if (currentProductSlug !== undefined && product.slug === currentProductSlug) continue;
      if (product.members.some((m) => m.slug === slug)) {
        throw new FactoryError(
          "project-already-in-product",
          `Project "${slug}" already belongs to Product "${product.slug}"`,
        );
      }
    }
    const projectReg = readProjectRegistration(stateDir, slug);
    if (
      projectReg?.productSlug !== undefined &&
      projectReg.productSlug !== "" &&
      projectReg.productSlug !== currentProductSlug
    ) {
      throw new FactoryError(
        "project-already-in-product",
        `Project "${slug}" already belongs to Product "${projectReg.productSlug}"`,
      );
    }
  }
}

function parseProductRegistration(raw: unknown, expectedSlug?: string): ProductRegistration | undefined {
  if (!isPlainObject(raw)) return undefined;
  try {
    const candidate = raw as unknown as ProductRegistration;
    if (expectedSlug !== undefined && candidate.slug !== expectedSlug) return undefined;
    return validateProductRegistration(candidate);
  } catch {
    return undefined;
  }
}

/** Reads `<stateDir>/products/<slug>/product.json`; returns undefined when missing or invalid. */
export function readProductRegistration(stateDir: string, productSlug: string): ProductRegistration | undefined {
  if (!isValidProductSlug(productSlug)) return undefined;
  const path = join(productsDir(stateDir), productSlug, "product.json");
  let raw: unknown;
  try {
    raw = readOptionalJson(path, "product-json-invalid");
  } catch {
    return undefined;
  }
  if (raw === undefined) return undefined;
  return parseProductRegistration(raw, productSlug);
}

/** Lists all valid Product registrations on disk, sorted by slug. */
export function listProductRegistrations(stateDir: string): ProductRegistration[] {
  const dir = productsDir(stateDir);
  let slugs: string[];
  try {
    slugs = readdirSync(dir);
  } catch {
    return [];
  }
  const products: ProductRegistration[] = [];
  for (const slug of slugs) {
    const reg = readProductRegistration(stateDir, slug);
    if (reg !== undefined) products.push(reg);
  }
  return products.sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * Validates all Product invariants (including single-Product membership and
 * acyclic `dependsOn` DAG) and atomically persists `<stateDir>/products/<slug>/product.json`.
 */
export function writeProductRegistration(
  stateDir: string,
  record: ProductRegistration,
): ProductRegistration {
  const normalized = validateProductRegistration(record);
  assertProjectsAvailableForProduct(
    stateDir,
    normalized.members.map((m) => m.slug),
    normalized.slug,
  );
  atomicJson(productRegistrationPath(stateDir, normalized.slug), normalized);
  return normalized;
}

/** Deletes `<stateDir>/products/<slug>/` completely; returns true if the directory existed. */
export function deleteProductRegistration(stateDir: string, productSlug: string): boolean {
  const dir = productDir(stateDir, productSlug);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/**
 * Resolves the owning Product for `projectSlug`, checking `project.json.productSlug`
 * first and falling back to scanning `products/<star>/product.json`.
 */
export function findProductByProject(stateDir: string, projectSlug: string): ProductRegistration | undefined {
  if (!safeId(projectSlug)) return undefined;
  const projectReg = readProjectRegistration(stateDir, projectSlug);
  if (projectReg?.productSlug !== undefined && projectReg.productSlug !== "") {
    const direct = readProductRegistration(stateDir, projectReg.productSlug);
    if (direct !== undefined && direct.members.some((m) => m.slug === projectSlug)) {
      return direct;
    }
  }
  for (const product of listProductRegistrations(stateDir)) {
    if (product.members.some((m) => m.slug === projectSlug)) {
      return product;
    }
  }
  return undefined;
}

/**
 * Resolves a Product by exact slug, or by unambiguous exact display name.
 */
export function resolveProductRegistration(stateDir: string, slugOrName: string): ProductRegistration | undefined {
  const query = slugOrName.trim();
  if (query === "") return undefined;
  const bySlug = readProductRegistration(stateDir, query);
  if (bySlug !== undefined) return bySlug;
  const matches = listProductRegistrations(stateDir).filter((p) => p.name === query);
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Resolves a Member Project within a Product by exact `slug` or exact unambiguous `ProjectRegistration.name`.
 */
export function resolveProductMember(
  stateDir: string,
  product: ProductRegistration,
  projectQuery: string,
): ProductMember | undefined {
  const query = projectQuery.trim();
  if (query === "") return undefined;
  const bySlug = product.members.find((m) => m.slug === query);
  if (bySlug !== undefined) return bySlug;
  const nameMatches: ProductMember[] = [];
  const allRegs = listProjectRegistrations(stateDir);
  for (const member of product.members) {
    const reg = allRegs.find((r) => r.slug === member.slug) ?? readProjectRegistration(stateDir, member.slug);
    if (reg?.name === query) nameMatches.push(member);
  }
  return nameMatches.length === 1 ? nameMatches[0] : undefined;
}
