/**
 * The per-Project usage rollup runtime (v0.0.87, ADR 0043 §1/§3) — the
 * single writer around each Project's isolated
 * `<stateDir>/projects/<slug>/usage.json`, the Tier-2 half of the Meter's
 * two-tier persistence:
 *
 *   - **Tier 1** stays `ledger.jsonl`: at most one task-scoped
 *     `meter_written` line per Task Attempt / Peer terminal boundary, mapped
 *     strictly onto the existing 4-field `MeterUsage` shape so the Ledger
 *     schema, Reports, and the 100-line Timeline stream stay untouched.
 *   - **Tier 2** is this file: an idempotent `agentId`-keyed map recording
 *     EVERY Project seat (`supervisor`, `lead`, `agent`, plus
 *     headless `watch` runs) with the full normalized buckets,
 *     model metadata, timestamps, and `nativeSessionRef` traceability.
 *
 * Cadence (ADR 0043 §3): `agent.turn_ended` extracts incrementally and
 * schedules a debounced (2s) atomic flush; terminal boundaries — a Gate
 * verdict, a Peer retirement, a Lead rotation, a Supervisor revoke — flush
 * the outgoing session immediately and, at Task boundaries, land the Tier-1
 * `meter_written` line when new tokens were recorded. Historical Projects
 * get their full history once through the lazy backfill
 * (`loadOrBackfillProjectUsage`), which scans `<paseoHome>/agents/` and the
 * providers' native stores and never re-scans after `backfilledAt` lands.
 *
 * The rollup is plugin-server-side on purpose: it holds debounce timers, a
 * daemon census door, and the one Factory instance — none of which belong
 * in the vendored pure core.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./core/factory.ts";
import type { MeterUsage } from "./core/events.ts";
import { CorrelationRegistry } from "./core/correlations.ts";
import { listProjectRegistrations, readProjectRegistration } from "./core/project.ts";
import { findProductByProject, listProductRegistrations } from "./core/products.ts";
import { projectTask } from "./core/task-state.ts";
import { atomicJson } from "./core/json-store.ts";
import { createUsageExtractor, type NormalizedUsage, type UsageAgentSource } from "./core/usage-extractor.ts";
import { readProjectUsage, usageFilePath, type ProjectUsageFile, type SessionUsageRecord } from "./core/usage-status.ts";
import { factoryRegistryFor, resolveTargetProject } from "./projects.ts";

export type { ProjectUsageFile, SessionUsageRecord } from "./core/usage-status.ts";

/** The agent census slice the runtime reads — structural over the daemon's snapshots and persisted records. */
export interface UsageAgentSnapshotLike extends UsageAgentSource {
  labels?: Record<string, string>;
}

/** The daemon door the runtime needs — the census alone. */
export interface UsageDaemonApi {
  agents: {
    list(options?: { filter?: { includeArchived?: boolean; includeBackground?: boolean } }): Promise<{ entries: { agent: UsageAgentSnapshotLike }[] }>;
  };
}


/** The debounce window between `agent.turn_ended` and the atomic flush (ADR 0043 §3). */
export const USAGE_FLUSH_DEBOUNCE_MS = 2_000;

/** Atomic write — the `atomicJson` law the peer-handoff state already rides. */
function writeProjectUsage(stateDir: string, slug: string, file: ProjectUsageFile): void {
  atomicJson(usageFilePath(stateDir, slug), file);
}

/**
 * The Tier-1 projection (spec §1): a `SessionUsageRecord` maps strictly onto
 * the 4-field `MeterUsage` contract — `inputTokens` carries the UNCACHED
 * input, `cachedInputTokens` folds cache reads + writes — so the Ledger
 * schema validation stays byte-identical.
 */
export function meterUsageOf(record: Pick<SessionUsageRecord, "inputUncachedTokens" | "cacheReadTokens" | "cacheWriteTokens" | "outputTokens" | "totalCostUsd">): MeterUsage {
  return {
    inputTokens: record.inputUncachedTokens,
    cachedInputTokens: record.cacheReadTokens + record.cacheWriteTokens,
    outputTokens: record.outputTokens,
    ...(record.totalCostUsd !== undefined ? { totalCostUsd: record.totalCostUsd } : {}),
  };
}

/** The lane string a plugin-written meter line carries — `<harness>/<model>`. */
export function meterProviderOf(usage: Pick<NormalizedUsage, "harness" | "model">): string {
  return `${usage.harness}/${usage.model}`;
}

/** The seat a session ran under — the label first, `agent` the working default. */
function seatOf(labels: Record<string, string> | undefined): SessionUsageRecord["seat"] {
  if (labels?.seat === "supervisor" || labels?.seat === "lead" || labels?.seat === "agent") return labels.seat;
  return "agent";
}

// The schema reserves the `watch` seat, but the headless CLI passes run
// `--no-session` and leave no native store behind — "record its usage entry
// when available" (spec §3) resolves to the honest absence for them, and
// the rollup only ever records what a store actually answered with.

/** Merges one extracted snapshot into a Project's rollup — idempotent per `agentId`, `startedAt` preserved. */
function upsertSession(stateDir: string, slug: string, record: SessionUsageRecord): ProjectUsageFile {
  const prior = readProjectUsage(stateDir, slug);
  const existing = prior?.sessions[record.agentId];
  const existingStartedAt = typeof existing?.startedAt === "string" && existing.startedAt.trim() !== "" ? existing.startedAt : undefined;
  const recordStartedAt = typeof record.startedAt === "string" && record.startedAt.trim() !== "" ? record.startedAt : undefined;
  const startedAt = existingStartedAt ?? recordStartedAt ?? record.updatedAt;
  const file: ProjectUsageFile = {
    version: 1,
    projectSlug: slug,
    ...(prior?.backfilledAt !== undefined ? { backfilledAt: prior.backfilledAt } : {}),
    updatedAt: record.updatedAt,
    sessions: { ...(prior?.sessions ?? {}), [record.agentId]: { ...record, startedAt } },
  };
  writeProjectUsage(stateDir, slug, file);
  return file;
}

export interface UsageRuntimeDeps {
  factory: Factory;
  stateDir: string;
  /** The Paseo home whose `agents/` tree the lazy backfill scans. */
  paseoHome?: string;
  /** The operator home the extractor's provider stores live under — default the real one. */
  userHome?: string;
  daemon: () => UsageDaemonApi | undefined | null;
  onLog?: (message: string) => void;
}

export interface UsageRuntime {
  /** `agent.turn_ended`: extract the ending seat and schedule the debounced flush. */
  recordTurnEnd: (agentId: string) => Promise<void>;
  /** A terminal seat boundary: extract and flush one session's final usage NOW. */
  flushAgent: (agent: UsageAgentSnapshotLike, meta?: { slug?: string; task?: string; attempt?: number }) => Promise<SessionUsageRecord | undefined>;
  /** A Task/Attempt terminal boundary: flush the Peer and land the Tier-1 `meter_written` line when tokens grew. */
  meterTaskBoundary: (input: { task: string; agentId?: string; attempt?: number; slug?: string }) => Promise<void>;
  /**
   * The same boundary act for a caller that already holds the retiring
   * agent's snapshot (Peer handoff, re-contracting retirement): flush AND
   * land the conditional `meter_written` line (spec §3 — the Tier-1 half
   * rides every Peer terminal boundary, not only Gate verdicts).
   */
  meterAgentBoundary: (input: { task: string; agent: UsageAgentSnapshotLike; slug?: string; attempt?: number }) => Promise<void>;
  /** The snapshot gather's read: the rollup, lazily backfilled once from `<paseoHome>/agents/`. */
  loadOrBackfillProjectUsage: (slug: string) => Promise<ProjectUsageFile | undefined>;
  /** Non-blocking snapshot read: returns the cached/existing `usage.json` immediately without running backfill. */
  readCachedProjectUsage: (slug: string) => ProjectUsageFile | undefined;
  /**
   * Kicks off background async `backfillProject` for `slug` (deduped in-flight
   * per `slug`) when `backfilledAt` is absent, invoking `onBackfilled` ONLY
   * when `backfillProject` actually executed and completed.
   */
  triggerBackfillInBackground: (slug: string, onBackfilled?: (file: ProjectUsageFile) => void) => boolean;
  /** `factory reset --keep-seats`: keep only the surviving standing-seat sessions. */
  pruneForReset: (slug: string, keepAgentIds: readonly string[]) => void;
  /** Drop any in-memory debounce state for a Project (reset/delete hygiene). */
  forget: (slug: string) => void;
  /** Flush everything pending and stop the timers (shutdown). */
  stop: () => void;
}

/** One session's record off a normalized extraction — the labels seat it, the ledger numbers the attempt. */
function buildRecordFor(
  stateDir: string,
  factory: Factory,
  agent: UsageAgentSnapshotLike,
  usage: NormalizedUsage,
  meta?: { slug?: string; task?: string; attempt?: number },
): SessionUsageRecord | undefined {
  const slug = meta?.slug ?? agent.labels?.project ?? projectsWithSeat(stateDir, agent.id)[0];
  if (slug === undefined) return undefined; // not a factory seat — none of the Meter's business
  const task = meta?.task ?? agent.labels?.task;
  const taskState = task !== undefined ? projectTask(factory.ledger.eventsFor(task), task) : undefined;
  const attempt = meta?.attempt ?? taskState?.currentAttempt?.attempt;
  const updatedAt = new Date().toISOString();
  const createdAt = typeof agent.createdAt === "string" && agent.createdAt.trim() !== "" ? agent.createdAt.trim() : undefined;
  const spawnEventTs = taskState?.epoch.findLast(
    (evt) => evt.event === "spawn_dispatched" || evt.event === "respawn_dispatched",
  )?.ts;
  const startedAt = createdAt ?? spawnEventTs ?? updatedAt;
  return {
    agentId: agent.id,
    projectSlug: slug,
    seat: seatOf(agent.labels),
    ...(task !== undefined ? { task } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
    harness: usage.harness,
    provider: usage.provider,
    model: usage.model,
    turns: usage.turns,
    inputUncachedTokens: usage.inputUncachedTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningTokens,
    totalTokens: usage.totalTokens,
    ...(usage.totalCostUsd !== undefined ? { totalCostUsd: usage.totalCostUsd } : {}),
    ...(usage.latestContextWindowTokens !== undefined ? { latestContextWindowTokens: usage.latestContextWindowTokens } : {}),
    ...(usage.nativeSessionRef !== undefined ? { nativeSessionRef: usage.nativeSessionRef } : {}),
    startedAt,
    updatedAt,
  };
}

/**
 * Creates the usage rollup runtime — one per plugin process. Every method is
 * best-effort by contract: a metering failure logs and holds (the verdict,
 * the rotation, and the reply are never hostage to accounting), the same
 * law the peer-mail hook carries.
 */
export function createUsageRuntime(deps: UsageRuntimeDeps): UsageRuntime {
  const log = deps.onLog ?? (() => {});
  const extractor = createUsageExtractor({ ...(deps.userHome === undefined ? {} : { userHome: deps.userHome }), stateDir: deps.stateDir });
  const cachedUsage = new Map<string, { mtimeMs: number; size: number; file: ProjectUsageFile | undefined }>();
  const readCachedUsage = (slug: string): ProjectUsageFile | undefined => {
    try {
      const { mtimeMs, size } = statSync(usageFilePath(deps.stateDir, slug));
      const cached = cachedUsage.get(slug);
      if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size) return cached.file;
      const file = readProjectUsage(deps.stateDir, slug);
      cachedUsage.set(slug, { mtimeMs, size, file });
      return file;
    } catch {
      cachedUsage.delete(slug);
      return undefined;
    }
  };
  const flushSession = (slug: string, record: SessionUsageRecord): void => {
    const written = upsertSession(deps.stateDir, slug, record);
    try {
      const { mtimeMs, size } = statSync(usageFilePath(deps.stateDir, slug));
      cachedUsage.set(slug, { mtimeMs, size, file: written });
    } catch {
      cachedUsage.delete(slug);
    }
  };
  const pending = new Map<string, SessionUsageRecord>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const backfillGeneration = new Map<string, number>();
  const inFlightBackfill = new Map<
    string,
    {
      promise: Promise<{ file: ProjectUsageFile | undefined; executed: boolean }>;
      listeners: Set<(file: ProjectUsageFile) => void>;
    }
  >();

  const runBackfillSingleFlight = (
    slug: string,
    onBackfilled?: (file: ProjectUsageFile) => void,
  ): { startedOrActive: boolean; promise: Promise<{ file: ProjectUsageFile | undefined; executed: boolean }> } => {
    const existing = readCachedUsage(slug);
    if (existing !== undefined && existing.backfilledAt !== undefined) {
      return { startedOrActive: false, promise: Promise.resolve({ file: existing, executed: false }) };
    }
    if (deps.paseoHome === undefined) {
      return { startedOrActive: false, promise: Promise.resolve({ file: existing, executed: false }) };
    }
    const existingJob = inFlightBackfill.get(slug);
    if (existingJob !== undefined) {
      if (onBackfilled !== undefined && existingJob.listeners.size === 0) {
        existingJob.listeners.add(onBackfilled);
      }
      return { startedOrActive: true, promise: existingJob.promise };
    }

    const gen = backfillGeneration.get(slug) ?? 0;
    const listeners = new Set<(file: ProjectUsageFile) => void>();
    if (onBackfilled !== undefined) listeners.add(onBackfilled);

    const jobPromise = (async (): Promise<{ file: ProjectUsageFile | undefined; executed: boolean }> => {
      try {
        cachedUsage.delete(slug);
        const result = await backfillProject(deps, extractor, slug, existing, () => (backfillGeneration.get(slug) ?? 0) !== gen);
        if ((backfillGeneration.get(slug) ?? 0) !== gen) {
          return { file: undefined, executed: false };
        }
        return result;
      } catch (error) {
        log(`usage: backfill of ${slug} deferred — ${String(error)}`);
        return { file: existing, executed: false };
      }
    })().then((result) => {
      const currentEntry = inFlightBackfill.get(slug);
      if (currentEntry?.promise === jobPromise) {
        inFlightBackfill.delete(slug);
      }
      if (result.executed && result.file !== undefined) {
        try {
          const { mtimeMs, size } = statSync(usageFilePath(deps.stateDir, slug));
          cachedUsage.set(slug, { mtimeMs, size, file: result.file });
        } catch {
          cachedUsage.delete(slug);
        }
        for (const listener of [...listeners]) {
          try {
            listener(result.file);
          } catch (error) {
            log(`usage: backfill listener for ${slug} failed — ${String(error)}`);
          }
        }
      }
      return result;
    });

    inFlightBackfill.set(slug, { promise: jobPromise, listeners });
    return { startedOrActive: true, promise: jobPromise };
  };

  const projectSlugOf = (agent: UsageAgentSnapshotLike): string | undefined => {
    const labelled = agent.labels?.project;
    if (labelled !== undefined && labelled !== "") return labelled;
    return projectsWithSeat(deps.stateDir, agent.id)[0];
  };

  const buildRecord = (agent: UsageAgentSnapshotLike, usage: NormalizedUsage, meta?: { slug?: string; task?: string; attempt?: number }): SessionUsageRecord | undefined => {
    const task = meta?.task ?? agent.labels?.task;
    const slug = meta?.slug ?? agent.labels?.project;
    const owner = task !== undefined ? taskFactory(task, slug) : deps.factory;
    return buildRecordFor(deps.stateDir, owner, agent, usage, meta);
  };

  const flushPendingFor = (slug: string): void => {
    const timer = timers.get(slug);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(slug);
    }
    const records = [...pending.values()].filter(record => record.projectSlug === slug);
    if (records.length === 0) return;
    for (const record of records) {
      pending.delete(record.agentId);
      try {
        flushSession(slug, record);
      } catch (error) {
        log(`usage: flush of ${record.agentId} deferred — ${String(error)}`);
      }
    }
  };

  const scheduleFlush = (slug: string): void => {
    if (timers.has(slug)) return;
    const timer = setTimeout(() => {
      timers.delete(slug);
      flushPendingFor(slug);
    }, USAGE_FLUSH_DEBOUNCE_MS);
    timer.unref?.();
    timers.set(slug, timer);
  };

  const censusAgent = async (agentId: string): Promise<UsageAgentSnapshotLike | undefined> => {
    const daemon = deps.daemon();
    if (daemon === undefined || daemon === null) return undefined;
    try {
      const page = await daemon.agents.list({ filter: { includeArchived: true, includeBackground: true } });
      return page.entries.find(entry => entry.agent.id === agentId)?.agent;
    } catch {
      return undefined;
    }
  };

  /**
   * The task-owning Project's Factory (v0.0.89, ADR 0045 §1.2): the Tier-1
   * guard and the `meter_written` append ride the OWNING Project's Ledger —
   * after the split the wired root Factory holds no Contracts, so guarding and
   * metering against it alone would no-op every boundary. The root Factory
   * stands in while it still owns the task (the legacy root bridge).
   */
  const taskFactory = (task: string, slug?: string): Factory => {
    const registry = factoryRegistryFor(deps.factory.stateDir, { root: deps.factory });
    const resolution = resolveTargetProject(registry, slug === undefined ? { task } : { project: slug, task });
    if (!resolution.ok) return deps.factory;
    try {
      const factory = registry.factoryForProject(resolution.slug);
      if (factory.contractFor(task) !== undefined || deps.factory.contractFor(task) === undefined) return factory;
    } catch {
      // an unopenable Project Ledger falls back to the wired Factory
    }
    return deps.factory;
  };

  /**
   * The one Tier-1/Tier-2 boundary body: extract, flush the session into the
   * rollup, and land ONE `meter_written` line — only when the recorded total
   * actually grew past the last line this agent landed for the task (the
   * at-most-one-per-boundary law, idempotent against replay).
   */
  const meterBoundary = async (task: string, agent: UsageAgentSnapshotLike, attempt?: number, slug?: string): Promise<void> => {
    const usage = await extractor.extract(agent);
    if (usage === undefined) return; // no store answered — the honest absence, no meter line
    const record = buildRecord(agent, usage, { ...(slug === undefined ? {} : { slug }), task, ...(attempt === undefined ? {} : { attempt }) });
    if (record === undefined) return;
    flushSession(record.projectSlug, record);
    if (seatOf(agent.labels) !== "agent" || isStandingSeatAgentId(deps.stateDir, agent.id, record.projectSlug)) {
      return; // Lead / Supervisor tokens live only in usage.json, never on a Task's meter_written
    }
    const owner = taskFactory(task, slug);
    const prior = sumPriorMeterUsage(owner, task, agent.id);
    const cumulative = meterUsageOf(record);
    const deltaInput = Math.max(0, (cumulative.inputTokens ?? 0) - prior.inputTokens);
    const deltaCached = Math.max(0, (cumulative.cachedInputTokens ?? 0) - prior.cachedInputTokens);
    const deltaOutput = Math.max(0, (cumulative.outputTokens ?? 0) - prior.outputTokens);
    const deltaCost =
      cumulative.totalCostUsd !== undefined
        ? Math.max(0, Math.round((cumulative.totalCostUsd - prior.totalCostUsd) * 1e6) / 1e6)
        : undefined;
    if (deltaInput + deltaCached + deltaOutput > 0 || (deltaCost !== undefined && deltaCost > 0)) {
      const deltaUsage: MeterUsage = {
        inputTokens: deltaInput,
        cachedInputTokens: deltaCached,
        outputTokens: deltaOutput,
        ...(deltaCost !== undefined && deltaCost > 0 ? { totalCostUsd: deltaCost } : {}),
      };
      owner.history.runSync(() => {
        owner.meter({ task, provider: meterProviderOf(usage), usage: deltaUsage, agent: agent.id });
      });
    }
  };

  const runtime: UsageRuntime = {
    async recordTurnEnd(agentId) {
      try {
        const agent = await censusAgent(agentId);
        if (agent === undefined) return;
        const usage = await extractor.extract(agent);
        if (usage === undefined) return;
        const record = buildRecord(agent, usage);
        if (record === undefined) return; // not a factory seat — none of the Meter's business
        pending.set(record.agentId, record);
        scheduleFlush(record.projectSlug);
      } catch (error) {
        log(`usage: turn metering of ${agentId} deferred — ${String(error)}`);
      }
    },

    async flushAgent(agent, meta) {
      try {
        const usage = await extractor.extract(agent);
        if (usage === undefined) return undefined;
        const record = buildRecord(agent, usage, meta);
        if (record === undefined) return undefined;
        flushSession(record.projectSlug, record);
        return record;
      } catch (error) {
        log(`usage: seat flush of ${agent.id} deferred — ${String(error)}`);
        return undefined;
      }
    },

    async meterTaskBoundary(input) {
      try {
        const owner = taskFactory(input.task, input.slug);
        if (owner.contractFor(input.task) === undefined) return;
        const rawAgentId = input.agentId ?? lastTaskAgent(deps.stateDir, owner, input.task, input.slug);
        if (rawAgentId === undefined) return;
        const agentId = rawAgentId.startsWith("cor_")
          ? new CorrelationRegistry(deps.stateDir).resolve(rawAgentId)?.agentId ??
            lastTaskAgent(deps.stateDir, owner, input.task, input.slug)
          : rawAgentId;
        if (agentId === undefined) return;
        const agent = await censusAgent(agentId);
        if (agent === undefined) return;
        await meterBoundary(input.task, agent, input.attempt, input.slug);
      } catch (error) {
        log(`usage: task meter of ${input.task} deferred — ${String(error)}`);
      }
    },

    async meterAgentBoundary(input) {
      try {
        const owner = taskFactory(input.task, input.slug);
        if (owner.contractFor(input.task) === undefined) return;
        await meterBoundary(input.task, input.agent, input.attempt, input.slug);
      } catch (error) {
        log(`usage: peer meter of ${input.task} deferred — ${String(error)}`);
      }
    },

    readCachedProjectUsage(slug) {
      return readCachedUsage(slug);
    },

    triggerBackfillInBackground(slug, onBackfilled) {
      const { startedOrActive, promise } = runBackfillSingleFlight(slug, onBackfilled);
      if (startedOrActive) void promise.catch(() => {});
      return startedOrActive;
    },

    async loadOrBackfillProjectUsage(slug) {
      const { promise } = runBackfillSingleFlight(slug);
      const result = await promise;
      return result.file;
    },

    pruneForReset(slug, keepAgentIds) {
      backfillGeneration.set(slug, (backfillGeneration.get(slug) ?? 0) + 1);
      flushPendingFor(slug);
      cachedUsage.delete(slug);
      const file = readProjectUsage(deps.stateDir, slug);
      if (file === undefined) return;
      const keep = new Set(keepAgentIds);
      const sessions = Object.fromEntries(
        Object.entries(file.sessions).filter(([, record]) => keep.has(record.agentId) && (record.seat === "supervisor" || record.seat === "lead")),
      );
      writeProjectUsage(deps.stateDir, slug, { ...file, updatedAt: new Date().toISOString(), sessions });
    },

    forget(slug) {
      backfillGeneration.set(slug, (backfillGeneration.get(slug) ?? 0) + 1);
      flushPendingFor(slug);
      cachedUsage.delete(slug);
    },

    stop() {
      for (const slug of [...timers.keys()]) flushPendingFor(slug);
    },
  };
  return runtime;
}

/** Which Projects' registrations bind `agentId` as a standing seat. */
function projectsWithSeat(stateDir: string, agentId: string): string[] {
  const slugs: string[] = [];
  try {
    for (const dir of readdirSync(join(stateDir, "projects"), { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const reg = readProjectRegistration(stateDir, dir.name);
      if (reg?.supervisor === agentId || reg?.lead === agentId) slugs.push(dir.name);
    }
  } catch {
    // no projects dir — nothing binds
  }
  return slugs;
}

/** Whether `agentId` is bound as a Lead or Supervisor seat in a Project or Product registration. */
function isStandingSeatAgentId(stateDir: string, agentId: string, slug?: string): boolean {
  if (slug !== undefined) {
    const reg = readProjectRegistration(stateDir, slug);
    if (reg?.lead === agentId || reg?.supervisor === agentId) return true;
    const prod = findProductByProject(stateDir, slug);
    if (prod?.supervisor === agentId) return true;
  }
  for (const reg of listProjectRegistrations(stateDir)) {
    if (reg.lead === agentId || reg.supervisor === agentId) return true;
  }
  for (const prod of listProductRegistrations(stateDir)) {
    if (prod.supervisor === agentId) return true;
  }
  return false;
}

/** The task's most recent Peer agent id — filtering out registered Lead/Supervisor seats. */
function lastTaskAgent(stateDir: string, factory: Factory, task: string, slug?: string): string | undefined {
  let agentId: string | undefined;
  for (const evt of factory.ledger.eventsFor(task)) {
    if (evt.event !== "gate_queued" && evt.event !== "claim_reported" && evt.event !== "meter_written") continue;
    if (typeof evt.agent === "string" && evt.agent.trim() !== "") {
      const candidate = evt.agent.trim();
      if (!isStandingSeatAgentId(stateDir, candidate, slug)) {
        agentId = candidate;
      }
    }
  }
  return agentId;
}

/** Sums all prior `meter_written` deltas landed for `(task, agentId)` across the task's ledger. */
function sumPriorMeterUsage(
  factory: Factory,
  task: string,
  agentId: string,
): { inputTokens: number; cachedInputTokens: number; outputTokens: number; totalCostUsd: number } {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let totalCostUsd = 0;
  for (const evt of factory.ledger.eventsFor(task)) {
    if (evt.event !== "meter_written" || evt.agent !== agentId) continue;
    inputTokens += typeof evt.usage.inputTokens === "number" && Number.isFinite(evt.usage.inputTokens) ? evt.usage.inputTokens : 0;
    cachedInputTokens += typeof evt.usage.cachedInputTokens === "number" && Number.isFinite(evt.usage.cachedInputTokens) ? evt.usage.cachedInputTokens : 0;
    outputTokens += typeof evt.usage.outputTokens === "number" && Number.isFinite(evt.usage.outputTokens) ? evt.usage.outputTokens : 0;
    totalCostUsd += typeof evt.usage.totalCostUsd === "number" && Number.isFinite(evt.usage.totalCostUsd) ? evt.usage.totalCostUsd : 0;
  }
  return { inputTokens, cachedInputTokens, outputTokens, totalCostUsd };
}

/** Reads one persisted `<paseoHome>/agents/<dir>/<agentId>.json` — damaged files answer undefined. */
function readPersistedAgent(path: string): (UsageAgentSnapshotLike & { archivedAt?: unknown }) | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const record = parsed as Record<string, unknown>;
    const id = typeof record.id === "string" && record.id !== "" ? record.id : undefined;
    const provider = typeof record.provider === "string" && record.provider !== "" ? record.provider : undefined;
    if (id === undefined || provider === undefined) return undefined;
    return parsed as UsageAgentSnapshotLike & { archivedAt?: unknown };
  } catch {
    return undefined;
  }
}

/**
 * The one-time lazy backfill (ADR 0043 §3): scan `<paseoHome>/agents/` for
 * sessions belonging to the Project — `labels.project === slug`, a task
 * bound to one of the Project's contracts, or a registration's standing
 * seat — extract each from the provider's native store, and persist the
 * rollup with `backfilledAt`. Never re-scans once the stamp lands.
 */
async function backfillProject(
  deps: UsageRuntimeDeps,
  extractor: ReturnType<typeof createUsageExtractor>,
  slug: string,
  existing: ProjectUsageFile | undefined,
  isCanceled?: () => boolean,
): Promise<{ file: ProjectUsageFile | undefined; executed: boolean }> {
  const registration = readProjectRegistration(deps.stateDir, slug);
  if (registration === undefined) return { file: existing, executed: false };
  const agentsRoot = join(deps.paseoHome!, "agents");
  if (!existsSync(agentsRoot)) return { file: existing, executed: false };
  const taskScope = new Set<string>();
  for (const evt of deps.factory.ledger.events) {
    if (evt.event !== "contract_set") continue;
    if (evt.workspace === registration.root || evt.workspace.startsWith(`${registration.root}/`)) taskScope.add(evt.task);
  }
  const file: ProjectUsageFile = existing ?? { version: 1, projectSlug: slug, updatedAt: new Date().toISOString(), sessions: {} };
  let matched = 0;
  for (const dir of readdirSync(agentsRoot, { withFileTypes: true })) {
    if (isCanceled?.()) return { file: existing, executed: false };
    if (!dir.isDirectory()) continue;
    let files: string[];
    try {
      files = readdirSync(join(agentsRoot, dir.name));
    } catch {
      continue;
    }
    for (const name of files) {
      if (isCanceled?.()) return { file: existing, executed: false };
      if (!name.endsWith(".json")) continue;
      const agent = readPersistedAgent(join(agentsRoot, dir.name, name));
      if (agent === undefined) continue;
      const labels = agent.labels ?? {};
      const bound = labels.project === slug ||
        (labels.task !== undefined && taskScope.has(labels.task)) ||
        agent.id === registration.supervisor ||
        agent.id === registration.lead;
      if (!bound) continue;
      const usage = await extractor.extract(agent);
      if (isCanceled?.()) return { file: existing, executed: false };
      const record = usage === undefined ? undefined : buildRecordFor(deps.stateDir, deps.factory, agent, usage, { slug });
      if (record !== undefined) {
        file.sessions[record.agentId] = record;
        matched += 1;
      }
    }
  }
  if (isCanceled?.()) return { file: existing, executed: false };
  const stamped: ProjectUsageFile = { ...file, backfilledAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  writeProjectUsage(deps.stateDir, slug, stamped);
  if (matched > 0) deps.onLog?.(`usage: backfilled ${matched} session(s) of ${slug} from ${agentsRoot}`);
  else deps.onLog?.(`usage: backfill of ${slug} found no metered sessions — stamped, never rescanned`);
  return { file: stamped, executed: true };
}
