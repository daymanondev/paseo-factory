/**
 * Turn-after Quota Fallback trigger for SLP seats (`worker`, `lead`, `supervisor`).
 *
 * - Reactive (`outcome.kind === "failed"` + rate-limit/quota error): records a
 *   cooldown for the seat's provider/account/bucket and, when another healthy
 *   step exists in the role's chain, triggers a `replaceNow` handoff with
 *   `reason: "quota-limit"` (bypassing extraction because the exhausted account
 *   cannot run a summary turn).
 * - Proactive (`outcome.kind === "completed"`): checks cached quota (lazy
 *   refresh when stale); if the seat's current step dropped below its threshold
 *   and another eligible step exists, triggers a normal extraction handoff with
 *   `reason: "quota-limit"` (using `quietPoint: true` for Lead).
 */
import { CorrelationRegistry } from "./core/correlations.ts";
import { parseLane } from "./core/lanes.ts";
import {
  cooldownKeyForProvider,
  inferAntigravityBucketKey,
  isAntigravityLaneProvider,
  isQuotaOrRateLimitError,
  readProjectQuotaFallback,
  readQuotaRuntimeState,
  recordQuotaCooldown,
} from "./core/quota-routing.ts";
import type { QuotaFallbackRole } from "./core/quota-routing.ts";
import type { HandoffReply, HandoffRequest } from "../shared/handoff.ts";
import type { QuotaReader } from "./quota-reader.ts";

export interface QuotaTurnAfterInput {
  agentId: string;
  outcome: {
    kind: "completed" | "failed" | "canceled";
    error?: { message?: string; code?: string };
  };
}

export interface QuotaSeatIdentity {
  slug: string;
  role: QuotaFallbackRole;
  task?: string;
  provider?: string;
  accountSlot?: string | null;
}

export function createQuotaTurnMonitor(deps: {
  stateDir: string;
  quotaReader: QuotaReader;
  handoff: (input: HandoffRequest) => Promise<HandoffReply>;
  lookupAgent?: (agentId: string) => Promise<{
    provider?: string | null;
    labels?: Record<string, string>;
    metadata?: Record<string, unknown>;
  } | null>;
  onLog?: (message: string) => void;
}) {
  const triggeredAgentIds = new Set<string>();
  const inFlightAgentIds = new Set<string>();
  const log = deps.onLog ?? (() => {});

  const resolveSeat = async (agentId: string): Promise<QuotaSeatIdentity | null> => {
    const correlations = new CorrelationRegistry(deps.stateDir);
    const corr = correlations.resolve(agentId);
    let agent: { provider?: string | null; labels?: Record<string, string>; metadata?: Record<string, unknown> } | null = null;
    if (deps.lookupAgent) {
      try {
        agent = await deps.lookupAgent(agentId);
      } catch {
        agent = null;
      }
    }
    const labelSeat = agent?.labels?.seat;
    const rawRole = corr?.role ?? (labelSeat === "supervisor" || labelSeat === "lead" || labelSeat === "agent" ? labelSeat : undefined);
    const slug = corr?.projectSlug ?? agent?.labels?.project;
    if (!rawRole || !slug) return null;
    const role: QuotaFallbackRole = rawRole === "agent" ? "worker" : rawRole;
    const task = corr?.task ?? agent?.labels?.task;
    const metaSlot =
      typeof agent?.metadata?.factoryAccountSlot === "string" ? agent.metadata.factoryAccountSlot : undefined;
    const accountSlot = agent?.labels?.factoryAccountSlot ?? metaSlot ?? null;
    return {
      slug,
      role,
      ...(task ? { task } : {}),
      ...(typeof agent?.provider === "string" ? { provider: agent.provider } : {}),
      accountSlot,
    };
  };

  const seatKeyOf = (seat: QuotaSeatIdentity): string | null => {
    if (seat.role === "worker") return seat.task ? `peer:${seat.task}` : null;
    return seat.role;
  };

  const handleTurnAfter = async (input: QuotaTurnAfterInput): Promise<void> => {
    if (input.outcome.kind === "canceled") return;
    if (triggeredAgentIds.has(input.agentId) || inFlightAgentIds.has(input.agentId)) return;
    inFlightAgentIds.add(input.agentId);
    try {
      const seat = await resolveSeat(input.agentId);
      if (!seat) return;
      const handoffSeat = seatKeyOf(seat);
      if (!handoffSeat) return;

      const config = readProjectQuotaFallback(deps.stateDir, seat.slug);
      const isFailure = input.outcome.kind === "failed";
      const errMessage = input.outcome.error?.message ?? "";
      const errCode = input.outcome.error?.code;

      if (isFailure) {
        if (!isQuotaOrRateLimitError(errMessage, errCode)) return;
        const providerRaw = seat.provider?.split("/")[0] ?? "";
        const modelRaw = seat.provider?.includes("/") ? seat.provider.slice(seat.provider.indexOf("/") + 1) : "";
        const bucket = isAntigravityLaneProvider(providerRaw) ? inferAntigravityBucketKey(modelRaw) : "all";
        if (providerRaw) {
          recordQuotaCooldown(deps.stateDir, seat.slug, cooldownKeyForProvider(providerRaw, seat.accountSlot, bucket), {
            reason: errMessage || errCode || "rate limited",
          });
        }
        if (config.mode === "off" || !config.policy.reactiveFallbackOn429) return;
        const ev = await deps.quotaReader.evaluateProjectRole(seat.slug, seat.role, {
          includeAntigravity: false,
          commit: true,
        });
        if (!ev.selected || ev.allExhausted) {
          log(`quota-routing: ${seat.slug}/${handoffSeat} hit rate limit; all fallback steps exhausted`);
          return;
        }
        const parsedNext = parseLane(ev.selected.lane);
        const curProvider = seat.provider?.toLowerCase() ?? "";
        const nextProvider = parsedNext ? `${parsedNext.provider}/${parsedNext.model}`.toLowerCase() : ev.selected.lane.toLowerCase();
        const sameTarget = curProvider === nextProvider && (seat.accountSlot ?? "") === (ev.selected.account ?? "");
        if (sameTarget) return;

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
        } else {
          log(`quota-routing: reactive handoff triggered for ${seat.slug}/${handoffSeat} → ${ev.selected.lane}${ev.selected.account ? ` [${ev.selected.account}]` : ""}`);
        }
        return;
      }

      // Proactive threshold check after a completed turn.
      if (config.mode === "off" || !config.policy.proactiveHandoff) return;
      const chain = config.roles[seat.role].chain;
      if (chain.length < 2) return;
      const runtime = readQuotaRuntimeState(deps.stateDir, seat.slug);
      const currentStepId = runtime.activeStepByRole[seat.role] ?? chain[0]!.id;
      const ev = await deps.quotaReader.evaluateProjectRole(seat.slug, seat.role, {
        includeAntigravity: false,
        commit: false,
      });
      const currentSnap = ev.stepStatuses.find((s) => s.stepId === currentStepId);
      if (!currentSnap || (currentSnap.status !== "low" && currentSnap.status !== "cooldown")) return;
      if (!ev.selected || ev.allExhausted || ev.selected.id === currentStepId) return;

      triggeredAgentIds.add(input.agentId);
      await deps.quotaReader.evaluateProjectRole(seat.slug, seat.role, {
        includeAntigravity: false,
        commit: true,
      });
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
        triggeredAgentIds.delete(input.agentId);
        log(`quota-routing: proactive handoff deferred for ${seat.slug}/${handoffSeat} (${reply.code}: ${reply.error})`);
      } else {
        log(`quota-routing: proactive handoff triggered for ${seat.slug}/${handoffSeat} → ${ev.selected.lane}${ev.selected.account ? ` [${ev.selected.account}]` : ""}`);
      }
    } catch (error) {
      log(`quota-routing: turn-after check failed — ${String(error)}`);
    } finally {
      inFlightAgentIds.delete(input.agentId);
    }
  };

  return {
    handleTurnAfter,
    clearAgent(agentId: string) {
      triggeredAgentIds.delete(agentId);
    },
  };
}
