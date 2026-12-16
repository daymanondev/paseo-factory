/**
 * Single-writer Project/Product Supervisor SeatBinding & normalization (ADR 0085).
 *
 * Enforces the ADR 0085 invariant: `project.json.supervisor` MUST be cleared
 * (`null` / absent on disk) for every Project belonging to a Multi-Repo Product
 * (`productSlug` set or listed in `product.json.members`). Canonical Supervisor
 * identity for Product members always resolves from `product.json.supervisor`.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicJson } from "./core/json-store.ts";
import { clearRevivableSeat } from "./core/revivable-seats.ts";
import {
  findProductByProject,
  listProductRegistrations,
  readProductRegistration,
  type ProductRegistration,
} from "./core/products.ts";
import {
  listProjectRegistrations,
  projectStateDir,
  readProjectRegistration,
  writeProjectRegistration,
  type LeadRotationState,
  type ProjectRegistration,
  type ReleasedSupervisor,
} from "./core/project.ts";

export interface SeatBinding {
  supervisor: string | null;
  source: "product" | "project" | "none";
  staleProjectSupervisor: string | null;
}

export interface SeatBindingSelfHealEvent {
  event: "seat_binding_self_healed";
  slug: string;
  productSlug: string;
  clearedProjectSupervisor: string;
  canonicalSupervisor: string | null;
}

export type ProjectRegistrationPatch = Parameters<typeof writeProjectRegistration>[2];

function registrationPath(stateDir: string, slug: string): string {
  return join(projectStateDir(stateDir, slug), "project.json");
}

function readRawProjectJson(stateDir: string, slug: string): Record<string, unknown> | undefined {
  const path = registrationPath(stateDir, slug);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.root !== "string" || obj.root === "") return undefined;
    return obj;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the canonical Supervisor seat binding for a Project:
 * - When `productSlug` is set (or the Project belongs to a Product) and the
 *   Product loads, ALWAYS resolves `supervisor` from `product.json.supervisor`
 *   (never `project.json.supervisor`) and flags `staleProjectSupervisor`.
 * - When `productSlug` is set and the Product cannot load, never falls back to
 *   `project.json.supervisor` (returns `supervisor: null`, `source: "none"`).
 * - When standalone (`!productSlug`), resolves from `project.supervisor`.
 */
export function resolveSupervisorBinding(
  stateDir: string,
  projectOrSlug: string | ProjectRegistration,
): SeatBinding {
  const project =
    typeof projectOrSlug === "string"
      ? readProjectRegistration(stateDir, projectOrSlug)
      : projectOrSlug;
  const slug = typeof projectOrSlug === "string" ? projectOrSlug : projectOrSlug.slug;
  const explicitProductSlug =
    typeof project?.productSlug === "string" && project.productSlug.trim() !== ""
      ? project.productSlug.trim()
      : undefined;
  const staleProjectSupervisor =
    typeof project?.supervisor === "string" && project.supervisor !== "" ? project.supervisor : null;

  if (explicitProductSlug !== undefined) {
    const product = readProductRegistration(stateDir, explicitProductSlug);
    if (product === undefined) {
      return {
        supervisor: null,
        source: "none",
        staleProjectSupervisor,
      };
    }
    const productSupervisor =
      typeof product.supervisor === "string" && product.supervisor !== "" ? product.supervisor : null;
    return {
      supervisor: productSupervisor,
      source: productSupervisor !== null ? "product" : "none",
      staleProjectSupervisor,
    };
  }

  const owningProduct = findProductByProject(stateDir, slug);
  if (owningProduct !== undefined) {
    const productSupervisor =
      typeof owningProduct.supervisor === "string" && owningProduct.supervisor !== ""
        ? owningProduct.supervisor
        : null;
    return {
      supervisor: productSupervisor,
      source: productSupervisor !== null ? "product" : "none",
      staleProjectSupervisor,
    };
  }

  return {
    supervisor: staleProjectSupervisor,
    source: staleProjectSupervisor !== null ? "project" : "none",
    staleProjectSupervisor: null,
  };
}

/**
 * Atomically rewrites `<stateDir>/projects/<slug>/project.json` clearing ONLY
 * stale `supervisor` when the Project is a Product member, leaving every other
 * field intact, and logs a structured self-heal event.
 */
export function selfHealProjectSupervisorIfStale(
  stateDir: string,
  slug: string,
  options?: {
    onLog?: (message: string) => void;
    onSelfHeal?: (event: SeatBindingSelfHealEvent) => void;
  },
): {
  healed: boolean;
  clearedSupervisor: string | null;
  productSlug: string | null;
  binding: SeatBinding;
} {
  const raw = readRawProjectJson(stateDir, slug);
  if (raw === undefined) {
    return {
      healed: false,
      clearedSupervisor: null,
      productSlug: null,
      binding: resolveSupervisorBinding(stateDir, slug),
    };
  }

  const rawProductSlug =
    typeof raw.productSlug === "string" && raw.productSlug.trim() !== "" ? raw.productSlug.trim() : undefined;
  const owningProduct =
    rawProductSlug !== undefined
      ? (readProductRegistration(stateDir, rawProductSlug) ?? findProductByProject(stateDir, slug))
      : findProductByProject(stateDir, slug);
  const effectiveProductSlug = rawProductSlug ?? owningProduct?.slug ?? null;

  if (effectiveProductSlug === null) {
    return {
      healed: false,
      clearedSupervisor: null,
      productSlug: null,
      binding: resolveSupervisorBinding(stateDir, slug),
    };
  }

  const hasRawSupervisor =
    Object.prototype.hasOwnProperty.call(raw, "supervisor") &&
    raw.supervisor !== null &&
    raw.supervisor !== undefined;
  if (!hasRawSupervisor) {
    return {
      healed: false,
      clearedSupervisor: null,
      productSlug: effectiveProductSlug,
      binding: resolveSupervisorBinding(stateDir, slug),
    };
  }

  const staleSupervisor = typeof raw.supervisor === "string" && raw.supervisor !== "" ? raw.supervisor : null;
  const nextRaw: Record<string, unknown> = { ...raw };
  delete nextRaw.supervisor;
  atomicJson(registrationPath(stateDir, slug), nextRaw);

  const binding = resolveSupervisorBinding(stateDir, slug);
  if (staleSupervisor !== null) {
    const event: SeatBindingSelfHealEvent = {
      event: "seat_binding_self_healed",
      slug,
      productSlug: effectiveProductSlug,
      clearedProjectSupervisor: staleSupervisor,
      canonicalSupervisor: binding.supervisor,
    };
    options?.onSelfHeal?.(event);
    options?.onLog?.(`seat-binding: self-healed ${slug} (${JSON.stringify(event)})`);
  }

  return {
    healed: true,
    clearedSupervisor: staleSupervisor,
    productSlug: effectiveProductSlug,
    binding,
  };
}

/**
 * Single-writer normalized `project.json` persist: follows `writeProjectRegistration`
 * merge-by-field semantics, writes atomically via `atomicJson`, and enforces
 * `supervisor: null` whenever the Project belongs to a Product (`productSlug` set
 * and not being cleared via `productSlug: null`).
 */
export function writeNormalizedProjectRegistration(
  stateDir: string,
  slug: string,
  patch: ProjectRegistrationPatch,
  options?: {
    onLog?: (message: string) => void;
    onSelfHeal?: (event: SeatBindingSelfHealEvent) => void;
  },
): void {
  const prior = readProjectRegistration(stateDir, slug);
  const leavingProduct = patch.productSlug === null;
  const effectiveProductSlug = leavingProduct ? undefined : (patch.productSlug ?? prior?.productSlug);
  const owningProduct = leavingProduct ? undefined : findProductByProject(stateDir, slug);
  const resolvedProductSlug =
    effectiveProductSlug !== undefined && effectiveProductSlug !== ""
      ? effectiveProductSlug
      : owningProduct?.slug;
  const isProductMember = !leavingProduct && resolvedProductSlug !== undefined;

  if (isProductMember) {
    const staleSup =
      typeof patch.supervisor === "string" && patch.supervisor !== ""
        ? patch.supervisor
        : typeof prior?.supervisor === "string" && prior.supervisor !== ""
          ? prior.supervisor
          : null;
    if (staleSup !== null) {
      const prod = readProductRegistration(stateDir, resolvedProductSlug);
      const event: SeatBindingSelfHealEvent = {
        event: "seat_binding_self_healed",
        slug,
        productSlug: resolvedProductSlug,
        clearedProjectSupervisor: staleSup,
        canonicalSupervisor: prod?.supervisor ?? null,
      };
      options?.onSelfHeal?.(event);
      options?.onLog?.(`seat-binding: cleared member project supervisor on write (${JSON.stringify(event)})`);
    }
  }

  const name = patch.name === null ? undefined : (patch.name ?? prior?.name);
  const commonDir = patch.commonDir === null ? undefined : (patch.commonDir ?? prior?.commonDir);
  const supervisor = isProductMember
    ? undefined
    : patch.supervisor === null
      ? undefined
      : (patch.supervisor ?? prior?.supervisor);
  const lead = patch.lead === null ? undefined : (patch.lead ?? prior?.lead);
  const releasedSupervisors =
    patch.releasedSupervisors === null ? undefined : (patch.releasedSupervisors ?? prior?.releasedSupervisors);
  const rotationState = patch.rotationState === null ? undefined : (patch.rotationState ?? prior?.rotationState);
  const handoffRequestedAt =
    patch.handoffRequestedAt === null ? undefined : (patch.handoffRequestedAt ?? prior?.handoffRequestedAt);
  const workspaceId = patch.workspaceId === null ? undefined : (patch.workspaceId ?? prior?.workspaceId);
  const paseoProjectId = patch.paseoProjectId === null ? undefined : (patch.paseoProjectId ?? prior?.paseoProjectId);
  const productSlug = patch.productSlug === null ? undefined : (patch.productSlug ?? prior?.productSlug);
  const deliveredTopologyRevision =
    patch.deliveredTopologyRevision === null
      ? undefined
      : (patch.deliveredTopologyRevision ?? prior?.deliveredTopologyRevision);

  let taskWorkspaces: Record<string, string> | undefined;
  if (patch.taskWorkspaces === null) {
    taskWorkspaces = undefined;
  } else if (patch.taskWorkspaces !== undefined) {
    const merged: Record<string, string> = { ...(prior?.taskWorkspaces ?? {}) };
    for (const [task, wsId] of Object.entries(patch.taskWorkspaces)) {
      if (wsId === null) {
        delete merged[task];
      } else if (typeof wsId === "string" && wsId !== "") {
        merged[task] = wsId;
      }
    }
    taskWorkspaces = Object.keys(merged).length > 0 ? merged : undefined;
  } else {
    taskWorkspaces = prior?.taskWorkspaces;
  }

  let dispatchers: string[] | undefined;
  if (patch.dispatchers === null) {
    dispatchers = undefined;
  } else if (patch.dispatchers !== undefined) {
    const merged: string[] = [];
    for (const id of [...(prior?.dispatchers ?? []), ...patch.dispatchers]) {
      if (typeof id === "string" && id.trim() !== "" && !merged.includes(id.trim())) {
        merged.push(id.trim());
      }
    }
    dispatchers = merged.length > 0 ? merged : undefined;
  } else {
    dispatchers = prior?.dispatchers;
  }

  const record: Record<string, unknown> = { root: patch.root };
  if (name !== undefined) record.name = name;
  if (commonDir !== undefined) record.commonDir = commonDir;
  if (supervisor !== undefined) record.supervisor = supervisor;
  if (lead !== undefined) record.lead = lead;
  if (releasedSupervisors !== undefined && releasedSupervisors.length > 0) {
    record.releasedSupervisors = releasedSupervisors as ReleasedSupervisor[];
  }
  if (rotationState !== undefined) record.rotationState = rotationState as LeadRotationState;
  if (handoffRequestedAt !== undefined) record.handoffRequestedAt = handoffRequestedAt;
  if (workspaceId !== undefined) record.workspaceId = workspaceId;
  if (paseoProjectId !== undefined) record.paseoProjectId = paseoProjectId;
  if (taskWorkspaces !== undefined && Object.keys(taskWorkspaces).length > 0) record.taskWorkspaces = taskWorkspaces;
  if (dispatchers !== undefined && dispatchers.length > 0) record.dispatchers = dispatchers;
  if (productSlug !== undefined && productSlug !== "") record.productSlug = productSlug;
  if (deliveredTopologyRevision !== undefined) record.deliveredTopologyRevision = deliveredTopologyRevision;

  mkdirSync(projectStateDir(stateDir, slug), { recursive: true });
  atomicJson(registrationPath(stateDir, slug), record);

  if (isProductMember) {
    if (typeof patch.productSlug === "string" && patch.productSlug.trim() !== "") {
      clearRevivableSeat(stateDir, { seatKind: "supervisor", projectSlug: slug });
    }
  } else if (typeof patch.supervisor === "string" && patch.supervisor.trim() !== "") {
    clearRevivableSeat(stateDir, { seatKind: "supervisor", projectSlug: slug });
  }
}

/**
 * Purges `revivable-supervisor.json` for a standalone Project or Product Supervisor
 * (e.g. when superseded by a new Supervisor session, Adopt, Rotate, Reset, or cross-provider switch).
 */
export function clearRevivableSupervisorForScope(
  stateDir: string,
  scope: { projectSlug?: string; productSlug?: string },
): boolean {
  let cleared = false;
  if (typeof scope.productSlug === "string" && scope.productSlug.trim() !== "") {
    if (clearRevivableSeat(stateDir, { seatKind: "product-supervisor", productSlug: scope.productSlug.trim() })) {
      cleared = true;
    }
  }
  if (typeof scope.projectSlug === "string" && scope.projectSlug.trim() !== "") {
    const slug = scope.projectSlug.trim();
    if (clearRevivableSeat(stateDir, { seatKind: "supervisor", projectSlug: slug })) {
      cleared = true;
    }
    const owningProduct = findProductByProject(stateDir, slug);
    if (owningProduct !== undefined && owningProduct.slug !== scope.productSlug?.trim()) {
      if (clearRevivableSeat(stateDir, { seatKind: "product-supervisor", productSlug: owningProduct.slug })) {
        cleared = true;
      }
    }
  }
  return cleared;
}

/** Clears stale `project.json.supervisor` across every member of a Product. */
export function clearProductMemberSupervisors(
  stateDir: string,
  productOrSlug: string | ProductRegistration,
  options?: {
    onLog?: (message: string) => void;
    onSelfHeal?: (event: SeatBindingSelfHealEvent) => void;
  },
): SeatBindingSelfHealEvent[] {
  const product =
    typeof productOrSlug === "string" ? readProductRegistration(stateDir, productOrSlug) : productOrSlug;
  if (product === undefined) return [];
  const events: SeatBindingSelfHealEvent[] = [];
  for (const member of product.members) {
    const res = selfHealProjectSupervisorIfStale(stateDir, member.slug, {
      ...(options?.onLog !== undefined ? { onLog: options.onLog } : {}),
      onSelfHeal: (evt) => {
        events.push(evt);
        options?.onSelfHeal?.(evt);
      },
    });
    clearRevivableSeat(stateDir, { seatKind: "supervisor", projectSlug: member.slug });
    void res;
  }
  return events;
}

/** Scans all registered Projects and Products and self-heals stale member `project.json.supervisor`. */
export function selfHealAllProductMembers(
  stateDir: string,
  options?: {
    onLog?: (message: string) => void;
    onSelfHeal?: (event: SeatBindingSelfHealEvent) => void;
  },
): SeatBindingSelfHealEvent[] {
  const slugs = new Set<string>();
  for (const reg of listProjectRegistrations(stateDir)) slugs.add(reg.slug);
  for (const prod of listProductRegistrations(stateDir)) {
    for (const member of prod.members) slugs.add(member.slug);
  }
  const events: SeatBindingSelfHealEvent[] = [];
  for (const slug of [...slugs].sort((a, b) => a.localeCompare(b))) {
    selfHealProjectSupervisorIfStale(stateDir, slug, {
      ...(options?.onLog !== undefined ? { onLog: options.onLog } : {}),
      onSelfHeal: (evt) => {
        events.push(evt);
        options?.onSelfHeal?.(evt);
      },
    });
  }
  return events;
}
