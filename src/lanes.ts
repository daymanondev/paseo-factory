/**
 * The unified Lane config and the headless tool-less runner (v0.0.13, ADR
 * 0009 §3; the `lead` lane and per-Project overrides arrive in v0.0.14, ADR
 * 0010 §2/§5). `<stateDir>/lanes.json` names the provider/model lane every
 * model-bearing role runs under — `supervisor`, `lead`, `worker`, `watch`,
 * `freshEyes` — with safe defaults (`pi/zcode/glm-5.3`, $0 marginal)
 * when the file is absent or partial, and an optional per-Project override
 * file under `<stateDir>/projects/<slug>/lanes.json` layered on top. The
 * machine file is the one place the Owner configures or switches models; a
 * Project file tunes one repository without touching the machine table; an
 * explicit `--provider` on `factory run` overrides `worker`, and the plugin
 * surface edits the same files in place.
 *
 * Every CLI lane dispatches headless AND tool-less by construction — the
 * flags below are the invariant, not a promise the model is asked to keep:
 *   pi/<model>     → `pi --print --no-session --no-tools --no-extensions
 *                     --no-skills --no-context-files --model <model>`
 *   copilot/<model>→ `copilot -s --model <model> --reasoning-effort medium`
 *   claude/<model> → `claude -p --model <model> --tools ""`
 *   opencode/<model> → `opencode run --standalone -m opencode/<model>`
 *                     (the runner injects TOOLLESS_OPENCODE_CONFIG; read
 *                     asks are rejected by non-interactive standalone mode)
 * The prompt rides stdin (the watch's discipline since amendment 2); the
 * runner owns a scratch cwd and a SIGKILL deadline. `eye.json` is not a CLI
 * lane — it is the fresh-eyes pass's legacy direct-HTTP configuration, legal
 * for `freshEyes` alone (src/fresh-eyes.ts reads it).
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { provisionPiAgentHome } from "./pi-home.ts";
import { findProductByProject, productLanesPath } from "./products.ts";
import { projectStateDir } from "./project.ts";
import { PEER_THINKING_LEVELS } from "./peer-thinking.ts";
import type { PeerThinkingLevel } from "./peer-thinking.ts";

export { productLanesPath } from "./products.ts";

// ---- Owner-authored Lane profiles (v0.0.38, ADR 0026 §2) -----------------------------------
// The Lane profile store and its pure operations live in ./lane-profiles.ts
// and are re-exported here — the one lane-config surface the plugin server's
// vendored core imports (the `./core/project.ts` precedent).

export {
  applyLaneProfile,
  deleteLaneProfile,
  getLaneProfile,
  laneProfileIdFromName,
  laneProfilesPath,
  listLaneProfiles,
  mergeLaneProfilesFiles,
  readLaneProfilesFile,
  resetProjectLanes,
  saveLaneProfile,
  saveLanesBatch,
  validatedProfileLanes,
} from "./lane-profiles.ts";
export type { LaneProfile, LaneProfileTombstone, LaneProfilesFile } from "./lane-profiles.ts";

/** The five model-bearing roles — the file's key set. A stale `retro` key left in an older lanes.json is an unknown key: ignored on read, dropped on the next save (ADR 0056). */
export const LANE_NAMES = ["supervisor", "lead", "worker", "watch", "freshEyes"] as const;

export type LaneName = (typeof LANE_NAMES)[number];

/**
 * The five SLP Peer dispositions allowed in `lanes.json`'s optional
 * `dispositionLanes` override map (Item #5A). Literal tuple to keep
 * `src/lanes.ts` free of circular imports with `src/events.ts`; parity with
 * `PEER_DISPOSITIONS` is enforced by `test/lanes.test.ts`.
 */
export const DISPOSITION_LANE_KEYS = ["engineer", "designer", "architect", "reviewer", "scout"] as const;

export type DispositionLaneKey = (typeof DISPOSITION_LANE_KEYS)[number];

/** Optional per-disposition worker lane overrides (`dispositionLanes` in lanes.json). */
export type DispositionLanes = Partial<Record<DispositionLaneKey, string>>;

/** Update payload for `saveDispositionLanes`: string sets/overrides, `null` clears inheritance. */
export type DispositionLanesUpdate = Partial<Record<DispositionLaneKey, string | null>>;

/** One lane table — every role present, every value a validated lane string. */
export type Lanes = Record<LaneName, string>;

/** The safe default everywhere: the $0 marginal lane, no key, no quota. */
export const DEFAULT_LANE = "pi/zcode/glm-5.3";

/** The fresh-eyes pass's legacy lane: direct HTTP via `<stateDir>/eye.json`. */
export const EYE_JSON_LANE = "eye.json";

/** Where the lane table lives — `<stateDir>/lanes.json`, beside the ledger. */
export function lanesPath(stateDir: string): string {
  return join(stateDir, "lanes.json");
}

/**
 * Where one Project's lane overrides live (v0.0.14, ADR 0010 §5) —
 * `<stateDir>/projects/<slug>/lanes.json`, the Project's own state tree.
 */
export function projectLanesPath(stateDir: string, projectSlug: string): string {
  return join(projectStateDir(stateDir, projectSlug), "lanes.json");
}

/** The fresh defaults — a fresh copy every call, never a shared mutable. */
export function defaultLanes(): Lanes {
  return { supervisor: DEFAULT_LANE, lead: DEFAULT_LANE, worker: DEFAULT_LANE, watch: DEFAULT_LANE, freshEyes: DEFAULT_LANE };
}

export type LanesResult =
  | { ok: true; lanes: Lanes; dispositionLanes: DispositionLanes; dispositionFallbackToWorker: boolean }
  | { ok: false; reason: string };

export interface ParsedLane {
  provider: string;
  model: string;
  thinking?: string;
}

/**
 * Splits a `provider/model[:thinking]` lane string into its provider, model,
 * and optional thinking level. Returns undefined for `eye.json` or any
 * malformed value (missing slash, empty parts, or whitespace).
 */
export function parseLane(value: string): ParsedLane | undefined {
  if (value === EYE_JSON_LANE || /\s/.test(value)) return undefined;
  const slash = value.indexOf("/");
  if (slash === -1) return undefined;
  const provider = value.slice(0, slash);
  const rest = value.slice(slash + 1);
  if (provider.trim() === "" || rest.trim() === "") return undefined;
  const colon = rest.lastIndexOf(":");
  const lastSep = Math.max(rest.lastIndexOf("\\"), rest.lastIndexOf("/"));
  if (colon === -1 || colon < lastSep) return { provider, model: rest };
  const model = rest.slice(0, colon);
  const thinking = rest.slice(colon + 1);
  if (model.trim() === "" || thinking.trim() === "") return undefined;
  return { provider, model, thinking };
}

/**
 * Validates one lane string: `provider/model` (or `provider/model:thinking`)
 * with non-empty parts and no whitespace, or `eye.json` for `freshEyes` alone.
 * Returns the error text, or undefined when the value is usable.
 */
export function laneError(name: LaneName, value: string): string | undefined {
  if (name === "freshEyes" && value === EYE_JSON_LANE) return undefined;
  const slash = value.indexOf("/");
  if (slash === -1) {
    return `lane ${name}="${value}" is not provider/model — name the model explicitly (never auto), or "eye.json" for freshEyes`;
  }
  if (parseLane(value) === undefined) {
    return `lane ${name}="${value}" must be provider/model with both halves non-empty and no whitespace`;
  }
  return undefined;
}

/**
 * Migrates retired `zcode/<model>[:<thinking>]` (ADR 0046) and legacy
 * `pi/zai/glm-<rest>[:<thinking>]` lanes onto the canonical Pi ZCode proxy
 * lane `pi/zcode/<lowercase-model>[:<thinking>]` (ADR 0055 §3). Every other
 * lane string returns unchanged.
 */
export function migrateLegacyZcodeLane(value: string): string {
  const parsed = parseLane(value);
  if (parsed === undefined) return value;
  if (parsed.provider === "zcode") {
    const backslash = parsed.model.indexOf("\\");
    const rawModel = (backslash === -1 ? parsed.model : parsed.model.slice(backslash + 1)).trim();
    if (rawModel === "") return value;
    const lowerModel = rawModel.toLowerCase();
    return parsed.thinking === undefined ? `pi/zcode/${lowerModel}` : `pi/zcode/${lowerModel}:${parsed.thinking}`;
  }
  if (parsed.provider === "pi" && /^zai\/glm-/i.test(parsed.model)) {
    const lowerModel = parsed.model.slice("zai/".length).toLowerCase();
    return parsed.thinking === undefined ? `pi/zcode/${lowerModel}` : `pi/zcode/${lowerModel}:${parsed.thinking}`;
  }
  return value;
}

// ---- per-dispatch provider-adaptive thinking effort (v0.5.0, ADR 0054 §4) ------------------

/**
 * The five reasoning-effort tiers a Lead may request per dispatch (`low` …
 * `max`) — canonical home is the zero-import leaf `./peer-thinking.ts`,
 * re-exported so this module stays the public seam: importing the tiers from
 * here would pull `./ledger-validation.ts` (via `./history-import.ts`, inside
 * this module's own import graph back through `./pi-home.ts`) into a cycle
 * whose evaluation reaches `roles-contract.ts` before its top-level consts
 * initialize. See `./peer-thinking.ts` for the full rationale.
 */
export { PEER_THINKING_LEVELS, resolveEffectivePeerThinking } from "./peer-thinking.ts";
export type { EffectivePeerThinkingResult, PeerThinkingLevel } from "./peer-thinking.ts";

/**
 * The provider-catalog slice the effort resolution reads: one provider's
 * models with their advertised `thinkingOptions`. Structural on purpose —
 * the daemon's `providers.listModels` reply, `ProviderCatalogEntry`, and the
 * surface's `ProviderEntry` all satisfy it without conversion.
 */
export interface LaneThinkingCatalogModel {
  id: string;
  thinkingOptions?: readonly { id: string }[] | null;
}

export interface LaneThinkingCatalogEntry {
  id?: string;
  provider?: string;
  models?: readonly LaneThinkingCatalogModel[] | null;
}

const SIBLING_TIER_SUFFIX = /^(.*)-(low|medium|high|xhigh|max)$/;

const SIBLING_LADDER_BASE: Record<PeerThinkingLevel, readonly PeerThinkingLevel[]> = {
  max: ["max", "xhigh", "high", "medium", "low"],
  xhigh: ["xhigh", "max", "high", "medium", "low"],
  high: ["high", "xhigh", "medium", "max", "low"],
  medium: ["medium", "high", "low", "xhigh", "max"],
  low: ["low", "medium", "high", "xhigh", "max"],
};

/** Maps legacy lane provider IDs (`claude-code`, `agy`) onto their canonical daemon catalog IDs. */
export function providerCatalogAlias(provider: string): string | undefined {
  return provider === "claude-code" ? "claude" : provider === "agy" ? "antigravity" : undefined;
}

/** Resolves a provider catalog entry, honoring canonical `claude-code`/`agy` aliases when exact entries are absent. */
export function findCatalogProviderEntry<T extends LaneThinkingCatalogEntry>(
  provider: string,
  providers?: readonly T[],
): { entry: T; catalogProvider: string } | undefined {
  if (providers === undefined || providers.length === 0) return undefined;
  const exact = providers.find((p) => (p.provider ?? p.id) === provider);
  if (exact !== undefined) return { entry: exact, catalogProvider: provider };
  const alias = providerCatalogAlias(provider);
  if (alias === undefined) return undefined;
  const aliased = providers.find((p) => (p.provider ?? p.id) === alias);
  return aliased === undefined ? undefined : { entry: aliased, catalogProvider: alias };
}

/** Finds a catalog model entry matching `model` directly or via stripped/provider-prefixed forms. */
export function findCatalogModel<M extends LaneThinkingCatalogModel>(
  provider: string,
  model: string,
  models?: readonly M[] | null,
): M | undefined {
  if (!Array.isArray(models)) return undefined;
  const strippedModel = model.replace(/^[^/]+\//, "");
  return models.find(
    (m) =>
      m.id === model ||
      `${provider}/${m.id}` === model ||
      m.id === `${provider}/${model}` ||
      m.id === strippedModel ||
      m.id.replace(/^[^/]+\//, "") === strippedModel,
  );
}

function splitSuffixBaseModel(model: string): { baseModel: string; tier: PeerThinkingLevel } | undefined {
  const strippedModel = model.replace(/^[^/]+\//, "");
  const match = SIBLING_TIER_SUFFIX.exec(strippedModel);
  if (match === null || match[1] === "") return undefined;
  const innerPrefix = model.slice(0, model.length - strippedModel.length);
  return { baseModel: `${innerPrefix}${match[1]}`, tier: match[2] as PeerThinkingLevel };
}

function findSuffixedBaseThinkingOptions(
  catalogProvider: string,
  model: string,
  models: readonly LaneThinkingCatalogModel[],
): { baseModel: string; tier: PeerThinkingLevel; thinkingOptions: readonly { id: string }[] } | undefined {
  const split = splitSuffixBaseModel(model);
  if (split === undefined) return undefined;
  const baseMeta = findCatalogModel(catalogProvider, split.baseModel, models);
  if (baseMeta === undefined || !Array.isArray(baseMeta.thinkingOptions) || baseMeta.thinkingOptions.length === 0) {
    return undefined;
  }
  return { baseModel: split.baseModel, tier: split.tier, thinkingOptions: baseMeta.thinkingOptions };
}

/**
 * Normalizes a legacy effort-suffixed lane `<provider>/<base>-<tier>` to
 * `<provider>/<base>:<tier>` when the lane has no `:thinking` suffix, its model
 * has no direct catalog match, and the live catalog advertises `<base>` with
 * `thinkingOptions` containing `<tier>` (ADR 0067). Passes through unchanged in
 * all other cases.
 */
export function normalizeLaneWithProviders(
  laneValue: string,
  providers?: readonly LaneThinkingCatalogEntry[],
): string {
  const parsed = parseLane(laneValue);
  if (parsed === undefined || parsed.thinking !== undefined) return laneValue;
  const found = findCatalogProviderEntry(parsed.provider, providers);
  if (found === undefined || !Array.isArray(found.entry.models)) return laneValue;
  if (findCatalogModel(found.catalogProvider, parsed.model, found.entry.models) !== undefined) return laneValue;
  const match = findSuffixedBaseThinkingOptions(found.catalogProvider, parsed.model, found.entry.models);
  if (match === undefined || !match.thinkingOptions.some((o) => o.id === match.tier)) return laneValue;
  return `${parsed.provider}/${match.baseModel}:${match.tier}`;
}

/** Projects a whole `Lanes` table through `normalizeLaneWithProviders` without mutating disk files. */
export function normalizeLanesWithProviders(
  lanes: Lanes,
  providers?: readonly LaneThinkingCatalogEntry[],
): Lanes {
  if (providers === undefined || providers.length === 0) return lanes;
  return {
    supervisor: normalizeLaneWithProviders(lanes.supervisor, providers),
    lead: normalizeLaneWithProviders(lanes.lead, providers),
    worker: normalizeLaneWithProviders(lanes.worker, providers),
    watch: normalizeLaneWithProviders(lanes.watch, providers),
    freshEyes: normalizeLaneWithProviders(lanes.freshEyes, providers),
  };
}

/** Projects a `DispositionLanes` map through `normalizeLaneWithProviders` without mutating disk files. */
export function normalizeDispositionLanesWithProviders(
  dispositionLanes: DispositionLanes,
  providers?: readonly LaneThinkingCatalogEntry[],
): DispositionLanes {
  if (providers === undefined || providers.length === 0) return dispositionLanes;
  const out: DispositionLanes = {};
  for (const key of DISPOSITION_LANE_KEYS) {
    const value = dispositionLanes[key];
    if (value !== undefined) out[key] = normalizeLaneWithProviders(value, providers);
  }
  return out;
}

function pickSupportedThinkingOption(
  options: readonly { id: string }[],
  requestedThinking: PeerThinkingLevel,
  configuredThinking: string | undefined,
): string {
  if (options.some((o) => o.id === requestedThinking)) return requestedThinking;
  // The nearest supported option — the Owner's configured suffix first for the
  // medium ladder, max first for xhigh; high next; the catalog's last word last.
  const supports = (tier: string | undefined) => tier !== undefined && options.some((o) => o.id === tier);
  return requestedThinking === "xhigh"
    ? (supports("max") ? "max" : supports("high") ? "high" : options[options.length - 1].id)
    : (supports(configuredThinking) ? configuredThinking! : supports("high") ? "high" : options[options.length - 1].id);
}

function resolveSiblingThinkingModel(
  provider: string,
  laneModel: string,
  strippedModel: string,
  requestedThinking: PeerThinkingLevel,
  models: readonly LaneThinkingCatalogModel[],
): string | undefined {
  const match = SIBLING_TIER_SUFFIX.exec(strippedModel);
  if (match === null || match[1] === "") return undefined;
  const [, baseModel, configuredTier] = match as unknown as [string, string, PeerThinkingLevel];
  const innerPrefix = laneModel.slice(0, laneModel.length - strippedModel.length);
  const expectedPrefix = `${baseModel}-`;
  const siblings: Partial<Record<PeerThinkingLevel, string>> = {};
  for (const candidate of models) {
    if (Array.isArray(candidate.thinkingOptions) && candidate.thinkingOptions.length > 0) continue;
    const candidateStripped = candidate.id.replace(/^[^/]+\//, "");
    if (!candidateStripped.startsWith(expectedPrefix)) continue;
    const tier = candidateStripped.slice(expectedPrefix.length);
    if ((PEER_THINKING_LEVELS as readonly string[]).includes(tier)) {
      siblings[tier as PeerThinkingLevel] = `${innerPrefix}${candidateStripped}`;
    }
  }
  if (Object.keys(siblings).length < 2) return undefined;
  const ladder =
    requestedThinking === "medium" || requestedThinking === "low"
      ? [requestedThinking, ...(requestedThinking === "medium" ? [configuredTier] : ["medium" as const, configuredTier]), ...SIBLING_LADDER_BASE[requestedThinking]]
      : [...SIBLING_LADDER_BASE[requestedThinking].slice(0, 3), configuredTier, ...SIBLING_LADDER_BASE[requestedThinking].slice(3)];
  const chosenTier = ladder.find((tier) => siblings[tier] !== undefined);
  return chosenTier === undefined ? undefined : `${provider}/${siblings[chosenTier]}`;
}

/**
 * Resolves one per-dispatch `thinking` override against the configured
 * `worker` lane and the provider model catalog (ADR 0054 §4, amended by
 * ADR 0062 and ADR 0067; the inverse of `sanitizeLaneWithProviders` — this
 * mapping never strips thinking):
 *
 * 1. Normalizes legacy `<provider>/<base>-<tier>` to `<provider>/<base>:<tier>`
 *    when the catalog advertises `<base>` with matching `thinkingOptions`.
 * 2. No override requested → the normalized (or configured) lane.
 * 3. Unknown model or unreachable catalog → the normalized (or configured) lane.
 * 4. A model with no `thinkingOptions` (`[]` / absent):
 *    a. Sibling effort models (ADR 0062): when `lane.model` ends in
 *       `-(low|medium|high|xhigh|max)` and the provider catalog advertises
 *       `>= 2` same-base fixed-effort siblings (`<base>-<tier>`), resolve to
 *       the matching same-base sibling via the nearest-tier ladder (never
 *       cross-family, no `:thinking` suffix).
 *    b. Single fixed-effort model (no siblings) → the configured lane verbatim.
 * 5. The catalog carries the requested tier in `thinkingOptions` →
 *    `<provider>/<model>:<tier>`.
 * 6. A non-empty `thinkingOptions` catalog without the requested tier → the
 *    nearest supported option, never a bare `<provider>/<model>`: `"medium"`
 *    lands on the Owner's configured suffix when the catalog carries it (else
 *    `"high"`, else the last option); `"xhigh"` lands on `"max"` (else
 *    `"high"`, else the last option); any other unsupported tier follows the
 *    medium ladder.
 *
 * Pure string work — no fs, no env — so the plugin server consults it at the
 * spawn and handoff call sites with the daemon catalog in hand.
 */
export function resolvePeerThinkingLane(
  configuredWorkerLane: string,
  requestedThinking: PeerThinkingLevel | undefined,
  providers?: readonly LaneThinkingCatalogEntry[],
): string {
  const normalizedLane = normalizeLaneWithProviders(configuredWorkerLane, providers);
  if (requestedThinking === undefined) return normalizedLane;
  const lane = parseLane(normalizedLane);
  if (lane === undefined) return normalizedLane;
  const found = findCatalogProviderEntry(lane.provider, providers);
  const models = found?.entry.models;
  if (models === undefined || models === null) return normalizedLane;
  const strippedModel = lane.model.replace(/^[^/]+\//, "");
  const meta = findCatalogModel(found!.catalogProvider, lane.model, models);
  if (meta === undefined) {
    if (lane.thinking === undefined) {
      const match = findSuffixedBaseThinkingOptions(found!.catalogProvider, lane.model, models);
      if (match !== undefined) {
        return `${lane.provider}/${match.baseModel}:${pickSupportedThinkingOption(match.thinkingOptions, requestedThinking, match.tier)}`;
      }
    }
    return normalizedLane;
  }
  const options = meta.thinkingOptions;
  if (!Array.isArray(options) || options.length === 0) {
    return resolveSiblingThinkingModel(lane.provider, lane.model, strippedModel, requestedThinking, models) ?? normalizedLane;
  }
  return `${lane.provider}/${lane.model}:${pickSupportedThinkingOption(options, requestedThinking, lane.thinking)}`;
}

type RawDispositionLanes = Partial<Record<DispositionLaneKey, string | null>>;

interface ParsedLanesFileEntries {
  entries: Partial<Record<LaneName, string>>;
  dispositionLanes: RawDispositionLanes;
  dispositionFallbackToWorker?: boolean;
}

/**
 * One lanes file's validated entries: absent file → no entries (never an
 * error); unparseable JSON, a non-object, a non-string lane, or an invalid
 * lane value is a named error — never a guessed default (the eye.json
 * discipline). Unknown keys are ignored (forward compatibility).
 */
function lanesEntries(path: string): ({ ok: true } & ParsedLanesFileEntries) | { ok: false; reason: string } {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { ok: true, entries: {}, dispositionLanes: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: `${path} is not valid JSON` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: `${path} must be a JSON object of the six lanes` };
  }
  const record = parsed as Record<string, unknown>;
  const entries: Partial<Record<LaneName, string>> = {};
  for (const name of LANE_NAMES) {
    const value = record[name];
    if (value === undefined) continue; // partial file: the layer below stands
    if (typeof value !== "string") {
      return { ok: false, reason: `${path}: lane ${name} must be a string` };
    }
    const error = laneError(name, value.trim());
    if (error !== undefined) return { ok: false, reason: `${path}: ${error}` };
    entries[name] = migrateLegacyZcodeLane(value.trim());
  }
  const dispositionLanes: RawDispositionLanes = {};
  if (record.dispositionLanes !== undefined) {
    if (typeof record.dispositionLanes !== "object" || record.dispositionLanes === null || Array.isArray(record.dispositionLanes)) {
      return { ok: false, reason: `${path}: dispositionLanes must be a JSON object` };
    }
    const rawDisp = record.dispositionLanes as Record<string, unknown>;
    for (const key of DISPOSITION_LANE_KEYS) {
      const value = rawDisp[key];
      if (value === undefined) continue;
      if (value === null) {
        dispositionLanes[key] = null;
        continue;
      }
      if (typeof value !== "string") {
        return { ok: false, reason: `${path}: dispositionLanes.${key} must be a string or null` };
      }
      const trimmed = value.trim();
      const error = laneError("worker", trimmed);
      if (error !== undefined) return { ok: false, reason: `${path}: dispositionLanes.${key}: ${error}` };
      dispositionLanes[key] = migrateLegacyZcodeLane(trimmed);
    }
  }
  let dispositionFallbackToWorker: boolean | undefined;
  if (record.dispositionFallbackToWorker !== undefined) {
    if (typeof record.dispositionFallbackToWorker !== "boolean") {
      return { ok: false, reason: `${path}: dispositionFallbackToWorker must be a boolean` };
    }
    dispositionFallbackToWorker = record.dispositionFallbackToWorker;
  }
  return {
    ok: true,
    entries,
    dispositionLanes,
    ...(dispositionFallbackToWorker !== undefined ? { dispositionFallbackToWorker } : {}),
  };
}

function mergeDispositionLanesLayer(base: DispositionLanes, overlay: RawDispositionLanes): DispositionLanes {
  const merged: DispositionLanes = { ...base };
  for (const key of DISPOSITION_LANE_KEYS) {
    const value = overlay[key];
    if (value === undefined) continue;
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

/**
 * Loads the lane table (v0.0.14, ADR 0010 §5): the machine file
 * `<stateDir>/lanes.json` over the five defaults, then — when `projectSlug`
 * names a Project — that Project's override file layered on top. An absent
 * file at either layer contributes nothing; a broken file at either layer is
 * a named error naming the file. Without a slug this is exactly the
 * v0.0.13 machine table.
 *
 * Also layers optional `dispositionLanes` (where a project `null` explicitly
 * clears an inherited machine key) and `dispositionFallbackToWorker` (default
 * `true`).
 */
export function loadLanes(stateDir: string, projectSlug?: string): LanesResult {
  const machine = lanesEntries(lanesPath(stateDir));
  if (!machine.ok) return machine;
  let lanes: Lanes = { ...defaultLanes(), ...machine.entries };
  let dispositionLanes = mergeDispositionLanesLayer({}, machine.dispositionLanes);
  let dispositionFallbackToWorker = machine.dispositionFallbackToWorker ?? true;
  if (projectSlug === undefined) return { ok: true, lanes, dispositionLanes, dispositionFallbackToWorker };
  const project = lanesEntries(projectLanesPath(stateDir, projectSlug));
  if (!project.ok) return project;
  dispositionLanes = mergeDispositionLanesLayer(dispositionLanes, project.dispositionLanes);
  if (project.dispositionFallbackToWorker !== undefined) {
    dispositionFallbackToWorker = project.dispositionFallbackToWorker;
  }
  const product = findProductByProject(stateDir, projectSlug);
  if (product === undefined) {
    lanes = { ...lanes, ...project.entries };
    return { ok: true, lanes, dispositionLanes, dispositionFallbackToWorker };
  }
  const { supervisor: _ignoredProjectSupervisor, ...memberLanes } = project.entries;
  const productEntries = lanesEntries(productLanesPath(stateDir, product.slug));
  if (!productEntries.ok) return productEntries;
  lanes = {
    ...lanes,
    ...memberLanes,
    ...(productEntries.entries.supervisor !== undefined ? { supervisor: productEntries.entries.supervisor } : {}),
  };
  return { ok: true, lanes, dispositionLanes, dispositionFallbackToWorker };
}

/**
 * The entries one file itself names — the seed persistence keeps. `loadLanes`
 * fills defaults; this drops them again, so a save writes only what was ever
 * explicitly set in THAT file (the eye.json retention invariant, per layer:
 * a lane a file never named — `freshEyes` included — must stay unnamed in it
 * after an unrelated write, a project save never materializes machine lanes
 * into the project file, and editing a standard lane never erases
 * `dispositionLanes` or `dispositionFallbackToWorker`).
 */
function explicitLanesFile(path: string): {
  lanes: Partial<Record<LaneName, string>>;
  dispositionLanes: RawDispositionLanes;
  dispositionFallbackToWorker?: boolean;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { lanes: {}, dispositionLanes: {} }; // absent or unreadable — loadLanes already named the broken case
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { lanes: {}, dispositionLanes: {} };
  }
  const record = parsed as Record<string, unknown>;
  const lanes: Partial<Record<LaneName, string>> = {};
  for (const name of LANE_NAMES) {
    const value = record[name];
    if (typeof value === "string") lanes[name] = migrateLegacyZcodeLane(value.trim());
  }
  const dispositionLanes: RawDispositionLanes = {};
  if (typeof record.dispositionLanes === "object" && record.dispositionLanes !== null && !Array.isArray(record.dispositionLanes)) {
    const rawDisp = record.dispositionLanes as Record<string, unknown>;
    for (const key of DISPOSITION_LANE_KEYS) {
      const value = rawDisp[key];
      if (value === null) dispositionLanes[key] = null;
      else if (typeof value === "string") dispositionLanes[key] = migrateLegacyZcodeLane(value.trim());
    }
  }
  const dispositionFallbackToWorker =
    typeof record.dispositionFallbackToWorker === "boolean" ? record.dispositionFallbackToWorker : undefined;
  return {
    lanes,
    dispositionLanes,
    ...(dispositionFallbackToWorker !== undefined ? { dispositionFallbackToWorker } : {}),
  };
}

function writeLanesFileObject(
  target: string,
  state: {
    lanes: Partial<Record<LaneName, string>>;
    dispositionLanes: RawDispositionLanes;
    dispositionFallbackToWorker?: boolean;
  },
): void {
  const out: Record<string, unknown> = { ...state.lanes };
  if (Object.keys(state.dispositionLanes).length > 0) {
    out.dispositionLanes = state.dispositionLanes;
  }
  if (state.dispositionFallbackToWorker !== undefined) {
    out.dispositionFallbackToWorker = state.dispositionFallbackToWorker;
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(out, null, 2)}\n`);
}

/**
 * Merges a partial lane table over the effective table and writes only the
 * lanes the TARGET file itself names plus the update — a single-lane set
 * never materializes the defaults (the eye.json retention invariant above).
 * Preserves any `dispositionLanes` / `dispositionFallbackToWorker` present in
 * the target file.
 * The target is the machine file, or — with `projectSlug` — the Project's
 * override file (v0.0.14): a project save reads the machine-merged effective
 * table but persists into the project file alone. A refused value writes
 * nothing. Returns the effective (merged over defaults) table on success.
 */
export function saveLanes(stateDir: string, update: Partial<Record<LaneName, string>>, projectSlug?: string): LanesResult {
  const current = loadLanes(stateDir, projectSlug);
  if (!current.ok) return current;
  const next = { ...current.lanes };
  const trimmed: Partial<Record<LaneName, string>> = {};
  for (const name of LANE_NAMES) {
    const value = update[name];
    if (value === undefined) continue;
    const error = laneError(name, value.trim());
    if (error !== undefined) return { ok: false, reason: error };
    trimmed[name] = migrateLegacyZcodeLane(value.trim());
  }
  const product = projectSlug !== undefined ? findProductByProject(stateDir, projectSlug) : undefined;
  if (projectSlug !== undefined && product !== undefined) {
    if (trimmed.supervisor !== undefined) {
      const prodTarget = productLanesPath(stateDir, product.slug);
      const prodPersisted = explicitLanesFile(prodTarget);
      prodPersisted.lanes.supervisor = trimmed.supervisor;
      next.supervisor = trimmed.supervisor;
      writeLanesFileObject(prodTarget, prodPersisted);
    }
    const memberNames = LANE_NAMES.filter((name) => name !== "supervisor" && trimmed[name] !== undefined);
    if (memberNames.length > 0) {
      const projTarget = projectLanesPath(stateDir, projectSlug);
      const projPersisted = explicitLanesFile(projTarget);
      for (const name of memberNames) {
        const value = trimmed[name]!;
        next[name] = value;
        projPersisted.lanes[name] = value;
      }
      writeLanesFileObject(projTarget, projPersisted);
    }
    return {
      ok: true,
      lanes: next,
      dispositionLanes: current.dispositionLanes,
      dispositionFallbackToWorker: current.dispositionFallbackToWorker,
    };
  }
  const target = projectSlug === undefined ? lanesPath(stateDir) : projectLanesPath(stateDir, projectSlug);
  const persisted = explicitLanesFile(target);
  for (const name of LANE_NAMES) {
    const value = trimmed[name];
    if (value === undefined) continue;
    next[name] = value;
    persisted.lanes[name] = value;
  }
  writeLanesFileObject(target, persisted);
  return {
    ok: true,
    lanes: next,
    dispositionLanes: current.dispositionLanes,
    dispositionFallbackToWorker: current.dispositionFallbackToWorker,
  };
}

/**
 * Updates optional per-disposition worker lane overrides (`dispositionLanes`)
 * and/or the 429 fallback toggle (`dispositionFallbackToWorker`) in the
 * machine `lanes.json` (when `projectSlug` is omitted) or the Project's
 * override file. Setting an entry to `null` clears inheritance: on a Project
 * file, it writes `null` when the machine file defines that key, or deletes
 * the key when the machine file does not.
 */
export function saveDispositionLanes(
  stateDir: string,
  update: { lanes?: DispositionLanesUpdate; fallbackToWorker?: boolean },
  projectSlug?: string,
): LanesResult {
  const current = loadLanes(stateDir, projectSlug);
  if (!current.ok) return current;
  const machine = projectSlug !== undefined ? lanesEntries(lanesPath(stateDir)) : undefined;
  if (machine !== undefined && !machine.ok) return machine;
  const machineDisp = machine !== undefined ? mergeDispositionLanesLayer({}, machine.dispositionLanes) : {};
  const machineFallback = machine?.dispositionFallbackToWorker ?? true;

  const validated: DispositionLanesUpdate = {};
  if (update.lanes !== undefined) {
    for (const key of DISPOSITION_LANE_KEYS) {
      const value = update.lanes[key];
      if (value === undefined) continue;
      if (value === null) {
        validated[key] = null;
        continue;
      }
      const trimmed = value.trim();
      const error = laneError("worker", trimmed);
      if (error !== undefined) return { ok: false, reason: `dispositionLanes.${key}: ${error}` };
      validated[key] = migrateLegacyZcodeLane(trimmed);
    }
  }

  const target = projectSlug === undefined ? lanesPath(stateDir) : projectLanesPath(stateDir, projectSlug);
  const persisted = explicitLanesFile(target);
  const nextDisp = { ...persisted.dispositionLanes };
  for (const key of DISPOSITION_LANE_KEYS) {
    const value = validated[key];
    if (value === undefined) continue;
    if (value === null) {
      if (projectSlug !== undefined && machineDisp[key] !== undefined) nextDisp[key] = null;
      else delete nextDisp[key];
    } else {
      nextDisp[key] = value;
    }
  }
  persisted.dispositionLanes = nextDisp;

  if (update.fallbackToWorker !== undefined) {
    if (projectSlug === undefined) {
      if (update.fallbackToWorker === true) delete persisted.dispositionFallbackToWorker;
      else persisted.dispositionFallbackToWorker = false;
    } else if (update.fallbackToWorker === machineFallback) {
      delete persisted.dispositionFallbackToWorker;
    } else {
      persisted.dispositionFallbackToWorker = update.fallbackToWorker;
    }
  }

  writeLanesFileObject(target, persisted);
  return loadLanes(stateDir, projectSlug);
}

// ---- the headless tool-less runner ------------------------------------------------------

/** One provider family's exact invocation — command plus the flags that keep the pass tool-less. */
export interface LaneCliInvocation {
  command: string;
  args: string[];
}

/**
 * The OpenCode lane's tool-less permission set (v0.0.32, ADR 0019 §2),
 * injected as `OPENCODE_CONFIG_CONTENT`. Zen free models require the read
 * schema, so read asks for permission while every other tool is denied.
 * Non-interactive `--standalone` without `--auto` rejects those read asks;
 * the prompt on stdin remains the whole material.
 */
export const TOOLLESS_OPENCODE_CONFIG = JSON.stringify({
  permission: {
    "*": "deny",
    external_directory: "deny",
    doom_loop: "deny",
    question: "deny",
    edit: "deny",
    write: "deny",
    bash: "deny",
    read: { "*": "ask" },
  },
});

/**
 * Maps a lane string to its headless tool-less CLI invocation. `pi`,
 * `copilot`, `claude`, and `opencode` are the families with a verified
 * tool-less form; anything else (including `eye.json` and bare providers) has
 * none — undefined, never an improvised command with tools on.
 */
export function laneCliInvocation(lane: string): LaneCliInvocation | undefined {
  const parsed = parseLane(lane);
  if (parsed === undefined) return undefined;
  const { provider, model, thinking } = parsed;
  switch (provider) {
    case "pi":
      return {
        command: "pi",
        args: [
          "--print",
          "--no-session",
          "--no-tools",
          "--no-extensions",
          "--no-skills",
          "--no-context-files",
          "--model",
          model,
          "--thinking", thinking ?? "off",
        ],
      };
    case "copilot":
      return { command: "copilot", args: ["-s", "--model", model, "--reasoning-effort", thinking ?? "medium"] };
    case "claude":
      return {
        command: "claude",
        args: ["-p", "--model", model, "--tools", "", ...(thinking === undefined ? [] : ["--effort", thinking])],
      };
    case "opencode":
      return {
        command: "opencode",
        args: [
          "run",
          "--standalone",
          "-m",
          model.includes("/") ? model : `opencode/${model}`,
          ...(thinking === undefined ? [] : ["--variant", thinking]),
        ],
      };
    default:
      return undefined;
  }
}

/**
 * One lane CLI invocation — the seam tests fake (the real one spawns the
 * lane's command with the prompt on stdin). `command` records which family
 * ran; `cwd` is the pass's empty scratch dir; `timeoutMs` kills a hanging CLI
 * mid-flight; `env` carries the extra environment a family needs — a `pi`
 * lane's clean `PI_CODING_AGENT_DIR` (v0.0.16, ADR 0011), an `opencode`
 * lane's `TOOLLESS_OPENCODE_CONFIG` plus `CI=1` (v0.0.18) — and is undefined
 * for every other family, which inherit the parent environment unchanged.
 */
export type LaneCliRunner = (input: {
  command: string;
  args: string[];
  cwd: string;
  stdin: string;
  timeoutMs: number;
  env?: Record<string, string> | undefined;
}) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;

/**
 * The lane's whole availability surface: its CLI answers `--version` (the
 * copilot amendment-2 precedent — the CLI carries its own auth, there is no
 * key file). `contract_set` fails fast on a false here. Unknown lanes
 * are unavailable by construction.
 */
export function laneCliAvailable(lane: string): boolean {
  const invocation = laneCliInvocation(lane);
  if (invocation === undefined) return false;
  const probe = spawnSync(invocation.command, ["--version"], { encoding: "utf8", timeout: 15_000 });
  return probe.status === 0;
}

/**
 * One headless tool-less lane invocation, shared by the Watch and
 * the Fresh-eyes CLI path (the runCopilot discipline, generalized): scratch
 * cwd, prompt on stdin, SIGKILL at the deadline, stderr squashed into the
 * error. A nonzero exit names the command; a blown deadline flags
 * `budgetExceeded` so the caller spends no second try.
 *
 * A `pi/<model>` lane additionally runs inside the clean headless Pi harness
 * home (v0.0.16, ADR 0011): `PI_CODING_AGENT_DIR` is provisioned —
 * idempotently, before the scratch cwd exists — at `<stateDir>/pi-agent/headless`
 * so `pi --print` never resolves the operator's user packages or reads
 * `~/.pi/agent/APPEND_SYSTEM.md` (on top of the argv's own `--no-extensions
 * --no-skills --no-context-files` flags). An `opencode/<model>` lane runs
 * with tools fenced by permissions and headless rejection (ADR 0019 §2):
 * `OPENCODE_CONFIG_CONTENT` carries TOOLLESS_OPENCODE_CONFIG, `--auto` is
 * omitted, and `CI=1` keeps permission asks non-interactive,
 * independent of any `stateDir`. Every other lane, and a pi caller without a
 * `stateDir`, inherits the parent environment, exactly as before.
 */
export async function runLaneCli(input: {
  lane: string;
  stdin: string;
  timeoutMs: number;
  runner?: LaneCliRunner | undefined;
  /** The factory state directory naming the headless Pi harness home a `pi` lane runs under. */
  stateDir?: string | undefined;
  /** Hermetic override (tests): the operator Pi agent home shared state symlinks back to — default `<homedir>/.pi/agent`. */
  sourceAgentDir?: string | undefined;
  /** Hermetic override (tests): the home `sourceAgentDir` lives under — `<userHome>/.pi/agent`; ignored when `sourceAgentDir` is set. */
  userHome?: string | undefined;
}): Promise<{ ok: true; stdout: string } | { ok: false; error: string; budgetExceeded: boolean }> {
  const invocation = laneCliInvocation(input.lane);
  if (invocation === undefined) {
    return {
      ok: false,
      error: `lane "${input.lane}" has no headless tool-less CLI form — use pi/<model>, copilot/<model>, claude/<model>, opencode/<model>, or "eye.json" for freshEyes`,
      budgetExceeded: false,
    };
  }
  const sourceAgentDir =
    input.sourceAgentDir ?? (input.userHome !== undefined ? join(input.userHome, ".pi", "agent") : undefined);
  const provider = parseLane(input.lane)?.provider;
  const env: Record<string, string> | undefined =
    provider === "pi" && input.stateDir !== undefined
      ? { PI_CODING_AGENT_DIR: provisionPiAgentHome({ stateDir: input.stateDir, role: "headless", sourceAgentDir }) }
      : provider === "opencode"
        ? { OPENCODE_CONFIG_CONTENT: TOOLLESS_OPENCODE_CONFIG, CI: "1" }
        : undefined;
  const cwd = mkdtempSync(join(tmpdir(), "factory-lane-"));
  try {
    const run = input.runner ?? spawnLaneCli;
    const result = await run({ command: invocation.command, args: invocation.args, cwd, stdin: input.stdin, timeoutMs: input.timeoutMs, env });
    if (result.timedOut) {
      return { ok: false, error: `the ${invocation.command} CLI outlasted its deadline`, budgetExceeded: true };
    }
    if (result.code !== 0) {
      const detail = result.stderr.replace(/\s+/g, " ").trim().slice(0, 140);
      return {
        ok: false,
        error: `${invocation.command} CLI exited ${result.code ?? "signal"}${detail === "" ? "" : `: ${detail}`}`,
        budgetExceeded: false,
      };
    }
    return { ok: true, stdout: provider === "opencode" ? stripAnsiEscapes(result.stdout) : result.stdout };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/**
 * Strips ANSI escape sequences (CSI `\x1b[…m` controls and OSC `\x1b]… BEL
 * title strings) from the opencode CLI's stdout — its pretty-printing must
 * never reach a downstream strict parser (the eye's CONCERN/CLEAR line, the
 * watch's five `name: number` lines). The opencode path alone: the other
 * families' output rides byte-identical.
 */
function stripAnsiEscapes(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "");
}

/** The real runner: the lane's command with its argv, prompt on stdin, killed at the deadline. */
function spawnLaneCli(input: {
  command: string;
  args: string[];
  cwd: string;
  stdin: string;
  timeoutMs: number;
  env?: Record<string, string> | undefined;
}): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(input.command, input.args, {
      cwd: input.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(input.env ?? {}) },
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, input.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + String(err), timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    child.stdin.on("error", () => {}); // a closed stdin pipe must not sink the pass
    child.stdin.end(input.stdin);
  });
}
