/**
 * Server-side quota fetcher & routing evaluator for Codex account slots and
 * Antigravity (`agy`) model buckets.
 *
 * - Codex: reads `<codexHome>/auth.json` and calls ChatGPT's usage endpoint
 *   (`https://chatgpt.com/backend-api/wham/usage`, matching Paseo's built-in
 *   `codex-usage-source`), cached for 60s per Codex home or linked identity.
 * - Antigravity: lazily runs `agy -p /usage --output-format json` (18s timeout)
 *   only when explicitly refreshed (`force: true`) or when evaluating a chain
 *   with an `antigravity` step whose cache is older than 8 minutes.
 *
 * OAuth tokens are NEVER logged, returned, or serialized into any error string.
 */
import { linkedProfileId, linkedQuotaAuth } from "./agent-switch.ts";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  extractCodexIdentityFromAuth,
  getCodexAccount,
  updateCodexAccountMetadata,
} from "./core/account-pool.ts";
import { parseLane } from "./core/lanes.ts";
import {
  evaluateStepHealth,
  inferAntigravityBucketKey,
  isAntigravityLaneProvider,
  isCodexLaneProvider,
  isCopilotLaneProvider,
  pruneExpiredCooldowns,
  readProjectQuotaFallback,
  readQuotaRuntimeState,
  selectQuotaFallbackStep,
  setActiveStepForRole,
} from "./core/quota-routing.ts";
import type {
  ProjectQuotaFallbackConfig,
  QuotaFallbackRole,
  QuotaFallbackStep,
  QuotaMeasurement,
  QuotaSelectionResult,
  QuotaStepSnapshot,
} from "./core/quota-routing.ts";
import { QUOTA_FALLBACK_ROLES } from "./core/quota-routing.ts";

const execFileAsync = promisify(execFile);

export const CODEX_QUOTA_TTL_MS = 60_000;
export const AGY_QUOTA_TTL_MS = 3 * 60_000;
export const COPILOT_QUOTA_TTL_MS = 2 * 60_000;

const copilotUsageResponseSchema = z.object({
  copilot_plan: z.preprocess((v) => (v == null ? undefined : v), z.coerce.string().optional()),
  quota_reset_date: z.preprocess((v) => (v == null ? undefined : v), z.coerce.string().optional()),
  quota_reset_date_utc: z.preprocess((v) => (v == null ? undefined : v), z.coerce.string().optional()),
  quota_snapshots: z
    .object({
      premium_interactions: z
        .object({
          entitlement: z.number().nonnegative().nullish(),
          remaining: z.number().nullish(),
          percent_remaining: z.number().nullish(),
          unlimited: z.boolean().optional(),
        })
        .nullish(),
    })
    .nullish(),
});

const codexAuthSchema = z.object({
  tokens: z
    .object({
      access_token: z.string().optional(),
      account_id: z.string().optional(),
      id_token: z.string().optional(),
    })
    .optional(),
});

const optionalNumber = z.preprocess(
  (value) =>
    typeof value === "number" || (typeof value === "string" && value.trim() !== "")
      ? value
      : undefined,
  z.coerce.number().finite().optional(),
);

const codexWindowSchema = z.object({
  used_percent: optionalNumber,
  reset_at: optionalNumber,
  limit_window_seconds: optionalNumber,
});

const codexUsageResponseSchema = z.object({
  plan_type: z.string().optional(),
  email: z.string().optional(),
  rate_limit: z
    .object({
      primary_window: codexWindowSchema.nullish(),
      secondary_window: codexWindowSchema.nullish(),
    })
    .nullish(),
});

const agyUsageResponseSchema = z.object({
  status: z.string(),
  error: z.string().optional(),
  response: z.string().optional(),
  command: z
    .object({
      name: z.literal("usage"),
      data: z.object({
        groups: z.array(
          z.object({
            name: z.string(),
            buckets: z.array(
              z.object({
                id: z.string().min(1),
                name: z.string(),
                window: z.string().optional(),
                remaining_fraction: z.number().min(0).max(1).nullish(),
                reset_time: z.string().nullish(),
                disabled: z.boolean().optional(),
              }),
            ),
          }),
        ),
      }),
    })
    .optional(),
});

export interface CodexQuotaReport {
  status: "available" | "unavailable" | "not_fetched";
  email: string | null;
  plan: string | null;
  fiveHourRemainingPct: number | null;
  fiveHourResetsAt: string | null;
  weeklyRemainingPct: number | null;
  weeklyResetsAt: string | null;
  fetchedAt: string | null;
  error: string | null;
}

interface AgyBucketEntry {
  id: string;
  groupName: string;
  bucketName: string;
  window?: string;
  remainingPct: number;
  resetsAt: string | null;
  disabled: boolean;
}

interface AgyCacheEntry {
  fetchedAtMs: number;
  fetchedAt: string;
  status: "available" | "unavailable";
  buckets: AgyBucketEntry[];
  error: string | null;
}

interface CodexCacheEntry {
  fetchedAtMs: number;
  report: CodexQuotaReport;
}

export interface RoleQuotaEvaluation {
  role: QuotaFallbackRole;
  activeStepId: string | null;
  selected: QuotaFallbackStep | null;
  selection: QuotaSelectionResult;
  stepStatuses: QuotaStepSnapshot[];
  allExhausted: boolean;
  earliestResetAt: string | null;
}

export interface QuotaReader {
  readCodexSlotQuota(slotId?: string | null, opts?: { force?: boolean; slug?: string }): Promise<CodexQuotaReport>;
  getCachedCodexSlotQuota(slotId?: string | null, slug?: string): CodexQuotaReport | null;
  readAntigravityModelQuota(modelId: string, opts?: { force?: boolean }): Promise<QuotaMeasurement>;
  readCopilotQuota(opts?: { force?: boolean }): Promise<QuotaMeasurement>;
  getCachedCopilotQuota(): QuotaMeasurement | null;
  evaluateProjectRole(
    slug: string,
    role: QuotaFallbackRole,
    opts?: { force?: boolean; includeAntigravity?: boolean; commit?: boolean },
  ): Promise<RoleQuotaEvaluation>;
  evaluateProjectAllRoles(
    slug: string,
    opts?: { force?: boolean; includeAntigravity?: boolean },
  ): Promise<{
    config: ProjectQuotaFallbackConfig;
    activeStepByRole: Partial<Record<QuotaFallbackRole, string>>;
    stepStatusByRole: Record<QuotaFallbackRole, QuotaStepSnapshot[]>;
    allExhaustedByRole: Record<QuotaFallbackRole, boolean>;
    earliestResetAtByRole: Record<QuotaFallbackRole, string | null>;
    lastQuotaRefreshAt: string | null;
  }>;
  clearCache(): void;
}

export interface CreateQuotaReaderOptions {
  stateDir: string;
  userHome?: string;
  fetchImpl?: typeof fetch;
  runAgyUsage?: () => Promise<string>;
  readCopilotToken?: () => Promise<string | null>;
  now?: () => number;
  onLog?: (message: string) => void;
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function normalizeResetIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function pickAgyBucketForModel(buckets: readonly AgyBucketEntry[], modelId: string): AgyBucketEntry | undefined {
  const active = buckets.filter((b) => !b.disabled);
  if (active.length === 0) return undefined;
  const key = inferAntigravityBucketKey(modelId);
  if (key !== "all") {
    const matched = active.filter((b) => {
      const hay = `${b.groupName} ${b.bucketName} ${b.id}`.toLowerCase();
      return key === "claude"
        ? hay.includes("claude") || hay.includes("opus") || hay.includes("sonnet") || hay.includes("haiku")
        : hay.includes("gemini");
    });
    if (matched.length > 0) {
      return matched.reduce((worst, cur) => (cur.remainingPct < worst.remainingPct ? cur : worst));
    }
  }
  return active.reduce((worst, cur) => (cur.remainingPct < worst.remainingPct ? cur : worst));
}

function extractCodexWindows(rateLimit: z.infer<typeof codexUsageResponseSchema>["rate_limit"]): {
  fiveHourRemainingPct: number | null;
  fiveHourResetsAt: string | null;
  weeklyRemainingPct: number | null;
  weeklyResetsAt: string | null;
} {
  let fiveHourRemainingPct: number | null = null;
  let fiveHourResetsAt: string | null = null;
  let weeklyRemainingPct: number | null = null;
  let weeklyResetsAt: string | null = null;

  for (const slot of ["primary_window", "secondary_window"] as const) {
    const w = rateLimit?.[slot];
    if (!w) continue;
    const secs = w.limit_window_seconds;
    const used = w.used_percent;
    const remaining = used !== undefined ? clampPct(100 - used) : null;
    const resetsAt = w.reset_at != null ? new Date(w.reset_at * 1000).toISOString() : null;

    if (secs !== undefined && secs >= 4 * 3600 && secs <= 6 * 3600) {
      fiveHourRemainingPct = remaining;
      fiveHourResetsAt = resetsAt;
    } else if (secs !== undefined && secs >= 6 * 86400 && secs <= 8 * 86400) {
      weeklyRemainingPct = remaining;
      weeklyResetsAt = resetsAt;
    } else if (slot === "primary_window" && fiveHourRemainingPct === null) {
      fiveHourRemainingPct = remaining;
      fiveHourResetsAt = resetsAt;
    } else if (slot === "secondary_window" && weeklyRemainingPct === null) {
      weeklyRemainingPct = remaining;
      weeklyResetsAt = resetsAt;
    }
  }
  return { fiveHourRemainingPct, fiveHourResetsAt, weeklyRemainingPct, weeklyResetsAt };
}

export function createQuotaReader(options: CreateQuotaReaderOptions): QuotaReader {
  const { stateDir } = options;
  const userHome = options.userHome ?? homedir();
  const fetchImpl = options.fetchImpl;
  const resolveFetch = (): typeof fetch => {
    const fn = fetchImpl ?? globalThis.fetch;
    if (typeof fn !== "function") {
      throw new Error("fetch is not available in this runtime");
    }
    return fn;
  };
  const now = options.now ?? Date.now;
  const log = options.onLog ?? (() => {});

  const codexCache = new Map<string, CodexCacheEntry>();
  const codexInFlight = new Map<string, Promise<CodexQuotaReport>>();
  let agyCache: AgyCacheEntry | null = null;
  let agyInFlight: Promise<AgyCacheEntry> | null = null;
  let copilotCache: { fetchedAtMs: number; measurement: QuotaMeasurement } | null = null;
  let copilotInFlight: Promise<QuotaMeasurement> | null = null;
  let lastQuotaRefreshAt: string | null = null;

  const resolveCodexHome = (slotId?: string | null): string | undefined => {
    if (slotId && slotId.trim() !== "") {
      return getCodexAccount(stateDir, slotId)?.codexHome;
    }
    return process.env.CODEX_HOME || join(userHome, ".codex");
  };

  const fetchCodexDirect = async (codexHome: string | undefined, slotId?: string | null, linked?: string): Promise<CodexQuotaReport> => {
    const fetchedAtMs = now();
    const fetchedAt = new Date(fetchedAtMs).toISOString();
    const authPath = codexHome ? join(codexHome, "auth.json") : undefined;
    if (!authPath || (!linked && !existsSync(authPath))) {
      return {
        status: "unavailable",
        email: null,
        plan: null,
        fiveHourRemainingPct: null,
        fiveHourResetsAt: null,
        weeklyRemainingPct: null,
        weeklyResetsAt: null,
        fetchedAt,
        error: authPath ? "auth.json not found" : "Selected Codex slot is missing.",
      };
    }

    let rawJson: unknown;
    try {
      rawJson = linked ? linkedQuotaAuth(userHome, linked) : JSON.parse(readFileSync(authPath, "utf8"));
    } catch {
      return {
        status: "unavailable",
        email: null,
        plan: null,
        fiveHourRemainingPct: null,
        fiveHourResetsAt: null,
        weeklyRemainingPct: null,
        weeklyResetsAt: null,
        fetchedAt,
        error: linked ? "Refresh the linked account in Agent Switch." : "auth.json is unreadable",
      };
    }

    const identity = extractCodexIdentityFromAuth(rawJson);
    const parsed = codexAuthSchema.safeParse(rawJson);
    const accessToken = parsed.success ? parsed.data.tokens?.access_token : undefined;
    const accountId = parsed.success ? parsed.data.tokens?.account_id : undefined;
    if (!accessToken) {
      return {
        status: "unavailable",
        email: identity.email,
        plan: identity.plan,
        fiveHourRemainingPct: null,
        fiveHourResetsAt: null,
        weeklyRemainingPct: null,
        weeklyResetsAt: null,
        fetchedAt,
        error: "No ChatGPT OAuth token in auth.json",
      };
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    };
    if (accountId) headers["ChatGPT-Account-Id"] = accountId;

    try {
      const response = await resolveFetch()("https://chatgpt.com/backend-api/wham/usage", {
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 401 || response.status === 403) {
        return {
          status: "unavailable",
          email: identity.email,
          plan: identity.plan,
          fiveHourRemainingPct: null,
          fiveHourResetsAt: null,
          weeklyRemainingPct: null,
          weeklyResetsAt: null,
          fetchedAt,
          error: `Auth rejected (HTTP ${response.status})`,
        };
      }
      if (!response.ok) {
        return {
          status: "unavailable",
          email: identity.email,
          plan: identity.plan,
          fiveHourRemainingPct: null,
          fiveHourResetsAt: null,
          weeklyRemainingPct: null,
          weeklyResetsAt: null,
          fetchedAt,
          error: `Usage API returned HTTP ${response.status}`,
        };
      }
      const text = await response.text();
      if (text.trim().startsWith("<")) {
        return {
          status: "unavailable",
          email: identity.email,
          plan: identity.plan,
          fiveHourRemainingPct: null,
          fiveHourResetsAt: null,
          weeklyRemainingPct: null,
          weeklyResetsAt: null,
          fetchedAt,
          error: "Usage API returned HTML",
        };
      }
      const usage = codexUsageResponseSchema.parse(JSON.parse(text));
      const windows = extractCodexWindows(usage.rate_limit);
      const email = usage.email ?? identity.email ?? null;
      const plan = usage.plan_type ?? identity.plan ?? null;
      if (slotId && (email !== null || plan !== null)) {
        try {
          updateCodexAccountMetadata(stateDir, slotId, { email, plan });
        } catch {
          // non-fatal cache update
        }
      }
      lastQuotaRefreshAt = fetchedAt;
      return {
        status: "available",
        email,
        plan,
        ...windows,
        fetchedAt,
        error: null,
      };
    } catch {
      log(`quota-reader: codex usage fetch failed for ${slotId ?? "default"}`);
      return {
        status: "unavailable",
        email: identity.email,
        plan: identity.plan,
        fiveHourRemainingPct: null,
        fiveHourResetsAt: null,
        weeklyRemainingPct: null,
        weeklyResetsAt: null,
        fetchedAt,
        error: "Usage fetch failed",
      };
    }
  };

  const readCodexSlotQuota = async (
    slotId?: string | null,
    opts?: { force?: boolean; slug?: string },
  ): Promise<CodexQuotaReport> => {
    const linked = !slotId && opts?.slug ? linkedProfileId(stateDir, opts.slug) : undefined;
    const codexHome = resolveCodexHome(slotId);
    if (!codexHome) return fetchCodexDirect(undefined, slotId);
    const key = linked ? "agent-switch:" + linked : resolve(codexHome);
    const cached = codexCache.get(key);
    if (!opts?.force && cached && now() - cached.fetchedAtMs < CODEX_QUOTA_TTL_MS) {
      return cached.report;
    }
    const existing = codexInFlight.get(key);
    if (existing) return existing;

    const task = fetchCodexDirect(codexHome, slotId, linked)
      .then((report) => {
        codexCache.set(key, { fetchedAtMs: now(), report });
        return report;
      })
      .finally(() => {
        codexInFlight.delete(key);
      });
    codexInFlight.set(key, task);
    return task;
  };

  const getCachedCodexSlotQuota = (slotId?: string | null, slug?: string): CodexQuotaReport | null => {
    const linked = !slotId && slug ? linkedProfileId(stateDir, slug) : undefined;
    if (linked) return codexCache.get("agent-switch:" + linked)?.report ?? null;
    const codexHome = resolveCodexHome(slotId);
    return codexHome ? codexCache.get(resolve(codexHome))?.report ?? null : null;
  };

  const defaultRunAgyUsage = async (): Promise<string> => {
    const { stdout } = await execFileAsync("agy", ["-p", "/usage", "--output-format", "json"], {
      timeout: 18_000,
      maxBuffer: 1024 * 1024,
      env: process.env,
    });
    return stdout;
  };

  const fetchAgyUsage = async (): Promise<AgyCacheEntry> => {
    const fetchedAtMs = now();
    const fetchedAt = new Date(fetchedAtMs).toISOString();
    try {
      const stdout = await (options.runAgyUsage ?? defaultRunAgyUsage)();
      const data = agyUsageResponseSchema.parse(JSON.parse(stdout));
      if (data.status !== "SUCCESS" || !data.command) {
        return {
          fetchedAtMs,
          fetchedAt,
          status: "unavailable",
          buckets: [],
          error: data.error || data.response || `agy usage returned ${data.status}`,
        };
      }
      const buckets: AgyBucketEntry[] = [];
      for (const group of data.command.data.groups) {
        for (const bucket of group.buckets) {
          if (!bucket.disabled && bucket.remaining_fraction == null) continue;
          buckets.push({
            id: bucket.id,
            groupName: group.name.trim(),
            bucketName: bucket.name.trim(),
            ...(bucket.window ? { window: bucket.window } : {}),
            remainingPct: bucket.disabled ? 0 : clampPct(bucket.remaining_fraction! * 100),
            resetsAt: bucket.disabled ? null : normalizeResetIso(bucket.reset_time),
            disabled: bucket.disabled === true,
          });
        }
      }
      lastQuotaRefreshAt = fetchedAt;
      return { fetchedAtMs, fetchedAt, status: "available", buckets, error: null };
    } catch (error) {
      log(`quota-reader: agy usage fetch failed — ${String(error)}`);
      return {
        fetchedAtMs,
        fetchedAt,
        status: "unavailable",
        buckets: [],
        error: "Antigravity usage fetch failed or timed out",
      };
    }
  };

  const readAgyBuckets = async (opts?: { force?: boolean }): Promise<AgyCacheEntry> => {
    if (!opts?.force && agyCache && now() - agyCache.fetchedAtMs < AGY_QUOTA_TTL_MS) {
      return agyCache;
    }
    if (agyInFlight) return agyInFlight;
    agyInFlight = fetchAgyUsage()
      .then((entry) => {
        agyCache = entry;
        return entry;
      })
      .finally(() => {
        agyInFlight = null;
      });
    return agyInFlight;
  };

  const measurementFromAgyEntry = (entry: AgyCacheEntry | null, modelId: string): QuotaMeasurement => {
    if (!entry) return { status: "not_fetched" };
    if (entry.status !== "available") return { status: "unavailable", error: entry.error };
    const bucket = pickAgyBucketForModel(entry.buckets, modelId);
    if (!bucket) return { status: "unavailable", error: "No matching Antigravity quota bucket" };
    const label = [bucket.groupName.replace(/(?:^|\s+)models$/i, "").trim(), bucket.window]
      .filter(Boolean)
      .join(" ")
      .trim();
    return {
      status: "available",
      bucketRemainingPct: bucket.remainingPct,
      bucketResetsAt: bucket.resetsAt,
      bucketLabel: label || bucket.bucketName,
      bucketKey: inferAntigravityBucketKey(modelId),
    };
  };

  const readAntigravityModelQuota = async (
    modelId: string,
    opts?: { force?: boolean },
  ): Promise<QuotaMeasurement> => {
    const entry = await readAgyBuckets(opts);
    return measurementFromAgyEntry(entry, modelId);
  };

  const extractGithubHostOAuthToken = (raw: string): string | null => {
    let inGithub = false;
    let baseIndent = 0;
    for (const rawLine of raw.replace(/^\uFEFF/, "").split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const indent = rawLine.length - rawLine.trimStart().length;
      if (/^["']?github\.com["']?\s*:/.test(trimmed)) {
        inGithub = true;
        baseIndent = indent;
        continue;
      }
      if (inGithub && indent <= baseIndent) {
        inGithub = false;
      }
      if (inGithub) {
        const match = /^oauth_token\s*:\s*(.+)$/.exec(trimmed);
        if (match?.[1]) {
          const val = match[1].trim().replace(/^["']|["']$/g, "");
          if (val !== "") return val;
        }
      }
    }
    return null;
  };

  const defaultReadCopilotToken = async (): Promise<string | null> => {
    for (const key of ["COPILOT_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT"] as const) {
      const val = process.env[key]?.trim();
      if (val) return val;
    }
    const candidates: string[] = [];
    if (process.env.APPDATA) candidates.push(join(process.env.APPDATA, "GitHub CLI", "hosts.yml"));
    candidates.push(join(userHome, ".config", "gh", "hosts.yml"));
    for (const file of candidates) {
      if (!existsSync(file)) continue;
      try {
        const token = extractGithubHostOAuthToken(readFileSync(file, "utf8"));
        if (token) return token;
      } catch {
        // continue to next source
      }
    }
    try {
      const { stdout } = await execFileAsync("gh", ["auth", "token"], { timeout: 5_000, env: process.env });
      const token = stdout.trim();
      if (token !== "") return token;
    } catch {
      // gh CLI unavailable or not signed in
    }
    return null;
  };

  const fetchCopilotUsage = async (): Promise<QuotaMeasurement> => {
    const token = await (options.readCopilotToken ?? defaultReadCopilotToken)();
    if (!token) {
      return { status: "unavailable", error: "No GitHub Copilot token found (check gh auth login or COPILOT_TOKEN)" };
    }
    try {
      const response = await resolveFetch()("https://api.github.com/copilot_internal/user", {
        signal: AbortSignal.timeout(15_000),
        headers: {
          Authorization: `token ${token}`,
          Accept: "application/json",
          "Editor-Version": "vscode/1.96.2",
          "Editor-Plugin-Version": "copilot-chat/0.26.7",
          "User-Agent": "GitHubCopilotChat/0.26.7",
          "X-Github-Api-Version": "2025-04-01",
        },
      });
      if (response.status === 401 || response.status === 403) {
        return { status: "unavailable", error: `Copilot auth rejected (HTTP ${response.status})` };
      }
      if (!response.ok) {
        return { status: "unavailable", error: `Copilot usage API returned HTTP ${response.status}` };
      }
      const resp = copilotUsageResponseSchema.parse(await response.json());
      const premium = resp.quota_snapshots?.premium_interactions;
      const resetsAt = normalizeResetIso(resp.quota_reset_date_utc || resp.quota_reset_date);
      lastQuotaRefreshAt = new Date(now()).toISOString();
      if (premium?.unlimited) {
        return {
          status: "available",
          bucketRemainingPct: 100,
          bucketResetsAt: null,
          bucketLabel: "Premium (unlimited)",
          bucketKey: "premium",
        };
      }
      if (premium?.percent_remaining != null && Number.isFinite(premium.percent_remaining)) {
        const label =
          premium.remaining != null && premium.entitlement != null
            ? `Premium (${Math.max(0, Math.round(premium.remaining))}/${Math.round(premium.entitlement)})`
            : "Premium";
        return {
          status: "available",
          bucketRemainingPct: clampPct(premium.percent_remaining),
          bucketResetsAt: resetsAt,
          bucketLabel: label,
          bucketKey: "premium",
        };
      }
      return { status: "unavailable", error: "No premium request quota reported by Copilot" };
    } catch (error) {
      log(`quota-reader: copilot usage fetch failed — ${String(error)}`);
      return { status: "unavailable", error: "Copilot usage fetch failed or timed out" };
    }
  };

  const readCopilotQuota = async (opts?: { force?: boolean }): Promise<QuotaMeasurement> => {
    if (!opts?.force && copilotCache && now() - copilotCache.fetchedAtMs < COPILOT_QUOTA_TTL_MS) {
      return copilotCache.measurement;
    }
    if (copilotInFlight) return copilotInFlight;
    copilotInFlight = fetchCopilotUsage()
      .then((measurement) => {
        copilotCache = { fetchedAtMs: now(), measurement };
        return measurement;
      })
      .finally(() => {
        copilotInFlight = null;
      });
    return copilotInFlight;
  };

  const getCachedCopilotQuota = (): QuotaMeasurement | null => copilotCache?.measurement ?? null;

  const measureStep = async (
    slug: string,
    step: QuotaFallbackStep,
    opts?: { force?: boolean; includeAntigravity?: boolean },
  ): Promise<QuotaMeasurement | undefined> => {
    const parsed = parseLane(step.lane);
    if (!parsed) return undefined;
    if (isCodexLaneProvider(parsed.provider)) {
      const report = await readCodexSlotQuota(step.account, { slug, force: opts?.force });
      return {
        status: report.status,
        fiveHourRemainingPct: report.fiveHourRemainingPct,
        fiveHourResetsAt: report.fiveHourResetsAt,
        weeklyRemainingPct: report.weeklyRemainingPct,
        weeklyResetsAt: report.weeklyResetsAt,
        error: report.error,
      };
    }
    if (isAntigravityLaneProvider(parsed.provider)) {
      if (opts?.includeAntigravity === false) {
        return measurementFromAgyEntry(agyCache, parsed.model);
      }
      return readAntigravityModelQuota(parsed.model, { force: opts?.force });
    }
    if (isCopilotLaneProvider(parsed.provider)) {
      return readCopilotQuota({ force: opts?.force });
    }
    return { status: "unsupported" };
  };

  const evaluateProjectRole = async (
    slug: string,
    role: QuotaFallbackRole,
    opts?: { force?: boolean; includeAntigravity?: boolean; commit?: boolean },
  ): Promise<RoleQuotaEvaluation> => {
    const config = readProjectQuotaFallback(stateDir, slug);
    const runtime = readQuotaRuntimeState(stateDir, slug);
    const nowMs = now();
    const cooldowns = pruneExpiredCooldowns(runtime.cooldowns, nowMs);
    const chain = config.roles[role].chain;
    const snapshotsByStepId: Record<string, QuotaStepSnapshot> = {};
    const stepStatuses: QuotaStepSnapshot[] = [];

    for (const step of chain) {
      const measurement = await measureStep(slug, step, opts);
      const { snapshot } = evaluateStepHealth(step, measurement, cooldowns, nowMs);
      snapshotsByStepId[step.id] = snapshot;
      stepStatuses.push(snapshot);
    }

    const activeStepId = runtime.activeStepByRole[role] ?? null;
    const selection = selectQuotaFallbackStep({
      config,
      role,
      activeStepId,
      snapshotsByStepId,
      nowMs,
    });

    if (opts?.commit && selection.activeStepId && selection.activeStepId !== activeStepId) {
      setActiveStepForRole(stateDir, slug, role, selection.activeStepId);
    }

    return {
      role,
      activeStepId: selection.activeStepId,
      selected: selection.selected,
      selection,
      stepStatuses,
      allExhausted: selection.allExhausted,
      earliestResetAt: selection.earliestResetAt,
    };
  };

  const evaluateProjectAllRoles = async (
    slug: string,
    opts?: { force?: boolean; includeAntigravity?: boolean },
  ) => {
    const config = readProjectQuotaFallback(stateDir, slug);
    const activeStepByRole: Partial<Record<QuotaFallbackRole, string>> = {};
    const stepStatusByRole: Record<QuotaFallbackRole, QuotaStepSnapshot[]> = {
      worker: [],
      lead: [],
      supervisor: [],
    };
    const allExhaustedByRole: Record<QuotaFallbackRole, boolean> = {
      worker: false,
      lead: false,
      supervisor: false,
    };
    const earliestResetAtByRole: Record<QuotaFallbackRole, string | null> = {
      worker: null,
      lead: null,
      supervisor: null,
    };
    for (const role of QUOTA_FALLBACK_ROLES) {
      const ev = await evaluateProjectRole(slug, role, {
        force: opts?.force,
        includeAntigravity: opts?.includeAntigravity,
        commit: false,
      });
      if (ev.activeStepId) activeStepByRole[role] = ev.activeStepId;
      stepStatusByRole[role] = ev.stepStatuses;
      allExhaustedByRole[role] = ev.allExhausted;
      earliestResetAtByRole[role] = ev.earliestResetAt;
    }
    return {
      config,
      activeStepByRole,
      stepStatusByRole,
      allExhaustedByRole,
      earliestResetAtByRole,
      lastQuotaRefreshAt,
    };
  };

  return {
    readCodexSlotQuota,
    getCachedCodexSlotQuota,
    readAntigravityModelQuota,
    readCopilotQuota,
    getCachedCopilotQuota,
    evaluateProjectRole,
    evaluateProjectAllRoles,
    clearCache() {
      codexCache.clear();
      agyCache = null;
      copilotCache = null;
    },
  };
}
