/**
 * The project registry (v0.0.14, ADR 0010 §1/§5): every project the factory
 * has seated records its identity in `<stateDir>/projects/<slug>/project.json`
 * — the durable `<project-slug>` → `<project-root>` binding the surface's
 * Project Selector lists and the session-open env injection matches seat
 * agent ids against. The registry is a cache of identities the ledger and
 * the daemon already hold; a missing or corrupt file degrades to discovery
 * from live seat agents, never to a wrong guess.
 *
 * v0.0.18: the registry lives in the pure-Node core (`src/project.ts`,
 * vendored here as `./core/project.ts`) so paseo-factory and its Companion
 * plugins share one source of truth (ADR 0012, spec §Implementation
 * Decisions 1). This module is the backward-compatible re-export layer.
 *
 * v0.0.89 (ADR 0045 §1): this module also owns the Per-Project Factory
 * Registry (`createFactoryRegistry` / `factoryRegistryFor`) and the
 * context-first target-Project resolver (`resolveTargetProject`) every
 * Spool request, surface RPC call, CLI invocation, and permit ask routes
 * through — one Factory instance, one serialized writer lane, and one
 * isolated state directory per registered Project.
 */
export {
  resolveProject,
  resolveOrBootstrapProject,
  ensureGitRepository,
  readProjectRegistration,
  listProjectRegistrations,
  discoverProjects,
} from "./core/project.ts";
export {
  writeNormalizedProjectRegistration,
  writeNormalizedProjectRegistration as writeProjectRegistration,
  resolveSupervisorBinding,
  selfHealProjectSupervisorIfStale,
  clearProductMemberSupervisors,
  selfHealAllProductMembers,
} from "./seat-binding.ts";
export type { SeatBinding, SeatBindingSelfHealEvent } from "./seat-binding.ts";
export type {
  ProjectResolution,
  BootstrapProjectOptions,
  BootstrapProjectResolution,
  DiscoveredProject,
  ProjectRegistration,
} from "./core/project.ts";

import { resolveProject as resolveCoreProject, readProjectRegistration as existingRegistration, listProjectRegistrations } from "./core/project.ts";
export { ensureProjectRegistered } from "./core/project.ts";
import { selfHealProjectSupervisorIfStale } from "./seat-binding.ts";
import { createFactory } from "./core/factory.ts";
import type { Factory } from "./core/factory.ts";
import type { TimelineFetcher } from "./core/watch.ts";
import { FactoryError } from "./core/errors.ts";
import { readCorrelations } from "./core/correlations.ts";
import { parseTaskWorktreePath } from "./core/workspace.ts";
import { resolve as resolvePath } from "node:path";

// ---- the Per-Project Factory Registry (v0.0.89, ADR 0045 §1) --------------------------------
//
// The plugin server no longer runs one unscoped root Factory for every
// Project: each registered Project owns its own Factory instance — its own
// serialized writer lane (the per-ledger LedgerAdmission), its own
// ledger.jsonl, report-*/gate-* files under
// `<stateDir>/projects/<slug>/`. Independent Projects never block one
// another's Ledger writes or Gate runs; the single-writer invariant holds
// WITHIN each Project. The root Factory remains as the lightweight fallback
// strictly for unbound machine-level operations (upgrade, machine lanes).

export interface LedgerMutateEvent {
  projectSlug?: string;
  method: "append" | "purgeWhere" | "activateHistory" | "refreshHistoryFromDisk";
}

export interface FactoryRegistryOptions {
  stateDir: string;
  /** The timeline feed every per-Project Factory's watch pass shares (the shell's one captured PaseoApi). */
  fetchTimeline?: TimelineFetcher;
  onLog?: (message: string) => void;
  /** Optional hook notified after a ledger mutation completes on root or a per-Project Factory. */
  onLedgerMutate?: (event: LedgerMutateEvent) => void;
  /**
   * An already-constructed root Factory (tests construct their own) — the
   * registry adopts it as its root instead of opening a second one on the
   * same root ledger.
   */
  root?: Factory;
}

/** The lazy per-Project Factory registry — `factoryForProject(slug)` is the one door. */
export interface FactoryRegistry {
  readonly stateDir: string;
  /** The lightweight root fallback Factory — unbound, machine-level operations only. */
  readonly root: Factory;
  /** The (cached) Factory instance owning `<stateDir>/projects/<slug>/` — created lazily on first use. */
  factoryForProject(slug: string): Factory;
  /**
   * The already-open Factory for `slug`, when one exists — a pure peek that
   * never opens, validates, or recovers anything (a read must not mint state
   * or perturb a ledger mid-maintenance; the polling paths use this).
   */
  cachedFactoryFor(slug: string): Factory | undefined;
  /** Every registered Project's slug, registry (slug) order — the live disk registry, never a boot snapshot. */
  slugs(): string[];
  /** Every registered Project's Factory, materializing each lazily (and starting its writer) exactly once. */
  factories(): { slug: string; factory: Factory }[];
  /** Which registered Projects hold a Contract for `task` — the unique-Task-lookup half of the routing order. */
  projectsOwningTask(task: string): string[];
  /**
   * Drops the cached Factory for `slug` (stopping its writer lane) so the
   * next `factoryForProject(slug)` opens fresh state — the reset/delete
   * eviction act. Returns the evicted Factory, or undefined when none was cached.
   */
  evict(slug: string): Factory | undefined;
  /** Stops every Factory this registry created (the plugin's shutdown act). */
  stop(): void;
}

const registryByStateDir = new Map<string, FactoryRegistry>();

function wrapLedger(
  ledger: Factory["ledger"],
  projectSlug: string | undefined,
  onLedgerMutate: FactoryRegistryOptions["onLedgerMutate"],
): (() => void) | undefined {
  if (onLedgerMutate === undefined) return undefined;
  const methods = ["append", "purgeWhere", "activateHistory", "refreshHistoryFromDisk"] as const;
  const previous = new Map<(typeof methods)[number], PropertyDescriptor | undefined>();
  for (const method of methods) {
    previous.set(method, Object.getOwnPropertyDescriptor(ledger, method));
  }
  const notify = (method: LedgerMutateEvent["method"]): void => {
    onLedgerMutate({ ...(projectSlug !== undefined ? { projectSlug } : {}), method });
  };

  const origAppend = ledger.append.bind(ledger);
  ledger.append = ((...args: Parameters<typeof ledger.append>) => {
    const result = origAppend(...args);
    notify("append");
    return result;
  }) as typeof ledger.append;

  const origPurgeWhere = ledger.purgeWhere.bind(ledger);
  ledger.purgeWhere = ((...args: Parameters<typeof ledger.purgeWhere>) => {
    const result = origPurgeWhere(...args);
    notify("purgeWhere");
    return result;
  }) as typeof ledger.purgeWhere;

  const origActivateHistory = ledger.activateHistory.bind(ledger);
  ledger.activateHistory = ((...args: Parameters<typeof ledger.activateHistory>) => {
    origActivateHistory(...args);
    notify("activateHistory");
  }) as typeof ledger.activateHistory;

  const origRefreshHistoryFromDisk = ledger.refreshHistoryFromDisk.bind(ledger);
  ledger.refreshHistoryFromDisk = ((...args: Parameters<typeof ledger.refreshHistoryFromDisk>) => {
    origRefreshHistoryFromDisk(...args);
    notify("refreshHistoryFromDisk");
  }) as typeof ledger.refreshHistoryFromDisk;

  return () => {
    for (const method of methods) {
      const desc = previous.get(method);
      if (desc === undefined) {
        delete (ledger as unknown as Record<string, unknown>)[method];
      } else {
        Object.defineProperty(ledger, method, desc);
      }
    }
  };
}

export function createFactoryRegistry(options: FactoryRegistryOptions): FactoryRegistry {
  const { stateDir } = options;
  const log = options.onLog ?? (() => {});
  const bySlug = new Map<string, Factory>();
  const unwrapBySlug = new Map<string, () => void>();
  const root = options.root ?? createFactory({
    stateDir,
    ...(options.fetchTimeline === undefined ? {} : { fetchTimeline: options.fetchTimeline }),
  });
  const unwrapRoot = wrapLedger(root.ledger, undefined, options.onLedgerMutate);
  const registry: FactoryRegistry = {
    stateDir,
    root,
    factoryForProject(slug: string): Factory {
      const key = slug.trim();
      if (key === "") throw new FactoryError("unknown-project", "a Project slug is required");
      const cached = bySlug.get(key);
      if (cached !== undefined) return cached;
      // Opening validates the Project's ledger (fail closed) and closes
      // attempts a previous lifetime left interrupted (ADR 0003) — the same
      // boot law the single root Factory always followed, now per Project.
      selfHealProjectSupervisorIfStale(stateDir, key, { onLog: options.onLog });
      const factory = createFactory({
        stateDir,
        projectSlug: key,
        ...(options.fetchTimeline === undefined ? {} : { fetchTimeline: options.fetchTimeline }),
      });
      const unwrap = wrapLedger(factory.ledger, key, options.onLedgerMutate);
      if (unwrap !== undefined) unwrapBySlug.set(key, unwrap);
      factory.history.start();
      for (const { task, attempt } of factory.recoveredAttempts) {
        log(`project ${key}: recovered on open: attempt ${attempt} of task ${task} closed red — interrupted by a restart`);
      }
      bySlug.set(key, factory);
      return factory;
    },
    cachedFactoryFor(slug: string): Factory | undefined {
      return bySlug.get(slug.trim());
    },
    slugs(): string[] {
      return listProjectRegistrations(stateDir).map((registration) => registration.slug);
    },
    factories(): { slug: string; factory: Factory }[] {
      return registry.slugs().map((slug) => ({ slug, factory: registry.factoryForProject(slug) }));
    },
    projectsOwningTask(task: string): string[] {
      const owners: string[] = [];
      for (const { slug, factory } of registry.factories()) {
        if (factory.contractFor(task) !== undefined) owners.push(slug);
      }
      return owners;
    },
    evict(slug: string): Factory | undefined {
      const key = slug.trim();
      const factory = bySlug.get(key);
      if (factory === undefined) return undefined;
      bySlug.delete(key);
      unwrapBySlug.get(key)?.();
      unwrapBySlug.delete(key);
      try {
        factory.history.stop();
      } catch {
        // an already-stopped writer lane evicts silently
      }
      return factory;
    },
    stop(): void {
      if (registryByStateDir.get(resolvePath(stateDir)) === registry) registryByStateDir.delete(resolvePath(stateDir));
      for (const unwrap of unwrapBySlug.values()) {
        unwrap();
      }
      unwrapBySlug.clear();
      unwrapRoot?.();
      for (const factory of bySlug.values()) {
        try {
          factory.history.stop();
        } catch {
          // best-effort stop
        }
      }
      bySlug.clear();
      try {
        root.history.stop();
      } catch {
        // best-effort stop
      }
    },
  };
  return registry;
}

/**
 * The process-wide registry for one `stateDir` — every consumer of the
 * Per-Project registry (the plugin shell's wiring, the spool router, the
 * choke's permit routing) resolves the SAME instance, so per-Project
 * Factories are created, cached, and evicted exactly once per Project per
 * process. The first caller wires the timeline feed; later callers with no
 * options reuse it untouched.
 */
export function factoryRegistryFor(stateDir: string, options?: Omit<FactoryRegistryOptions, "stateDir">): FactoryRegistry {
  const key = resolvePath(stateDir);
  const existing = registryByStateDir.get(key);
  if (existing !== undefined) return existing;
  const registry = createFactoryRegistry({ stateDir: key, ...(options ?? {}) });
  registryByStateDir.set(key, registry);
  return registry;
}

// ---- context-first target-Project resolution (v0.0.89, ADR 0045 §1.2) -----------------------

/** The context one incoming request, CLI invocation, permit ask, or shim block carries. */
export interface TargetProjectContext {
  /** Explicit Project slug — a request's `project`/`projectSlug` field or the `--project <slug>` CLI flag. */
  project?: string;
  /** The same explicit slug under its other field name. */
  projectSlug?: string;
  /** A workspace or Project-root path — canonical git-root resolution (Task worktree paths included). */
  workspace?: string;
  /** A cwd path — the same resolution as `workspace`. */
  cwd?: string;
  /** The submitting shell's stamp — a Correlation token or agent id, resolved through the registry binding. */
  submitter?: string;
  /** An explicit Correlation token — the authenticated binding arm. */
  correlationId?: string;
  /** An agent id — resolved through the Correlation registry's agentId binding. */
  agentId?: string;
  /** A bare Task id — the unique-Task-lookup arm. */
  task?: string;
}

export type TargetProjectResolution =
  | { ok: true; slug: string; via: "explicit" | "correlation" | "workspace" | "task" | "single" }
  | { ok: false; code: "unknown-project" | "ambiguous-task-project" | "project-required"; message: string };

/**
 * Resolves ONE target Project in the strict priority order (spec v0.0.89
 * Implementation Decision 1):
 *
 *  1. explicit `project`/`projectSlug` (a slug, or a path resolved to its canonical slug),
 *  2. authenticated Correlation token binding (`record.projectSlug`),
 *  3. canonical git-root slug resolution from the workspace/cwd — including
 *     Task worktree paths under `<stateDir>/projects/<slug>/worktrees/<task>`,
 *  4. unique Task id lookup across the registered Factories — refusing with
 *     `ambiguous-task-project` when the Task id exists in more than one Project,
 *  5. single-registered-Project fallback, only when exactly one Project is registered.
 *
 * A resolution that names a Project that is not registered refuses with
 * `unknown-project`; a context-less request on a zero- or multi-Project
 * machine refuses with `project-required`. Never a guess.
 */
export function resolveTargetProject(
  registry: FactoryRegistry | string,
  context: TargetProjectContext = {},
): TargetProjectResolution {
  const resolvedRegistry = typeof registry === "string" ? factoryRegistryFor(registry) : registry;
  const stateDir = resolvedRegistry.stateDir;

  // 1. explicit slug (or path) — the --project flag / request field, top priority.
  const explicit = (context.project ?? context.projectSlug ?? "").trim();
  if (explicit !== "") {
    const slug = explicit.includes("/") ? (slugFromWorkspace(stateDir, explicit) ?? explicit) : explicit;
    if (existingRegistration(stateDir, slug) !== undefined) return { ok: true, slug, via: "explicit" };
    return {
      ok: false,
      code: "unknown-project",
      message: `project "${explicit}" is not registered — pass a registered --project <slug>, or a workspace inside the target Project`,
    };
  }

  // 2. authenticated Correlation token binding (correlationId or agentId).
  const token = [context.correlationId, context.agentId, context.submitter].map((value) => (value ?? "").trim()).find((value) => value !== "");
  if (token !== undefined) {
    const correlations = readCorrelations(stateDir);
    for (let i = correlations.length - 1; i >= 0; i -= 1) {
      const record = correlations[i];
      if (record !== undefined && (record.correlationId === token || record.agentId === token)) {
        return { ok: true, slug: record.projectSlug, via: "correlation" };
      }
    }
  }

  // 3. workspace / cwd — canonical git-root slug, or the managed Task worktree path.
  const workspace = (context.workspace ?? context.cwd ?? "").trim();
  if (workspace !== "") {
    const slug = slugFromWorkspace(stateDir, workspace);
    if (slug !== undefined) return { ok: true, slug, via: "workspace" };
  }

  // 4. unique Task lookup across the registered per-Project Factories.
  const task = (context.task ?? "").trim();
  if (task !== "") {
    const owners = resolvedRegistry.projectsOwningTask(task);
    if (owners.length === 1) return { ok: true, slug: owners[0]!, via: "task" };
    if (owners.length > 1) {
      return {
        ok: false,
        code: "ambiguous-task-project",
        message: `task ${task} exists in ${owners.length} Projects (${owners.join(", ")}) — pass --project <slug> or a workspace inside the target Project`,
      };
    }
  }

  // 5. the single-registered-Project fallback.
  const registrations = listProjectRegistrations(stateDir);
  if (registrations.length === 1) return { ok: true, slug: registrations[0]!.slug, via: "single" };
  return {
    ok: false,
    code: "project-required",
    message:
      registrations.length === 0
        ? "no Project is registered — contract a Task in a git repository first, or pass --project <slug>"
        : `${registrations.length} Projects are registered (${registrations.map((registration) => registration.slug).join(", ")}) — pass --project <slug> or a workspace inside the target Project`,
  };
}

/**
 * The canonical slug for a workspace/cwd path, when it binds to a REGISTERED
 * Project: a managed Task worktree under `<stateDir>/projects/<slug>/worktrees/<task>`
 * names its Project directly (the worktree directory may even be gone), any
 * other path resolves through `resolveProject` (a linked git worktree follows
 * the common dir back to the main repository). An unregistered or unresolvable
 * path binds nothing — undefined, never a guess.
 */
function slugFromWorkspace(stateDir: string, workspace: string): string | undefined {
  const worktree = parseTaskWorktreePath(stateDir, resolvePath(workspace));
  if (worktree !== null && existingRegistration(stateDir, worktree.slug) !== undefined) return worktree.slug;
  const resolved = resolveCoreProject(workspace);
  if (resolved.ok && existingRegistration(stateDir, resolved.slug) !== undefined) return resolved.slug;
  return undefined;
}

// ---- Project-act authority and lanes shared by the Spool and the surface handlers ------------

/** A Factory seat — the three roles an Owner-only Project act refuses. */
export type ProjectSeat = "supervisor" | "lead" | "agent";

/** True for a stamped Factory seat; the Owner (no stamp) and any other string are not seats. */
export function isProjectSeat(value: unknown): value is ProjectSeat {
  return value === "supervisor" || value === "lead" || value === "agent";
}

/** The one refusal both doors (Spool and surface) give a seat that tries `factory project register`. */
export function seatCannotRegisterMessage(seat: ProjectSeat): string {
  return `Seat ${seat} cannot call factory project register; registering a Project is an Owner-only action.`;
}

/**
 * The maintenance lane a Project register takes. A register targets the folder
 * it names, never a guessed Project: it takes the lane of the Project that
 * folder is ALREADY registered as — the lane a delete/reset of that Project
 * holds, so the two cannot interleave. A not-yet-registered folder has nothing
 * to race and rides the root lane (the first register of a Project is also an
 * exclusive-maintenance act there: it may `git init` and writes the registry).
 * The single-registered-Project fallback never applies. Returns the owning
 * slug, or undefined for the root lane.
 */
export function registerLaneSlug(registry: FactoryRegistry, workspace: string | undefined): string | undefined {
  const owner = resolveTargetProject(registry, { workspace });
  return owner.ok && owner.via === "workspace" ? owner.slug : undefined;
}
