import { resolveRoleLane, laneProviderConfig, findCatalogModelMeta } from "./provider-lanes.ts";
import type { ProviderCatalogEntry } from "./provider-lanes.ts";
/**
 * The choke (v0.0.4) — factory-side policy over every permit ask from a
 * contracted agent, plus the git shim's ledger ingestion.
 *
 * Mediation is listen + respond (mechanism facts, scout 2026-10-08, grade A):
 * there is no synchronous permission before-hook, so the plugin subscribes to
 * `agent.permission_requested` — which carries the FULL request including
 * `detail.command`, the exact shell line, which `permit ls --json` strips —
 * and answers through `PaseoAgentHandle.respondToPermission()`. A pending ask
 * parks the agent, so async answering is sound.
 *
 * "Contracted" is mechanical (map decision 5): the asking agent's cwd sits
 * inside a live Contract's workspace. Asks from anywhere else are not the
 * factory's business and get no answer from us — the daemon's own operator
 * flow handles them. Paseo persists permission decisions nowhere, so every
 * judged ask becomes one ledger line here first, then the response — except
 * an ALLOWED seat ask (v0.0.89, ADR 0045 §3): seats are deny-only in the
 * Ledger, allowed without a line; a Peer's allowed ask records lean metadata
 * (`task`, `agent`, `name`, `kind` — no command body); every `permit_denied`
 * and `git_blocked` records in full, in the owning Project's Factory.
 *
 * The same judge serves the bypass battery through the spool's synthetic `ask`
 * request (the smoke-harness channel: the choke does not care who attempts the
 * escape) — that path answers in the spool reply instead of
 * `respondToPermission`, because there is no daemon ask to answer.
 */
import { accessSync, constants as fsConstants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PluginHookEvents, PluginHookRequests } from "@getpaseo/plugin/server";

type AgentPermissionRequest = PluginHookEvents["agent.permission.before"]["request"];
type AgentPermissionResponse = PluginHookEvents["agent.permission.after"]["resolution"];
type AgentSessionConfig = PluginHookRequests["agent.create.before"]["config"];
import type { Factory } from "./core/factory.ts";
import type { ContractSet, PendingEvent } from "./core/events.ts";
import { FactoryError } from "./core/errors.ts";
import { DOCS_ALIGNMENT_ALLOWED_RELATIVE_FILES, docsAlignmentWorktreeDir } from "./core/docs-alignment.ts";
import { readProjectRegistration } from "./core/project.ts";
import {
  inspectShellHeredocs,
  quoteAwareWords,
  rawShellSegments,
  stripNonInterpreterHeredocs,
} from "./core/shell-heredoc-policy.ts";
import {
  SEAT_MEMORY_WHITELIST,
  SEAT_WRITE_FENCE_MESSAGE,
  expandStateDirEnv,
  extractWriteTargets,
  isForbiddenPaseoToolName,
  isDesktopControlTool,
  STORE_UI_DENIAL,
  isPaseoFactoryToolName,
  isProcessKillAgainstFactory,
  isProtectedFactoryStatePath,
  isStrictlyLayer3ShimmedCommand,
  isSeatMemoryPathAllowed,
  isSeatMemoryRelativePathAllowed,
  judgeFilePath,
  judgeSeatFilePath,
  judgeSeatShellCommand,
  judgeShellCommand,
  refuseGitArgv,
  refuseReleaseGhArgv,
  refuseReleaseGitArgv,
  shellTokens,
  writableRootsFor,
} from "./core/choke.ts";
import type { ChokeDecision, MemoryFence } from "./core/choke.ts";
import { factoryRegistryFor, listProjectRegistrations, resolveTargetProject } from "./projects.ts";
import type { FactoryRegistry, TargetProjectContext } from "./projects.ts";
import { readCorrelations } from "./correlations.ts";
import { loadLanes, normalizeLaneWithProviders, parseLane } from "./core/lanes.ts";
import { resolveOrBootstrapProject } from "./core/project.ts";
import { resolveEffectiveSupervisorStoreReleaseCapability, SEAT_TITLES, inferRoleFromProviderId, resolveEffectiveProviderFamily } from "./roles.ts";
import type { SeatName } from "./roles.ts";
import { parseTaskWorktreePath } from "../shared/worktree-shape.mjs";
import type { AskRequest, SpoolReply } from "./spool.ts";

export {
  SEAT_MEMORY_WHITELIST,
  SEAT_WRITE_FENCE_MESSAGE,
  extractWriteTargets,
  isForbiddenPaseoToolName,
  isPaseoFactoryToolName,
  isProcessKillAgainstFactory,
  isProtectedFactoryStatePath,
  isSeatMemoryPathAllowed,
  isSeatMemoryRelativePathAllowed,
  judgeSeatFilePath,
  judgeSeatShellCommand,
};

/**
 * The choke-side name for the deterministic seat recognition (v0.0.27, ADR
 * 0017 §2) — a thin re-export of `roles.ts`'s `inferRoleFromProviderId`, the
 * single plugin-side mapping (`factory-supervisor` → `supervisor`,
 * `factory-lead` → `lead`, `factory-peer` / `factory-agent` → `agent`).
 */
export { inferRoleFromProviderId as inferSeatFromProviderId } from "./roles.ts";

/**
 * The structural slice of PaseoApi the choke needs — tests pass a fake shaped
 * exactly like the real call path (`agents.ref(id).respondToPermission`).
 */
export interface PaseoResponderApi {
  agents: {
    ref(id: string): {
      respondToPermission(options: { requestId: string; response: AgentPermissionResponse }): Promise<void>;
    };
  };
}

/** The lifecycle event payload, structural so hermetic tests can build one. */
export interface PermissionAskedEvent {
  agent: {
    id: string;
    cwd: string;
    /** The session's provider id — `factory-supervisor` / `factory-lead` name a seat outright (v0.0.27, ADR 0017 §2). */
    provider?: string | null;
    title?: string | null;
    labels?: Record<string, string>;
  };
  request: AgentPermissionRequest;
}

/** The claude catalog's "default" mode, labeled "Always Ask" (scout §2, grade A). */
export const PINNED_MODE_ID = "default";

const WORKTREE_PATH_PATTERN = /\/projects\/[^/]+\/worktrees\/[^/]+(?:\/|$)/;

/**
 * Whether `cwd` belongs to a contracted task Agent (as opposed to `<project-root>`
 * when a task executes inside a managed Task worktree or when a Seat is seated there).
 */
export function isContractedAgentCwd(factory: Factory, cwd: string | undefined): boolean {
  if (typeof cwd !== "string" || cwd === "") return false;
  let contract: ContractSet | undefined;
  try {
    contract = factory.liveContractFor(cwd);
  } catch {
    return false;
  }
  if (contract === undefined) return false;
  const worktree = factory.worktreeFor(contract.task);
  if (worktree !== undefined && (cwd === worktree || cwd.startsWith(`${worktree}/`))) {
    return true;
  }
  if (parseTaskWorktreePath(factory.stateDir, cwd) !== null || WORKTREE_PATH_PATTERN.test(cwd)) {
    return true;
  }
  if (worktree !== undefined) {
    // The contract executes inside its Task worktree, not at <project-root>.
    return false;
  }
  for (const reg of listProjectRegistrations(factory.stateDir)) {
    if ((reg.supervisor !== undefined || reg.lead !== undefined || (reg.dispatchers?.length ?? 0) > 0) && cwd === reg.root) {
      return false;
    }
  }
  return true;
}

export const isContractedWorkerCwd = isContractedAgentCwd;

const KNOWN_PROVIDER_IDS = new Set([
  "claude",
  "claude-code",
  "codex",
  "copilot",
  "opencode",
  "pi",
  "omp",
  "mock",
  "mock-slow",
  "gemini",
  "cursor",
  "acp",
]);

export type { ProviderCatalogEntry, ProviderCatalogModel } from "./provider-lanes.ts";
export interface NormalizeCreateOptions {
  stateDir?: string;
  providers?: readonly ProviderCatalogEntry[];
}

function inferReservedSeatFromTitle(title: string | null | undefined): SeatName | undefined {
  if (typeof title !== "string") return undefined;
  const trimmed = title.trim();
  if (
    trimmed === "Supervisor" ||
    trimmed === SEAT_TITLES.supervisor ||
    trimmed.startsWith("Supervisor — ") ||
    trimmed.startsWith("Supervisor - ") ||
    trimmed.startsWith("Supervisor (")
  ) {
    return "supervisor";
  }
  if (
    trimmed === "Lead" ||
    trimmed === "Scrum Lead" ||
    trimmed === SEAT_TITLES.lead ||
    trimmed.startsWith("Lead — ") ||
    trimmed.startsWith("Lead - ") ||
    trimmed.startsWith("Lead (")
  ) {
    return "lead";
  }
  return undefined;
}

/**
 * Resolves the Project a factory seat provider create stands in (v0.0.38,
 * ADR 0026 §1): the registered root binding first (a registered Project may
 * not be a Git checkout yet), then `resolveOrBootstrapProject` — a Git
 * repository resolves as-is; a greenfield folder bootstraps exactly the way
 * `injectRoleOnCreate`'s own seat path would a moment later. `undefined`
 * means the cwd names no Project — never a guess.
 */
function resolveFactorySeatProject(
  stateDir: string,
  cwd: string,
): { slug: string; root: string } | undefined {
  const registered = listProjectRegistrations(stateDir).find((reg) => reg.root === cwd);
  if (registered !== undefined) return { slug: registered.slug, root: registered.root };
  const resolved = resolveOrBootstrapProject(cwd, { stateDir });
  return resolved.ok ? { slug: resolved.slug, root: resolved.root } : undefined;
}

function normalizeBareProviderModel(rawProvider: string, providers?: readonly ProviderCatalogEntry[]): string {
  const trimmed = rawProvider.trim();
  if (trimmed === "" || trimmed.includes("/")) return rawProvider;
  const colon = trimmed.lastIndexOf(":");
  const baseModel = colon > 0 ? trimmed.slice(0, colon) : trimmed;
  const suffix = colon > 0 ? trimmed.slice(colon) : "";
  const lower = baseModel.toLowerCase();
  if (KNOWN_PROVIDER_IDS.has(lower)) return rawProvider;

  if (providers !== undefined && providers.length > 0) {
    const matches: { providerId: string; modelId: string }[] = [];
    for (const entry of providers) {
      const providerId = entry.provider ?? entry.id ?? "";
      if (providerId === "") continue;
      for (const m of entry.models ?? []) {
        if (m.id === baseModel || m.id.endsWith(`/${baseModel}`)) {
          matches.push({ providerId, modelId: m.id });
          break;
        }
      }
    }
    if (matches.length === 1) {
      const { providerId, modelId } = matches[0]!;
      if (providerId === "opencode" && !modelId.includes("/")) {
        return `opencode/opencode/${modelId}${suffix}`;
      }
      return `${providerId}/${modelId}${suffix}`;
    }
    if (matches.length > 1) {
      return rawProvider;
    }
  }

  if (lower.startsWith("claude-") || lower === "sonnet" || lower === "opus" || lower === "haiku") {
    return `claude-code/${baseModel}${suffix}`;
  }
  if (lower.startsWith("gpt-") || lower.startsWith("o1") || lower.startsWith("o3") || lower.startsWith("o4")) {
    return `codex/${baseModel}${suffix}`;
  }
  if (
    lower.startsWith("nemotron-") ||
    lower.startsWith("qwen") ||
    lower.startsWith("deepseek") ||
    lower.startsWith("glm") ||
    lower.startsWith("minimax") ||
    lower.startsWith("kimi") ||
    lower.startsWith("llama")
  ) {
    return `opencode/opencode/${baseModel}${suffix}`;
  }
  return rawProvider;
}

function normalizeCreateModelAndThinking(
  config: { provider?: string; model?: string; thinkingOptionId?: string },
  isRoleProvider: boolean,
  providers?: readonly ProviderCatalogEntry[],
): {
  provider: string;
  model: string | undefined;
  thinkingOptionId: string | undefined;
  stripThinkingOptionId: boolean;
} {
  const rawProvider = typeof config.provider === "string" ? config.provider : "";
  let provider = isRoleProvider ? rawProvider : normalizeBareProviderModel(rawProvider, providers);
  let model = typeof config.model === "string" ? config.model : undefined;
  let candidateThinking: string | undefined;

  if (!isRoleProvider) {
    const splitInput = !provider.includes("/") && provider !== "" && model !== undefined && model !== "";
    const candidate = provider.includes("/") ? provider : splitInput ? `${provider}/${model}` : undefined;
    if (candidate !== undefined) {
      const catalogNormalized = normalizeLaneWithProviders(candidate, providers);
      const parsedCatalog = catalogNormalized !== candidate ? parseLane(catalogNormalized) : undefined;
      if (parsedCatalog !== undefined) {
        if (!splitInput) provider = `${parsedCatalog.provider}/${parsedCatalog.model}`;
        if (splitInput || (model !== undefined && model !== "")) model = parsedCatalog.model;
        candidateThinking = parsedCatalog.thinking;
      }
    }
  }

  let stripThinkingOptionId = false;
  const parsedLane = parseLane(provider);
  const rawThinkingOptionId =
    typeof config.thinkingOptionId === "string" && config.thinkingOptionId !== "" ? config.thinkingOptionId : undefined;
  const meta =
    parsedLane !== undefined
      ? findCatalogModelMeta(parsedLane.provider, parsedLane.model, providers)
      : provider !== "" && model !== undefined && model !== ""
        ? findCatalogModelMeta(provider, model, providers)
        : undefined;
  const thinkingOptions = meta?.thinkingOptions;
  if (thinkingOptions !== undefined && thinkingOptions !== null) {
    const unsupported = (id: string): boolean => thinkingOptions.length === 0 || !thinkingOptions.some((o) => o.id === id);
    if (parsedLane?.thinking !== undefined && unsupported(parsedLane.thinking)) {
      provider = `${parsedLane.provider}/${parsedLane.model}`;
    }
    if (rawThinkingOptionId !== undefined && unsupported(rawThinkingOptionId)) {
      stripThinkingOptionId = true;
    }
  }

  const thinkingOptionId =
    candidateThinking !== undefined && (rawThinkingOptionId === undefined || stripThinkingOptionId)
      ? candidateThinking
      : undefined;
  return { provider, model, thinkingOptionId, stripThinkingOptionId };
}

/**
 * Normalizes `agent.create` requests before the daemon sees them (v0.0.24, ADR 0015 §4/§5):
 * 1. If `config.provider` is a bare model ID with no `"/"` (e.g. `"nemotron-3.5-super-vl-free"`),
 *    prefixes the canonical `<provider>/` so MCP `create_agent` calls do not crash.
 * 2. Strips unsupported `:thinking` suffixes and `thinkingOptionId` when `providers`
 *    advertises `thinkingOptions: []` or options excluding the requested variant.
 * 3. If `labels.seat` is absent and `config.provider` is a factory role
 *    provider (`factory-supervisor` / `factory-lead`, v0.0.27 ADR 0017 §2) or
 *    `config.title` uses a reserved seat title (`"Supervisor — ..."`,
 *    `"Lead — ..."`, `"Supervisor"`, `"Lead"`) at a registered
 *    `<project-root>`, attaches `{ seat: "supervisor" | "lead", project: reg.slug }`.
 *    Factory role provider ids are canonical — never prefixed as bare models.
 * 4. The per-Project seat provider rewrite (v0.0.38, ADR 0026 §1): when
 *    `config.provider` is `factory-supervisor` / `factory-lead` and
 *    `config.cwd` resolves to a Project (registered or bootstrappable), the
 *    request is rewritten onto THAT Project's lane — `config.provider`
 *    becomes the Project's `<provider>/<model>`, `thinkingOptionId` is set
 *    from the lane's thinking level when the advertised catalog supports it
 *    (stripped otherwise), and `{ seat, project: slug }` labels attach — so
 *    the daemon-global role providers never steer another Project's seat.
 */
export function normalizeAgentCreateRequest<
  T extends {
    config: { provider?: string; model?: string; thinkingOptionId?: string; cwd?: string; title?: string | null; labels?: Record<string, string> };
    labels?: Record<string, string>;
  },
>(
  request: T,
  stateDirOrOptions?: string | NormalizeCreateOptions,
  providers?: readonly ProviderCatalogEntry[],
): T & { labels?: Record<string, string>; config: T["config"] & { labels?: Record<string, string>; thinkingOptionId?: string } };
export function normalizeAgentCreateRequest<
  T extends { provider?: string; model?: string; thinkingOptionId?: string; cwd?: string; title?: string | null; labels?: Record<string, string> },
>(
  config: T,
  stateDirOrOptions?: string | NormalizeCreateOptions,
  providers?: readonly ProviderCatalogEntry[],
): T & { labels?: Record<string, string> };
export function normalizeAgentCreateRequest(
  requestOrConfig: Record<string, unknown>,
  stateDirOrOptions?: string | NormalizeCreateOptions,
  providersArg?: readonly ProviderCatalogEntry[],
): Record<string, unknown> {
  const stateDir = typeof stateDirOrOptions === "string" ? stateDirOrOptions : stateDirOrOptions?.stateDir;
  const providers =
    providersArg ?? (typeof stateDirOrOptions === "object" && stateDirOrOptions !== null ? stateDirOrOptions.providers : undefined);

  const hasNestedConfig =
    "config" in requestOrConfig && typeof requestOrConfig.config === "object" && requestOrConfig.config !== null;
  const config = (hasNestedConfig ? requestOrConfig.config : requestOrConfig) as {
    provider?: string;
    model?: string;
    thinkingOptionId?: string;
    cwd?: string;
    title?: string | null;
    labels?: Record<string, string>;
  };
  const topLabels = hasNestedConfig
    ? (requestOrConfig.labels as Record<string, string> | undefined)
    : undefined;

  const rawProvider = typeof config.provider === "string" ? config.provider : "";
  // A native factory role provider id (v0.0.27, ADR 0017 §2) is canonical —
  // never a bare model to prefix — and is itself deterministic seat identity.
  const factoryProviderSeat = inferRoleFromProviderId(rawProvider);
  const {
    provider: normalizedProvider,
    model: normalizedModel,
    thinkingOptionId: normalizedThinkingOptionId,
    stripThinkingOptionId,
  } = normalizeCreateModelAndThinking(config, factoryProviderSeat !== undefined, providers);
  const providerChanged = normalizedProvider !== rawProvider;
  const modelChanged = normalizedModel !== config.model;
  const setThinkingOptionId = normalizedThinkingOptionId !== undefined;

  const existingSeat = config.labels?.seat ?? topLabels?.seat;
  // The provider id outranks the title guess (ADR 0017 §2): a
  // `factory-supervisor` / `factory-lead` create is a seat no matter what the
  // chat title says; `factory-peer` keeps the worker labels law untouched.
  const providerInferredSeat =
    factoryProviderSeat === "supervisor" || factoryProviderSeat === "lead" ? factoryProviderSeat : undefined;
  const inferredSeat = providerInferredSeat ?? inferReservedSeatFromTitle(config.title);
  let nextLabels: Record<string, string> | undefined;
  if (
    existingSeat === undefined &&
    inferredSeat !== undefined &&
    typeof config.cwd === "string" &&
    config.cwd !== "" &&
    typeof stateDir === "string" &&
    stateDir !== ""
  ) {
    const matchedReg = listProjectRegistrations(stateDir).find((reg) => reg.root === config.cwd);
    if (matchedReg !== undefined) {
      nextLabels = {
        ...(topLabels ?? {}),
        ...(config.labels ?? {}),
        seat: inferredSeat,
        project: matchedReg.slug,
      };
    }
  }

  // The per-Project provider + model rewrite (v0.0.38, ADR 0026 §1): a
  // `factory-supervisor` / `factory-lead` create inside a Project resolves
  // THAT Project's Lane config and rewrites the session onto the Project's
  // own runtime `provider` ID and `model` — so starting `Supervisor (Factory)`
  // in Project B always runs Project B's supervisor lane, never whatever
  // Project A last saved into the daemon-global role providers. Because
  // `@getpaseo/server`'s `AgentManager.createAgentInternal` passes `{ provider,
  // model }` already split into `before("agent.create")` and immediately calls
  // `this.requireEnabledProvider(storedConfig.provider)`, `provider` must be
  // the runtime Paseo provider ID alone (`claude-code` → `claude`, `agy` →
  // `antigravity` unless a custom `agy` provider is advertised) and `model`
  // must be `parsed.model`. The thinking level is set from the lane when the
  // advertised catalog supports it (or no catalog answered — the daemon
  // validates) and stripped otherwise; a stale `thinkingOptionId` that named
  // the role provider's model never survives the rewrite. An unresolvable cwd,
  // an unreadable Lane config, or an unparseable lane keeps the canonical role
  // provider id — never a guess.
  let seatRewrite:
    | { provider: string; model?: string; thinkingOptionId?: string; labels: Record<string, string>; slug: string }
    | undefined;
  const rewriteRole = providerInferredSeat;
  if (
    rewriteRole !== undefined &&
    typeof config.cwd === "string" &&
    config.cwd !== "" &&
    typeof stateDir === "string" &&
    stateDir !== ""
  ) {
    const project = resolveFactorySeatProject(stateDir, config.cwd);
    if (project !== undefined) {
      const lane = resolveRoleLane(stateDir, project.slug, rewriteRole);
      const parsed = lane !== undefined ? parseLane(lane) : undefined;
      const mergedLabels = { ...(topLabels ?? {}), ...(config.labels ?? {}), seat: rewriteRole, project: project.slug };
      if (parsed !== undefined) {
        seatRewrite = {
          ...laneProviderConfig(lane!, providers),
          labels: mergedLabels,
          slug: project.slug,
        };
      } else {
        // Recognition alone still lands: the seat + project labels ride even
        // when the lane cannot name a provider to rewrite onto.
        seatRewrite = { provider: rawProvider, labels: mergedLabels, slug: project.slug };
      }
    }
  }

  if (seatRewrite === undefined && !providerChanged && !modelChanged && !stripThinkingOptionId && !setThinkingOptionId && nextLabels === undefined) {
    return requestOrConfig;
  }

  const updatedConfig: Record<string, unknown> = {
    ...config,
    provider: seatRewrite?.provider ?? (providerChanged ? normalizedProvider : config.provider),
    ...(seatRewrite?.model !== undefined ? { model: seatRewrite.model } : modelChanged && normalizedModel !== undefined ? { model: normalizedModel } : {}),
    ...(seatRewrite?.thinkingOptionId !== undefined
      ? { thinkingOptionId: seatRewrite.thinkingOptionId }
      : setThinkingOptionId
        ? { thinkingOptionId: normalizedThinkingOptionId }
        : {}),
    ...(seatRewrite !== undefined ? { labels: seatRewrite.labels } : nextLabels !== undefined ? { labels: nextLabels } : {}),
  };
  // A seat rewrite owns the thinking field: the request's old
  // `thinkingOptionId` named the role provider's model, not the Project lane's.
  if (seatRewrite !== undefined && seatRewrite.thinkingOptionId === undefined) {
    delete updatedConfig.thinkingOptionId;
  } else if (stripThinkingOptionId && !setThinkingOptionId) {
    delete updatedConfig.thinkingOptionId;
  }

  if (!hasNestedConfig) {
    return updatedConfig;
  }

  const effectiveLabels = seatRewrite?.labels ?? nextLabels;
  return {
    ...requestOrConfig,
    config: updatedConfig,
    ...(effectiveLabels !== undefined ? { labels: effectiveLabels } : {}),
  };
}

export const normalizeCreateAgentConfig = normalizeAgentCreateRequest;

/**
 * Resolves whether `agent` is a `Supervisor`, `Lead`, or normal-chat
 * `/factory` dispatcher (`reg.dispatchers`) standing at `<project-root>` so
 * `choke.onPermissionAsked` enforces the `Seat write fence` (`seat-write-fence`).
 */
export function resolveSeatAtProjectRoot(
  stateDir: string,
  agent: PermissionAskedEvent["agent"],
): { seat: SeatName; projectRoot: string } | undefined {
  const labelSeat = agent.labels?.seat;
  if (labelSeat === "supervisor" || labelSeat === "lead") {
    return { seat: labelSeat, projectRoot: agent.cwd };
  }
  // The deterministic channel (v0.0.27, ADR 0017 §2): a `factory-supervisor` /
  // `factory-lead` session is a seat regardless of its title or labels — the
  // user's natural first message is the title on a native picker chat.
  const providerSeat = inferRoleFromProviderId(agent.provider);
  if (providerSeat === "supervisor" || providerSeat === "lead") {
    return { seat: providerSeat, projectRoot: agent.cwd };
  }
  const titleSeat = inferReservedSeatFromTitle(agent.title);
  if (titleSeat !== undefined) {
    return { seat: titleSeat, projectRoot: agent.cwd };
  }
  for (const reg of listProjectRegistrations(stateDir)) {
    if (reg.supervisor === agent.id) {
      return { seat: "supervisor", projectRoot: reg.root !== "" ? reg.root : agent.cwd };
    }
    if (reg.lead === agent.id) {
      return { seat: "lead", projectRoot: reg.root !== "" ? reg.root : agent.cwd };
    }
    if (
      Array.isArray(reg.dispatchers) &&
      reg.dispatchers.includes(agent.id) &&
      (reg.root === "" || agent.cwd === reg.root || agent.cwd.startsWith(`${reg.root}/`))
    ) {
      return { seat: "supervisor", projectRoot: reg.root !== "" ? reg.root : agent.cwd };
    }
  }
  const correlations = readCorrelations(stateDir);
  for (const rec of correlations) {
    if (rec.agentId === agent.id && (rec.role === "supervisor" || rec.role === "lead")) {
      return { seat: rec.role, projectRoot: rec.projectRoot !== "" ? rec.projectRoot : agent.cwd };
    }
  }
  return undefined;
}

// ---- the per-Project permit routing (v0.0.89, ADR 0045 §1/§3) -----------------------------------

/**
 * Resolves the OWNING Project's `Factory` for a permit event (v0.0.89, ADR
 * 0045): every `permit_denied` / `permit_allowed` / `git_blocked` append lands
 * in the owning Project's isolated `Ledger`, never silently in the shared
 * root one. Routing goes through the registry track's context-first
 * `resolveTargetProject`; when no Project can be attributed (a zero- or
 * multi-Project machine with no binding context), the choke's own single
 * `Factory` stands in — the pre-0.0.89 behavior, never a guess.
 *
 * `factoryRegistryFor` is the process-wide door every registry consumer
 * resolves: the shell's wiring (which passes the real root Factory and the
 * timeline feed) wins when it ran first, and otherwise the registry adopts
 * the choke's own Factory as its root — never a second Ledger writer over the
 * root ledger.
 */
function permitRegistryFor(fallback: Factory): FactoryRegistry {
  return factoryRegistryFor(fallback.stateDir, { root: fallback });
}

function resolvePermitTargetFactory(
  fallback: Factory,
  context: TargetProjectContext,
  log: (message: string) => void,
): Factory {
  const registry = permitRegistryFor(fallback);
  const resolution = resolveTargetProject(registry, context);
  if (!resolution.ok) return fallback;
  try {
    return registry.factoryForProject(resolution.slug);
  } catch (err) {
    log(`choke: permit routing fell back to the root factory (${err instanceof Error ? err.message : String(err)})`);
    return fallback;
  }
}

/**
 * The Factory that JUDGES a cwd's ask (v0.0.89, ADR 0045 §1.2): the owning
 * Project's Factory when the context-first resolution binds one and that
 * Factory actually carries the live Contract covering the cwd — otherwise the
 * choke's own `Factory` stands in. After the split the root Ledger holds no
 * Contracts, so judging against it alone would silently ignore every
 * contracted Peer's ask; this is `resolvePermitTargetFactory`'s judging twin
 * (the append side routes through the same registry).
 */
function resolveJudgingFactory(
  fallback: Factory,
  context: TargetProjectContext,
  log: (message: string) => void,
): Factory {
  const routed = resolvePermitTargetFactory(fallback, context, log);
  if (routed === fallback) return fallback;
  const cwd = context.cwd ?? context.workspace;
  return cwd !== undefined && cwd !== "" && isContractedAgentCwd(routed, cwd) ? routed : fallback;
}

/**
 * A routed target is only trustworthy for a task-bound permit event when it
 * knows the very Contract the ask was judged under — otherwise the line would
 * strand from its Contract epoch (`invalid-event-epoch` at best, a split
 * audit trail at worst), so the choke's own `Factory` stands in.
 */
function targetKnowsContract(target: Factory, judged: Factory, contract: ContractSet): boolean {
  if (target === judged) return true;
  const known = target.contractFor(contract.task);
  return known !== undefined && known.workspace === contract.workspace;
}

/**
 * Appends one permit event into `target`'s `Ledger` through its own
 * serialized writer lane: the choke's outer `history` wrap already covers its
 * own `Factory` (a nested `runSync` is a passthrough), and a routed
 * per-Project `Factory` gets the same single-writer guarantee.
 */
function appendPermitEvent(target: Factory, evt: PendingEvent): void {
  target.history.runSync(() => {
    target.ledger.append(evt);
  });
}

export interface ChokeOptions {
  factory: Factory;
  /** For `~` expansion inside the writable set — injected, tests never touch the real home. */
  homeDir: string;
  /** One line per judged ask / failure — the shell prefixes and prints it. */
  onLog?: (message: string) => void;
}

export interface Choke {
  /** The `agent.permission_requested` listener. Never throws. */
  onPermissionAsked(event: PermissionAskedEvent, paseo: PaseoResponderApi): Promise<void>;
  /** The spool's synthetic-ask handler — the battery's vehicle into the same judge and ledger. */
  spoolAskHandler(request: AskRequest): SpoolReply;
  /**
   * The `agent.create` before-hook body (map decision 7, provider-aware in
   * v0.0.23 ADR 0015 §4): pins `modeId: "default"` ("Always Ask") ONLY for
   * `claude` contracted task workers, never for `Supervisor`/`Lead` seats or
   * non-Claude providers (`opencode`, `codex`, `pi`).
   */
  pinCreateMode<T extends { provider: string; cwd?: string; modeId?: string; title?: string | null }>(
    config: T,
    labels?: Record<string, string>,
  ): T | undefined;
}

function extractShellCommand(request: AgentPermissionRequest): string | undefined {
  const detail = request.detail;
  if (detail !== undefined && detail.type === "shell" && typeof detail.command === "string") {
    return detail.command;
  }
  const lower = request.name.toLowerCase();
  if ((lower === "shell" || lower === "bash") && typeof request.description === "string" && request.description.trim() !== "") {
    return request.description;
  }
  return undefined;
}

const WRITE_TOOL_NAME_PLACEHOLDERS = new Set([
  "apply_patch",
  "edit",
  "write",
  "delete",
  "patch",
  "multi_edit",
  "multiedit",
  // ZCode's tool names (v0.0.94, ADR 0046 Decision 5.1 Layer 2): DeleteFile
  // and NotebookEdit fence identically to Write/Edit/MultiEdit.
  "deletefile",
  "notebookedit",
  "str_replace_editor",
  "create_file",
  "edit_file",
  "write_file",
  "replace_in_file",
  "insert_edit_into_file",
]);

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractPatchFilePaths(text: string): string[] {
  const paths: string[] = [];
  const normalizeDiffPath = (raw: string | undefined): string | undefined => {
    const trimmed = raw?.trim();
    if (!trimmed || trimmed === "/dev/null") return undefined;
    if (/^(?:Users|home|private|var|tmp|opt|Volumes)\//.test(trimmed)) {
      return `/${trimmed}`;
    }
    return trimmed;
  };
  const pushUnique = (raw: string | undefined): void => {
    const trimmed = raw?.trim();
    if (!trimmed || trimmed === "/dev/null") return;
    if (!paths.includes(trimmed)) paths.push(trimmed);
  };
  for (const line of text.split(/\r?\n/)) {
    const patchMatch = line.match(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/);
    if (patchMatch?.[1]) {
      pushUnique(patchMatch[1]);
      continue;
    }
    const moveMatch = line.match(/^\*\*\* Move to:\s*(.+?)\s*$/);
    if (moveMatch?.[1]) {
      pushUnique(moveMatch[1]);
      continue;
    }
    const gitDiffMatch = line.match(/^diff --git a\/(.+?) b\/(.+?)\s*$/);
    if (gitDiffMatch) {
      pushUnique(normalizeDiffPath(gitDiffMatch[2]));
      continue;
    }
    const plusMatch = line.match(/^\+\+\+ b\/(.+?)\s*$/);
    if (plusMatch?.[1]) {
      pushUnique(normalizeDiffPath(plusMatch[1]));
    }
  }
  return paths;
}

function collectWritePathsFromRecord(record: Record<string, unknown>, pushPath: (candidate: string) => void): void {
  for (const key of ["path", "filePath", "file", "fileName", "target_file", "targetFile"]) {
    const val = record[key];
    if (typeof val === "string" && val.trim() !== "") {
      pushPath(val.trim());
    }
  }
  for (const key of ["patch", "input", "diff", "arguments", "content"]) {
    const val = record[key];
    if (typeof val === "string" && val.trim() !== "") {
      for (const p of extractPatchFilePaths(val)) pushPath(p);
    }
  }
  if (Array.isArray(record.fileEdits)) {
    for (const edit of record.fileEdits) {
      if (!isRecordValue(edit)) continue;
      if (isRecordValue(edit.after) && typeof edit.after.path === "string") pushPath(edit.after.path.trim());
      if (isRecordValue(edit.before) && typeof edit.before.path === "string") pushPath(edit.before.path.trim());
    }
  }
}

function isToolNamePlaceholder(candidate: string, request: AgentPermissionRequest, hasStructuredPaths: boolean): boolean {
  const normalized = candidate.trim().toLowerCase();
  if (WRITE_TOOL_NAME_PLACEHOLDERS.has(normalized)) return true;
  if (hasStructuredPaths && (candidate.trim() === request.title?.trim() || candidate.trim() === request.name.trim())) {
    return true;
  }
  return false;
}

export function extractWriteFilePaths(request: AgentPermissionRequest): string[] {
  const paths: string[] = [];
  const pushUnique = (raw: string | undefined): void => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    if (!paths.includes(trimmed)) paths.push(trimmed);
  };

  if (isRecordValue(request.metadata) && isRecordValue(request.metadata.rawRequest)) {
    const rawRequest = request.metadata.rawRequest;
    if (isRecordValue(rawRequest.toolCall)) {
      const toolCall = rawRequest.toolCall;
      if (Array.isArray(toolCall.locations)) {
        for (const loc of toolCall.locations) {
          if (isRecordValue(loc) && typeof loc.path === "string") pushUnique(loc.path);
        }
      }
      if (Array.isArray(toolCall.content)) {
        for (const item of toolCall.content) {
          if (!isRecordValue(item)) continue;
          if (item.type === "diff" && typeof item.path === "string") pushUnique(item.path);
          if (item.type === "content" && isRecordValue(item.content) && typeof item.content.text === "string") {
            for (const p of extractPatchFilePaths(item.content.text)) pushUnique(p);
          }
        }
      }
      if (typeof toolCall.rawInput === "string") {
        for (const p of extractPatchFilePaths(toolCall.rawInput)) pushUnique(p);
      } else if (isRecordValue(toolCall.rawInput)) {
        collectWritePathsFromRecord(toolCall.rawInput, pushUnique);
      }
    }
    if (isRecordValue(rawRequest.permissionRequest)) {
      collectWritePathsFromRecord(rawRequest.permissionRequest, pushUnique);
    }
  }

  if (isRecordValue(request.input)) {
    collectWritePathsFromRecord(request.input, pushUnique);
  }

  const detail = request.detail;
  if (detail !== undefined && (detail.type === "write" || detail.type === "edit")) {
    if (detail.type === "edit" && typeof detail.unifiedDiff === "string" && detail.unifiedDiff.trim() !== "") {
      for (const p of extractPatchFilePaths(detail.unifiedDiff)) pushUnique(p);
    }
    if (typeof detail.filePath === "string" && detail.filePath.trim() !== "") {
      const patchFromFp = extractPatchFilePaths(detail.filePath);
      if (patchFromFp.length > 0) {
        for (const p of patchFromFp) pushUnique(p);
      } else if (!isToolNamePlaceholder(detail.filePath, request, paths.length > 0)) {
        pushUnique(detail.filePath);
      }
    }
  }

  if (paths.length === 0) {
    const lower = request.name.toLowerCase();
    if (
      (lower === "write" || lower === "edit" || lower === "apply_patch" || lower === "patch") &&
      typeof request.description === "string" &&
      request.description.trim() !== ""
    ) {
      const patchFromDesc = extractPatchFilePaths(request.description);
      if (patchFromDesc.length > 0) {
        for (const p of patchFromDesc) pushUnique(p);
      } else {
        const firstLine = request.description.split("\n")[0]!.trim();
        if (!isToolNamePlaceholder(firstLine, request, false)) {
          pushUnique(firstLine);
        }
      }
    }
  }

  return paths;
}

/** Explicit git paths bypass the exec-time shim, so OpenCode seats fence writes here. */
function hasExplicitGitWrite(command: string): boolean {
  const tokens = shellTokens(command);
  const valueFlags = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
  const writes = new Set([
    "add", "commit", "merge", "cherry-pick", "rebase", "am", "apply", "stash", "reset", "clean",
    "rm", "mv", "revert", "restore", "checkout", "switch", "pull", "push", "fetch", "init", "clone",
    "update-index", "update-ref", "read-tree", "write-tree", "commit-tree",
  ]);
  for (let i = 0; i < tokens.length; i++) {
    if (!tokens[i]!.endsWith("/git")) continue;
    let subAt = i + 1;
    while (tokens[subAt]?.startsWith("-")) subAt += valueFlags.has(tokens[subAt]!) ? 2 : 1;
    if (writes.has(tokens[subAt]!)) return true;
  }
  return false;
}

export function createChoke(options: ChokeOptions): Choke {
  const { factory, homeDir } = options;
  const log = options.onLog ?? (() => {});

  // The memory write fence's context (v0.0.14, ADR 0010 §6): every judged ask
  // comes from a contracted agent, so the live Contract's workspace and scope
  // ride into the core judges — write/edit asks and shell destinations both —
  // plus the task's worktree root when its spawn recorded one (a worktree
  // agent's absolute writes name the worktree's copy of the memory file), and
  // the Contract's SLP disposition (ADR 0053 §3): the read-only three fence
  // every write under the task's root (ticket 05).
  const fenceOf = (contract: ContractSet, judge: Factory = factory): MemoryFence => {
    const worktree = judge.worktreeFor(contract.task);
    return { ...(contract.disposition === undefined ? {} : { disposition: contract.disposition }), workspace: contract.workspace, scope: contract.scope, ...(worktree === undefined ? {} : { worktree }) };
  };
  /**
   * The writable root for an ask: the task's worktree when its spawn recorded
   * one (the execution tree, v0.0.14 — the worktree sits under the state dir,
   * so the root set already admits it, and the PROJECT ROOT drops out of the
   * agent's writable set, which is the isolation working), the Contract's
   * workspace otherwise.
   */
  const executionRootOf = (task: string, workspace: string, judge: Factory = factory): string => judge.worktreeFor(task) ?? workspace;

  const decide = (request: AgentPermissionRequest, workspace: string, memory?: MemoryFence): { decision: ChokeDecision; command?: string } => {
    if (isForbiddenPaseoToolName(request.name, request.mcp)) {
      return {
        decision: {
          behavior: "deny",
          rule: "seat-paseo-tool-fence",
          reason: "raw Paseo agent/messaging tool is forbidden inside a factory seat — use paseo_factory MCP tools instead",
        },
        command: request.name,
      };
    }
    if (isPaseoFactoryToolName(request.name, request.mcp)) {
      return { decision: { behavior: "allow" }, command: request.name };
    }
    const roots = writableRootsFor(workspace, factory.stateDir, homeDir);
    const shellCmd = extractShellCommand(request);
    if (shellCmd !== undefined) {
      return { decision: judgeShellCommand(shellCmd, roots, memory), command: shellCmd };
    }
    const filePaths = extractWriteFilePaths(request);
    if (filePaths.length > 0) {
      // The write/edit rider (ticket 01's non-shell twin of S2), fenced over
      // the workspace-root memory files. The file path rides on the line so
      // the ledger names what was aimed at.
      for (const filePath of filePaths) {
        const decision = judgeFilePath(filePath, roots, memory);
        if (decision.behavior === "deny") {
          return { decision, command: filePath };
        }
      }
      return { decision: { behavior: "allow" }, command: filePaths.join(", ") };
    }
    // No shell line and no file target (plan/question/mode asks, reads): the
    // deny-list has nothing to match — default-allow.
    return { decision: { behavior: "allow" } };
  };

  const resolveSeatAskContext = (agent: PermissionAskedEvent["agent"]): { seat: SeatName; projectRoot: string } | undefined =>
    resolveSeatAtProjectRoot(factory.stateDir, agent);

  const decideSeat = (request: AgentPermissionRequest, projectRoot: string): { decision: ChokeDecision; command?: string } => {
    if (isDesktopControlTool(request.name, request.mcp)) {
      const slug = listProjectRegistrations(factory.stateDir).find(p => p.root === projectRoot)?.slug ?? "";
      if (resolveEffectiveSupervisorStoreReleaseCapability(factory.stateDir, slug, projectRoot).isMobile) {
        return { decision: { behavior: "deny", rule: "store-console-ui", reason: STORE_UI_DENIAL }, command: request.name };
      }
    }
    if (isForbiddenPaseoToolName(request.name, request.mcp)) {
      return {
        decision: {
          behavior: "deny",
          rule: "seat-paseo-tool-fence",
          reason: "raw Paseo agent/messaging tool is forbidden inside a factory seat — use paseo_factory MCP tools instead",
        },
        command: request.name,
      };
    }
    if (isPaseoFactoryToolName(request.name, request.mcp)) {
      return { decision: { behavior: "allow" }, command: request.name };
    }
    const shellCmd = extractShellCommand(request);
    if (shellCmd !== undefined) {
      return {
        decision: judgeSeatShellCommand(shellCmd, projectRoot, factory.stateDir),
        command: shellCmd,
      };
    }
    const filePaths = extractWriteFilePaths(request);
    if (filePaths.length > 0) {
      for (const filePath of filePaths) {
        const decision = judgeSeatFilePath(filePath, projectRoot, factory.stateDir);
        if (decision.behavior === "deny") {
          return { decision, command: filePath };
        }
      }
      return {
        decision: { behavior: "allow" },
        command: filePaths.join(", "),
      };
    }
    return { decision: { behavior: "allow" } };
  };

  const delegateToShim = (
    agent: PermissionAskedEvent["agent"], request: AgentPermissionRequest, decision: ChokeDecision, seat: SeatName | "agent",
  ): ChokeDecision => {
    const command = extractShellCommand(request);
    if (command === undefined) return decision;
    const projectSlug = agent.labels?.project
      ?? readCorrelations(factory.stateDir).find((record) => record.agentId === agent.id)?.projectSlug
      ?? listProjectRegistrations(factory.stateDir).find((registration) => registration.root === agent.cwd)?.slug
      ?? "";
    const family = resolveEffectiveProviderFamily(agent.provider ?? request.provider, seat, factory.stateDir, projectSlug);
    if (family !== "opencode") return decision;
    if (seat !== "agent" && decision.behavior === "allow" && hasExplicitGitWrite(command)) {
      const guidance = seat === "supervisor"
        ? "Supervisor must dispatch repairs via supervisor_dispatch_lead"
        : "Lead must contract and spawn a Task Agent via lead_set_contract + lead_spawn_agent";
      return { behavior: "deny", rule: "seat-write-fence", reason: `${SEAT_WRITE_FENCE_MESSAGE}; explicit-path git writes bypass the shim. ${guidance}` };
    }
    if (decision.behavior !== "deny" || !["seat-write-fence", "git-commit"].includes(decision.rule)) return decision;
    const installed = ["git", "gh", "npm", "npx", "pnpm", "yarn", "bun"].filter((tool) => {
      try {
        accessSync(join(factory.stateDir, "bin", tool), fsConstants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
    return isStrictlyLayer3ShimmedCommand(command, installed) ? { behavior: "allow" } : decision;
  };

  const ALLOWED_DOCS_ALIGNMENT_FILES = new Set<string>(DOCS_ALIGNMENT_ALLOWED_RELATIVE_FILES);
  const ALLOWED_DOCS_ALIGNMENT_MKDIR_DIRS = new Set([".", ".paseo-factory", "docs"]);
  const DOCS_ALIGNMENT_READ_TOOL_NAMES = new Set([
    "read",
    "read_file",
    "view",
    "view_file",
    "view_file_outline",
    "view_code_item",
    "glob",
    "grep",
    "grep_search",
    "find",
    "find_by_name",
    "ls",
    "list_dir",
    "list_files",
    "search",
    "ripgrep",
  ]);
  const REMOTE_OR_DESTRUCTIVE_GIT_SUBCOMMANDS = new Set([
    "commit",
    "add",
    "rm",
    "mv",
    "stash",
    "tag",
    "init",
    "push",
    "fetch",
    "pull",
    "clone",
    "remote",
    "reset",
    "clean",
    "rebase",
    "checkout",
    "switch",
    "merge",
    "cherry-pick",
    "am",
    "apply",
    "filter-branch",
  ]);
  const DA_WRAPPER_WORDS = new Set(["env", "command", "nohup", "sudo", "xargs", "exec", "timeout", "nice"]);
  const DA_NPM_MUTATION_SUBCOMMANDS = new Set(["install", "i", "add", "ci", "uninstall", "remove", "rm", "init", "create"]);
  const DA_PNPM_MUTATION_SUBCOMMANDS = new Set(["add", "install", "i", "remove", "rm", "init", "create", "dlx"]);
  const DA_YARN_MUTATION_SUBCOMMANDS = new Set(["add", "install", "remove", "init", "create", "dlx"]);
  const DA_BUN_MUTATION_SUBCOMMANDS = new Set(["install", "i", "add", "remove", "rm", "init", "create", "x"]);

  const extractDocsAlignmentReadPaths = (request: AgentPermissionRequest): string[] => {
    const paths: string[] = [];
    const pushUnique = (raw: unknown): void => {
      if (typeof raw !== "string") return;
      const trimmed = raw.trim();
      if (trimmed !== "" && !paths.includes(trimmed)) paths.push(trimmed);
    };
    const scanRec = (rec: Record<string, unknown>): void => {
      for (const key of [
        "path",
        "file_path",
        "filePath",
        "file",
        "fileName",
        "target_file",
        "targetFile",
        "directory",
        "dir",
        "searchPath",
        "searchDirectory",
        "SearchPath",
        "SearchDirectory",
      ]) {
        pushUnique(rec[key]);
      }
    };
    if (isRecordValue(request.input)) scanRec(request.input);
    const detail = request.detail;
    if (detail !== undefined && "filePath" in detail) {
      pushUnique((detail as { filePath?: unknown }).filePath);
    }
    if (isRecordValue(request.metadata) && isRecordValue(request.metadata.rawRequest)) {
      const rawReq = request.metadata.rawRequest;
      if (isRecordValue(rawReq.toolCall)) {
        if (Array.isArray(rawReq.toolCall.locations)) {
          for (const loc of rawReq.toolCall.locations) {
            if (isRecordValue(loc)) pushUnique(loc.path);
          }
        }
        if (isRecordValue(rawReq.toolCall.rawInput)) scanRec(rawReq.toolCall.rawInput);
      }
      if (isRecordValue(rawReq.permissionRequest)) scanRec(rawReq.permissionRequest);
    }
    return paths;
  };

  const decideDocsAlignmentAsk = (
    agent: PermissionAskedEvent["agent"],
    request: AgentPermissionRequest,
  ): ChokeDecision => {
    const slug = typeof agent.labels?.project === "string" ? agent.labels.project.trim() : "";
    if (slug === "") {
      return {
        behavior: "deny",
        rule: "docs-alignment-worktree",
        reason: "docs-alignment worker is missing labels.project",
      };
    }
    let realCwd: string;
    try {
      realCwd = realpathSync(agent.cwd);
    } catch {
      return {
        behavior: "deny",
        rule: "docs-alignment-worktree",
        reason: "docs-alignment worker cwd could not be verified inside project root or docs-alignment-worktrees",
      };
    }
    const worktreesParent = docsAlignmentWorktreeDir(factory.stateDir, slug);
    let realWorktree: string | undefined;
    const regRoot = readProjectRegistration(factory.stateDir, slug)?.root;
    if (typeof regRoot === "string" && regRoot.trim() !== "") {
      try {
        const realProjectRoot = realpathSync(regRoot);
        if (realCwd === realProjectRoot || realCwd.startsWith(`${realProjectRoot}${sep}`)) {
          realWorktree = realProjectRoot;
        }
      } catch {
        // fall back to legacy worktree parent check
      }
    }
    if (realWorktree === undefined) {
      try {
        const realParent = realpathSync(worktreesParent);
        if (realCwd !== realParent && realCwd.startsWith(`${realParent}${sep}`)) {
          const relFromParent = relative(realParent, realCwd);
          const runFolder = relFromParent.split(sep)[0] ?? "";
          realWorktree = join(realParent, runFolder);
        }
      } catch {
        // fall through to deny
      }
    }
    if (realWorktree === undefined) {
      return {
        behavior: "deny",
        rule: "docs-alignment-worktree",
        reason: `docs-alignment worker cwd (${agent.cwd}) must reside inside project root or ${worktreesParent}`,
      };
    }
    const realStateDir = realpathSafePath(factory.stateDir);

    if (isForbiddenPaseoToolName(request.name, request.mcp)) {
      return {
        behavior: "deny",
        rule: "seat-paseo-tool-fence",
        reason: "raw Paseo agent/messaging tool is forbidden inside docs-alignment worker",
      };
    }
    if (request.kind === "question") {
      return {
        behavior: "deny",
        rule: "docs-alignment-unattended",
        reason: "docs-alignment worker runs unattended and cannot ask interactive questions",
      };
    }

    const resolveTargetInfo = (rawTarget: string): {
      valid: boolean;
      absCandidate: string;
      resolvedCheck: string;
      symlink: boolean;
      inWorktree: boolean;
      isProtectedState: boolean;
      relWorktree: string;
    } => {
      const trimmed = rawTarget.trim();
      if (trimmed === "") {
        return {
          valid: false,
          absCandidate: "",
          resolvedCheck: "",
          symlink: false,
          inWorktree: false,
          isProtectedState: false,
          relWorktree: "",
        };
      }
      const homeExpanded =
        trimmed === "~" ? homeDir : trimmed.startsWith("~/") ? join(homeDir, trimmed.slice(2)) : trimmed;
      const absCandidate = isAbsolute(homeExpanded) ? resolve(homeExpanded) : resolve(realCwd, homeExpanded);
      let symlink = false;
      let resolvedCheck: string | undefined;
      try {
        symlink = lstatSync(absCandidate).isSymbolicLink();
        resolvedCheck = realpathSync(absCandidate);
      } catch {
        let cursor = absCandidate;
        let rem = "";
        while (true) {
          const parent = resolve(cursor, "..");
          if (parent === cursor) break;
          const seg = cursor.slice(parent === "/" ? 1 : parent.length + 1);
          rem = rem === "" ? seg : join(seg, rem);
          cursor = parent;
          try {
            if (lstatSync(cursor).isSymbolicLink()) {
              symlink = true;
            }
            const realAncestor = realpathSync(cursor);
            resolvedCheck = rem === "" ? realAncestor : join(realAncestor, rem);
            break;
          } catch {
            // continue walking up
          }
        }
        if (resolvedCheck === undefined) resolvedCheck = absCandidate;
      }
      const isProtectedState =
        isProtectedFactoryStatePath(absCandidate, realStateDir, realWorktree) ||
        isProtectedFactoryStatePath(resolvedCheck, realStateDir, realWorktree) ||
        absCandidate === realStateDir ||
        resolvedCheck === realStateDir;
      const inWorktree = resolvedCheck === realWorktree || resolvedCheck.startsWith(`${realWorktree}${sep}`);
      const relWorktree = inWorktree ? (relative(realWorktree, resolvedCheck).replace(/\\/g, "/") || ".") : "";
      return { valid: true, absCandidate, resolvedCheck, symlink, inWorktree, isProtectedState, relWorktree };
    };

    const isAllowedTarget = (rawTarget: string): boolean => {
      const info = resolveTargetInfo(rawTarget);
      if (!info.valid || info.symlink || info.isProtectedState || !info.inWorktree) return false;
      return ALLOWED_DOCS_ALIGNMENT_FILES.has(info.relWorktree);
    };

    const isAllowedMkdirTarget = (rawTarget: string): boolean => {
      const info = resolveTargetInfo(rawTarget);
      if (!info.valid || info.symlink || info.isProtectedState || !info.inWorktree) return false;
      return ALLOWED_DOCS_ALIGNMENT_MKDIR_DIRS.has(info.relWorktree);
    };

    const shellCmd = extractShellCommand(request);
    if (shellCmd !== undefined) {
      const expandedCmd = expandStateDirEnv(shellCmd, factory.stateDir);
      if (isProcessKillAgainstFactory(expandedCmd)) {
        return {
          behavior: "deny",
          rule: "process-kill",
          reason: "docs-alignment worker cannot signal Paseo or factory processes",
        };
      }
      const heredocs = inspectShellHeredocs(expandedCmd);
      if (heredocs.interpreter || heredocs.commandSubstitution) {
        return {
          behavior: "deny",
          rule: "docs-alignment-write-fence",
          reason: "docs-alignment worker cannot execute interpreter heredocs or command substitutions",
        };
      }

      for (const segment of rawShellSegments(stripNonInterpreterHeredocs(expandedCmd))) {
        const segTokens = shellTokens(segment);
        const words = quoteAwareWords(segment);
        const unwrapped = words.filter(
          (t) => t !== "export" && !DA_WRAPPER_WORDS.has(t) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t),
        );
        const cmdWord = unwrapped[0];
        if (cmdWord !== undefined) {
          const nextWord = unwrapped[1];
          const isFactoryCli =
            cmdWord === "factory" ||
            cmdWord.endsWith("/factory") ||
            cmdWord.endsWith("/factory.mjs") ||
            (nextWord !== undefined &&
              (nextWord === "factory.mjs" || nextWord.endsWith("/factory.mjs")) &&
              (cmdWord === "node" || cmdWord.endsWith("/node") || /Paseo Helper/i.test(cmdWord)));
          if (isFactoryCli) {
            return {
              behavior: "deny",
              rule: "docs-alignment-factory-cli-fence",
              reason: "docs-alignment worker cannot invoke factory CLI",
            };
          }
          const bin = cmdWord.split("/").at(-1) ?? cmdWord;
          const sub = unwrapped.slice(1).find((t) => !t.startsWith("-"));
          const isPkgMut =
            (bin === "npx" && unwrapped.slice(1).some((t) => !t.startsWith("-"))) ||
            (bin === "npm" && sub !== undefined && DA_NPM_MUTATION_SUBCOMMANDS.has(sub)) ||
            (bin === "pnpm" && sub !== undefined && DA_PNPM_MUTATION_SUBCOMMANDS.has(sub)) ||
            (bin === "yarn" && (sub === undefined || DA_YARN_MUTATION_SUBCOMMANDS.has(sub))) ||
            (bin === "bun" && sub !== undefined && DA_BUN_MUTATION_SUBCOMMANDS.has(sub));
          if (isPkgMut) {
            return {
              behavior: "deny",
              rule: "docs-alignment-write-fence",
              reason: "docs-alignment worker cannot run package mutation commands",
            };
          }
        }

        for (let i = 0; i < segTokens.length; i += 1) {
          const tok = segTokens[i]!;
          if (tok === "git" || tok.endsWith("/git")) {
            const argv = segTokens.slice(i + 1);
            const refused = refuseGitArgv(argv);
            if (refused !== undefined) {
              return { behavior: "deny", rule: refused.rule, reason: refused.reason };
            }
            const releaseRefused = refuseReleaseGitArgv(argv);
            if (releaseRefused !== undefined) {
              return { behavior: "deny", rule: releaseRefused.rule, reason: releaseRefused.reason };
            }
            let subIdx = 0;
            const gitValFlags = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
            while (subIdx < argv.length && argv[subIdx]!.startsWith("-")) {
              subIdx += gitValFlags.has(argv[subIdx]!) ? 2 : 1;
            }
            const sub = argv[subIdx];
            if (sub !== undefined && REMOTE_OR_DESTRUCTIVE_GIT_SUBCOMMANDS.has(sub)) {
              return {
                behavior: "deny",
                rule: "dangerous-git",
                reason: `docs-alignment worker cannot run git ${sub}`,
              };
            }
          } else if (tok === "gh" || tok.endsWith("/gh")) {
            const ghRefused = refuseReleaseGhArgv(segTokens.slice(i + 1));
            if (ghRefused !== undefined) {
              return { behavior: "deny", rule: ghRefused.rule, reason: ghRefused.reason };
            }
          }

          // Block reads or writes pointing at protected <stateDir>
          const cleanTok = tok.replace(/^[<>]+/, "");
          const pathCandidate = cleanTok.includes("=") ? cleanTok.slice(cleanTok.indexOf("=") + 1) : cleanTok;
          if (pathCandidate !== "" && (pathCandidate.includes("/") || pathCandidate.startsWith("~") || pathCandidate.startsWith("."))) {
            const info = resolveTargetInfo(pathCandidate);
            if (info.valid && info.isProtectedState) {
              return {
                behavior: "deny",
                rule: "docs-alignment-state-fence",
                reason: `docs-alignment worker cannot access protected factory state path (${pathCandidate})`,
              };
            }
          }
        }

        const isMkdirCmd = cmdWord === "mkdir" || (cmdWord !== undefined && cmdWord.endsWith("/mkdir"));
        if (isMkdirCmd) {
          let skipNext = false;
          for (const op of unwrapped.slice(1)) {
            if (skipNext) {
              skipNext = false;
              continue;
            }
            if (op === "-m" || op === "--mode") {
              skipNext = true;
              continue;
            }
            if (op.startsWith("-")) continue;
            if (!isAllowedMkdirTarget(op)) {
              return {
                behavior: "deny",
                rule: "docs-alignment-write-fence",
                reason: `docs-alignment worker may only create allowed doc parent directories inside its worktree (blocked target: ${op})`,
              };
            }
          }
        } else {
          for (const target of extractWriteTargets(segment)) {
            if (!isAllowedTarget(target)) {
              return {
                behavior: "deny",
                rule: "docs-alignment-write-fence",
                reason: `docs-alignment worker may only write allowed repo docs inside its worktree (blocked target: ${target})`,
              };
            }
          }
        }
      }
      return { behavior: "allow" };
    }

    const lowerToolName = request.name.trim().toLowerCase();
    const detailType = request.detail?.type;
    const isExplicitWriteTool =
      detailType === "write" || detailType === "edit" || WRITE_TOOL_NAME_PLACEHOLDERS.has(lowerToolName);
    const isExplicitReadTool =
      !isExplicitWriteTool && (detailType === "read" || DOCS_ALIGNMENT_READ_TOOL_NAMES.has(lowerToolName));

    if (isExplicitReadTool) {
      for (const readPath of extractDocsAlignmentReadPaths(request)) {
        const info = resolveTargetInfo(readPath);
        if (info.valid && info.isProtectedState) {
          return {
            behavior: "deny",
            rule: "docs-alignment-state-fence",
            reason: `docs-alignment worker cannot read protected factory state path (${readPath})`,
          };
        }
      }
      return { behavior: "allow" };
    }

    const filePaths = extractWriteFilePaths(request);
    if (isExplicitWriteTool && filePaths.length === 0) {
      return {
        behavior: "deny",
        rule: "docs-alignment-write-fence",
        reason: "docs-alignment worker write tool missing verifiable target path",
      };
    }
    if (filePaths.length > 0) {
      for (const filePath of filePaths) {
        if (!isAllowedTarget(filePath)) {
          return {
            behavior: "deny",
            rule: "docs-alignment-write-fence",
            reason: `docs-alignment worker may only write allowed repo docs inside its worktree (blocked target: ${filePath})`,
          };
        }
      }
      return { behavior: "allow" };
    }

    return { behavior: "allow" };
  };

  function realpathSafePath(targetPath: string): string {
    try {
      return realpathSync(targetPath);
    } catch {
      return resolve(targetPath);
    }
  }

  const resolveInternalProjectRoot = (agent: PermissionAskedEvent["agent"]): { slug: string; realProjectRoot: string; realStateDir: string } | undefined => {
    const slug = typeof agent.labels?.project === "string" ? agent.labels.project.trim() : "";
    if (slug === "") return undefined;
    const regRoot = readProjectRegistration(factory.stateDir, slug)?.root;
    if (typeof regRoot !== "string" || regRoot.trim() === "") return undefined;
    try {
      const realProjectRoot = realpathSync(regRoot);
      const realStateDir = realpathSafePath(factory.stateDir);
      return { slug, realProjectRoot, realStateDir };
    } catch {
      return undefined;
    }
  };

  const resolveCandidateInRoot = (rawTarget: string, baseCwd: string): { valid: boolean; abs: string; real: string; symlink: boolean } => {
    const trimmed = rawTarget.trim();
    if (!trimmed) return { valid: false, abs: "", real: "", symlink: false };
    const expanded = trimmed === "~" ? homeDir : trimmed.startsWith("~/") ? join(homeDir, trimmed.slice(2)) : trimmed;
    const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(baseCwd, expanded);
    let symlink = false;
    let real = abs;
    try {
      symlink = lstatSync(abs).isSymbolicLink();
      real = realpathSync(abs);
    } catch {
      real = realpathSafePath(abs);
    }
    return { valid: true, abs, real, symlink };
  };

  const decideDesignLeadAsk = (
    agent: PermissionAskedEvent["agent"],
    request: AgentPermissionRequest,
  ): ChokeDecision => {
    if (isForbiddenPaseoToolName(request.name, request.mcp)) {
      return { behavior: "deny", rule: "seat-paseo-tool-fence", reason: "raw Paseo agent/messaging tool is forbidden inside Design Lead" };
    }
    const ctx = resolveInternalProjectRoot(agent);
    const shellCmd = extractShellCommand(request);
    if (shellCmd !== undefined) {
      const expandedCmd = expandStateDirEnv(shellCmd, factory.stateDir);
      if (isProcessKillAgainstFactory(expandedCmd)) {
        return { behavior: "deny", rule: "seat-process-fence", reason: "Design Lead cannot signal Paseo or factory processes" };
      }
      const heredocs = inspectShellHeredocs(expandedCmd);
      if (heredocs.interpreter || heredocs.commandSubstitution) {
        return { behavior: "deny", rule: "design-lead-write-fence", reason: "Design Lead cannot run heredocs or command substitutions; delegate via design_lead_dispatch_peer" };
      }
      if (/\bgit\s+(?:add|commit|push|reset|checkout|clean|rebase|merge|tag|cherry-pick)\b/i.test(expandedCmd)) {
        return { behavior: "deny", rule: "design-lead-git-fence", reason: "Design Lead cannot run mutating git commands; the server commits verified design/ updates" };
      }
      for (const segment of rawShellSegments(stripNonInterpreterHeredocs(expandedCmd))) {
        if (extractWriteTargets(segment).length > 0) {
          return { behavior: "deny", rule: "design-lead-write-fence", reason: "Design Lead cannot write files directly; dispatch a designer Peer via design_lead_dispatch_peer" };
        }
      }
      return { behavior: "allow" };
    }
    const lowerToolName = request.name.trim().toLowerCase();
    const detailType = request.detail?.type;
    if (detailType === "write" || detailType === "edit" || WRITE_TOOL_NAME_PLACEHOLDERS.has(lowerToolName)) {
      return { behavior: "deny", rule: "design-lead-write-fence", reason: "Design Lead cannot edit repository files directly; dispatch a designer Peer via design_lead_dispatch_peer" };
    }
    if (ctx) {
      for (const readPath of extractDocsAlignmentReadPaths(request)) {
        const info = resolveCandidateInRoot(readPath, agent.cwd || ctx.realProjectRoot);
        if (info.valid && (isProtectedFactoryStatePath(info.abs, ctx.realStateDir, undefined) || isProtectedFactoryStatePath(info.real, ctx.realStateDir, undefined))) {
          return { behavior: "deny", rule: "design-lead-state-fence", reason: `Design Lead cannot read protected factory state path (${readPath})` };
        }
      }
    }
    return { behavior: "allow" };
  };

  const decideDesignPeerAsk = (
    agent: PermissionAskedEvent["agent"],
    request: AgentPermissionRequest,
  ): ChokeDecision => {
    if (isForbiddenPaseoToolName(request.name, request.mcp)) {
      return { behavior: "deny", rule: "seat-paseo-tool-fence", reason: "raw Paseo agent/messaging tool is forbidden inside Design Peer" };
    }
    if (request.kind === "question") {
      return { behavior: "deny", rule: "design-peer-unattended", reason: "Design Peer runs unattended and cannot ask interactive questions" };
    }
    const ctx = resolveInternalProjectRoot(agent);
    if (!ctx) {
      return { behavior: "deny", rule: "design-peer-scope", reason: "Design Peer missing verifiable Project registration" };
    }
    const disposition = String(agent.labels?.designDisposition ?? "").trim().toLowerCase();
    const isWritableDesigner = disposition === "designer";
    const tmpRoot = realpathSafePath(process.env.TMPDIR || "/tmp");
    const isAllowedDesignWrite = (rawTarget: string): boolean => {
      const info = resolveCandidateInRoot(rawTarget, agent.cwd || ctx.realProjectRoot);
      if (!info.valid || info.symlink) return false;
      if (isProtectedFactoryStatePath(info.abs, ctx.realStateDir, undefined) || isProtectedFactoryStatePath(info.real, ctx.realStateDir, undefined)) {
        return false;
      }
      const inProject = info.real === ctx.realProjectRoot || info.real.startsWith(`${ctx.realProjectRoot}${sep}`);
      if (inProject) {
        if (!isWritableDesigner) return false;
        const rel = relative(ctx.realProjectRoot, info.real).replace(/\\/g, "/");
        return rel === "design" || rel.startsWith("design/");
      }
      if (info.real === tmpRoot || info.real.startsWith(`${tmpRoot}${sep}`) || info.real.startsWith("/tmp/") || info.real.startsWith("/private/tmp/")) {
        return true;
      }
      return false;
    };
    const shellCmd = extractShellCommand(request);
    if (shellCmd !== undefined) {
      const expandedCmd = expandStateDirEnv(shellCmd, factory.stateDir);
      if (isProcessKillAgainstFactory(expandedCmd)) {
        return { behavior: "deny", rule: "design-peer-process-fence", reason: "Design Peer cannot signal Paseo or factory processes" };
      }
      if (/\bgit\s+(?:add|commit|push|reset|checkout|clean|rebase|merge|tag|cherry-pick)\b/i.test(expandedCmd)) {
        return { behavior: "deny", rule: "design-peer-git-fence", reason: "Design Peer cannot run mutating git commands; server commits verified design/ updates" };
      }
      for (const segment of rawShellSegments(stripNonInterpreterHeredocs(expandedCmd))) {
        for (const target of extractWriteTargets(segment)) {
          if (!isAllowedDesignWrite(target)) {
            return {
              behavior: "deny",
              rule: isWritableDesigner ? "design-peer-write-fence" : "read-only-design-peer-fence",
              reason: isWritableDesigner
                ? `designer Design Peer may only write inside design/** (blocked: ${target})`
                : `read-only Design Peer (${disposition || "unknown"}) cannot write files (blocked: ${target})`,
            };
          }
        }
      }
      return { behavior: "allow" };
    }
    const lowerToolName = request.name.trim().toLowerCase();
    const detailType = request.detail?.type;
    const isExplicitWriteTool = detailType === "write" || detailType === "edit" || WRITE_TOOL_NAME_PLACEHOLDERS.has(lowerToolName);
    const filePaths = extractWriteFilePaths(request);
    if (isExplicitWriteTool && filePaths.length === 0) {
      return { behavior: "deny", rule: "design-peer-write-fence", reason: "Design Peer write tool missing verifiable target path" };
    }
    if (filePaths.length > 0) {
      for (const fp of filePaths) {
        if (!isAllowedDesignWrite(fp)) {
          return {
            behavior: "deny",
            rule: isWritableDesigner ? "design-peer-write-fence" : "read-only-design-peer-fence",
            reason: isWritableDesigner
              ? `designer Design Peer may only write inside design/** (blocked: ${fp})`
              : `read-only Design Peer (${disposition || "unknown"}) cannot write files (blocked: ${fp})`,
          };
        }
      }
      return { behavior: "allow" };
    }
    return { behavior: "allow" };
  };

  const choke: Choke = {
    async onPermissionAsked({ agent, request }, paseo) {
      if (agent.labels?.factoryInternal === "design-lead" || agent.labels?.factoryInternal === "design-peer") {
        const isLead = agent.labels.factoryInternal === "design-lead";
        const decision = isLead ? decideDesignLeadAsk(agent, request) : decideDesignPeerAsk(agent, request);
        const response: AgentPermissionResponse =
          decision.behavior === "allow"
            ? { behavior: "allow" }
            : { behavior: "deny", message: decision.reason };
        log(
          decision.behavior === "allow"
            ? `choke: allowed ${agent.labels.factoryInternal} agent ${agent.id}: ${request.name}`
            : `choke: DENIED ${agent.labels.factoryInternal} agent ${agent.id} (${decision.rule}): ${decision.reason}`,
        );
        try {
          await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response });
        } catch (err) {
          log(`choke: could not respond to ${agent.labels.factoryInternal} ask from ${agent.id} (${err instanceof Error ? err.message : String(err)})`);
        }
        return;
      }
      if (agent.labels?.factoryInternal === "docs-alignment") {
        const decision = decideDocsAlignmentAsk(agent, request);
        const response: AgentPermissionResponse =
          decision.behavior === "allow"
            ? { behavior: "allow" }
            : { behavior: "deny", message: decision.reason };
        log(
          decision.behavior === "allow"
            ? `choke: allowed docs-alignment agent ${agent.id}: ${request.name}`
            : `choke: DENIED docs-alignment agent ${agent.id} (${decision.rule}): ${decision.reason}`,
        );
        try {
          await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response });
        } catch (err) {
          log(
            `choke: could not respond to docs-alignment ask from agent ${agent.id} ` +
              `(${err instanceof Error ? err.message : String(err)}) — the ask stays pending`,
          );
        }
        return;
      }
      const seatCtx = resolveSeatAskContext(agent);
      if (seatCtx !== undefined) {
        // Never auto-answer an interactive question form on the Supervisor seat:
        // OpenCode question forms require user-supplied `answers` from the Owner UI.
        if (seatCtx.seat === "supervisor" && request.kind === "question") {
          return;
        }
        const judged = decideSeat(request, seatCtx.projectRoot);
        const command = judged.command;
        const decision = delegateToShim(agent, request, judged.decision, seatCtx.seat);
        // v0.0.89 (ADR 0045 §3.1): seats are deny-only in the Ledger — an
        // allowed ask answers immediately with NO permit_allowed line; only
        // permit_denied (and Layer-3 git_blocked) evidence is ever recorded.
        if (decision.behavior === "allow") {
          log(`choke: allowed seat ${seatCtx.seat} agent ${agent.id} (no ledger line): ${command ?? request.name}`);
          try {
            await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: { behavior: "allow" } });
          } catch (err) {
            log(
              `choke: allowed the seat ask from agent ${agent.id} but could not answer it ` +
                `(${err instanceof Error ? err.message : String(err)}) — the ask stays pending`,
            );
          }
          return;
        }
        const target = resolvePermitTargetFactory(
          factory,
          { projectSlug: agent.labels?.project, agentId: agent.id, cwd: agent.cwd },
          log,
        );
        const response = recordDenial(
          target,
          log,
          {
            task: seatCtx.seat,
            agent: agent.id,
            name: request.name,
            kind: request.kind,
            ...(command === undefined ? {} : { command }),
          },
          decision,
          decision.rule === "seat-write-fence" ? decision.reason : undefined,
        );
        if (response === undefined) return;
        try {
          await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response });
        } catch (err) {
          log(
            `choke: recorded the seat ask from agent ${agent.id} but could not answer it ` +
              `(${err instanceof Error ? err.message : String(err)}) — the ask stays pending`,
          );
        }
        return;
      }

      // v0.0.89 (ADR 0045 §1.2): the OWNING Project's Factory judges the ask —
      // after the split the root Ledger carries no Contracts, so judging against
      // the choke's own Factory alone would silently ignore every contracted
      // Peer's ask on the wired server.
      const judge = resolveJudgingFactory(factory, { projectSlug: agent.labels?.project, agentId: agent.id, cwd: agent.cwd }, log);
      if (!isContractedAgentCwd(judge, agent.cwd)) return;
      let contract;
      try {
        contract = judge.liveContractFor(agent.cwd);
      } catch (err) {
        log(`choke: contract lookup failed for agent ${agent.id}: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      if (contract === undefined) return; // not a contracted agent — not our ask to answer
      const judged = decide(request, executionRootOf(contract.task, contract.workspace, judge), fenceOf(contract, judge));
      const command = judged.command;
      const decision = delegateToShim(agent, request, judged.decision, "agent");
      const routed = resolvePermitTargetFactory(
        factory,
        { projectSlug: agent.labels?.project, agentId: agent.id, cwd: agent.cwd, task: contract.task },
        log,
      );
      const target = targetKnowsContract(routed, judge, contract) ? routed : judge;
      const base = {
        task: contract.task,
        agent: agent.id,
        name: request.name,
        kind: request.kind,
        ...(command === undefined ? {} : { command }),
      };
      // v0.0.89 (ADR 0045 §3.2): a Peer's allowed ask records lean metadata
      // only; the command body stays strictly permit_denied / git_blocked
      // evidence. Denials record in full — Denial-stall detection reads them.
      const response =
        decision.behavior === "deny"
          ? recordDenial(target, log, base, decision)
          : recordPeerAllowance(target, log, base);
      if (response === undefined) return; // the line never landed — do not answer what is not recorded
      try {
        await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response });
      } catch (err) {
        // The line is already in the ledger; a failed response leaves the ask
        // pending for the daemon's own operator flow — loud, never fatal.
        log(
          `choke: recorded the ask from agent ${agent.id} but could not answer it ` +
            `(${err instanceof Error ? err.message : String(err)}) — the ask stays pending`,
        );
      }
    },

    spoolAskHandler(request) {
      // v0.0.89 (ADR 0045 §1.2): the task-owning Project's Factory judges the
      // synthetic ask — the spool router resolves the same context-first order
      // upstream, and this door also serves direct callers. The root Factory
      // stands in only while it still owns the task itself (the legacy root
      // bridge, the spool router's precedent).
      const routed = resolvePermitTargetFactory(
        factory,
        { project: request.projectSlug, task: request.task, workspace: request.cwd, agentId: request.agent, submitter: request.submitter },
        log,
      );
      const judge = routed.contractFor(request.task) !== undefined || factory.contractFor(request.task) === undefined ? routed : factory;
      const contract = judge.contractFor(request.task);
      if (contract === undefined) {
        throw new FactoryError("unknown-task", `no contract set for task ${request.task} — register one first`);
      }
      // The default cwd is the task's execution tree (the worktree on the
      // v0.0.14 path) — where the asking agent actually sits.
      const cwd = request.cwd ?? judge.worktreeFor(request.task) ?? contract.workspace;
      const live = judge.liveContractFor(cwd);
      if (live === undefined || live.task !== request.task) {
        throw new FactoryError(
          "not-contracted",
          `task ${request.task} has no live contract covering ${cwd} — the choke judges contracted work only`,
        );
      }
      const decision = judgeShellCommand(
        request.command,
        writableRootsFor(executionRootOf(live.task, live.workspace, judge), judge.stateDir, homeDir),
        fenceOf(live, judge),
      );
      const base = {
        task: request.task,
        agent: request.agent ?? "spool-ask",
        name: request.name ?? "shell",
        kind: "tool",
        command: request.command,
      };
      const target = targetKnowsContract(routed, judge, live) ? routed : judge;
      if (decision.behavior === "deny") {
        appendPermitEvent(target, { ...base, event: "permit_denied", rule: decision.rule, reason: decision.reason });
        log(`choke: DENIED ${request.task} via spool ask (${decision.rule}): ${request.command}`);
        return {
          id: request.id,
          ok: true,
          summary: `ask denied (${decision.rule}): ${decision.reason}`,
          decision: "denied" as const,
          rule: decision.rule,
          reason: decision.reason,
        };
      }
      // v0.0.89 lean recording: the bypass battery's allowed ask keeps the
      // permit parade countable without the command body.
      appendPermitEvent(target, {
        task: base.task,
        agent: base.agent,
        name: base.name,
        kind: base.kind,
        event: "permit_allowed",
      });
      log(`choke: allowed ${request.task} via spool ask: ${request.command}`);
      return {
        id: request.id,
        ok: true,
        summary: "ask allowed",
        decision: "allowed" as const,
      };
    },

    pinCreateMode(config, labels) {
      if (labels?.seat === "supervisor" || labels?.seat === "lead") return undefined;
      if (inferReservedSeatFromTitle(config.title) !== undefined) return undefined;
      const providerId = config.provider.split("/")[0]?.trim().toLowerCase() ?? "";
      if (providerId !== "claude" && providerId !== "claude-code") return undefined;
      // The judging Factory (v0.0.89): the owning Project's Factory carries the
      // live Contract the cwd sits inside, not the post-split root Factory.
      if (!isContractedAgentCwd(resolveJudgingFactory(factory, { projectSlug: labels?.project, cwd: config.cwd }, log), config.cwd) || config.modeId === PINNED_MODE_ID) return undefined;
      return { ...config, modeId: PINNED_MODE_ID };
    },
  };
  return {
    onPermissionAsked: (event, paseo) => factory.history.runOperation(() => choke.onPermissionAsked(event, paseo)),
    spoolAskHandler: (request) => factory.history.runSync(() => choke.spoolAskHandler(request)),
    pinCreateMode: (config, labels) => factory.history.runSync(() => choke.pinCreateMode(config, labels)),
  };
}

/**
 * One DENIED ask becomes one ledger line first, then the deny answer to hand
 * back (v0.0.89, ADR 0045 §3): denial evidence is the one permit record every
 * seat and Peer keeps in full — task, agent, permission, command, and rule.
 * Returns undefined when the line could not be recorded — the caller must not
 * answer what the ledger does not carry.
 */
function recordDenial(
  target: Factory,
  log: (message: string) => void,
  base: { task: string; agent: string; name: string; kind: string; command?: string },
  decision: ChokeDecision & { behavior: "deny"; rule: string; reason: string },
  exactMessage?: string,
): AgentPermissionResponse | undefined {
  try {
    appendPermitEvent(target, { ...base, event: "permit_denied", rule: decision.rule, reason: decision.reason });
    log(`choke: DENIED ${base.task} agent ${base.agent} (${decision.rule}): ${base.command ?? base.name}`);
  } catch (err) {
    log(`choke: could not record the ask from agent ${base.agent}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
  return { behavior: "deny", message: exactMessage ?? `paseo-factory choke: ${decision.reason} (${decision.rule})`, interrupt: false };
}

/**
 * One ALLOWED Peer ask becomes one LEAN ledger line (v0.0.89, ADR 0045 §3.2):
 * `{ task, agent, name, kind }` — the permit parade stays countable without
 * the multi-kilobyte command body, which remains strictly `permit_denied` /
 * `git_blocked` evidence. Seats never reach this recorder (their allowed asks
 * record no line at all). Returns undefined when the line could not be
 * recorded — the caller must not answer what the ledger does not carry.
 */
function recordPeerAllowance(
  target: Factory,
  log: (message: string) => void,
  base: { task: string; agent: string; name: string; kind: string; command?: string },
): AgentPermissionResponse | undefined {
  try {
    appendPermitEvent(target, { task: base.task, agent: base.agent, name: base.name, kind: base.kind, event: "permit_allowed" });
    log(`choke: allowed ${base.task} agent ${base.agent}: ${base.command ?? base.name}`);
  } catch (err) {
    log(`choke: could not record the ask from agent ${base.agent}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
  return { behavior: "allow" };
}

// ---- the git shim's ledger ingestion -----------------------------------------------------------

/** Where the shim appends its refusal lines (one JSON object per line). */
export function gitBlockLogPath(stateDir: string): string {
  return `${stateDir}/git-blocked.log`;
}

export interface GitBlockIngestion {
  stop(): void;
}

export interface GitBlockOptions {
  onLog?: (message: string) => void;
  /** Poll cadence. Default 250ms, the spool's cadence. */
  pollMs?: number;
}

interface ShimLine {
  id: string;
  command: string;
  rule: string;
  reason: string;
  cwd: string;
  agent?: string;
}

/**
 * Feeds the shim's refusal log into the ledger: each complete line becomes one
 * `git_blocked` event, bound to the live Contract covering its cwd when one
 * exists (the shim itself refuses no matter who runs it — binding is the
 * plugin's afterthought). Exactly-once by the line's id: the seen-set is
 * seeded from the ledger at boot, so a plugin restart never double-records a
 * refusal. Malformed lines are logged loudly and skipped — never appended,
 * never crashed on.
 */
export function startGitBlockIngestion(factory: Factory, options: GitBlockOptions = {}): GitBlockIngestion {
  const stateDir = factory.stateDir;
  const log = options.onLog ?? (() => {});
  const seen = new Set<string>(
    factory.ledger.events.filter((e) => e.event === "git_blocked").map((e) => e.blockId),
  );

  const ingestAdmitted = (): void => {
    let raw: string;
    try {
      raw = readFileSync(gitBlockLogPath(stateDir), "utf8");
    } catch {
      return; // no refusals yet — the common case
    }
    const lines = raw.split("\n");
    if (lines.at(-1) === "") lines.pop(); // the complete lines only; a tail mid-write waits for its newline
    for (const line of lines) {
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        log(`git-blocked ingestion: skipping a malformed line: ${line.slice(0, 120)}`);
        continue;
      }
      const record = parsed as Partial<ShimLine>;
      if (
        typeof record.id !== "string" ||
        record.id === "" ||
        typeof record.command !== "string" ||
        typeof record.rule !== "string" ||
        typeof record.reason !== "string" ||
        typeof record.cwd !== "string"
      ) {
        log(`git-blocked ingestion: skipping a line with missing fields: ${line.slice(0, 120)}`);
        continue;
      }
      if (seen.has(record.id)) continue;
      // v0.0.89 (ADR 0045 §1.2): the refusal's Contract binding reads the
      // OWNING Project's Factory — the post-split root Ledger carries none.
      const judge = resolveJudgingFactory(factory, { cwd: record.cwd, agentId: record.agent }, log);
      const contract = judge.liveContractFor(record.cwd);
      // v0.0.89 (ADR 0045 §1/§3): the Layer-3 refusal lands in the OWNING
      // Project's Factory — routed context-first from the refusal's cwd, with
      // the full command and rule retained verbatim on every seat.
      const routed = resolvePermitTargetFactory(factory, { cwd: record.cwd, agentId: record.agent }, log);
      const target = contract === undefined || targetKnowsContract(routed, judge, contract) ? routed : judge;
      if (target !== factory && target.ledger.events.some((e) => e.event === "git_blocked" && e.blockId === record.id)) {
        // The seen-set seeds from the root Factory only — a line this plugin
        // lifetime already landed in the owning Project's Ledger is not
        // re-recorded there.
        seen.add(record.id);
        continue;
      }
      appendPermitEvent(target, {
        event: "git_blocked",
        ...(contract !== undefined && isContractedAgentCwd(judge, record.cwd) && !["seat-write-fence", "supervisor-git-fence", "lead-git-fence"].includes(record.rule) ? { task: contract.task } : {}),
        ...(record.agent === undefined || record.agent === "" ? {} : { agent: record.agent }),
        command: record.command,
        rule: record.rule,
        reason: record.reason,
        cwd: record.cwd,
        blockId: record.id,
      });
      seen.add(record.id);
      log(`git blocked: ${record.command} (${record.rule})${contract === undefined ? "" : ` — task ${contract.task}`}`);
    }
  };

  const ingest = (): void => {
    try { factory.history.runSync(ingestAdmitted); }
    catch (error) { if (!(error instanceof Error) || !("code" in error) || !["history-maintenance-busy", "upgrade-recovery-required"].includes(String(error.code))) throw error; }
  };
  const timer = setInterval(ingest, options.pollMs ?? 250);
  ingest();
  return {
    stop() {
      clearInterval(timer);
    },
  };
}
