/**
 * Turn-after and periodic proactive Quota Fallback trigger for SLP seats
 * (`worker`, `lead`, `supervisor`).
 *
 * Strict invariant: when a project's Quota Fallback mode is `"off"`, this
 * monitor performs zero agent lookups, zero live-agent listings, zero quota
 * fetches, zero cooldown writes, and zero handoffs.
 *
 * - Proactive (`outcome.kind === "completed"` or `sweepProactive()`): checks
 *   live/TTL-cached quota; when the seat's active step drops below threshold
 *   (or when `#1` recovers in `"priority"` mode at a clean turn boundary) and
 *   another eligible step exists, triggers a normal extraction handoff with
 *   `reason: "quota-limit"` (using `quietPoint: true` for Lead).
 * - Reactive (`outcome.kind === "failed"` + rate-limit/quota/credit error):
 *   records a cooldown for the seat's provider/account/bucket and, when another
 *   healthy step exists in the role's chain, triggers a `replaceNow` handoff
 *   with `reason: "quota-limit"` (bypassing extraction because the exhausted
 *   account cannot run a summary turn).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CorrelationRegistry } from "./core/correlations.ts";
import { loadLanes, parseLane } from "./core/lanes.ts";
import type { DispositionLaneKey } from "./core/lanes.ts";
import { projectStateDir } from "./core/project.ts";
import {
  cooldownKeyForProvider,
  inferAntigravityBucketKey,
  isAntigravityLaneProvider,
  isQuotaOrRateLimitError,
  readProjectQuotaFallback,
  readQuotaRuntimeState,
  recordQuotaCooldown,
} from "./core/quota-routing.ts";
import type {
  ProjectQuotaFallbackConfig,
  QuotaFallbackRole,
  QuotaFallbackStep,
  QuotaRuntimeStateFile,
} from "./core/quota-routing.ts";
import type { HandoffReply, HandoffRequest } from "../shared/handoff.ts";
import type { QuotaReader } from "./quota-reader.ts";

export interface QuotaAgentInfo {
  provider?: string | null;
  model?: string | null;
  labels?: Record<string, string>;
  metadata?: Record<string, unknown>;
}

export interface QuotaTurnAfterInput {
  agentId: string;
  outcome: {
    kind: "completed" | "failed" | "canceled";
    error?: { message?: string; code?: string };
  };
  agent?: QuotaAgentInfo;
}

export interface QuotaTurnAfterResult {
  handled: boolean;
  role?: QuotaFallbackRole;
}

export interface QuotaSeatIdentity {
  slug: string;
  role: QuotaFallbackRole;
  task?: string;
  provider?: string;
  model?: string;
  accountSlot?: string | null;
}

function normalizeRole(raw: string | undefined): QuotaFallbackRole | undefined {
  if (raw === "supervisor" || raw === "lead") return raw;
  if (raw === "agent" || raw === "worker") return "worker";
  return undefined;
}

function accountSlotFromAgent(agent: QuotaAgentInfo | null | undefined): string | null {
  const labelSlot = agent?.labels?.factoryAccountSlot;
  if (typeof labelSlot === "string" && labelSlot.trim() !== "") return labelSlot.trim();
  const metaSlot = agent?.metadata?.factoryAccountSlot;
  if (typeof metaSlot === "string" && metaSlot.trim() !== "") return metaSlot.trim();
  return null;
}

function mergeAgentInfo(base: QuotaAgentInfo | undefined, extra: QuotaAgentInfo | null | undefined): QuotaAgentInfo {
  if (!base) return extra ?? {};
  if (!extra) return base;
  return {
    provider: base.provider ?? extra.provider ?? null,
    model: base.model ?? extra.model ?? null,
    labels: base.labels || extra.labels ? { ...(extra.labels ?? {}), ...(base.labels ?? {}) } : undefined,
    metadata: base.metadata || extra.metadata ? { ...(extra.metadata ?? {}), ...(base.metadata ?? {}) } : undefined,
  };
}

function isFactoryRoleWrapper(provider: string): boolean {
  return provider.trim().toLowerCase().startsWith("factory-");
}

function splitProviderAndModel(rawProvider: string | undefined | null, rawModel: string | undefined | null): {
  provider: string;
  model: string;
} {
  const p = typeof rawProvider === "string" ? rawProvider.trim() : "";
  const m = typeof rawModel === "string" ? rawModel.trim() : "";
  if (p.includes("/")) {
    const slash = p.indexOf("/");
    const head = p.slice(0, slash).trim();
    const tail = p.slice(slash + 1).trim();
    const parsedTail = parseLane(p);
    return {
      provider: head,
      model: m || parsedTail?.model || tail.replace(/:[^/]+$/, ""),
    };
  }
  return {
    provider: p.replace(/:[^/]+$/, ""),
    model: m,
  };
}

function extractProviderAndModel(
  seat: QuotaSeatIdentity,
  fallbackStep?: QuotaFallbackStep,
): { provider: string; model: string; accountSlot: string | null } {
  const parsedFallback = fallbackStep ? parseLane(fallbackStep.lane) : undefined;
  const direct = splitProviderAndModel(seat.provider, seat.model);
  if (direct.provider && !isFactoryRoleWrapper(direct.provider)) {
    return {
      provider: direct.provider,
      model: direct.model || parsedFallback?.model || "",
      accountSlot: seat.accountSlot ?? fallbackStep?.account ?? null,
    };
  }
  return {
    provider: parsedFallback?.provider ?? "",
    model: parsedFallback?.model ?? "",
    accountSlot: seat.accountSlot ?? fallbackStep?.account ?? null,
  };
}

function resolveSeatCurrentStep(
  seat: QuotaSeatIdentity,
  chain: readonly QuotaFallbackStep[],
  runtime: QuotaRuntimeStateFile,
): QuotaFallbackStep | undefined {
  if (chain.length === 0) return undefined;
  const direct = splitProviderAndModel(seat.provider, seat.model);
  if (direct.provider && !isFactoryRoleWrapper(direct.provider)) {
    const targetProv = direct.provider.toLowerCase();
    const targetModel = direct.model.toLowerCase();
    const targetAccount = (seat.accountSlot ?? "").trim().toLowerCase();
    const exactMatch = chain.find((step) => {
      const parsed = parseLane(step.lane);
      if (!parsed) return false;
      const stepProv = parsed.provider.toLowerCase();
      const stepModel = parsed.model.toLowerCase();
      const stepAccount = (step.account ?? "").trim().toLowerCase();
      return stepProv === targetProv && stepModel === targetModel && stepAccount === targetAccount;
    });
    if (exactMatch) return exactMatch;
    if (targetModel !== "") {
      const modelMatch = chain.find((step) => {
        const parsed = parseLane(step.lane);
        return (
          parsed !== undefined &&
          parsed.provider.toLowerCase() === targetProv &&
          parsed.model.toLowerCase() === targetModel
        );
      });
      if (modelMatch) return modelMatch;
    }
  }
  const activeId = runtime.activeStepByRole[seat.role];
  if (activeId) {
    const found = chain.find((s) => s.id === activeId);
    if (found) return found;
  }
  return chain[0];
}

function chainContainsAntigravity(chain: readonly QuotaFallbackStep[]): boolean {
  return chain.some((step) => {
    const parsed = parseLane(step.lane);
    return parsed !== undefined && isAntigravityLaneProvider(parsed.provider);
  });
}

function isStepAntigravity(step: QuotaFallbackStep | undefined): boolean {
  if (!step) return false;
  const parsed = parseLane(step.lane);
  return parsed !== undefined && isAntigravityLaneProvider(parsed.provider);
}

function resolveTaskDisposition(
  stateDir: string,
  slug: string,
  task: string | undefined,
  agentInfo: QuotaAgentInfo | null | undefined,
): DispositionLaneKey | undefined {
  const labeled = agentInfo?.labels?.factoryDisposition;
  if (
    labeled === "engineer" ||
    labeled === "designer" ||
    labeled === "architect" ||
    labeled === "reviewer" ||
    labeled === "scout"
  ) {
    return labeled;
  }
  if (!task) return undefined;
  try {
    const ledgerPath = join(projectStateDir(stateDir, slug), "ledger.jsonl");
    const lines = readFileSync(ledgerPath, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.includes('"contract_set"') || !line.includes(task)) continue;
      const evt = JSON.parse(line) as { event?: string; task?: string; disposition?: string };
      if (evt.event === "contract_set" && evt.task === task) {
        const d = evt.disposition ?? "engineer";
        if (d === "engineer" || d === "designer" || d === "architect" || d === "reviewer" || d === "scout") {
          return d;
        }
        return "engineer";
      }
    }
  } catch {
    // missing or unreadable ledger — treat as no explicit disposition
  }
  return undefined;
}

function projectHasDispositionOverrides(stateDir: string, slug: string): boolean {
  const loaded = loadLanes(stateDir, slug);
  return loaded.ok && Object.keys(loaded.dispositionLanes).length > 0;
}

function getDispositionOverrideState(
  stateDir: string,
  slug: string,
  task: string | undefined,
  agentInfo: QuotaAgentInfo | null | undefined,
): { hasOverride: boolean; fallbackToWorker: boolean; disposition?: DispositionLaneKey; overrideLane?: string } {
  const loaded = loadLanes(stateDir, slug);
  if (!loaded.ok) return { hasOverride: false, fallbackToWorker: true };
  const disposition = resolveTaskDisposition(stateDir, slug, task, agentInfo);
  const overrideLane = disposition !== undefined ? loaded.dispositionLanes[disposition] : undefined;
  return {
    hasOverride: overrideLane !== undefined,
    fallbackToWorker: loaded.dispositionFallbackToWorker,
    ...(disposition !== undefined ? { disposition } : {}),
    ...(overrideLane !== undefined ? { overrideLane } : {}),
  };
}

function seatKeyOf(seat: QuotaSeatIdentity): string | null {
  if (seat.role === "worker") return seat.task ? `peer:${seat.task}` : null;
  return seat.role;
}

export function createQuotaTurnMonitor(deps: {
  stateDir: string;
  quotaReader: QuotaReader;
  handoff: (input: HandoffRequest) => Promise<HandoffReply>;
  lookupAgent?: (agentId: string) => Promise<QuotaAgentInfo | null>;
  listProjectSlugs?: () => readonly string[];
  listLiveAgents?: () => Promise<readonly (QuotaAgentInfo & { id: string; status?: string })[]>;
  onLog?: (message: string) => void;
}) {
  const triggeredAgentIds = new Set<string>();
  const inFlightAgentIds = new Set<string>();
  let sweepInFlight = false;
  const log = deps.onLog ?? (() => {});

  const resolveSeatHint = (agentId: string, agentInfo?: QuotaAgentInfo): {
    slug?: string;
    role?: QuotaFallbackRole;
    task?: string;
  } => {
    const correlations = new CorrelationRegistry(deps.stateDir);
    const corr = correlations.resolve(agentId);
    const role = normalizeRole(corr?.role ?? agentInfo?.labels?.seat);
    const slug = corr?.projectSlug ?? agentInfo?.labels?.project;
    const task = corr?.task ?? agentInfo?.labels?.task;
    return {
      ...(slug ? { slug } : {}),
      ...(role ? { role } : {}),
      ...(task ? { task } : {}),
    };
  };

  const buildSeatIdentity = (
    hint: { slug: string; role: QuotaFallbackRole; task?: string },
    agentInfo?: QuotaAgentInfo | null,
  ): QuotaSeatIdentity => ({
    slug: hint.slug,
    role: hint.role,
    ...(hint.task ? { task: hint.task } : {}),
    ...(typeof agentInfo?.provider === "string" && agentInfo.provider.trim() !== "" ? { provider: agentInfo.provider } : {}),
    ...(typeof agentInfo?.model === "string" && agentInfo.model.trim() !== "" ? { model: agentInfo.model } : {}),
    accountSlot: accountSlotFromAgent(agentInfo),
  });

  const willHandleReactiveFailure = (input: QuotaTurnAfterInput): boolean => {
    if (input.outcome.kind !== "failed") return false;
    const errMessage = input.outcome.error?.message ?? "";
    const errCode = input.outcome.error?.code;
    if (!isQuotaOrRateLimitError(errMessage, errCode)) return false;
    const hint = resolveSeatHint(input.agentId, input.agent);
    if (!hint.slug || !hint.role) return false;
    const config = readProjectQuotaFallback(deps.stateDir, hint.slug);
    if (config.mode !== "off" && !config.policy.reactiveFallbackOn429) return false;
    if (config.mode === "off" && !projectHasDispositionOverrides(deps.stateDir, hint.slug)) return false;
    if (hint.role === "worker" && hint.task) {
      const dispState = getDispositionOverrideState(deps.stateDir, hint.slug, hint.task, input.agent);
      if (dispState.hasOverride) {
        return dispState.fallbackToWorker;
      }
    }
    return config.mode !== "off" && config.roles[hint.role].chain.length >= 2;
  };

  const maybeProactiveHandoff = async (
    agentId: string,
    seat: QuotaSeatIdentity,
    handoffSeat: string,
    config: ProjectQuotaFallbackConfig,
    opts: { allowPriorityReturn: boolean; source: "turn-after" | "sweep"; agentInfo?: QuotaAgentInfo | null },
  ): Promise<boolean> => {
    if (config.mode === "off" || !config.policy.proactiveHandoff) return false;
    if (seat.role === "worker" && seat.task) {
      const dispState = getDispositionOverrideState(deps.stateDir, seat.slug, seat.task, opts.agentInfo);
      if (dispState.hasOverride) {
        // Disposition-pinned Peers (e.g. scout on a separate quota lane) must never be
        // hijacked back to roles.worker.chain by priorityReturn or proactiveHandoff.
        return false;
      }
    }
    const chain = config.roles[seat.role].chain;
    if (chain.length < 2) return false;

    const runtime = readQuotaRuntimeState(deps.stateDir, seat.slug);
    const currentStep = resolveSeatCurrentStep(seat, chain, runtime);
    if (!currentStep) return false;
    const currentStepId = currentStep.id;
    const currentIsAgy = isStepAntigravity(currentStep);

    let ev = await deps.quotaReader.evaluateProjectRole(seat.slug, seat.role, {
      includeAntigravity: currentIsAgy,
      commit: false,
    });
    const currentSnap = ev.stepStatuses.find((s) => s.stepId === currentStepId);
    const currentLowOrCooldown =
      currentSnap !== undefined && (currentSnap.status === "low" || currentSnap.status === "cooldown");
    const priorityReturn =
      opts.allowPriorityReturn &&
      config.mode === "priority" &&
      ev.selected !== null &&
      !ev.allExhausted &&
      ev.selected.id !== currentStepId;

    if (!currentLowOrCooldown && !priorityReturn) return false;

    if (currentLowOrCooldown && !currentIsAgy && chainContainsAntigravity(chain)) {
      ev = await deps.quotaReader.evaluateProjectRole(seat.slug, seat.role, {
        includeAntigravity: true,
        commit: false,
      });
    }
    if (!ev.selected || ev.allExhausted || ev.selected.id === currentStepId) {
      if (currentLowOrCooldown) {
        log(`quota-routing: ${seat.slug}/${handoffSeat} (${opts.source}) step ${currentStepId} is ${currentSnap.status} (${currentSnap.reason ?? "low"}), no healthy fallback available`);
      }
      return false;
    }

    triggeredAgentIds.add(agentId);
    await deps.quotaReader.evaluateProjectRole(seat.slug, seat.role, {
      includeAntigravity: currentIsAgy || chainContainsAntigravity(chain),
      commit: true,
    });
    const reasonDetail = currentSnap?.reason ?? ev.selection.reason ?? currentSnap?.status ?? "threshold";
    const reply = await deps.handoff({
      slug: seat.slug,
      seat: handoffSeat,
      action: "start",
      reason: "quota-limit",
      toLane: ev.selected.lane,
      ...(ev.selected.account ? { toAccountSlot: ev.selected.account } : {}),
      ...(seat.role === "lead" ? { quietPoint: true } : {}),
    });
    if (!reply.ok) {
      triggeredAgentIds.delete(agentId);
      log(`quota-routing: proactive handoff (${opts.source}) deferred for ${seat.slug}/${handoffSeat} (${reply.code}: ${reply.error})`);
      return false;
    }
    log(`quota-routing: proactive handoff (${opts.source}) triggered for ${seat.slug}/${handoffSeat} (${reasonDetail}) → ${ev.selected.lane}${ev.selected.account ? ` [${ev.selected.account}]` : ""}`);
    return true;
  };

  const handleTurnAfter = async (input: QuotaTurnAfterInput): Promise<QuotaTurnAfterResult> => {
    if (input.outcome.kind === "canceled") return { handled: false };
    if (triggeredAgentIds.has(input.agentId) || inFlightAgentIds.has(input.agentId)) return { handled: false };
    inFlightAgentIds.add(input.agentId);
    try {
      const initialHint = resolveSeatHint(input.agentId, input.agent);
      // Strict Off = No-Op: if we already know the project and it is Off, exit
      // BEFORE calling lookupAgent, reading quota, or writing any state.
      const isFailure = input.outcome.kind === "failed";
      const errMessage = input.outcome.error?.message ?? "";
      const errCode = input.outcome.error?.code;

      let knownConfig: ProjectQuotaFallbackConfig | undefined;
      if (initialHint.slug) {
        knownConfig = readProjectQuotaFallback(deps.stateDir, initialHint.slug);
        if (knownConfig.mode === "off") {
          const allowDispositionFallback =
            isFailure &&
            isQuotaOrRateLimitError(errMessage, errCode) &&
            projectHasDispositionOverrides(deps.stateDir, initialHint.slug);
          if (!allowDispositionFallback) return { handled: false };
        }
      }

      if (isFailure) {
        if (!isQuotaOrRateLimitError(errMessage, errCode)) return { handled: false };
        if (knownConfig && knownConfig.mode !== "off" && !knownConfig.policy.reactiveFallbackOn429) return { handled: false };
      } else {
        if (knownConfig && !knownConfig.policy.proactiveHandoff) return { handled: false };
      }

      let mergedAgent: QuotaAgentInfo = input.agent ?? {};
      const needLookup =
        deps.lookupAgent !== undefined &&
        (!initialHint.slug || !initialHint.role || (initialHint.role === "worker" && !initialHint.task) || !mergedAgent.provider || !mergedAgent.model);
      if (needLookup) {
        try {
          const fetched = await deps.lookupAgent!(input.agentId);
          mergedAgent = mergeAgentInfo(input.agent, fetched);
        } catch {
          // keep whatever event/correlation info we have
        }
      }

      const hint = resolveSeatHint(input.agentId, mergedAgent);
      if (!hint.slug || !hint.role) return { handled: false };
      const seat = buildSeatIdentity({ slug: hint.slug, role: hint.role, ...(hint.task ? { task: hint.task } : {}) }, mergedAgent);
      const handoffSeat = seatKeyOf(seat);
      if (!handoffSeat) return { handled: false };

      const config = knownConfig && initialHint.slug === seat.slug ? knownConfig : readProjectQuotaFallback(deps.stateDir, seat.slug);
      if (
        config.mode === "off" &&
        (!isFailure || seat.role !== "worker" || !seat.task || !projectHasDispositionOverrides(deps.stateDir, seat.slug))
      ) {
        return { handled: false };
      }

      if (isFailure) {
        if (config.mode !== "off" && !config.policy.reactiveFallbackOn429) return { handled: false };
        const dispState =
          seat.role === "worker" && seat.task
            ? getDispositionOverrideState(deps.stateDir, seat.slug, seat.task, mergedAgent)
            : { hasOverride: false, fallbackToWorker: true };
        if (config.mode === "off" && !dispState.hasOverride) return { handled: false };
        const chain = config.roles[seat.role].chain;
        const runtime = readQuotaRuntimeState(deps.stateDir, seat.slug);
        const currentStep = resolveSeatCurrentStep(seat, chain, runtime);
        const fallbackStepForTarget: QuotaFallbackStep | undefined =
          dispState.hasOverride && dispState.overrideLane !== undefined
            ? { id: "disposition", lane: dispState.overrideLane }
            : currentStep;
        const target = extractProviderAndModel(seat, fallbackStepForTarget);
        if (target.provider) {
          const bucket = isAntigravityLaneProvider(target.provider) ? inferAntigravityBucketKey(target.model) : "all";
          const cooldownKey = cooldownKeyForProvider(target.provider, target.accountSlot, bucket);
          recordQuotaCooldown(deps.stateDir, seat.slug, cooldownKey, {
            reason: errMessage || errCode || "rate limited",
          });
          log(`quota-routing: recorded cooldown ${cooldownKey} for ${seat.slug}/${handoffSeat} (${errCode ?? "quota-error"}: ${errMessage.slice(0, 140)})`);
        } else {
          log(`quota-routing: ${seat.slug}/${handoffSeat} hit quota error but provider could not be resolved for cooldown (${errCode ?? "quota-error"})`);
        }

        if (dispState.hasOverride && !dispState.fallbackToWorker) {
          log(`quota-routing: ${seat.slug}/${handoffSeat} hit rate limit; strict disposition isolation enabled (not falling back to worker)`);
          return { handled: false };
        }

        if (dispState.hasOverride && dispState.fallbackToWorker) {
          const loaded = loadLanes(deps.stateDir, seat.slug);
          let nextLane: string | undefined;
          let nextAccount: string | undefined;
          if (config.mode !== "off" && chain.length > 0) {
            const ev = await deps.quotaReader.evaluateProjectRole(seat.slug, seat.role, {
              includeAntigravity: chainContainsAntigravity(chain),
              commit: true,
            });
            if (ev.selected && !ev.allExhausted) {
              nextLane = ev.selected.lane;
              nextAccount = ev.selected.account;
            }
          }
          if (!nextLane && loaded.ok) {
            nextLane = loaded.lanes.worker;
          }
          if (!nextLane) {
            log(`quota-routing: ${seat.slug}/${handoffSeat} hit rate limit; no healthy fallback worker lane available`);
            return { handled: false };
          }
          const parsedNext = parseLane(nextLane);
          const curProviderModel = target.provider && target.model ? `${target.provider}/${target.model}`.toLowerCase() : target.provider.toLowerCase();
          const nextProviderModel = parsedNext ? `${parsedNext.provider}/${parsedNext.model}`.toLowerCase() : nextLane.toLowerCase();
          if (curProviderModel !== "" && curProviderModel === nextProviderModel && (target.accountSlot ?? "").toLowerCase() === (nextAccount ?? "").toLowerCase()) {
            log(`quota-routing: ${seat.slug}/${handoffSeat} rate limit resolved to same target (${nextLane}); skipping handoff`);
            return { handled: false };
          }
          triggeredAgentIds.add(input.agentId);
          const reply = await deps.handoff({
            slug: seat.slug,
            seat: handoffSeat,
            action: "replaceNow",
            reason: "quota-limit",
            toLane: nextLane,
            ...(nextAccount ? { toAccountSlot: nextAccount } : {}),
          });
          if (!reply.ok) {
            triggeredAgentIds.delete(input.agentId);
            log(`quota-routing: reactive disposition fallback refused for ${seat.slug}/${handoffSeat} (${reply.code}: ${reply.error})`);
            return { handled: false };
          }
          log(`quota-routing: reactive disposition fallback triggered for ${seat.slug}/${handoffSeat} → ${nextLane}${nextAccount ? ` [${nextAccount}]` : ""}`);
          return { handled: true, role: seat.role };
        }

        if (chain.length < 2) return { handled: false };
        const ev = await deps.quotaReader.evaluateProjectRole(seat.slug, seat.role, {
          includeAntigravity: chainContainsAntigravity(chain),
          commit: true,
        });
        if (!ev.selected || ev.allExhausted) {
          log(`quota-routing: ${seat.slug}/${handoffSeat} hit rate limit; all fallback steps exhausted`);
          return { handled: false };
        }
        const parsedNext = parseLane(ev.selected.lane);
        const curProviderModel = target.provider && target.model ? `${target.provider}/${target.model}`.toLowerCase() : target.provider.toLowerCase();
        const nextProviderModel = parsedNext ? `${parsedNext.provider}/${parsedNext.model}`.toLowerCase() : ev.selected.lane.toLowerCase();
        const sameTarget =
          (currentStep !== undefined && ev.selected.id === currentStep.id) ||
          (curProviderModel !== "" &&
            curProviderModel === nextProviderModel &&
            (target.accountSlot ?? "").toLowerCase() === (ev.selected.account ?? "").toLowerCase());
        if (sameTarget) {
          log(`quota-routing: ${seat.slug}/${handoffSeat} rate limit resolved to same target (${ev.selected.id}); skipping handoff`);
          return { handled: false };
        }

        triggeredAgentIds.add(input.agentId);
        const reply = await deps.handoff({
          slug: seat.slug,
          seat: handoffSeat,
          action: "replaceNow",
          reason: "quota-limit",
          toLane: ev.selected.lane,
          ...(ev.selected.account ? { toAccountSlot: ev.selected.account } : {}),
        });
        if (!reply.ok) {
          triggeredAgentIds.delete(input.agentId);
          log(`quota-routing: reactive handoff refused for ${seat.slug}/${handoffSeat} (${reply.code}: ${reply.error})`);
          return { handled: false };
        }
        log(`quota-routing: reactive handoff triggered for ${seat.slug}/${handoffSeat} → ${ev.selected.lane}${ev.selected.account ? ` [${ev.selected.account}]` : ""}`);
        return { handled: true, role: seat.role };
      }

      // Proactive threshold check after a completed turn.
      await maybeProactiveHandoff(input.agentId, seat, handoffSeat, config, {
        allowPriorityReturn: true,
        source: "turn-after",
        agentInfo: mergedAgent,
      });
      return { handled: false };
    } catch (error) {
      log(`quota-routing: turn-after check failed — ${String(error)}`);
      return { handled: false };
    } finally {
      inFlightAgentIds.delete(input.agentId);
    }
  };

  const sweepProactive = async (): Promise<void> => {
    if (sweepInFlight) return;
    if (!deps.listProjectSlugs || !deps.listLiveAgents) return;

    const enabledConfigs = new Map<string, ProjectQuotaFallbackConfig>();
    for (const slug of deps.listProjectSlugs()) {
      const config = readProjectQuotaFallback(deps.stateDir, slug);
      if (config.mode === "off" || !config.policy.proactiveHandoff) continue;
      const hasFallbackChain =
        config.roles.worker.chain.length >= 2 ||
        config.roles.lead.chain.length >= 2 ||
        config.roles.supervisor.chain.length >= 2;
      if (hasFallbackChain) {
        enabledConfigs.set(slug, config);
      }
    }
    // Strict Off = No-Op: zero listLiveAgents or quota fetches when no project enables proactive handoff.
    if (enabledConfigs.size === 0) return;

    sweepInFlight = true;
    try {
      const live = await deps.listLiveAgents();
      for (const agent of live) {
        if (agent.status === "error") continue;
        if (triggeredAgentIds.has(agent.id) || inFlightAgentIds.has(agent.id)) continue;
        const hint = resolveSeatHint(agent.id, agent);
        if (!hint.slug || !hint.role) continue;
        const config = enabledConfigs.get(hint.slug);
        if (!config) continue;
        if (config.roles[hint.role].chain.length < 2) continue;

        const seat = buildSeatIdentity(
          { slug: hint.slug, role: hint.role, ...(hint.task ? { task: hint.task } : {}) },
          agent,
        );
        const handoffSeat = seatKeyOf(seat);
        if (!handoffSeat) continue;

        inFlightAgentIds.add(agent.id);
        try {
          // Never interrupt a healthy #2 mid-turn just because #1 recovered.
          await maybeProactiveHandoff(agent.id, seat, handoffSeat, config, {
            allowPriorityReturn: false,
            source: "sweep",
            agentInfo: agent,
          });
        } catch (error) {
          log(`quota-routing: proactive sweep check failed for ${seat.slug}/${handoffSeat} — ${String(error)}`);
        } finally {
          inFlightAgentIds.delete(agent.id);
        }
      }
    } catch (error) {
      log(`quota-routing: proactive sweep deferred — ${String(error)}`);
    } finally {
      sweepInFlight = false;
    }
  };

  return {
    handleTurnAfter,
    sweepProactive,
    willHandleReactiveFailure,
    clearAgent(agentId: string) {
      triggeredAgentIds.delete(agentId);
    },
  };
}
