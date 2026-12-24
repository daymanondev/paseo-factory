/**
 * Per-Project Quota Fallback Routing config, cooldown state, and pure selection
 * engine (pure Node, zero `@getpaseo/*` imports).
 *
 * Config lives at `<projectStateDir>/lane-routing.json` (self-contained per
 * Project; also optionally snapshotted inside `LaneProfile.quotaFallback` for
 * Copy-on-Apply team presets). Runtime state (active step per role + reactive
 * 429 cooldowns) lives separately at `<projectStateDir>/lane-routing-state.json`.
 */
import { join } from "node:path";
import { FactoryError } from "./errors.ts";
import { atomicJson, readOptionalJson } from "./json-store.ts";
import { laneError, migrateLegacyZcodeLane, parseLane } from "./lanes.ts";
import { projectStateDir } from "./project.ts";

export type QuotaFallbackMode = "off" | "sticky" | "priority";
export type QuotaFallbackRole = "worker" | "lead" | "supervisor";

export const QUOTA_FALLBACK_ROLES: readonly QuotaFallbackRole[] = ["worker", "lead", "supervisor"];
export const QUOTA_FALLBACK_MODES: readonly QuotaFallbackMode[] = ["off", "sticky", "priority"];

export const DEFAULT_CODEX_FIVE_HOUR_MIN_PCT = 10;
export const DEFAULT_CODEX_WEEKLY_MIN_PCT = 10;
export const DEFAULT_AGY_BUCKET_MIN_PCT = 20;
export const DEFAULT_COPILOT_PREMIUM_MIN_PCT = 10;
export const DEFAULT_RETURN_MIN_PCT = 25;
export const DEFAULT_COOLDOWN_MS = 20 * 60_000;
export const MAX_QUOTA_HANDOFFS_PER_EPISODE = 2;

export interface QuotaGuard {
  fiveHourMinPct?: number;
  weeklyMinPct?: number;
  bucketMinPct?: number;
}

export interface QuotaFallbackStep {
  id: string;
  lane: string;
  /** Optional Codex account slot id from `<stateDir>/accounts.json`. */
  account?: string;
  guard?: QuotaGuard;
}

export interface RoleQuotaFallbackConfig {
  chain: QuotaFallbackStep[];
}

export interface QuotaHandoffPolicy {
  applyOnSpawnAndHandoff: boolean;
  proactiveHandoff: boolean;
  reactiveFallbackOn429: boolean;
}

export interface ProjectQuotaFallbackConfig {
  version: 1;
  mode: QuotaFallbackMode;
  returnMinPct: number;
  policy: QuotaHandoffPolicy;
  roles: Record<QuotaFallbackRole, RoleQuotaFallbackConfig>;
}

export type QuotaStepStatus = "ok" | "low" | "cooldown" | "unknown" | "always";

export interface QuotaMeasurement {
  status: "available" | "unavailable" | "not_fetched" | "unsupported";
  fiveHourRemainingPct?: number | null;
  fiveHourResetsAt?: string | null;
  weeklyRemainingPct?: number | null;
  weeklyResetsAt?: string | null;
  bucketRemainingPct?: number | null;
  bucketResetsAt?: string | null;
  bucketLabel?: string | null;
  bucketKey?: string | null;
  error?: string | null;
}

export interface QuotaStepSnapshot {
  stepId: string;
  status: QuotaStepStatus;
  fiveHourRemainingPct?: number | null;
  fiveHourResetsAt?: string | null;
  weeklyRemainingPct?: number | null;
  weeklyResetsAt?: string | null;
  bucketRemainingPct?: number | null;
  bucketResetsAt?: string | null;
  bucketLabel?: string | null;
  cooldownUntil?: string | null;
  reason?: string | null;
}

export interface QuotaCooldownEntry {
  until: string;
  reason: string;
  recordedAt: string;
}

export interface QuotaRuntimeStateFile {
  version: 1;
  activeStepByRole: Partial<Record<QuotaFallbackRole, string>>;
  cooldowns: Record<string, QuotaCooldownEntry>;
}

export interface QuotaSelectionResult {
  selected: QuotaFallbackStep | null;
  activeStepId: string | null;
  allExhausted: boolean;
  earliestResetAt: string | null;
  reason: string | null;
}

const STEP_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function projectQuotaFallbackPath(stateDir: string, slug: string): string {
  return join(projectStateDir(stateDir, slug), "lane-routing.json");
}

export function projectQuotaStatePath(stateDir: string, slug: string): string {
  return join(projectStateDir(stateDir, slug), "lane-routing-state.json");
}

export function defaultQuotaFallbackConfig(): ProjectQuotaFallbackConfig {
  return {
    version: 1,
    mode: "off",
    returnMinPct: DEFAULT_RETURN_MIN_PCT,
    policy: {
      applyOnSpawnAndHandoff: true,
      proactiveHandoff: true,
      reactiveFallbackOn429: true,
    },
    roles: {
      worker: { chain: [] },
      lead: { chain: [] },
      supervisor: { chain: [] },
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFinitePct(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

export function normalizeProviderIdForQuota(provider: string): string {
  const lower = provider.trim().toLowerCase();
  if (lower === "agy") return "antigravity";
  return lower;
}

export function isCodexLaneProvider(provider: string): boolean {
  return normalizeProviderIdForQuota(provider) === "codex";
}

export function isAntigravityLaneProvider(provider: string): boolean {
  return normalizeProviderIdForQuota(provider) === "antigravity";
}

export function isCopilotLaneProvider(provider: string): boolean {
  return normalizeProviderIdForQuota(provider) === "copilot";
}

export function deriveStepIdFromLane(lane: string, account?: string, index = 0): string {
  const parsed = parseLane(lane);
  const raw = [
    parsed?.provider ?? "step",
    account?.trim() || undefined,
    parsed?.model ?? String(index + 1),
  ]
    .filter((p): p is string => Boolean(p))
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/[._-]+$/, "");
  return raw === "" ? `step-${index + 1}` : raw;
}

export function validateQuotaFallbackConfig(input: unknown): ProjectQuotaFallbackConfig {
  if (!isPlainObject(input)) {
    throw new FactoryError("invalid-quota-fallback", "quota fallback config must be a JSON object");
  }
  const mode = input.mode;
  if (typeof mode !== "string" || !(QUOTA_FALLBACK_MODES as readonly string[]).includes(mode)) {
    throw new FactoryError("invalid-quota-fallback", `invalid quota fallback mode "${String(mode)}" (expected off | sticky | priority)`);
  }
  const returnMinPct =
    input.returnMinPct === undefined ? DEFAULT_RETURN_MIN_PCT : input.returnMinPct;
  if (!isFinitePct(returnMinPct, 1, 100)) {
    throw new FactoryError("invalid-quota-fallback", "returnMinPct must be a number between 1 and 100");
  }
  const rawPolicy = isPlainObject(input.policy) ? input.policy : {};
  const policy: QuotaHandoffPolicy = {
    applyOnSpawnAndHandoff:
      typeof rawPolicy.applyOnSpawnAndHandoff === "boolean" ? rawPolicy.applyOnSpawnAndHandoff : true,
    proactiveHandoff: typeof rawPolicy.proactiveHandoff === "boolean" ? rawPolicy.proactiveHandoff : true,
    reactiveFallbackOn429:
      typeof rawPolicy.reactiveFallbackOn429 === "boolean" ? rawPolicy.reactiveFallbackOn429 : true,
  };
  const rawRoles = isPlainObject(input.roles) ? input.roles : {};
  const roles = {} as Record<QuotaFallbackRole, RoleQuotaFallbackConfig>;
  for (const role of QUOTA_FALLBACK_ROLES) {
    const rawRole = rawRoles[role];
    const rawChain = isPlainObject(rawRole) && Array.isArray(rawRole.chain) ? rawRole.chain : [];
    const seenIds = new Set<string>();
    const chain: QuotaFallbackStep[] = [];
    for (let i = 0; i < rawChain.length; i++) {
      const item = rawChain[i];
      if (!isPlainObject(item)) {
        throw new FactoryError("invalid-quota-fallback", `${role} chain step #${i + 1} must be an object`);
      }
      if (typeof item.lane !== "string" || item.lane.trim() === "") {
        throw new FactoryError("invalid-quota-fallback", `${role} chain step #${i + 1} must specify a lane`);
      }
      const lane = migrateLegacyZcodeLane(item.lane.trim());
      const laneName = role === "worker" ? "worker" : role;
      const err = laneError(laneName, lane);
      if (err !== undefined) {
        throw new FactoryError("invalid-lane", `${role} chain step #${i + 1}: ${err}`);
      }
      const account =
        typeof item.account === "string" && item.account.trim() !== "" ? item.account.trim() : undefined;
      const id =
        typeof item.id === "string" && item.id.trim() !== ""
          ? item.id.trim()
          : deriveStepIdFromLane(lane, account, i);
      if (!STEP_ID_PATTERN.test(id)) {
        throw new FactoryError("invalid-quota-fallback", `invalid step id "${id}" in ${role} chain`);
      }
      if (seenIds.has(id)) {
        throw new FactoryError("invalid-quota-fallback", `duplicate step id "${id}" in ${role} chain`);
      }
      seenIds.add(id);

      let guard: QuotaGuard | undefined;
      if (isPlainObject(item.guard)) {
        const g: QuotaGuard = {};
        if (item.guard.fiveHourMinPct !== undefined) {
          if (!isFinitePct(item.guard.fiveHourMinPct, 0, 99)) {
            throw new FactoryError("invalid-quota-fallback", `${id}: fiveHourMinPct must be between 0 and 99`);
          }
          g.fiveHourMinPct = item.guard.fiveHourMinPct;
        }
        if (item.guard.weeklyMinPct !== undefined) {
          if (!isFinitePct(item.guard.weeklyMinPct, 0, 99)) {
            throw new FactoryError("invalid-quota-fallback", `${id}: weeklyMinPct must be between 0 and 99`);
          }
          g.weeklyMinPct = item.guard.weeklyMinPct;
        }
        if (item.guard.bucketMinPct !== undefined) {
          if (!isFinitePct(item.guard.bucketMinPct, 0, 99)) {
            throw new FactoryError("invalid-quota-fallback", `${id}: bucketMinPct must be between 0 and 99`);
          }
          g.bucketMinPct = item.guard.bucketMinPct;
        }
        if (Object.keys(g).length > 0) guard = g;
      }

      chain.push({
        id,
        lane,
        ...(account !== undefined ? { account } : {}),
        ...(guard !== undefined ? { guard } : {}),
      });
    }
    roles[role] = { chain };
  }

  return {
    version: 1,
    mode: mode as QuotaFallbackMode,
    returnMinPct: Math.round(returnMinPct),
    policy,
    roles,
  };
}

export function readProjectQuotaFallback(stateDir: string, slug: string): ProjectQuotaFallbackConfig {
  const path = projectQuotaFallbackPath(stateDir, slug);
  const raw = readOptionalJson(path, "quota-fallback-unreadable");
  if (raw === undefined) return defaultQuotaFallbackConfig();
  return validateQuotaFallbackConfig(raw);
}

export function saveProjectQuotaFallback(
  stateDir: string,
  slug: string,
  config: ProjectQuotaFallbackConfig,
): ProjectQuotaFallbackConfig {
  const validated = validateQuotaFallbackConfig(config);
  atomicJson(projectQuotaFallbackPath(stateDir, slug), validated);
  return validated;
}

export function hasConfiguredQuotaFallback(config: ProjectQuotaFallbackConfig | undefined): boolean {
  if (!config) return false;
  if (config.mode !== "off") return true;
  return QUOTA_FALLBACK_ROLES.some((role) => config.roles[role].chain.length > 0);
}

export function readQuotaRuntimeState(stateDir: string, slug: string): QuotaRuntimeStateFile {
  const raw = readOptionalJson(projectQuotaStatePath(stateDir, slug), "quota-state-unreadable");
  if (raw === undefined || !isPlainObject(raw)) {
    return { version: 1, activeStepByRole: {}, cooldowns: {} };
  }
  const activeStepByRole: Partial<Record<QuotaFallbackRole, string>> = {};
  if (isPlainObject(raw.activeStepByRole)) {
    for (const role of QUOTA_FALLBACK_ROLES) {
      const value = raw.activeStepByRole[role];
      if (typeof value === "string" && value.trim() !== "") activeStepByRole[role] = value.trim();
    }
  }
  const cooldowns: Record<string, QuotaCooldownEntry> = {};
  if (isPlainObject(raw.cooldowns)) {
    for (const [k, v] of Object.entries(raw.cooldowns)) {
      if (
        isPlainObject(v) &&
        typeof v.until === "string" &&
        typeof v.reason === "string" &&
        typeof v.recordedAt === "string"
      ) {
        cooldowns[k] = { until: v.until, reason: v.reason, recordedAt: v.recordedAt };
      }
    }
  }
  return { version: 1, activeStepByRole, cooldowns };
}

export function writeQuotaRuntimeState(stateDir: string, slug: string, state: QuotaRuntimeStateFile): void {
  atomicJson(projectQuotaStatePath(stateDir, slug), state);
}

export function pruneExpiredCooldowns(
  cooldowns: Record<string, QuotaCooldownEntry>,
  nowMs: number,
): Record<string, QuotaCooldownEntry> {
  const out: Record<string, QuotaCooldownEntry> = {};
  for (const [k, entry] of Object.entries(cooldowns)) {
    const untilMs = Date.parse(entry.until);
    if (Number.isFinite(untilMs) && untilMs > nowMs) out[k] = entry;
  }
  return out;
}

export function cooldownKeyForProvider(provider: string, account?: string | null, bucketKey?: string | null): string {
  const normalizedProvider = normalizeProviderIdForQuota(provider);
  const slot = account?.trim() || "default";
  const bucket = bucketKey?.trim() || "all";
  return `${normalizedProvider}:${slot}:${bucket}`;
}

export function inferAntigravityBucketKey(modelId: string): string {
  const lower = modelId.trim().toLowerCase();
  if (lower.includes("claude") || lower.includes("opus") || lower.includes("sonnet") || lower.includes("haiku")) {
    return "claude";
  }
  if (lower.includes("gemini")) return "gemini";
  return "all";
}

export function cooldownKeyForStep(step: QuotaFallbackStep, agyBucketKey?: string | null): string {
  const parsed = parseLane(step.lane);
  const provider = parsed?.provider ?? "unknown";
  const bucket = isAntigravityLaneProvider(provider)
    ? agyBucketKey ?? inferAntigravityBucketKey(parsed?.model ?? "")
    : "all";
  return cooldownKeyForProvider(provider, step.account, bucket);
}

export function recordQuotaCooldown(
  stateDir: string,
  slug: string,
  cooldownKey: string,
  input: { durationMs?: number; until?: string; reason: string; nowMs?: number },
): QuotaRuntimeStateFile {
  const nowMs = input.nowMs ?? Date.now();
  const state = readQuotaRuntimeState(stateDir, slug);
  const cooldowns = pruneExpiredCooldowns(state.cooldowns, nowMs);
  const untilMs = input.until ? Date.parse(input.until) : nowMs + (input.durationMs ?? DEFAULT_COOLDOWN_MS);
  const safeUntil = Number.isFinite(untilMs) && untilMs > nowMs ? untilMs : nowMs + DEFAULT_COOLDOWN_MS;
  cooldowns[cooldownKey] = {
    until: new Date(safeUntil).toISOString(),
    reason: input.reason.slice(0, 240),
    recordedAt: new Date(nowMs).toISOString(),
  };
  const next: QuotaRuntimeStateFile = {
    version: 1,
    activeStepByRole: state.activeStepByRole,
    cooldowns,
  };
  writeQuotaRuntimeState(stateDir, slug, next);
  return next;
}

export function setActiveStepForRole(
  stateDir: string,
  slug: string,
  role: QuotaFallbackRole,
  stepId: string | null,
): QuotaRuntimeStateFile {
  const state = readQuotaRuntimeState(stateDir, slug);
  const activeStepByRole = { ...state.activeStepByRole };
  if (stepId === null || stepId.trim() === "") delete activeStepByRole[role];
  else activeStepByRole[role] = stepId.trim();
  const next: QuotaRuntimeStateFile = {
    version: 1,
    activeStepByRole,
    cooldowns: pruneExpiredCooldowns(state.cooldowns, Date.now()),
  };
  writeQuotaRuntimeState(stateDir, slug, next);
  return next;
}

/** Evaluates one step's health against live/cached quota and active reactive cooldowns. */
export function evaluateStepHealth(
  step: QuotaFallbackStep,
  measurement: QuotaMeasurement | undefined,
  cooldowns: Record<string, QuotaCooldownEntry>,
  nowMs: number,
  options?: { minPctFloor?: number },
): { snapshot: QuotaStepSnapshot; eligible: boolean } {
  const parsed = parseLane(step.lane);
  const provider = parsed?.provider ?? "unknown";
  const key = cooldownKeyForStep(step, measurement?.bucketKey);
  const fallbackAllKey = cooldownKeyForProvider(provider, step.account, "all");
  const activeCooldown = cooldowns[key] ?? cooldowns[fallbackAllKey];

  const baseSnapshot: QuotaStepSnapshot = {
    stepId: step.id,
    status: "unknown",
    ...(measurement?.fiveHourRemainingPct !== undefined ? { fiveHourRemainingPct: measurement.fiveHourRemainingPct } : {}),
    ...(measurement?.fiveHourResetsAt !== undefined ? { fiveHourResetsAt: measurement.fiveHourResetsAt } : {}),
    ...(measurement?.weeklyRemainingPct !== undefined ? { weeklyRemainingPct: measurement.weeklyRemainingPct } : {}),
    ...(measurement?.weeklyResetsAt !== undefined ? { weeklyResetsAt: measurement.weeklyResetsAt } : {}),
    ...(measurement?.bucketRemainingPct !== undefined ? { bucketRemainingPct: measurement.bucketRemainingPct } : {}),
    ...(measurement?.bucketResetsAt !== undefined ? { bucketResetsAt: measurement.bucketResetsAt } : {}),
    ...(measurement?.bucketLabel !== undefined ? { bucketLabel: measurement.bucketLabel } : {}),
  };

  if (activeCooldown) {
    const untilMs = Date.parse(activeCooldown.until);
    if (Number.isFinite(untilMs) && untilMs > nowMs) {
      return {
        snapshot: {
          ...baseSnapshot,
          status: "cooldown",
          cooldownUntil: activeCooldown.until,
          reason: activeCooldown.reason,
        },
        eligible: false,
      };
    }
  }

  const floor = options?.minPctFloor;

  if (isCodexLaneProvider(provider)) {
    const fiveHourMin = Math.max(step.guard?.fiveHourMinPct ?? DEFAULT_CODEX_FIVE_HOUR_MIN_PCT, floor ?? 0);
    const weeklyMin = Math.max(step.guard?.weeklyMinPct ?? DEFAULT_CODEX_WEEKLY_MIN_PCT, floor ?? 0);
    if (!measurement || measurement.status === "not_fetched" || measurement.status === "unavailable") {
      return {
        snapshot: {
          ...baseSnapshot,
          status: "unknown",
          reason: measurement?.error ?? null,
        },
        eligible: true,
      };
    }
    const fiveHour = measurement.fiveHourRemainingPct;
    const weekly = measurement.weeklyRemainingPct;
    if (typeof fiveHour === "number" && Number.isFinite(fiveHour) && fiveHour < fiveHourMin) {
      return {
        snapshot: {
          ...baseSnapshot,
          status: "low",
          reason: `5h ${Math.round(fiveHour)}% < ${fiveHourMin}%`,
        },
        eligible: false,
      };
    }
    if (typeof weekly === "number" && Number.isFinite(weekly) && weekly < weeklyMin) {
      return {
        snapshot: {
          ...baseSnapshot,
          status: "low",
          reason: `wk ${Math.round(weekly)}% < ${weeklyMin}%`,
        },
        eligible: false,
      };
    }
    return {
      snapshot: { ...baseSnapshot, status: "ok", reason: null },
      eligible: true,
    };
  }

  if (isAntigravityLaneProvider(provider)) {
    const bucketMin = Math.max(step.guard?.bucketMinPct ?? DEFAULT_AGY_BUCKET_MIN_PCT, floor ?? 0);
    if (!measurement || measurement.status === "not_fetched" || measurement.status === "unavailable") {
      return {
        snapshot: {
          ...baseSnapshot,
          status: "unknown",
          reason: measurement?.error ?? null,
        },
        eligible: true,
      };
    }
    const bucket = measurement.bucketRemainingPct;
    if (typeof bucket === "number" && Number.isFinite(bucket) && bucket < bucketMin) {
      return {
        snapshot: {
          ...baseSnapshot,
          status: "low",
          reason: `${measurement.bucketLabel || "bucket"} ${Math.round(bucket)}% < ${bucketMin}%`,
        },
        eligible: false,
      };
    }
    return {
      snapshot: { ...baseSnapshot, status: "ok", reason: null },
      eligible: true,
    };
  }

  if (isCopilotLaneProvider(provider)) {
    const bucketMin = Math.max(step.guard?.bucketMinPct ?? DEFAULT_COPILOT_PREMIUM_MIN_PCT, floor ?? 0);
    if (!measurement || measurement.status === "not_fetched" || measurement.status === "unavailable") {
      return {
        snapshot: {
          ...baseSnapshot,
          status: "unknown",
          reason: measurement?.error ?? null,
        },
        eligible: true,
      };
    }
    const bucket = measurement.bucketRemainingPct;
    if (typeof bucket === "number" && Number.isFinite(bucket) && bucket < bucketMin) {
      return {
        snapshot: {
          ...baseSnapshot,
          status: "low",
          reason: `${measurement.bucketLabel || "Premium"} ${Math.round(bucket)}% < ${bucketMin}%`,
        },
        eligible: false,
      };
    }
    return {
      snapshot: { ...baseSnapshot, status: "ok", reason: null },
      eligible: true,
    };
  }

  return {
    snapshot: { ...baseSnapshot, status: "always", reason: null },
    eligible: true,
  };
}

function meetsReturnFloor(
  step: QuotaFallbackStep,
  snapshot: QuotaStepSnapshot,
  returnMinPct: number,
): boolean {
  if (snapshot.status === "cooldown" || snapshot.status === "low") return false;
  if (snapshot.status === "always" || snapshot.status === "unknown") return true;
  const parsed = parseLane(step.lane);
  const provider = parsed?.provider ?? "unknown";
  if (isCodexLaneProvider(provider)) {
    const fiveHourMin = Math.max(step.guard?.fiveHourMinPct ?? DEFAULT_CODEX_FIVE_HOUR_MIN_PCT, returnMinPct);
    const weeklyMin = Math.max(step.guard?.weeklyMinPct ?? DEFAULT_CODEX_WEEKLY_MIN_PCT, returnMinPct);
    const fiveOk = snapshot.fiveHourRemainingPct == null || snapshot.fiveHourRemainingPct >= fiveHourMin;
    const weekOk = snapshot.weeklyRemainingPct == null || snapshot.weeklyRemainingPct >= weeklyMin;
    return fiveOk && weekOk;
  }
  if (isAntigravityLaneProvider(provider)) {
    const bucketMin = Math.max(step.guard?.bucketMinPct ?? DEFAULT_AGY_BUCKET_MIN_PCT, returnMinPct);
    return snapshot.bucketRemainingPct == null || snapshot.bucketRemainingPct >= bucketMin;
  }
  if (isCopilotLaneProvider(provider)) {
    const bucketMin = Math.max(step.guard?.bucketMinPct ?? DEFAULT_COPILOT_PREMIUM_MIN_PCT, returnMinPct);
    return snapshot.bucketRemainingPct == null || snapshot.bucketRemainingPct >= bucketMin;
  }
  return true;
}

function earliestResetOfSnapshots(snapshots: readonly QuotaStepSnapshot[], nowMs: number): string | null {
  let best: number | null = null;
  for (const s of snapshots) {
    const candidates = [s.cooldownUntil, s.fiveHourResetsAt, s.weeklyResetsAt, s.bucketResetsAt];
    if (s.status === "cooldown" && s.cooldownUntil) {
      const ms = Date.parse(s.cooldownUntil);
      if (Number.isFinite(ms) && ms > nowMs && (best === null || ms < best)) best = ms;
      continue;
    }
    for (const raw of candidates) {
      if (!raw) continue;
      const ms = Date.parse(raw);
      if (Number.isFinite(ms) && ms > nowMs && (best === null || ms < best)) best = ms;
    }
  }
  return best === null ? null : new Date(best).toISOString();
}

/**
 * Pure step selector for one role's fallback chain (`sticky` or `priority`).
 * Hysteresis (`returnMinPct`) prevents flapping back onto a step that just
 * barely crossed its low-water mark.
 */
export function selectQuotaFallbackStep(input: {
  config: ProjectQuotaFallbackConfig;
  role: QuotaFallbackRole;
  activeStepId?: string | null;
  snapshotsByStepId: Record<string, QuotaStepSnapshot>;
  nowMs?: number;
}): QuotaSelectionResult {
  const { config, role, snapshotsByStepId } = input;
  const nowMs = input.nowMs ?? Date.now();
  const chain = config.roles[role]?.chain ?? [];
  if (config.mode === "off" || chain.length === 0) {
    return { selected: null, activeStepId: null, allExhausted: false, earliestResetAt: null, reason: null };
  }

  const snapOf = (step: QuotaFallbackStep): QuotaStepSnapshot =>
    snapshotsByStepId[step.id] ?? { stepId: step.id, status: "unknown" };
  const isEligible = (s: QuotaStepSnapshot): boolean => s.status !== "low" && s.status !== "cooldown";

  const activeIdx = input.activeStepId
    ? chain.findIndex((s) => s.id === input.activeStepId)
    : -1;

  if (config.mode === "sticky") {
    if (activeIdx >= 0) {
      const activeStep = chain[activeIdx]!;
      const activeSnap = snapOf(activeStep);
      if (isEligible(activeSnap)) {
        return {
          selected: activeStep,
          activeStepId: activeStep.id,
          allExhausted: false,
          earliestResetAt: null,
          reason: null,
        };
      }
      // Walk forward cyclically from activeIdx + 1, preferring recovered earlier
      // steps that clear `returnMinPct` before accepting barely-above-guard ones.
      let fallbackCandidate: QuotaFallbackStep | null = null;
      for (let offset = 1; offset < chain.length; offset++) {
        const idx = (activeIdx + offset) % chain.length;
        const candidate = chain[idx]!;
        const snap = snapOf(candidate);
        if (!isEligible(snap)) continue;
        const wrappedEarlier = idx < activeIdx;
        if (!wrappedEarlier || meetsReturnFloor(candidate, snap, config.returnMinPct)) {
          return {
            selected: candidate,
            activeStepId: candidate.id,
            allExhausted: false,
            earliestResetAt: null,
            reason: activeSnap.reason ?? `${activeStep.id} ${activeSnap.status}`,
          };
        }
        fallbackCandidate ??= candidate;
      }
      if (fallbackCandidate) {
        return {
          selected: fallbackCandidate,
          activeStepId: fallbackCandidate.id,
          allExhausted: false,
          earliestResetAt: null,
          reason: activeSnap.reason ?? `${activeStep.id} ${activeSnap.status}`,
        };
      }
    } else {
      for (const candidate of chain) {
        if (isEligible(snapOf(candidate))) {
          return {
            selected: candidate,
            activeStepId: candidate.id,
            allExhausted: false,
            earliestResetAt: null,
            reason: null,
          };
        }
      }
    }
  } else {
    // priority mode: always prefer the earliest eligible step, requiring
    // `returnMinPct` to preempt a currently active lower-priority step.
    if (activeIdx > 0) {
      const activeStep = chain[activeIdx]!;
      const activeSnap = snapOf(activeStep);
      if (isEligible(activeSnap)) {
        for (let i = 0; i < activeIdx; i++) {
          const higher = chain[i]!;
          const higherSnap = snapOf(higher);
          if (isEligible(higherSnap) && meetsReturnFloor(higher, higherSnap, config.returnMinPct)) {
            return {
              selected: higher,
              activeStepId: higher.id,
              allExhausted: false,
              earliestResetAt: null,
              reason: `${higher.id} recovered`,
            };
          }
        }
        return {
          selected: activeStep,
          activeStepId: activeStep.id,
          allExhausted: false,
          earliestResetAt: null,
          reason: null,
        };
      }
    }
    for (const candidate of chain) {
      if (isEligible(snapOf(candidate))) {
        return {
          selected: candidate,
          activeStepId: candidate.id,
          allExhausted: false,
          earliestResetAt: null,
          reason: activeIdx >= 0 ? (snapOf(chain[activeIdx]!).reason ?? null) : null,
        };
      }
    }
  }

  const allSnapshots = chain.map(snapOf);
  const earliestResetAt = earliestResetOfSnapshots(allSnapshots, nowMs);
  const fallback = activeIdx >= 0 ? chain[activeIdx]! : chain[0]!;
  return {
    selected: fallback,
    activeStepId: fallback.id,
    allExhausted: true,
    earliestResetAt,
    reason: "All steps exhausted or on cooldown",
  };
}

const QUOTA_ERROR_PATTERNS: readonly RegExp[] = [
  /\b429\b/,
  /\btoo many requests\b/i,
  /\brate[ _-]?limit(?:ed|s|ing)?\b/i,
  /\bquota[ _-]?(?:exceeded|exhausted|limit|reached)\b/i,
  /\busage[ _-]?limit(?:s)?[ _-]?(?:exceeded|reached|exhausted|hit)\b/i,
  /\busageLimitExceeded\b/i,
  /\bout of credits\b/i,
  /\bcredit[ _-]?(?:limit|exhausted|balance)\b/i,
  /\bexceeded your current quota\b/i,
  /\bresource[ _-]?exhausted\b/i,
  /\bcapacity[ _-]?exhausted\b/i,
  /\blimit[ _-]?reached\b/i,
  /\btry again in \d+\s*(?:s|m|h|sec|min|hour)/i,
  /\binsufficient[ _-]?quota\b/i,
];

const QUOTA_CODE_PATTERN = /^(?:429|rate_limit|rate_limit_exceeded|rateLimitExceeded|quota_exceeded|quotaExceeded|resource_exhausted|resourceExhausted|insufficient_quota|insufficientQuota|usage_limit_reached|usage_limit_exceeded|usageLimitReached|usageLimitExceeded|credit_limit_exceeded|creditLimitExceeded|credit_balance_exhausted|out_of_credits|insufficient_credits|billing_hard_limit_reached)$/i;

/** Returns true when a turn failure message or code signals a rate-limit / quota exhaustion. */
export function isQuotaOrRateLimitError(message: string, code?: string): boolean {
  if (typeof code === "string" && QUOTA_CODE_PATTERN.test(code.trim())) return true;
  if (typeof message !== "string" || message.trim() === "") return false;
  return QUOTA_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}
