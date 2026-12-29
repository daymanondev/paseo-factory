import { resolveRoleSkillsForProject, SLP_ROLE_SKILLS } from "./core/skill-hub.ts";
import { resolveProjectHelperMcpRoster, resolveRoleScopedMcpServers, syncHelperMcps } from "./core/helper-mcp-sync.ts";
import { buildRoleKickoffPrompt, renderPeerSkillScope } from "./core/roles-contract.ts";
import { restoreLegacyUiEnvironment } from "./core/companion-tools.ts";
import { resolveRoleLane } from "./provider-lanes.ts";
/**
 * The role-contract layer (v0.0.14, ADR 0010 §1–§2/§6; v0.0.26, ADR 0016 §1/§3;
 * v0.0.27, ADR 0017 §2): additive injection of the `Supervisor`, `Lead`, and
 * working-`Agent` role contracts, `Correlation token` issuance/association,
 * `paseo_factory` MCP bridge wiring, Layer-1 provider execution fences across
 * all 7 providers (`opencode`, `claude`, `codex`, `pi`, `copilot`, `omp`,
 * `antigravity`), and deterministic seat recognition by native role provider
 * id (`factory-supervisor`, `factory-lead`, `factory-peer`).
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { provisionAgyPlugin, ensureFactoryBinScripts } from "./core/agy-home.ts";
import { FactoryError } from "./core/errors.ts";
import { agentSwitchLaunch } from "./agent-switch.ts";
import { resolveCodexHomeForSlot } from "./core/account-pool.ts";
import { CorrelationRegistry } from "./core/correlations.ts";
import { normalizeLaneWithProviders, parseLane } from "./core/lanes.ts";
import type { LaneThinkingCatalogEntry } from "./core/lanes.ts";
import { projectStateDir, resolveOrBootstrapProject, resolveProject } from "./core/project.ts";
import { parseLedgerJsonl } from "./core/ledger-validation.ts";
import { projectTask } from "./core/task-state.ts";
import { readProjectSettings } from "./core/project-settings.ts";
import { discoverRepoSkills } from "./core/repo-capabilities.ts";
import { isDesktopControlTool } from "./core/choke.ts";
import { resolveStoreReleaseCapability } from "./core/store-release-capability.ts";
import type { StoreReleaseCapability } from "./core/store-release-capability.ts";
import { buildKickoffProductTopology, buildLinkedSiblingManifest } from "./core/product-contracts.ts";
import { formatLinkedProjectsBlock } from "./core/peer-prompt.ts";
import type { KickoffProductTopology } from "./core/preflight.ts";
import { DESIGN_LEAD_CONTRACT_SENTINEL, renderDesignLeadContract } from "./core/design-lead.ts";
import { findProductByProject, listProductRegistrations, readProductRegistration, writeProductRegistration } from "./core/products.ts";
import { isReviveInFlight, listRevivablePeerRecords, readRevivableSeat } from "./core/revivable-seats.ts";
import type { RevivableSeatRecord } from "./core/revivable-seats.ts";
import { provisionPiAgentHome } from "./core/pi-home.ts";
import {
  FOOTER_MARK,
  ROLE_SKILL_INDEX,
  SEAT_TITLES,
  renderRoleContract,
  renderSeatBootstrapPrompt,
} from "./core/roles-contract.ts";
import type { ProjectIdentity, RoleName, SeatBootstrapInput, SeatName } from "./core/roles-contract.ts";
import type { PeerDisposition } from "./core/events.ts";
import { ensureProjectRegistered, listProjectRegistrations, readProjectRegistration } from "./projects.ts";
import {
  clearProductMemberSupervisors,
  resolveSupervisorBinding,
  selfHealProjectSupervisorIfStale,
  writeNormalizedProjectRegistration,
} from "./seat-binding.ts";
import { parseTaskWorktreePath } from "../shared/worktree-shape.mjs";

export { ROLE_SKILL_INDEX, SEAT_TITLES } from "./core/roles-contract.ts";
export type { ProjectIdentity, RoleName, SeatBootstrapInput, SeatName } from "./core/roles-contract.ts";

export const FORBIDDEN_PASEO_TOOLS = [
  "Task",
  "mcp__paseo__create_agent",
  "mcp__paseo__kill_agent",
  "mcp__paseo__archive_agent",
  "mcp__paseo__send_agent_prompt",
  "mcp__paseo__update_agent",
] as const;

export const CLAUDE_SEAT_WRITE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function pathsMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (resolve(a) === resolve(b)) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

// ---- the role contracts (the system-prompt channel) ----------------------------------------

/**
 * Resolves effective Supervisor Store Release capability: when `projectSlug`
 * belongs to a Multi-Repo Product, aggregates capability across all Product
 * members so a mobile Member unlocks `supervisorTier: "full"` for the shared
 * Product Supervisor (ADR 0085).
 */
export function resolveEffectiveSupervisorStoreReleaseCapability(
  stateDir: string | undefined,
  projectSlug: string,
  projectRoot: string,
): StoreReleaseCapability {
  if (stateDir !== undefined && stateDir.trim() !== "" && projectSlug.trim() !== "") {
    const product = findProductByProject(stateDir, projectSlug);
    if (product !== undefined) {
      const caps = product.members.map((member) => {
        const reg = readProjectRegistration(stateDir, member.slug);
        const root = reg?.root ?? (member.slug === projectSlug ? projectRoot : "");
        return resolveStoreReleaseCapability({
          projectRoot: root,
          stateDir,
          projectSlug: member.slug,
        });
      });
      const isMobile = caps.some((c) => c.isMobile);
      const isActive = caps.some((c) => c.isActive);
      const activeCap = caps.find((c) => c.isActive);
      const supervisorTier = caps.some((c) => c.supervisorTier === "full")
        ? "full"
        : caps.some((c) => c.supervisorTier === "off-hint")
          ? "off-hint"
          : "hidden";
      return {
        isMobile,
        mode: activeCap?.mode ?? "off",
        isActive,
        leadEnabled: isActive,
        supervisorTier,
      };
    }
  }
  return resolveStoreReleaseCapability({
    projectRoot,
    stateDir,
    projectSlug,
  });
}

function formatLiveProductTopologyBlock(role: "supervisor" | "lead", projectSlug: string, topo: KickoffProductTopology): string {
  const formatMember = (m: KickoffProductTopology["members"][number], prefix: string): string => {
    const roleLabel = m.role ? `role=${m.role}, ` : "";
    const depsLabel = m.dependsOn.length > 0 ? m.dependsOn.join(",") : "none";
    const headLabel = m.headSha ? m.headSha.slice(0, 7) : "unborn";
    const contractsLabel = m.contractPaths.length > 0 ? m.contractPaths.join(", ") : "(none)";
    const primaryTag = m.isPrimary ? " [primary]" : "";
    return `- ${prefix} ${m.slug}${primaryTag}: ${roleLabel}dependsOn=[${depsLabel}], root=${m.root}, head=${headLabel}, contracts=[${contractsLabel}]`;
  };
  if (role === "supervisor") {
    return [
      `## Product Topology (${topo.slug} · rev ${topo.topologyRevision})`,
      `- Product: ${topo.name} (${topo.slug}), primaryProject=${topo.primaryProject}`,
      ...topo.members.map((m) => formatMember(m, "Member")),
    ].join("\n");
  }
  const siblings = topo.members.filter((m) => m.slug !== projectSlug);
  return [
    `## Linked Projects (Read-Only Contracts — ${topo.slug} · rev ${topo.topologyRevision})`,
    `- Product: ${topo.name} (${topo.slug}), primaryProject=${topo.primaryProject}`,
    ...(siblings.length > 0
      ? siblings.map((m) => formatMember(m, "Sibling"))
      : ["- (No sibling members configured yet)"]),
  ].join("\n");
}

/** The role law each seat runs under — appended to `config.systemPrompt`, never written to disk. */
export function renderSeatContract(
  seat: SeatName,
  project: ProjectIdentity,
  options?: { stateDir?: string; storeRelease?: StoreReleaseCapability },
): string {
  const storeRelease =
    options?.storeRelease ??
    (seat === "supervisor"
      ? resolveEffectiveSupervisorStoreReleaseCapability(options?.stateDir, project.slug, project.root)
      : resolveStoreReleaseCapability({
          projectRoot: project.root,
          stateDir: options?.stateDir,
          projectSlug: project.slug,
        }));
  return renderRoleContract(seat, { factoryCmd: "factory", project, storeRelease });
}

/** The working Agent's law — appended to its task-worktree agent's system prompt. */
export function renderAgentContract(task: string, slug: string, disposition?: PeerDisposition): string {
  return renderRoleContract("agent", {
    factoryCmd: "factory",
    project: { root: "", slug },
    task,
    ...(disposition !== undefined ? { disposition } : {}),
  });
}

// ---- the bootstrap orientation (the initial-prompt channel) --------------------------------

/** The seat's bootstrap message — resolved paths, day-one commands, the skill footer. */
export function renderSeatBootstrap(input: SeatBootstrapInput): string {
  return renderSeatBootstrapPrompt(input);
}

// ---- the Agent tab titles (v0.0.31, ADR 0017 §2/§5) -----------------------------------------

/** The working Agent's tab title inside its Task worktree Workspace — `Peer · <Task>`. */
export function formatPeerAgentTitle(task: string): string {
  return `Peer · ${task}`;
}

/** The cap on a Peer worktree Workspace title's summary clause (ADR 0017 §5). */
const PEER_TITLE_SUMMARY_CAP = 56;

/** The ellipsis appended when the summary clause is truncated. */
const PEER_TITLE_ELLIPSIS = "…";

/**
 * The first clause of a `contract.description` — the text before the earliest
 * of the clause separators (`—`, `. `, `: `, `; `), trimmed and capped at 56
 * characters (appending `…` when truncated). An absent or whitespace-only
 * description yields no clause at all.
 */
function firstSummaryClause(description: string | undefined): string {
  if (typeof description !== "string") return "";
  const separators = ["—", ". ", ": ", "; "];
  let cut = description.length;
  for (const separator of separators) {
    const index = description.indexOf(separator);
    if (index >= 0 && index < cut) cut = index;
  }
  const clause = description.slice(0, cut).trim();
  if (clause === "") return "";
  return clause.length > PEER_TITLE_SUMMARY_CAP
    ? `${clause.slice(0, PEER_TITLE_SUMMARY_CAP)}${PEER_TITLE_ELLIPSIS}`
    : clause;
}

/**
 * The Task worktree Workspace's sidebar title (ADR 0017 §5): `Peer · <Task> —
 * <short summary>` from the contract description's first clause, or just
 * `Peer · <Task>` when no usable clause exists — never the `<project-slug>` hash.
 */
export function formatPeerWorkspaceTitle(task: string, description?: string): string {
  const summary = firstSummaryClause(description);
  return summary === "" ? formatPeerAgentTitle(task) : `${formatPeerAgentTitle(task)} — ${summary}`;
}

/** Read acknowledged Contracts without opening a second writable ledger. */
function peerSkillContext(stateDir: string, projectSlug: string, task?: string, userHome?: string, projectRoot?: string) {
  const root = readProjectRegistration(stateDir, projectSlug)?.root ?? projectRoot;
  const path = join(stateDir, "projects", projectSlug, "ledger.jsonl");
  const read = existsSync(path) ? parseLedgerJsonl(readFileSync(path, "utf8")) : undefined;
  if (read?.corrupt !== undefined) throw new Error(`cannot resolve Peer skills: ${read.corrupt}`);
  const contract = task && read?.events ? projectTask(read.events, task).contract : undefined;
  const configuredPacks = readProjectSettings(stateDir, projectSlug).skillPacks;
  const context = { stateDir, projectRoot: root, userHome, configuredPacks, contractSkills: contract?.skills };
  return { ...context, contract, skills: resolveRoleSkillsForProject({ ...context, role: "peer" }) };
}

function resolveEffectivePeerDisposition(
  role: RoleName,
  peerContext: { contract?: { disposition?: PeerDisposition } } | undefined,
  task?: string,
): PeerDisposition | undefined {
  if (role !== "agent") return undefined;
  if (peerContext?.contract !== undefined) return peerContext.contract.disposition ?? "engineer";
  return task === undefined ? "engineer" : undefined;
}

// ---- the PASEO_FACTORY_* env channel -------------------------------------------------------

/**
 * The env vars one role's shells carry (the session_open channel — re-applied
 * on every launch). Since v0.0.16 (ADR 0011) this is also the provisioning
 * seam for the role's isolated Pi harness home: the call materializes
 * shared role home (or Task Peer home beneath its Project) on demand (idempotently — the provisioner's
 * law) and returns it as `PI_CODING_AGENT_DIR`, so every pi-lane seat and
 * working agent runs inside the clean room instead of the operator's global
 * `~/.pi/agent`. `userHome` overrides the operator home the shared-state
 * symlinks point back at (default `<homedir()>`; hermetic tests pass a fake).
 */
export function factoryEnvFor(
  role: RoleName,
  input: { stateDir: string; project: ProjectIdentity; task?: string; correlationId?: string; userHome?: string; environment?: Record<string, string>; provider?: string; worktreeRoot?: string },
): Record<string, string> {
  ensureFactoryBinScripts(input.stateDir);
  const environment = restoreLegacyUiEnvironment({ ...process.env, ...input.environment });
  const peerContext = role === "agent" ? peerSkillContext(input.stateDir, input.project.slug, input.task, input.userHome, input.project.root) : undefined;
  const effectiveDisposition = resolveEffectivePeerDisposition(role, peerContext, input.task);
  const effectiveRoot =
    peerContext?.projectRoot ??
    (input.project.root.trim() !== ""
      ? input.project.root
      : input.project.slug.trim() !== ""
        ? (readProjectRegistration(input.stateDir, input.project.slug)?.root ?? "")
        : "");
  const roleHome = provisionPiAgentHome({
    stateDir: input.stateDir,
    role,
    ...(effectiveRoot.trim() !== "" || input.project.slug.trim() !== ""
      ? { project: { root: effectiveRoot, slug: input.project.slug } }
      : {}),
    ...(input.worktreeRoot !== undefined && input.worktreeRoot.trim() !== ""
      ? { worktreeRoot: input.worktreeRoot }
      : {}),
    ...(peerContext ? {
      task: input.task, configuredPacks: peerContext.configuredPacks, contractSkills: peerContext.contractSkills,
      ...(effectiveDisposition !== undefined ? { disposition: effectiveDisposition } : {}),
    } : {}),
    sourceAgentDir: join(input.userHome ?? homedir(), ".pi", "agent"),
    helperMcpSources: { userHome: input.userHome ?? homedir() },
  });
  const env: Record<string, string> = {
    PASEO_FACTORY_SEAT: role,
    PASEO_FACTORY_PROJECT: input.project.slug,
    PASEO_FACTORY_STATE_DIR: input.stateDir,
    PI_CODING_AGENT_DIR: roleHome,
  };
  if (role === "supervisor" && input.project.slug.trim() !== "") {
    const product = findProductByProject(input.stateDir, input.project.slug);
    if (product !== undefined) {
      env.PASEO_FACTORY_PRODUCT = product.slug;
    }
  }
  if (input.project.root !== "") env.PASEO_FACTORY_PROJECT_ROOT = input.project.root;
  if (input.task !== undefined) env.PASEO_FACTORY_TASK = input.task;
  if (role === "agent" && effectiveDisposition !== undefined) {
    env.PASEO_FACTORY_DISPOSITION = effectiveDisposition;
  }
  if (input.correlationId !== undefined && input.correlationId !== "") {
    env.PASEO_FACTORY_CORRELATION = input.correlationId;
  }
  return env;
}

// The before("agent.create") request slice — the SDK's shape restated locally
// so the pure function stays testable without a server.
export interface AgentCreateRequest {
  config: {
    provider?: string;
    thinkingOptionId?: string;
    cwd: string;
    title?: string | null;
    systemPrompt?: string;
    modeId?: string;
    featureValues?: Record<string, unknown>;
    providerOptions?: Record<string, unknown>;
    mcpServers?: Record<string, unknown>;
    toolPolicy?: {
      preapproved?: Array<
        | { kind?: "mcp"; server: string; tool: string }
        | { kind: "tool"; name: string }
      >;
      unmatched?: "ask" | "deny";
      denyMessage?: string;
    };
  };
  env?: Record<string, string>;
  labels?: Record<string, string>;
  metadata?: Record<string, unknown>;
}

// ---- deterministic seat identity by provider id (v0.0.27, ADR 0017 §2) ----------------------

/**
 * The canonical native Paseo role provider ids (ADR 0017 §2): one provider per
 * factory role, reconciled into `<paseoHome>/config.json` by the role-provider
 * reconciler (`src/role-providers.ts`). This table is the plugin-side
 * recognition map only — the provider definitions live with the reconciler.
 */
export const FACTORY_SEAT_PROVIDER_IDS: Readonly<Record<RoleName, string>> = {
  supervisor: "factory-supervisor",
  lead: "factory-lead",
  agent: "factory-peer",
};

const FACTORY_ROLE_BY_PROVIDER_ID: Readonly<Partial<Record<string, RoleName>>> = {
  "factory-supervisor": "supervisor",
  "factory-lead": "lead",
  "factory-peer": "agent",
  "factory-agent": "agent",
};

/**
 * The deterministic seat recognition (ADR 0017 §2): `factory-supervisor` →
 * `supervisor`, `factory-lead` → `lead`, `factory-peer` / `factory-agent` →
 * `agent` — straight from the provider id, regardless of title or labels.
 * Accepts the bare provider id or a `provider/model` form; anything else is
 * undefined, never a guess.
 */
export function inferRoleFromProviderId(provider: unknown): RoleName | undefined {
  if (typeof provider !== "string") return undefined;
  return FACTORY_ROLE_BY_PROVIDER_ID[provider.trim().split("/")[0] ?? ""];
}

// ---- Supervisor candidates (v0.6.1, ADR 0057 §5) ---------------------------------------------

/** The agent slice the Supervisor-candidate predicate reads — plain data, no SDK types. */
export interface SupervisorCandidateAgent {
  provider?: string | null;
  labels?: Record<string, string> | null;
  model?: string | null;
}

/**
 * Whether a live agent in the Project's workspace is a Supervisor candidate
 * (v0.6.1, ADR 0057 §5) — any ONE of three arms suffices:
 *
 *   1. it was started on the `factory-supervisor` role provider (the
 *      `Supervisor (Factory)` picker row);
 *   2. it carries `seat: supervisor` labels;
 *   3. it was opened from Paseo's own picker on the Supervisor lane's
 *      provider/model — family match, and model match when both are known.
 *
 * A Lead or Peer identity (by provider, seat label, or task label) is never a
 * candidate, whatever its provider family. The workspace fence itself is the
 * caller's law — this predicate answers identity only.
 */
export function isSupervisorCandidate(
  agent: SupervisorCandidateAgent,
  input: { stateDir: string; slug: string; providers?: readonly LaneThinkingCatalogEntry[] },
): boolean {
  const labels = agent.labels ?? {};
  if (typeof labels.factoryInternal === "string" && labels.factoryInternal.trim() !== "") return false;
  const provider = typeof agent.provider === "string" ? agent.provider.trim() : "";
  const inferred = inferRoleFromProviderId(provider);
  if (inferred === "supervisor") return true; // arm 1
  if (inferred === "lead" || inferred === "agent") return false; // another seat's identity
  if (labels.seat === "supervisor") return true; // arm 2
  if (labels.seat === "lead" || labels.task !== undefined) return false; // a Lead or task-bound Peer
  // Arm 3 — the picker on the Supervisor lane's provider/model.
  const lane = resolveRoleLane(input.stateDir, input.slug, "supervisor");
  const normalizedLane = lane !== undefined ? normalizeLaneWithProviders(lane, input.providers) : undefined;
  const parsed = normalizedLane !== undefined ? parseLane(normalizedLane) : undefined;
  if (parsed === undefined || provider === "") return false;
  const familyOf = (value: string): string => value.split("/")[0]?.trim().toLowerCase() ?? "";
  if (familyOf(provider) !== familyOf(parsed.provider)) return false;
  // The model must match when it is knowable: from the daemon's model field, or
  // embedded in the provider id itself (`<family>/<model>` picker providers).
  const bare = (value: string): string => value.replace(/^[^/]+\//, "");
  const agentModel =
    typeof agent.model === "string" && agent.model.trim() !== ""
      ? agent.model
      : provider.includes("/")
        ? provider.slice(provider.indexOf("/") + 1)
        : undefined;
  if (agentModel !== undefined && bare(agentModel) !== bare(parsed.model)) return false;
  return true;
}

/** The three factory role names as they appear in `PASEO_FACTORY_SEAT`. */
function parseRoleName(value: unknown): RoleName | undefined {
  return value === "supervisor" || value === "lead" || value === "agent" ? value : undefined;
}

function inferRoleSeatFromTitleOrLabels(
  title: string | null | undefined,
  labels?: Record<string, string>,
): SeatName | undefined {
  if (labels?.seat === "supervisor" || labels?.seat === "lead") {
    return labels.seat;
  }
  const trimmed = (title ?? "").trim();
  if (
    trimmed === SEAT_TITLES.supervisor ||
    trimmed === "Supervisor" ||
    trimmed.startsWith("Supervisor — ") ||
    trimmed.startsWith("Supervisor - ") ||
    trimmed.startsWith("Supervisor (")
  ) {
    return "supervisor";
  }
  if (
    trimmed === SEAT_TITLES.lead ||
    trimmed === "Lead" ||
    trimmed === "Scrum Lead" ||
    trimmed.startsWith("Lead — ") ||
    trimmed.startsWith("Lead - ") ||
    trimmed.startsWith("Lead (")
  ) {
    return "lead";
  }
  // The normal-chat `/factory <directive>` entrypoint (ADR 0015 §5) — the
  // Owner's dispatcher session fences as a Supervisor seat (ADR 0017 §2).
  if (trimmed.startsWith("/factory")) {
    return "supervisor";
  }
  return undefined;
}

/**
 * The provider family a fence keys on: the id before the first `/`, with the
 * two Paseo aliases normalized (`claude-code` → `claude`, `agy` → `antigravity`).
 */
function providerFamilyOf(rawProvider: string): string {
  const rawFamily = rawProvider.split("/")[0]?.trim().toLowerCase() ?? "";
  return rawFamily === "claude-code" ? "claude" : rawFamily === "agy" ? "antigravity" : rawFamily;
}

/**
 * Resolves the harness family a `factory-*` role provider actually runs on
 * (v0.0.27, ADR 0017 §2): the role's Lane config names the underlying harness,
 * so `factory-supervisor` under an `opencode/...` supervisor lane fences
 * exactly like a raw `opencode` session. Non-factory providers resolve to
 * their own family; an unreadable Lane config degrades to the raw provider's
 * family — never a guess.
 */
export function resolveEffectiveProviderFamily(
  provider: string | undefined,
  role: RoleName,
  stateDir: string,
  projectSlug: string,
): string {
  const rawProvider = typeof provider === "string" ? provider.trim() : "";
  if (inferRoleFromProviderId(rawProvider) === undefined) return providerFamilyOf(rawProvider);
  const lane = resolveRoleLane(stateDir, projectSlug, role);
  const parsed = lane !== undefined ? parseLane(lane) : undefined;
  return parsed === undefined ? providerFamilyOf(rawProvider) : providerFamilyOf(parsed.provider);
}

/**
 * Returns true when a seat runs on Pi (`APPEND_SYSTEM.md` in shared `Pi harness home`),
 * so dynamic Project-gated Store Release laws/hints ride its `Seat kickoff packet`
 * without duplicating base laws on non-Pi seats (ADR 0071).
 */
export function isPiSeat(
  provider: string | null | undefined,
  role: SeatName,
  stateDir: string,
  projectSlug: string,
): boolean {
  const effectiveProvider =
    typeof provider === "string" && provider.trim() !== "" ? provider : FACTORY_SEAT_PROVIDER_IDS[role];
  return resolveEffectiveProviderFamily(effectiveProvider, role, stateDir, projectSlug) === "pi";
}

function buildPaseoFactoryBridgeServer(input: {
  bridgeBinPath: string;
  correlationId?: string;
  role: RoleName;
  stateDir: string;
  projectSlug: string;
  workspace: string;
  task?: string;
  disposition?: PeerDisposition;
}) {
  const correlationId = typeof input.correlationId === "string" && input.correlationId.trim() !== "" ? input.correlationId.trim() : undefined;
  const supervisorProduct =
    input.role === "supervisor" && input.projectSlug.trim() !== ""
      ? findProductByProject(input.stateDir, input.projectSlug)
      : undefined;
  return {
    type: "stdio" as const,
    command: process.execPath,
    args: [
      input.bridgeBinPath,
      ...(correlationId !== undefined ? ["--correlation", correlationId] : []),
      "--role",
      input.role,
      "--state-dir",
      input.stateDir,
      "--project",
      input.projectSlug,
      "--workspace",
      input.workspace,
      ...(input.task !== undefined ? ["--task", input.task] : []),
    ],
    env: {
      // Paseo Desktop's process.execPath is an Electron helper binary —
      // without Node mode it aborts at startup and the MCP connection
      // fails on agent.create / agent.open (v0.0.27, ADR 0017 §2, problem 3).
      ELECTRON_RUN_AS_NODE: "1",
      ...(correlationId !== undefined ? { PASEO_FACTORY_CORRELATION: correlationId } : {}),
      PASEO_FACTORY_SEAT: input.role,
      PASEO_FACTORY_STATE_DIR: input.stateDir,
      PASEO_FACTORY_PROJECT: input.projectSlug,
      ...(supervisorProduct !== undefined ? { PASEO_FACTORY_PRODUCT: supervisorProduct.slug } : {}),
      ...(input.role === "agent" && input.disposition !== undefined
        ? { PASEO_FACTORY_DISPOSITION: input.disposition }
        : {}),
    },
  };
}

function symlinkPointsAtTarget(linkPath: string, target: string): boolean {
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) return false;
    if (readlinkSync(linkPath) === target) return true;
    return realpathSync(linkPath) === realpathSync(target);
  } catch {
    return false;
  }
}

function resolveClaudeSkillScopeName(role: RoleName, task?: string): string {
  if (role !== "agent") return role;
  if (typeof task !== "string" || task.trim() === "") return "agent";
  const trimmed = task.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)) {
    throw new Error(`invalid Task identity: ${trimmed}`);
  }
  return trimmed === "supervisor" || trimmed === "lead" ? `task-${trimmed}` : trimmed;
}

function materializeClaudeScopedPluginDir(input: {
  stateDir: string;
  projectSlug: string;
  projectRoot?: string;
  role: RoleName;
  task?: string;
  userHome?: string;
  allowedSkills: readonly string[];
}): string {
  const scope = resolveClaudeSkillScopeName(input.role, input.task);
  const pluginDir = join(projectStateDir(input.stateDir, input.projectSlug), "claude-plugins", scope);
  const metaDir = join(pluginDir, ".claude-plugin");
  const skillsDir = join(pluginDir, "skills");
  mkdirSync(metaDir, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });

  writeFileSync(
    join(metaDir, "plugin.json"),
    `${JSON.stringify(
      {
        name: `paseo-factory-${scope}`,
        version: "1.0.0",
        description: `Role-scoped skills for ${input.role} (${scope})`,
      },
      null,
      2,
    )}\n`,
  );

  const effectiveUserHome = input.userHome ?? homedir();
  const repoSkillByName =
    input.role === "agent" && input.projectRoot
      ? new Map(discoverRepoSkills(input.projectRoot).map((s) => [s.name, s]))
      : new Map<string, ReturnType<typeof discoverRepoSkills>[number]>();

  const desiredTargets = new Map<string, string>();
  for (const rawName of input.allowedSkills) {
    const name = rawName.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) continue;
    const repoSkill = repoSkillByName.get(name);
    if (repoSkill) {
      desiredTargets.set(name, repoSkill.path);
      continue;
    }
    const candidates = [
      join(effectiveUserHome, ".agents", "skills", name),
      join(effectiveUserHome, ".claude", "skills", name),
    ];
    const found = candidates.find((candidate) => existsSync(join(candidate, "SKILL.md")));
    if (found !== undefined) {
      desiredTargets.set(name, found);
    }
  }

  for (const existing of readdirSync(skillsDir)) {
    if (!desiredTargets.has(existing)) {
      rmSync(join(skillsDir, existing), { recursive: true, force: true });
    }
  }
  for (const [name, target] of desiredTargets) {
    const linkPath = join(skillsDir, name);
    if (symlinkPointsAtTarget(linkPath, target)) continue;
    rmSync(linkPath, { recursive: true, force: true });
    symlinkSync(target, linkPath);
  }

  return pluginDir;
}

function collectCodexDisallowedSkillPaths(
  userHome: string,
  allowedSkills: readonly string[],
  unconditionalRoots: readonly string[] = [],
): string[] {
  const allowedSet = new Set(allowedSkills);
  const scanRoots: Array<{ root: string; allowListed: boolean }> = [
    { root: join(userHome, ".codex", "skills"), allowListed: true },
    { root: join(userHome, ".agents", "skills"), allowListed: true },
    ...unconditionalRoots.map((root) => ({ root, allowListed: false })),
  ];
  const seen = new Set<string>();
  const disallowed: string[] = [];
  for (const { root: skillsRoot, allowListed } of scanRoots) {
    let entries;
    try {
      entries = readdirSync(skillsRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = join(skillsRoot, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try {
          isDir = statSync(fullPath).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      if (allowListed && allowedSet.has(entry.name)) continue;
      if (!seen.has(fullPath)) {
        seen.add(fullPath);
        disallowed.push(fullPath);
      }
    }
  }
  return disallowed.sort();
}

/**
 * Applies the Layer-1 provider execution fence and `paseo_factory` MCP server
 * config on `agent.create` across all 8 provider families (`opencode`,
 * `claude`, `codex`, `pi`, `copilot`, `omp`, `antigravity`, `zcode`).
 */
export function applyProviderExecutionFence<T extends AgentCreateRequest["config"]>(
  config: T,
  input: {
    role: RoleName;
    stateDir: string;
    correlationId: string;
    projectSlug: string;
    task?: string;
    userHome?: string;
    agyPluginsDir?: string;
    /**
     * The harness family the fence keys on (v0.0.27, ADR 0017 §2) — pass
     * `resolveEffectiveProviderFamily(...)` so a `factory-*` role provider
     * fences like its underlying harness. Defaults to the config's own family.
     */
    providerFamily?: string;
    /**
     * Enables Paseo `>=0.17.1` per-session Antigravity MCP delivery (`config.mcpServers`)
     * and cleans stale global `mcp_config.json`; defaults to `false` (`<0.17.1` mode).
     */
    perSessionAgyMcp?: boolean;
    /**
     * Enables Paseo `>=0.17.1` live role-contract delivery via `agent.open.before`
     * `appendSystemPrompt` for non-Pi providers, omitting baked contracts and
     * `renderPeerSkillScope` from persisted `config.systemPrompt`.
     */
    liveRoleContract?: boolean;
    /** Injects Claude Code `--setting-sources`/`--plugin-dir`/`--strict-mcp-config`; default `true`. */
    claudeExtraArgs?: boolean;
    /** Emits Codex `[[skills.config]]` denylist overrides; default `true` in pure helper (live plugin sets `false`). */
    codexSkillConfig?: boolean;
  },
): T {
  const { role, stateDir, correlationId, projectSlug, task, userHome, agyPluginsDir } = input;
  const rawProvider = typeof config.provider === "string" ? config.provider.trim() : "";
  const providerFamily = input.providerFamily ?? providerFamilyOf(rawProvider);
  const isLiveContract = input.liveRoleContract === true && providerFamily !== "pi";

  const { bridgeBinPath } = ensureFactoryBinScripts(stateDir);
  const nextConfig: Record<string, unknown> = { ...config };
  const peerContext = role === "agent" ? peerSkillContext(stateDir, projectSlug, task, userHome, config.cwd) : undefined;
  const peerSkills = peerContext?.skills;
  const registeredRoot = readProjectRegistration(stateDir, projectSlug)?.root;
  const effectiveProjectRoot = peerContext?.projectRoot ?? registeredRoot ?? config.cwd;
  const restrictDesktop = role !== "agent" && !!effectiveProjectRoot &&
    resolveEffectiveSupervisorStoreReleaseCapability(stateDir, projectSlug, effectiveProjectRoot).isMobile;
  const effectiveDisposition = resolveEffectivePeerDisposition(role, peerContext, task);
  if (peerSkills && !isLiveContract) nextConfig.systemPrompt = `${config.systemPrompt ?? ""}\n\n${renderPeerSkillScope(peerSkills)}`.trim();
  // Never pass `labels` inside `config` to Paseo's strict `agent.create` validator
  delete nextConfig.labels;

  if (providerFamily === "antigravity" && input.perSessionAgyMcp !== true) {
    delete nextConfig.mcpServers;
    provisionAgyPlugin({ stateDir, userHome, agyPluginsDir });
  } else {
    if (providerFamily === "antigravity") {
      provisionAgyPlugin({ stateDir, userHome, agyPluginsDir, perSessionMcp: true });
    }
    const worktreeRoot =
      role === "agent" &&
      effectiveProjectRoot &&
      config.cwd &&
      resolve(config.cwd) !== resolve(effectiveProjectRoot)
        ? config.cwd
        : undefined;
    const existingMcp = resolveRoleScopedMcpServers({
      stateDir,
      userHome,
      role,
      provider: providerFamily,
      projectSlug,
      projectRoot: effectiveProjectRoot,
      ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
      ...(effectiveDisposition !== undefined ? { disposition: effectiveDisposition } : {}),
      ...(task !== undefined ? { task } : {}),
    });
    if (restrictDesktop) {
      for (const name of Object.keys(existingMcp)) if (isDesktopControlTool(name)) delete existingMcp[name];
    }
    const bridgeServer = buildPaseoFactoryBridgeServer({
      bridgeBinPath,
      correlationId,
      role,
      stateDir,
      projectSlug,
      workspace: config.cwd,
      ...(task !== undefined ? { task } : {}),
      ...(effectiveDisposition !== undefined ? { disposition: effectiveDisposition } : {}),
    });
    nextConfig.mcpServers = {
      ...existingMcp,
      paseo_factory: bridgeServer,
      // Paseo's OpenCode v2 bridge-plugin.mjs deletes any tool in input.tools
      // whose ID starts with "paseo_" when paseoTools.enabled is false.
      // Registering under "paseo-factory" (with a hyphen) produces tool IDs
      // starting with "paseo-factory_", which survive that filter.
      ...(providerFamily === "opencode" ? { "paseo-factory": bridgeServer } : {}),
    };
  }

  const existingProviderOpts = isRecord(config.providerOptions) ? config.providerOptions : {};
  const existingFeatures = isRecord(config.featureValues) ? config.featureValues : {};
  const requestedAutoAccept = existingProviderOpts.auto_accept ?? existingFeatures.auto_accept;

  if (providerFamily === "opencode") {
    const existingPerm = isRecord(existingProviderOpts.permission) ? existingProviderOpts.permission : {};
    if (role === "supervisor" || role === "lead") {
      // Preserve the user's `Auto-accept` UI toggle (defaulting to true) while
      // setting `toolPolicy: { preapproved: [] }` so OpenCodeV2Session routes
      // every permission request through `choke.onPermissionAsked` instead of
      // bypassing the choke when `auto_accept` is true.
      nextConfig.featureValues = {
        ...existingFeatures,
        auto_accept: typeof requestedAutoAccept === "boolean" ? requestedAutoAccept : true,
      };
      nextConfig.toolPolicy = { preapproved: [] };
      nextConfig.modeId = "build";
      const skillPerm = role === 'supervisor' ? { '*': 'allow' } : { '*': 'deny', ...Object.fromEntries(SLP_ROLE_SKILLS.lead.map(skill => [skill, 'allow'])) };
      nextConfig.providerOptions = {
        ...existingProviderOpts,
        permission: {
          ...existingPerm,
          ...(restrictDesktop ? { "cua_repl*": "deny", "browser*": "deny", "playwright*": "deny", "computer_use*": "deny" } : {}),
          edit: "deny",
          task: "deny",
          bash: "ask",
          skill: skillPerm,
        },
      };
    } else if (role === "agent") {
      nextConfig.featureValues = {
        ...existingFeatures,
        auto_accept: typeof requestedAutoAccept === "boolean" ? requestedAutoAccept : true,
      };
      nextConfig.toolPolicy = { preapproved: [] };
      nextConfig.providerOptions = {
        ...existingProviderOpts,
        permission: {
          ...existingPerm,
          task: "deny",
          skill: { "*": "deny", ...Object.fromEntries((peerSkills ?? []).map(skill => [skill, "allow"])) },
        },
      };
    }
  } else if (providerFamily === "claude") {
    const existingDisallowed = Array.isArray(existingProviderOpts.disallowedTools)
      ? existingProviderOpts.disallowedTools.filter((x): x is string => typeof x === "string")
      : [];
    const existingExtraArgs = isRecord(existingProviderOpts.extraArgs) ? existingProviderOpts.extraArgs : {};
    const claudeExtraArgs =
      input.claudeExtraArgs !== false
        ? role === "supervisor"
          ? {
              extraArgs: {
                ...existingExtraArgs,
                "strict-mcp-config": null,
              },
            }
          : {
              extraArgs: {
                ...existingExtraArgs,
                "setting-sources": "project,local",
                "plugin-dir": materializeClaudeScopedPluginDir({
                  stateDir,
                  projectSlug,
                  projectRoot: effectiveProjectRoot,
                  role,
                  task,
                  userHome,
                  allowedSkills: role === "lead" ? [...SLP_ROLE_SKILLS.lead] : (peerSkills ?? []),
                }),
                "strict-mcp-config": null,
              },
            }
        : {};
    if (role === "supervisor" || role === "lead") {
      const validClaudeModes = new Set(["plan", "default", "acceptEdits", "auto", "bypassPermissions"]);
      if (typeof nextConfig.modeId === "string" && !validClaudeModes.has(nextConfig.modeId)) {
        delete nextConfig.modeId;
      }
      const leadBlockedRepoSkills =
        role === "lead" && effectiveProjectRoot
          ? discoverRepoSkills(effectiveProjectRoot).map((skill) => `Skill(${skill.name})`)
          : [];
      const merged = Array.from(
        new Set([...existingDisallowed, ...CLAUDE_SEAT_WRITE_TOOLS, ...FORBIDDEN_PASEO_TOOLS, ...leadBlockedRepoSkills,
          ...(restrictDesktop ? ["mcp__cua_repl__*", "mcp__playwright__*", "mcp__browser__*", "mcp__computer_use__*"] : [])]),
      );
      nextConfig.providerOptions = {
        ...existingProviderOpts,
        disallowedTools: merged,
        ...claudeExtraArgs,
      };
    } else if (role === "agent") {
      nextConfig.modeId = "default";
      const merged = Array.from(new Set([...existingDisallowed, ...FORBIDDEN_PASEO_TOOLS]));
      nextConfig.providerOptions = {
        ...existingProviderOpts,
        disallowedTools: merged,
        ...claudeExtraArgs,
      };
    }
  } else if (providerFamily === "codex") {
    const existingCodexFeatures = isRecord(existingProviderOpts.features) ? existingProviderOpts.features : {};
    // Safe baseline for every role, including a Peer created with an inherited
    // Full Access mode. The create hook upgrades only the reviewer on capable hosts.
    nextConfig.modeId = "auto";
    const nextCodexOpts: Record<string, unknown> = {
      ...existingProviderOpts,
      features: {
        ...existingCodexFeatures,
        multi_agent_v2: false,
      },
    };
    if (input.codexSkillConfig !== false && role !== "supervisor") {
      const effectiveUserHome = userHome ?? homedir();
      const allowedForCodex = role === "lead" ? SLP_ROLE_SKILLS.lead : (peerSkills ?? []);
      const leadRepoRoots =
        role === "lead" &&
        effectiveProjectRoot &&
        resolve(effectiveProjectRoot) !== resolve(effectiveUserHome)
          ? [join(effectiveProjectRoot, ".codex", "skills"), join(effectiveProjectRoot, ".agents", "skills")]
          : [];
      const disallowedPaths = collectCodexDisallowedSkillPaths(
        effectiveUserHome,
        allowedForCodex,
        leadRepoRoots,
      );
      const existingSkills = isRecord(existingProviderOpts.skills) ? existingProviderOpts.skills : {};
      const existingSkillsConfig = Array.isArray(existingSkills.config) ? existingSkills.config : [];
      const seenPaths = new Set<string>();
      const mergedSkillsConfig: unknown[] = [];
      for (const item of existingSkillsConfig) {
        if (isRecord(item) && typeof item.path === "string") seenPaths.add(item.path);
        mergedSkillsConfig.push(item);
      }
      for (const path of disallowedPaths) {
        if (!seenPaths.has(path)) {
          seenPaths.add(path);
          mergedSkillsConfig.push({ path, enabled: false });
        }
      }
      if (mergedSkillsConfig.length > 0) {
        nextCodexOpts.skills = {
          ...existingSkills,
          config: mergedSkillsConfig,
        };
      }
    }
    nextConfig.providerOptions = nextCodexOpts;
  } else if (providerFamily === "copilot") {
    if (role === "supervisor" || role === "lead") {
      nextConfig.featureValues = { ...existingFeatures, auto_accept: false };
      nextConfig.modeId =
        role === "supervisor"
          ? "https://agentclientprotocol.com/protocol/session-modes#plan"
          : "https://agentclientprotocol.com/protocol/session-modes#agent";
    }
  } else if (providerFamily === "omp") {
    if (role === "supervisor" || role === "lead") {
      nextConfig.modeId = "write";
    }
  } else if (providerFamily === "pi" || providerFamily === "antigravity") {
    delete nextConfig.modeId;
  }

  // 0.15+ folds legacy features into options, with options winning conflicts.
  // Keep the legacy field for 0.13–0.14 hosts, and explicitly publish seat
  // overrides in both fields so modern launches never depend on that fold.
  const features = isRecord(nextConfig.featureValues) ? nextConfig.featureValues : {};
  const options = isRecord(nextConfig.providerOptions) ? nextConfig.providerOptions : {};
  const seatAutoAccept =
    (providerFamily === "opencode" && (role === "supervisor" || role === "lead" || role === "agent")) ||
    (providerFamily === "copilot" && (role === "supervisor" || role === "lead"));
  if (seatAutoAccept) {
    nextConfig.providerOptions = {
      ...options,
      auto_accept: features.auto_accept,
    };
  }

  return nextConfig as T;
}

/**
 * Strips any top-level keys other than `config` and `env` (and strips
 * `config.labels`) so Paseo `0.11.2`'s strict `agent.create` before-hook Zod
 * schema (`{ config, env? }`) never rejects the hook return value. Every other
 * config field rides verbatim — `config.title` included (v0.0.31, ADR 0017
 * §2): the role title stamped by `injectRoleOnCreate` must survive the return
 * trip so Paseo names the Agent tab `Supervisor` / `Lead` / `Peer · <Task>`.
 */
export function sanitizeAgentCreateHookResult<
  R extends { config: unknown; env?: Record<string, string>; metadata?: unknown },
>(result: R): {
  config: R["config"];
  env?: Record<string, string>;
  metadata?: R["metadata"];
} {
  const cleanConfig = { ...(result.config as Record<string, unknown>) };
  delete cleanConfig.labels;
  return {
    config: cleanConfig as R["config"],
    ...(result.env !== undefined ? { env: result.env } : {}),
    ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
  };
}

/**
 * Resolves `CODEX_HOME` + `PASEO_FACTORY_ACCOUNT_SLOT` for a Codex session
 * carrying an account slot in labels, metadata, or existing env.
 */
export function resolveSlotCodexHomeEnv(
  stateDir: string,
  effectiveFamily: string,
  context: {
    labels?: Readonly<Record<string, unknown>>;
    metadata?: Readonly<Record<string, unknown>>;
    env?: Readonly<Record<string, string | undefined>>;
  },
): { slotId: string; codexHome: string } | undefined {
  const rawSlot =
    (typeof context.labels?.factoryAccountSlot === "string" ? context.labels.factoryAccountSlot : undefined) ??
    (typeof context.metadata?.factoryAccountSlot === "string" ? context.metadata.factoryAccountSlot : undefined) ??
    (typeof context.env?.PASEO_FACTORY_ACCOUNT_SLOT === "string" ? context.env.PASEO_FACTORY_ACCOUNT_SLOT : undefined);
  const slotId = rawSlot?.trim();
  if (!slotId) return undefined;
  if (effectiveFamily !== "codex") return undefined;
  const codexHome = resolveCodexHomeForSlot(stateDir, slotId);
  if (!codexHome) throw new FactoryError("codex-slot-missing", "Selected Codex slot is missing. Check Settings → Accounts.");
  return { slotId, codexHome };
}

/** Resolve only after role binding, including native picker aliases and managed worktrees. */
export function prefersCodexAutoReview(created: AgentCreateRequest, stateDir: string): boolean {
  const role = parseRoleName(created.env?.PASEO_FACTORY_SEAT);
  const slug = created.env?.PASEO_FACTORY_PROJECT;
  return Boolean(role && slug && resolveEffectiveProviderFamily(created.config.provider, role, stateDir, slug) === "codex");
}

export interface InjectRoleOnCreateOptions {
  /**
   * Enables Paseo `>=0.17.1` per-session Antigravity MCP delivery (`config.mcpServers`)
   * and cleans stale global `mcp_config.json`; defaults to `false` (`<0.17.1` mode).
   */
  perSessionAgyMcp?: boolean;
  /**
   * Enables Paseo `>=0.17.1` live role-contract delivery via `agent.open.before`
   * `appendSystemPrompt` for non-Pi providers; defaults to `false` (`<0.17.1` mode).
   */
  liveRoleContract?: boolean;
  agyPluginsDir?: string;
  /** Injects Claude Code `--setting-sources`/`--plugin-dir`/`--strict-mcp-config`; default `true`. */
  claudeExtraArgs?: boolean;
  /** Emits Codex `[[skills.config]]` denylist overrides; default `true` (`plugin/index.server.ts` passes `false`). */
  codexSkillConfig?: boolean;
}

function buildCreateEnv(
  baseEnv: Record<string, string> | undefined,
  factoryEnv: Record<string, string>,
  isLiveContract: boolean,
  role?: RoleName,
): Record<string, string> {
  const nextEnv: Record<string, string> = {
    ...(baseEnv ?? {}),
    ...factoryEnv,
  };
  if (role === "agent" && !Object.hasOwn(factoryEnv, "PASEO_FACTORY_DISPOSITION")) {
    delete nextEnv.PASEO_FACTORY_DISPOSITION;
  }
  if (isLiveContract) {
    nextEnv.PASEO_FACTORY_CONTRACT_MODE = "live";
  } else {
    delete nextEnv.PASEO_FACTORY_CONTRACT_MODE;
  }
  return nextEnv;
}

/**
 * The additive `agent.create` injection (channel 1 + the first-launch env +
 * Layer-1 provider fence + `Correlation token` issuance):
 * a seat-titled create or a managed-worktree create gets its role contract
 * APPENDED to `config.systemPrompt` (idempotent — the footer is the sentinel),
 * a `cor_<uuid>` token issued in `CorrelationRegistry`, `paseo_factory` MCP
 * wired (except on `<0.17.1` `antigravity`), provider-specific execution fences applied,
 * and its `PASEO_FACTORY_*` env seeded.
 */
export function injectRoleOnCreate<R extends AgentCreateRequest>(
  request: R,
  stateDir: string,
  userHome?: string,
  options?: InjectRoleOnCreateOptions,
): R | undefined {
  const reqLabels =
    (request as { labels?: Record<string, string> }).labels ??
    (request.config as { labels?: Record<string, string> }).labels;
  if (reqLabels?.factoryInternal === "design-lead" || reqLabels?.factoryInternal === "design-peer") {
    const isDesignLead = reqLabels.factoryInternal === "design-lead";
    const internalRole = isDesignLead ? "design_lead" : "design_peer";
    const labeledSlug = nonEmptyString(reqLabels.project);
    const reg = labeledSlug ? readProjectRegistration(stateDir, labeledSlug) : undefined;
    const resolvedProj = reg ? { ok: true as const, slug: reg.slug, root: reg.root } : resolveProject(request.config.cwd);
    if (!resolvedProj.ok) return undefined;
    const correlations = new CorrelationRegistry(stateDir);
    const issued = correlations.issue({
      role: internalRole,
      projectSlug: resolvedProj.slug,
      projectRoot: resolvedProj.root,
      ...(nonEmptyString(reqLabels.task) ? { task: nonEmptyString(reqLabels.task)! } : {}),
    });
    const rawProvider = typeof request.config.provider === "string" ? request.config.provider.trim() : "";
    const providerFamily = providerFamilyOf(rawProvider);
    const { bridgeBinPath } = ensureFactoryBinScripts(stateDir);
    const nextConfig: Record<string, unknown> = { ...request.config };
    delete nextConfig.labels;
    const designDisposition = !isDesignLead ? (nonEmptyString(reqLabels.designDisposition) ?? "scout") : undefined;
    if (providerFamily === "antigravity" && options?.perSessionAgyMcp !== true) {
      delete nextConfig.mcpServers;
      provisionAgyPlugin({ stateDir, userHome, agyPluginsDir: options?.agyPluginsDir });
    } else {
      if (providerFamily === "antigravity") {
        provisionAgyPlugin({ stateDir, userHome, agyPluginsDir: options?.agyPluginsDir, perSessionMcp: true });
      }
      const bridgeServer = {
        type: "stdio" as const,
        command: process.execPath,
        args: [
          bridgeBinPath,
          "--correlation",
          issued.correlationId,
          "--role",
          internalRole,
          "--state-dir",
          stateDir,
          "--project",
          resolvedProj.slug,
          "--workspace",
          resolvedProj.root,
          ...(nonEmptyString(reqLabels.task) ? ["--task", nonEmptyString(reqLabels.task)!] : []),
        ],
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          PASEO_FACTORY_CORRELATION: issued.correlationId,
          PASEO_FACTORY_SEAT: internalRole,
          PASEO_FACTORY_STATE_DIR: stateDir,
          PASEO_FACTORY_PROJECT: resolvedProj.slug,
          ...(designDisposition ? { PASEO_FACTORY_DISPOSITION: designDisposition } : {}),
        },
      };
      nextConfig.mcpServers = {
        paseo_factory: bridgeServer,
        ...(providerFamily === "opencode" ? { "paseo-factory": bridgeServer } : {}),
      };
    }
    if (providerFamily === "opencode") {
      const existingFeatures = isRecord(nextConfig.featureValues) ? nextConfig.featureValues : {};
      const existingOpts = isRecord(nextConfig.providerOptions) ? nextConfig.providerOptions : {};
      nextConfig.featureValues = { ...existingFeatures, auto_accept: true };
      nextConfig.providerOptions = { ...existingOpts, auto_accept: true };
      nextConfig.toolPolicy = { preapproved: [] };
      nextConfig.modeId = "build";
    } else if (providerFamily === "codex") {
      const existingOpts = isRecord(nextConfig.providerOptions) ? { ...nextConfig.providerOptions } : {};
      delete existingOpts.auto_accept;
      const existingCodexFeatures = isRecord(existingOpts.features) ? existingOpts.features : {};
      nextConfig.modeId = "auto";
      nextConfig.providerOptions = {
        ...existingOpts,
        features: { ...existingCodexFeatures, multi_agent_v2: false },
      };
      if (isRecord(nextConfig.featureValues)) {
        const cleanFeatures = { ...nextConfig.featureValues };
        delete cleanFeatures.auto_accept;
        if (Object.keys(cleanFeatures).length > 0) nextConfig.featureValues = cleanFeatures;
        else delete nextConfig.featureValues;
      }
    } else if (providerFamily !== "copilot") {
      if (isRecord(nextConfig.featureValues) && "auto_accept" in nextConfig.featureValues) {
        const cleanFeatures = { ...nextConfig.featureValues };
        delete cleanFeatures.auto_accept;
        if (Object.keys(cleanFeatures).length > 0) nextConfig.featureValues = cleanFeatures;
        else delete nextConfig.featureValues;
      }
      if (isRecord(nextConfig.providerOptions) && "auto_accept" in nextConfig.providerOptions) {
        const cleanOpts = { ...nextConfig.providerOptions };
        delete cleanOpts.auto_accept;
        nextConfig.providerOptions = cleanOpts;
      }
    }
    if (isDesignLead && !(options?.liveRoleContract === true && providerFamily !== "pi")) {
      const existingPrompt = typeof nextConfig.systemPrompt === "string" ? nextConfig.systemPrompt : "";
      if (!existingPrompt.includes(DESIGN_LEAD_CONTRACT_SENTINEL)) {
        const contract = renderDesignLeadContract({ projectSlug: resolvedProj.slug, projectRoot: resolvedProj.root });
        nextConfig.systemPrompt = existingPrompt ? `${existingPrompt.trimEnd()}\n\n${contract}` : contract;
      }
    }
    const product = findProductByProject(stateDir, resolvedProj.slug);
    const mergedEnv: Record<string, string> = {
      ...(request.env ?? {}),
      PASEO_FACTORY_SEAT: internalRole,
      PASEO_FACTORY_PROJECT: resolvedProj.slug,
      PASEO_FACTORY_PROJECT_ROOT: resolvedProj.root,
      PASEO_FACTORY_STATE_DIR: stateDir,
      PASEO_FACTORY_CORRELATION: issued.correlationId,
      ...(product ? { PASEO_FACTORY_PRODUCT: product.slug } : {}),
      ...(designDisposition ? { PASEO_FACTORY_DISPOSITION: designDisposition } : {}),
    };
    return sanitizeAgentCreateHookResult({
      ...request,
      config: nextConfig,
      env: mergedEnv,
    }) as R;
  }
  if (typeof reqLabels?.factoryInternal === "string" && reqLabels.factoryInternal.trim() !== "") {
    return undefined;
  }
  const correlations = new CorrelationRegistry(stateDir);
  const oldUiHome = request.env?.PASEO_FACTORY_UI_HOME;
  request = { ...request, env: restoreLegacyUiEnvironment(request.env ?? {}), config: { ...request.config } };
  if (oldUiHome && request.config.providerOptions) {
    const options = request.config.providerOptions, extra = options.extraArgs;
    if (isRecord(extra) && extra['plugin-dir'] === oldUiHome) {
      const clean = { ...extra }; delete clean['plugin-dir'];
      request.config.providerOptions = { ...options, extraArgs: clean };
    }
  }

  // The deterministic identity ladder (v0.0.27, ADR 0017 §2): the native role
  // provider id first, then the `PASEO_FACTORY_SEAT` env stamp, then the
  // legacy title/labels inference (titles starting with `/factory` included).
  const providerSeat = inferRoleFromProviderId(request.config.provider);
  const envSeat = parseRoleName(request.env?.PASEO_FACTORY_SEAT);
  const titleSeat = inferRoleSeatFromTitleOrLabels(request.config.title, reqLabels);
  const role: RoleName | undefined = providerSeat ?? envSeat ?? titleSeat;
  const hasPrompt = (request.config.systemPrompt ?? "").includes(FOOTER_MARK);
  const hasLiveContract = options?.liveRoleContract === true && request.env?.PASEO_FACTORY_CONTRACT_MODE === "live";
  const bound = request.env?.PASEO_FACTORY_CORRELATION ? correlations.resolve(request.env.PASEO_FACTORY_CORRELATION) : undefined;
  const alreadyProvisioned = (projectSlug: string, task?: string) =>
    (hasPrompt || hasLiveContract) && bound !== undefined && bound.role === role && bound.projectSlug === projectSlug &&
    bound.projectSlug === request.env?.PASEO_FACTORY_PROJECT && bound.task === task;


  const finalizeRoleCreate = (target: {
    role: RoleName;
    envProject: ProjectIdentity;
    promptProject: ProjectIdentity;
    title: string | null | undefined;
    task?: string;
    factoryCmd?: string;
  }): R => {
    const issued = correlations.issue({
      role: target.role,
      projectSlug: target.promptProject.slug,
      projectRoot: target.envProject.root !== "" ? target.envProject.root : request.config.cwd,
      ...(target.task !== undefined ? { task: target.task } : {}),
    });
    // Resolve `factory-*` role providers through Lane config so Layer-1 fences
    // target the underlying harness rather than no-oping on `factory-*`.
    const effectiveFamily = resolveEffectiveProviderFamily(
      request.config.provider,
      target.role,
      stateDir,
      target.promptProject.slug,
    );
    const isLiveContract = options?.liveRoleContract === true && effectiveFamily !== "pi";
    const storeRelease =
      target.role === "supervisor"
        ? resolveEffectiveSupervisorStoreReleaseCapability(stateDir, target.promptProject.slug, target.promptProject.root)
        : target.role === "lead"
          ? resolveStoreReleaseCapability({
              projectRoot: target.promptProject.root,
              stateDir,
              projectSlug: target.promptProject.slug,
            })
          : undefined;
    const agentDisposition =
      !isLiveContract && target.role === "agent"
        ? (peerSkillContext(
            stateDir,
            target.promptProject.slug,
            target.task,
            userHome,
            target.promptProject.root,
          ).contract?.disposition ?? "engineer")
        : undefined;
    const kickoffHelperMcps =
      target.role === "lead" || target.role === "agent"
        ? resolveProjectHelperMcpRoster({
            stateDir,
            userHome,
            projectSlug: target.promptProject.slug,
            projectRoot: target.envProject.root || target.promptProject.root,
            ...(target.role === "agent"
              ? { disposition: agentDisposition, includeApprovalRequiredRepoMcps: false }
              : { includeApprovalRequiredRepoMcps: true }),
          })
        : [];
    let staticProductSuffix = "";
    if (!isLiveContract) {
      if (target.role === "agent") {
        const linkedProjects = buildLinkedSiblingManifest(stateDir, target.promptProject.slug);
        staticProductSuffix = formatLinkedProjectsBlock(linkedProjects);
      } else {
        const product = findProductByProject(stateDir, target.promptProject.slug);
        if (product !== undefined) {
          const topo = buildKickoffProductTopology(stateDir, product.slug);
          if (topo !== undefined) {
            staticProductSuffix = formatLiveProductTopologyBlock(target.role, target.promptProject.slug, topo);
          }
        }
      }
    }
    const baseRolePrompt = !isLiveContract
      ? buildRoleKickoffPrompt(target.role, {
          ...(target.factoryCmd !== undefined ? { factoryCmd: target.factoryCmd } : {}),
          ...(target.task !== undefined ? { task: target.task } : {}),
          project: target.promptProject,
          helperMcps: kickoffHelperMcps,
          provider: effectiveFamily,
          ...(storeRelease !== undefined ? { storeRelease } : {}),
          ...(agentDisposition !== undefined ? { disposition: agentDisposition } : {}),
        })
      : "";
    const fullRolePrompt =
      staticProductSuffix !== "" ? `${baseRolePrompt}\n\n${staticProductSuffix}` : baseRolePrompt;
    const fencedConfig = applyProviderExecutionFence(
      {
        ...request.config,
        title: target.title,
        ...(isLiveContract
          ? {}
          : {
              systemPrompt: appendContract(request.config.systemPrompt, fullRolePrompt),
            }),
      },
      {
        role: target.role,
        stateDir,
        correlationId: issued.correlationId,
        projectSlug: target.promptProject.slug,
        ...(target.task !== undefined ? { task: target.task } : {}),
        userHome,
        ...(options?.agyPluginsDir !== undefined ? { agyPluginsDir: options.agyPluginsDir } : {}),
        ...(options?.perSessionAgyMcp !== undefined ? { perSessionAgyMcp: options.perSessionAgyMcp } : {}),
        ...(isLiveContract ? { liveRoleContract: true } : {}),
        ...(options?.claudeExtraArgs !== undefined ? { claudeExtraArgs: options.claudeExtraArgs } : {}),
        ...(options?.codexSkillConfig !== undefined ? { codexSkillConfig: options.codexSkillConfig } : {}),
        providerFamily: effectiveFamily,
      },
    );
    const nextFactoryEnv = factoryEnvFor(target.role, {
      stateDir,
      project: target.envProject,
      ...(target.task !== undefined ? { task: target.task } : {}),
      correlationId: issued.correlationId,
      userHome,
      provider: request.config.provider,
      environment: request.env,
      ...(typeof request.config.cwd === "string" && request.config.cwd.trim() !== "" ? { worktreeRoot: request.config.cwd } : {}),
    });
    const slotEnv = resolveSlotCodexHomeEnv(stateDir, effectiveFamily, {
      labels:
        (request as { labels?: Record<string, string> }).labels ??
        (request.config as { labels?: Record<string, string> }).labels,
      metadata: request.metadata,
      env: request.env,
    });
    const mergedEnv = buildCreateEnv(request.env, nextFactoryEnv, isLiveContract, target.role);
    if (slotEnv !== undefined) {
      mergedEnv.CODEX_HOME = slotEnv.codexHome;
      mergedEnv.PASEO_FACTORY_ACCOUNT_SLOT = slotEnv.slotId;
    }
    const linked = effectiveFamily === "codex" && !slotEnv
      ? agentSwitchLaunch(stateDir, userHome ?? homedir(), target.promptProject.slug, request.env?.PASEO_FACTORY_AGENT_SWITCH_ID)
      : undefined;
    if (linked) {
      mergedEnv.CODEX_HOME = linked;
      mergedEnv.PASEO_FACTORY_AGENT_SWITCH_ID = basename(linked);
    }
    const nextMetadata = linked
      ? { ...(request.metadata ?? {}), factoryAgentSwitchId: basename(linked) }
      : slotEnv !== undefined
        ? { ...(request.metadata ?? {}), factoryAccountSlot: slotEnv.slotId }
        : request.metadata;
    return sanitizeAgentCreateHookResult({
      config: fencedConfig,
      env: mergedEnv,
      ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
    }) as R;
  };

  // A managed Task worktree keeps its task-bound path — the correlation and
  // the contract both carry the task id — whatever named the role.
  if (role === undefined || role === "agent") {
    const worktree = parseTaskWorktreePath(stateDir, request.config.cwd);
    if (worktree !== null) {
      const reg = listProjectRegistrations(stateDir).find((r) => r.slug === worktree.slug);
      const projectRoot = reg?.root ?? "";
      if (alreadyProvisioned(worktree.slug, worktree.task)) return undefined;
      return finalizeRoleCreate({
        role: "agent",
        envProject: { root: projectRoot, slug: worktree.slug },
        promptProject: { root: request.config.cwd, slug: worktree.slug },
        // The Agent tab inside the Task worktree Workspace reads `Peer · <Task>`
        // (ADR 0017 §2) — never the bare task id or the raw spawn prompt.
        title: formatPeerAgentTitle(worktree.task),
        task: worktree.task,
      });
    }
    if (role === undefined) return undefined;
  }

  // The seat path (v0.0.27, ADR 0017 §2; v0.0.35, ADR 0024): provider/env-recognized
  // seats and title-inferred seats alike bootstrap a greenfield non-Git folder
  // (refusing `$HOME`, `/`, and internal stateDir), register the Project, issue
  // a Correlation token, and fence under the harness resolved from Lane config —
  // so a `factory-supervisor` chat with the user's message as its title still
  // gets its underlying harness's Layer-1 fence.
  const project =
    role === "supervisor" || role === "lead"
      ? resolveOrBootstrapProject(request.config.cwd, { stateDir, userHome })
      : resolveProject(request.config.cwd);
  if (!project.ok) return undefined; // a seat identity on an unresolvable/unsafe cwd is not ours to guess about
  const registered = ensureProjectRegistered(stateDir, project);
  selfHealProjectSupervisorIfStale(stateDir, project.slug);
  let projectIdentity: ProjectIdentity = registered.ok
    ? { root: registered.root, slug: registered.slug }
    : { root: project.root, slug: project.slug };
  if (role === "lead" && typeof reqLabels?.project === "string" && reqLabels.project.trim() !== "") {
    const labeledReg = readProjectRegistration(stateDir, reqLabels.project.trim());
    if (labeledReg !== undefined && labeledReg.slug !== projectIdentity.slug) {
      selfHealProjectSupervisorIfStale(stateDir, labeledReg.slug);
      projectIdentity = { root: labeledReg.root, slug: labeledReg.slug };
      request = {
        ...request,
        config: {
          ...request.config,
          cwd: labeledReg.root,
        },
      };
    }
  }
  if (alreadyProvisioned(projectIdentity.slug)) return undefined;
  return finalizeRoleCreate({
    role,
    envProject: projectIdentity,
    promptProject: projectIdentity,
    // The Agent tab inside the main Workspace reads the clean seat title
    // (ADR 0017 §2) — `Supervisor` / `Lead`, never the raw first message.
    title: role === "supervisor" || role === "lead" ? SEAT_TITLES[role] : request.config.title,
    factoryCmd: "factory",
  });
}

const ROLE_CONTEXT_MARK = "<!-- paseo-factory injected role contract -->";
function appendContract(existing: string | undefined, contract: string): string {
  let prefix = existing ?? "";
  const markers = [ROLE_CONTEXT_MARK];
  // Compatibility with prompts injected before the explicit start marker.
  if (prefix.includes(FOOTER_MARK)) markers.push(
    "## 1. Role & Core Goal\n",
    "You are the Supervisor seat of the paseo-factory",
    "You are the Lead seat of the paseo-factory",
    "You are a working Agent of the paseo-factory",
    "You are a Peer of the paseo-factory",
    "You are an independent Peer",
    "You are an independent engineer",
    "You are an independent scout",
    "You are an independent architect",
    "You are an independent reviewer",
  );
  const starts = markers.map(marker => prefix.indexOf(marker)).filter(index => index >= 0);
  if (starts.length) prefix = prefix.slice(0, Math.min(...starts)).trimEnd();
  return `${prefix ? prefix + "\n\n" : ""}${ROLE_CONTEXT_MARK}\n${contract}`;
}

/**
 * The ADR 0017 §2 seat binding: a session recognized as `supervisor` or
 * `lead` records `<seat>: agentId` in `<stateDir>/projects/<slug>/project.json`
 * — the binding Lead completion reports (`to: "supervisor"`) route back into —
 * but never displaces another session already bound to the seat: the
 * rotate/revoke paths clear a dead binding first, so an occupied seat means a
 * live session holds it. Returns whether `agentId` owns the seat afterwards.
 */
function bindSeatAgentId(
  stateDir: string,
  slug: string,
  root: string,
  seat: "supervisor" | "lead",
  agentId: string,
): boolean {
  if (seat === "supervisor") {
    const product = findProductByProject(stateDir, slug);
    if (product !== undefined) {
      clearProductMemberSupervisors(stateDir, product);
      if (product.supervisor === agentId) return true;
      if (product.supervisor !== undefined) return false;
      const written = writeProductRegistration(stateDir, {
        ...product,
        supervisor: agentId,
        updatedAt: new Date().toISOString(),
      });
      clearProductMemberSupervisors(stateDir, written);
      return true;
    }
  }
  selfHealProjectSupervisorIfStale(stateDir, slug);
  const registration = readProjectRegistration(stateDir, slug);
  if (seat === "supervisor" && registration?.productSlug !== undefined && registration.productSlug !== "") {
    return false;
  }
  const binding = resolveSupervisorBinding(stateDir, registration ?? slug);
  const bound = seat === "supervisor" ? (binding.supervisor ?? undefined) : registration?.lead;
  if (bound === agentId) return true;
  if (bound !== undefined) return false; // another live session holds the seat
  writeNormalizedProjectRegistration(stateDir, slug, {
    root,
    ...(seat === "supervisor" ? { supervisor: agentId } : { lead: agentId }),
  });
  return true;
}

/**
 * The co-location half of the ADR 0017 §5 seat binding: a `supervisor` (or
 * `lead`) session opening inside a Paseo Workspace persists that Workspace's
 * id as the Project registration's `workspaceId` — the main Workspace
 * `ensureSeat("lead")` reuses so `Supervisor` and `Lead` sit side-by-side as
 * two Agent tabs. The merge law of `writeProjectRegistration` preserves every
 * other registration field; an absent, empty, or non-string `workspaceId`
 * writes nothing (and role `agent` never persists one).
 */
function persistSeatWorkspaceId(
  stateDir: string,
  slug: string,
  root: string,
  workspaceId: string | null | undefined,
  seat?: "supervisor" | "lead",
): void {
  if (typeof workspaceId !== "string" || workspaceId === "") return;
  if (seat === "supervisor") {
    const product = findProductByProject(stateDir, slug);
    if (product !== undefined && (product.workspaceId === undefined || product.primaryProject === slug)) {
      writeProductRegistration(stateDir, {
        ...product,
        workspaceId,
        updatedAt: new Date().toISOString(),
      });
    }
  }
  writeNormalizedProjectRegistration(stateDir, slug, { root, workspaceId });
}

export interface InjectSessionEnvOptions {
  /**
   * Enables Paseo `>=0.17.1` per-session Antigravity MCP delivery and legacy
   * resume backfill (`paseo_factory` + Peer Helper MCPs) on interactive opens;
   * defaults to `false` (`<0.17.1` fail-closed mode).
   */
  perSessionAgyMcp?: boolean;
  /**
   * Enables Paseo `>=0.17.1` ephemeral `appendSystemPrompt` live role-contract
   * delivery on interactive opens when `PASEO_FACTORY_CONTRACT_MODE === "live"`;
   * defaults to `false` (`<0.17.1` fail-closed mode).
   */
  liveRoleContract?: boolean;
}

function resolveSessionMcpServers(input: {
  requestMcpServers: unknown;
  role: RoleName;
  effectiveFamily: string;
  effectiveContractMode: string | undefined;
  hadRequestLiveContract?: boolean;
  reason?: string | null;
  purpose: string | null | undefined;
  perSessionAgyMcp: boolean;
  stateDir: string;
  userHome?: string;
  projectSlug: string;
  workspace: string;
  task?: string;
  correlationId?: string;
}): Record<string, unknown> | undefined {
  const hasRequestMcp = isRecord(input.requestMcpServers);
  const nextMcp: Record<string, unknown> = isRecord(input.requestMcpServers) ? { ...input.requestMcpServers } : {};
  let changed = false;

  // Defensive guard if a host exposes Paseo's built-in `paseo` server on
  // `agent.open.before`; Factory seats forbid raw Paseo agent tools and
  // Antigravity's eager MCP tool budget cannot absorb Paseo's 65-tool server.
  if (hasRequestMcp && "paseo" in nextMcp) {
    delete nextMcp.paseo;
    changed = true;
  }

  if (hasRequestMcp && input.role !== "agent" &&
      resolveEffectiveSupervisorStoreReleaseCapability(input.stateDir, input.projectSlug, input.workspace).isMobile) {
    for (const name of Object.keys(nextMcp)) {
      if (isDesktopControlTool(name)) { delete nextMcp[name]; changed = true; }
    }
  }

  // Legacy pre-0.17.1 Antigravity seats (`hadRequestLiveContract !== true`)
  // had `config.mcpServers` stripped at create time; backfill per-session
  // `paseo_factory` (and Helper MCPs for Peer) on interactive opens once global
  // `mcp_config.json` is retired. Seats created on 0.17.1+ (`live`) already
  // persist `paseo_factory` in saved `config.mcpServers` — returning the same
  // server name from `agent.open.before` makes Paseo 0.17.1 fail open/reload
  // with "collides with agent saved configuration".
  // For `import_agent_request` (`reason === "import"`), the imported agent has
  // no saved `config.mcpServers`, so attach `paseo_factory` across all non-Pi
  // providers (and Antigravity when `perSessionAgyMcp` is enabled).
  const needsLegacyAgyBackfill =
    input.perSessionAgyMcp &&
    input.purpose === "interactive" &&
    input.effectiveFamily === "antigravity" &&
    (input.hadRequestLiveContract !== true || input.reason === "import");
  const needsImportMcpAttach =
    input.reason === "import" &&
    input.purpose === "interactive" &&
    input.effectiveFamily !== "pi" &&
    (input.effectiveFamily !== "antigravity" || input.perSessionAgyMcp);

  if (needsLegacyAgyBackfill || needsImportMcpAttach) {
    const peerCtx =
      input.role === "agent"
        ? peerSkillContext(input.stateDir, input.projectSlug, input.task, input.userHome, input.workspace)
        : undefined;
    const effectiveDisposition = resolveEffectivePeerDisposition(input.role, peerCtx, input.task);
    if (!isRecord(nextMcp.paseo_factory)) {
      const { bridgeBinPath } = ensureFactoryBinScripts(input.stateDir);
      const bridgeServer = buildPaseoFactoryBridgeServer({
        bridgeBinPath,
        ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
        role: input.role,
        stateDir: input.stateDir,
        projectSlug: input.projectSlug,
        workspace: input.workspace,
        ...(input.task !== undefined ? { task: input.task } : {}),
        ...(effectiveDisposition !== undefined ? { disposition: effectiveDisposition } : {}),
      });
      nextMcp.paseo_factory = bridgeServer;
      if (input.effectiveFamily === "opencode" && !isRecord(nextMcp["paseo-factory"])) {
        nextMcp["paseo-factory"] = bridgeServer;
      }
      changed = true;
    }
    if (peerCtx !== undefined && (input.effectiveFamily === "antigravity" || input.reason === "import")) {
      const registeredRoot = readProjectRegistration(input.stateDir, input.projectSlug)?.root;
      const effectiveProjectRoot = peerCtx.projectRoot ?? registeredRoot ?? input.workspace;
      const worktreeRoot =
        effectiveProjectRoot && input.workspace && resolve(input.workspace) !== resolve(effectiveProjectRoot)
          ? input.workspace
          : undefined;
      const helperMcps = resolveRoleScopedMcpServers({
        stateDir: input.stateDir,
        userHome: input.userHome,
        role: "agent",
        provider: input.effectiveFamily,
        projectSlug: input.projectSlug,
        projectRoot: effectiveProjectRoot,
        ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
        ...(effectiveDisposition !== undefined ? { disposition: effectiveDisposition } : {}),
        ...(input.task !== undefined ? { task: input.task } : {}),
      });
      for (const [name, serverConfig] of Object.entries(helperMcps)) {
        if (name !== "paseo" && !Object.hasOwn(nextMcp, name)) {
          nextMcp[name] = serverConfig;
          changed = true;
        }
      }
    }
  }

  return changed ? nextMcp : undefined;
}

function renderLiveRoleContract(
  role: RoleName,
  input: { stateDir: string; project: ProjectIdentity; task?: string; userHome?: string; provider?: string },
): string {
  const effectiveRoot = readProjectRegistration(input.stateDir, input.project.slug)?.root ?? input.project.root;
  const storeRelease =
    role === "supervisor"
      ? resolveEffectiveSupervisorStoreReleaseCapability(input.stateDir, input.project.slug, input.project.root)
      : role === "lead"
        ? resolveStoreReleaseCapability({
            projectRoot: input.project.root,
            stateDir: input.stateDir,
            projectSlug: input.project.slug,
          })
        : undefined;
  const peerContext =
    role === "agent"
      ? peerSkillContext(input.stateDir, input.project.slug, input.task, input.userHome, input.project.root)
      : undefined;
  const disposition = peerContext !== undefined ? (peerContext.contract?.disposition ?? "engineer") : undefined;
  const helperMcps =
    role === "lead" || role === "agent"
      ? resolveProjectHelperMcpRoster({
          stateDir: input.stateDir,
          userHome: input.userHome,
          projectSlug: input.project.slug,
          projectRoot: effectiveRoot,
          ...(role === "agent"
            ? { disposition, includeApprovalRequiredRepoMcps: false }
            : { includeApprovalRequiredRepoMcps: true }),
        })
      : [];
  const basePrompt = buildRoleKickoffPrompt(role, {
    factoryCmd: "factory",
    project: input.project,
    ...(input.task !== undefined ? { task: input.task } : {}),
    helperMcps,
    ...(input.provider !== undefined ? { provider: providerFamilyOf(input.provider) } : {}),
    ...(storeRelease !== undefined ? { storeRelease } : {}),
    ...(disposition !== undefined ? { disposition } : {}),
  });
  if (peerContext !== undefined) {
    const linkedProjects = buildLinkedSiblingManifest(input.stateDir, input.project.slug);
    const linkedBlock = formatLinkedProjectsBlock(linkedProjects);
    const parts = [basePrompt, ...(linkedBlock !== "" ? [linkedBlock] : []), renderPeerSkillScope(peerContext.skills)];
    return parts.join("\n\n");
  }
  const product = findProductByProject(input.stateDir, input.project.slug);
  if (product !== undefined && (role === "supervisor" || role === "lead")) {
    const topo = buildKickoffProductTopology(input.stateDir, product.slug);
    if (topo !== undefined) {
      return `${basePrompt}\n\n${formatLiveProductTopologyBlock(role, input.project.slug, topo)}`;
    }
  }
  return basePrompt;
}

// Paseo validates Codex providerOptions strictly. Pass per-process overrides to
// app-server at open time, including resumed full-access sessions. The launcher
// arguments are forwarded verbatim, never interpolated into the shell source.
export const MOBILE_CODEX_WRAP = [
  "/bin/sh", "-c",
  ['exec "$@"',
    "--disable computer_use --disable browser_use --disable browser_use_external",
    "--disable browser_use_full_cdp_access --disable in_app_browser",
    ...["browser", "computer-use", "unified-computer-use"].map(id => `-c 'plugins."${id}@openai-bundled".enabled=false'`),
    ...["cua_repl", "node_repl"].map(id => `-c 'mcp_servers.${id}={enabled=false,command="false"}'`),
  ].join(" "), "factory-mobile-codex",
] as const;

export const CODEX_NO_MEMORY_WRAP = [
  "/bin/sh", "-c",
  'exec "$@" --disable memories',
  "factory-codex-no-memory",
] as const;

export const MOBILE_CODEX_LEAD_WRAP = [
  "/bin/sh", "-c",
  ['exec "$@"',
    "--disable memories",
    "--disable computer_use --disable browser_use --disable browser_use_external",
    "--disable browser_use_full_cdp_access --disable in_app_browser",
    ...["browser", "computer-use", "unified-computer-use"].map(id => `-c 'plugins."${id}@openai-bundled".enabled=false'`),
    ...["cua_repl", "node_repl"].map(id => `-c 'mcp_servers.${id}={enabled=false,command="false"}'`),
  ].join(" "), "factory-mobile-codex",
] as const;

/**
 * The `agent.session_open` injection (channel 3): every launch of a seat or
 * working-agent shell re-carries its `PASEO_FACTORY_*` identity, associates
 * the live `agentId` with its `Correlation token` in `<stateDir>/correlations.json`,
 * binds a provider- or env-recognized `supervisor` / `lead` session to its Project's
 * `project.json` (ADR 0017 §2), and — on Paseo `>=0.17.1` live-contract sessions —
 * delivers fresh non-Pi role contracts via ephemeral `appendSystemPrompt` (ADR 0067).
 */
export function injectSessionEnv<
  R extends {
    agentId: string;
    wrap?: readonly string[];
    cwd: string;
    env: Record<string, string>;
    provider?: string | null;
    reason?: string | null;
    purpose?: string | null;
    /** The Paseo 0.14.0/0.15.0 `PluginSessionOpenRequest` seat-title field — the fallback identity when the provider was rewritten (v0.0.91, ADR 0026). */
    title?: string | null;
    /** The Paseo 0.14.0/0.15.0 `PluginSessionOpenRequest` seat labels (`{ seat, project }`) — the fallback identity when the provider was rewritten (v0.0.91, ADR 0026). */
    labels?: Readonly<Record<string, string>>;
    metadata?: Readonly<Record<string, unknown>>;
    config?: { env?: Record<string, string> };
    /** Optional session / persistence identifiers for revivable seat matching. */
    sessionId?: string | null;
    persistence?: { sessionId?: string | null } | null;
    /** The Paseo Workspace the session opened in (v0.0.31, ADR 0017 §5) — persisted for seat sessions. */
    workspaceId?: string | null;
    /** Ephemeral instructions appended on Paseo `>=0.17.1` opens; omitted on `<0.17.1`. */
    appendSystemPrompt?: string[];
    /** Per-session MCP servers passed by Paseo before session/new or session/load. */
    mcpServers?: Record<string, unknown>;
  },
>(
  request: R,
  stateDir: string,
  userHome?: string,
  options?: InjectSessionEnvOptions,
): (R & { appendSystemPrompt?: string[] }) | undefined {
  if (request.labels?.factoryInternal === "design-lead" || request.labels?.factoryInternal === "design-peer") {
    const isDesignLead = request.labels.factoryInternal === "design-lead";
    const internalRole = isDesignLead ? "design_lead" : "design_peer";
    const labeledSlug = nonEmptyString(request.labels.project);
    const reg = labeledSlug ? readProjectRegistration(stateDir, labeledSlug) : undefined;
    const resolvedProj = reg ? { ok: true as const, slug: reg.slug, root: reg.root } : resolveProject(request.cwd);
    if (!resolvedProj.ok) return undefined;
    const correlations = new CorrelationRegistry(stateDir);
    const existingCorr = nonEmptyString(request.env?.PASEO_FACTORY_CORRELATION);
    const record =
      (existingCorr ? correlations.associate(existingCorr, request.agentId) : undefined) ??
      correlations.resolve(request.agentId) ??
      correlations
        .list()
        .reverse()
        .find((r) => r.role === internalRole && r.projectSlug === resolvedProj.slug && r.agentId === undefined);
    const bound =
      record !== undefined && record.agentId !== request.agentId
        ? correlations.associate(record.correlationId, request.agentId) ?? record
        : record ??
          correlations.issue({
            role: internalRole,
            projectSlug: resolvedProj.slug,
            projectRoot: resolvedProj.root,
            ...(nonEmptyString(request.labels.task) ? { task: nonEmptyString(request.labels.task)! } : {}),
            agentId: request.agentId,
          });
    const designDisposition = !isDesignLead ? (nonEmptyString(request.labels.designDisposition) ?? "scout") : undefined;
    const product = findProductByProject(stateDir, resolvedProj.slug);
    const nextEnv: Record<string, string> = {
      ...request.env,
      PASEO_FACTORY_SEAT: internalRole,
      PASEO_FACTORY_PROJECT: resolvedProj.slug,
      PASEO_FACTORY_PROJECT_ROOT: resolvedProj.root,
      PASEO_FACTORY_STATE_DIR: stateDir,
      PASEO_FACTORY_CORRELATION: bound.correlationId,
      ...(product ? { PASEO_FACTORY_PRODUCT: product.slug } : {}),
      ...(designDisposition ? { PASEO_FACTORY_DISPOSITION: designDisposition } : {}),
    };
    const providerFamily = providerFamilyOf(typeof request.provider === "string" ? request.provider : "");
    const next: R & { appendSystemPrompt?: string[] } = {
      ...request,
      env: nextEnv,
    };
    if (request.purpose === "interactive") {
      if (providerFamily === "antigravity" && options?.perSessionAgyMcp !== true) {
        provisionAgyPlugin({ stateDir, userHome });
      } else {
        if (providerFamily === "antigravity") {
          provisionAgyPlugin({ stateDir, userHome, perSessionMcp: true });
        }
        const { bridgeBinPath } = ensureFactoryBinScripts(stateDir);
        const bridgeServer = {
          type: "stdio" as const,
          command: process.execPath,
          args: [
            bridgeBinPath,
            "--correlation",
            bound.correlationId,
            "--role",
            internalRole,
            "--state-dir",
            stateDir,
            "--project",
            resolvedProj.slug,
            "--workspace",
            resolvedProj.root,
            ...(nonEmptyString(request.labels.task) ? ["--task", nonEmptyString(request.labels.task)!] : []),
          ],
          env: {
            ELECTRON_RUN_AS_NODE: "1",
            PASEO_FACTORY_CORRELATION: bound.correlationId,
            PASEO_FACTORY_SEAT: internalRole,
            PASEO_FACTORY_STATE_DIR: stateDir,
            PASEO_FACTORY_PROJECT: resolvedProj.slug,
            ...(product ? { PASEO_FACTORY_PRODUCT: product.slug } : {}),
            ...(designDisposition ? { PASEO_FACTORY_DISPOSITION: designDisposition } : {}),
          },
        };
        next.mcpServers = {
          ...(request.mcpServers ?? {}),
          paseo_factory: bridgeServer,
          ...(providerFamily === "opencode" ? { "paseo-factory": bridgeServer } : {}),
        };
      }
    }
    if (options?.liveRoleContract !== true || request.purpose === "history") {
      delete next.appendSystemPrompt;
    } else if (isDesignLead && request.purpose === "interactive" && providerFamily !== "pi") {
      const contract = renderDesignLeadContract({ projectSlug: resolvedProj.slug, projectRoot: resolvedProj.root });
      const existingAppend = Array.isArray(request.appendSystemPrompt) ? request.appendSystemPrompt : [];
      if (!existingAppend.includes(contract)) {
        next.appendSystemPrompt = [...existingAppend, contract];
      }
    }
    return next;
  }
  if (typeof request.labels?.factoryInternal === "string" && request.labels.factoryInternal.trim() !== "") {
    return undefined;
  }
  if (
    typeof request.cwd === "string" &&
    request.cwd.trim() !== "" &&
    parseTaskWorktreePath(stateDir, request.cwd) !== null &&
    (request.reason === "resume" || request.reason === "import" || request.purpose === "history") &&
    !existsSync(request.cwd)
  ) {
    try {
      mkdirSync(request.cwd, { recursive: true });
    } catch {
      // best-effort directory stub so PiRpcAgentClient.resumeSession does not fail with spawn pi ENOENT
    }
  }
  const correlations = new CorrelationRegistry(stateDir);
  const existingCorrId =
    request.env?.PASEO_FACTORY_CORRELATION ?? request.config?.env?.PASEO_FACTORY_CORRELATION;
  // The history-open fence (v0.0.91): Paseo fires `agent.open.before` with
  // `purpose: "history"` to read an old or archived conversation's transcript.
  // Reading history never mutates the Project's active seat routing — every
  // `project.json` write below runs only on a non-history open.
  const isHistoryOpen = request.purpose === "history";

  const finalizeSessionOpen = (resolved: {
    role: RoleName;
    envProject: ProjectIdentity;
    promptProject: ProjectIdentity;
    task?: string;
    productSlug?: string;
    correlationId?: string;
    fromRevivable?: boolean;
  }): R & { appendSystemPrompt?: string[] } => {
    const nextFactoryEnv = factoryEnvFor(resolved.role, {
      stateDir,
      project: resolved.envProject,
      ...(resolved.task !== undefined ? { task: resolved.task } : {}),
      ...(resolved.correlationId !== undefined ? { correlationId: resolved.correlationId } : {}),
      userHome,
      provider: request.provider ?? undefined,
      environment: request.env,
      ...(typeof request.cwd === "string" && request.cwd.trim() !== "" ? { worktreeRoot: request.cwd } : {}),
    });
    const nextEnv: Record<string, string> = {
      ...restoreLegacyUiEnvironment(request.env ?? {}),
      ...nextFactoryEnv,
    };
    if (resolved.role === "supervisor" && resolved.productSlug !== undefined && nextEnv.PASEO_FACTORY_PRODUCT === undefined) {
      nextEnv.PASEO_FACTORY_PRODUCT = resolved.productSlug;
    }
    if (resolved.role === "agent" && !Object.hasOwn(nextFactoryEnv, "PASEO_FACTORY_DISPOSITION")) {
      delete nextEnv.PASEO_FACTORY_DISPOSITION;
    }
    const effectiveFamily = resolveEffectiveProviderFamily(
      request.provider ?? undefined,
      resolved.role,
      stateDir,
      resolved.promptProject.slug,
    );
    const slotEnv = resolveSlotCodexHomeEnv(stateDir, effectiveFamily, {
      labels: request.labels,
      metadata: request.metadata,
      env: nextEnv,
    });
    if (slotEnv !== undefined) {
      nextEnv.CODEX_HOME = slotEnv.codexHome;
      nextEnv.PASEO_FACTORY_ACCOUNT_SLOT = slotEnv.slotId;
    }
    if (effectiveFamily === "codex" && !slotEnv) {
      const prior = typeof request.metadata?.factoryAgentSwitchId === "string"
        ? request.metadata.factoryAgentSwitchId
        : nextEnv.PASEO_FACTORY_AGENT_SWITCH_ID ?? request.config?.env?.PASEO_FACTORY_AGENT_SWITCH_ID;
      // A pre-link thread still lives in its original home. Moving a resume would lose its history.
      const linked = !prior && (request.reason === "resume" || request.reason === "import")
        ? undefined
        : agentSwitchLaunch(stateDir, userHome ?? homedir(), resolved.promptProject.slug, prior, isHistoryOpen);
      if (linked) {
        nextEnv.CODEX_HOME = linked;
        nextEnv.PASEO_FACTORY_AGENT_SWITCH_ID = basename(linked);
      }
    }
    const hadRequestLiveContract =
      request.env?.PASEO_FACTORY_CONTRACT_MODE === "live" ||
      request.config?.env?.PASEO_FACTORY_CONTRACT_MODE === "live";
    const hasLegacyBakedEnv =
      !hadRequestLiveContract &&
      request.reason !== "import" &&
      resolved.fromRevivable !== true &&
      (nonEmptyString(request.env?.PASEO_FACTORY_SEAT) !== undefined ||
        nonEmptyString(request.config?.env?.PASEO_FACTORY_SEAT) !== undefined);
    const shouldRestoreLiveContract =
      options?.liveRoleContract === true &&
      effectiveFamily !== "pi" &&
      !hasLegacyBakedEnv &&
      (hadRequestLiveContract ||
        request.reason === "import" ||
        resolved.fromRevivable === true ||
        request.reason !== "create");
    if (shouldRestoreLiveContract) {
      nextEnv.PASEO_FACTORY_CONTRACT_MODE = "live";
    }
    const effectiveContractMode =
      nextEnv.PASEO_FACTORY_CONTRACT_MODE ?? request.config?.env?.PASEO_FACTORY_CONTRACT_MODE;
    const workspaceForMcp =
      typeof request.cwd === "string" && request.cwd.trim() !== ""
        ? request.cwd
        : resolved.promptProject.root || resolved.envProject.root;
    const restrictCodex = effectiveFamily === "codex" && resolved.role !== "agent" &&
      request.purpose === "interactive" &&
      resolveEffectiveSupervisorStoreReleaseCapability(stateDir, resolved.promptProject.slug, workspaceForMcp).isMobile;
    const requiredMobileWrap = resolved.role === "lead" ? MOBILE_CODEX_LEAD_WRAP : MOBILE_CODEX_WRAP;
    if (restrictCodex && request.wrap && JSON.stringify(request.wrap) !== JSON.stringify(requiredMobileWrap)) {
      throw new Error("Mobile seat already has a different launch wrapper. Cannot enforce store UI restrictions.");
    }
    const launch = restrictCodex
      ? { wrap: requiredMobileWrap }
      : effectiveFamily === "codex" && (resolved.role === "agent" || resolved.role === "lead") && request.purpose === "interactive" && request.wrap === undefined
        ? { wrap: CODEX_NO_MEMORY_WRAP }
        : {};
    const nextMcpServers = resolveSessionMcpServers({
      requestMcpServers: request.mcpServers,
      role: resolved.role,
      effectiveFamily,
      effectiveContractMode,
      hadRequestLiveContract,
      reason: request.reason,
      purpose: request.purpose,
      perSessionAgyMcp: options?.perSessionAgyMcp === true,
      stateDir,
      userHome,
      projectSlug: resolved.promptProject.slug,
      workspace: workspaceForMcp,
      ...(resolved.task !== undefined ? { task: resolved.task } : {}),
      ...(nextEnv.PASEO_FACTORY_CORRELATION !== undefined
        ? { correlationId: nextEnv.PASEO_FACTORY_CORRELATION }
        : resolved.correlationId !== undefined
          ? { correlationId: resolved.correlationId }
          : {}),
    });
    if (
      options?.liveRoleContract !== true ||
      request.purpose !== "interactive" ||
      effectiveContractMode !== "live" ||
      effectiveFamily === "pi"
    ) {
      if (options?.liveRoleContract !== true || request.purpose === "history") {
        const { appendSystemPrompt: _ignored, ...rest } = request;
        return {
          ...rest,
          ...launch,
          env: nextEnv,
          ...(nextMcpServers !== undefined ? { mcpServers: nextMcpServers } : {}),
        } as R & { appendSystemPrompt?: string[] };
      }
      return {
        ...request,
        ...launch,
        env: nextEnv,
        ...(nextMcpServers !== undefined ? { mcpServers: nextMcpServers } : {}),
      } as R & { appendSystemPrompt?: string[] };
    }
    const liveContract = renderLiveRoleContract(resolved.role, {
      stateDir,
      project: resolved.promptProject,
      ...(resolved.task !== undefined ? { task: resolved.task } : {}),
      userHome,
      provider: effectiveFamily,
    });
    const existingAppend = Array.isArray(request.appendSystemPrompt) ? request.appendSystemPrompt : [];
    const appendSystemPrompt = existingAppend.includes(liveContract)
      ? existingAppend
      : [...existingAppend, liveContract];
    return {
      ...request,
      ...launch,
      env: nextEnv,
      ...(nextMcpServers !== undefined ? { mcpServers: nextMcpServers } : {}),
      appendSystemPrompt,
    } as R & { appendSystemPrompt?: string[] };
  };

  if (typeof existingCorrId === "string" && existingCorrId.trim() !== "") {
    const associated = correlations.associate(existingCorrId.trim(), request.agentId);
    if (associated !== undefined && associated.role !== "design_lead" && associated.role !== "design_peer") {
      if (
        !isHistoryOpen &&
        (associated.role === "supervisor" || associated.role === "lead") &&
        !isReviveInFlight({
          stateDir,
          seat: associated.role,
          projectSlug: associated.projectSlug,
          agentId: request.agentId,
        })
      ) {
        const project = resolveOrBootstrapProject(request.cwd, { stateDir, userHome });
        if (project.ok && project.slug === associated.projectSlug) {
          ensureProjectRegistered(stateDir, project);
          // Only a session that actually holds the seat persists its
          // workspaceId (Implementation Decision 1): bindSeatAgentId returns
          // false when another live session already owns it, and a seat it
          // does not own must not re-point the Project's main Workspace.
          if (bindSeatAgentId(stateDir, project.slug, project.root, associated.role, request.agentId)) {
            persistSeatWorkspaceId(stateDir, project.slug, project.root, request.workspaceId, associated.role);
          }
        }
      }
      const promptRoot =
        associated.projectRoot || readProjectRegistration(stateDir, associated.projectSlug)?.root || request.cwd;
      return finalizeSessionOpen({
        role: associated.role,
        envProject: { root: associated.projectRoot, slug: associated.projectSlug },
        promptProject: { root: promptRoot, slug: associated.projectSlug },
        ...(associated.task !== undefined ? { task: associated.task } : {}),
        correlationId: associated.correlationId,
      });
    }
  }

  const resolveOrAssociate = (input: { role: RoleName; projectSlug: string; projectRoot: string; task?: string }) => {
    const existing = correlations.resolve(request.agentId);
    if (existing !== undefined) return existing;
    const unassociated = correlations
      .list()
      .reverse()
      .find(
        (r) =>
          r.role === input.role &&
          r.projectSlug === input.projectSlug &&
          (input.task === undefined || r.task === input.task) &&
          r.agentId === undefined,
      );
    if (unassociated !== undefined) {
      return correlations.associate(unassociated.correlationId, request.agentId);
    }
    return correlations.issue({
      role: input.role,
      projectSlug: input.projectSlug,
      projectRoot: input.projectRoot,
      ...(input.task !== undefined ? { task: input.task } : {}),
      agentId: request.agentId,
    });
  };

  const worktree = parseTaskWorktreePath(stateDir, request.cwd);
  if (worktree !== null) {
    const record = resolveOrAssociate({
      role: "agent",
      projectSlug: worktree.slug,
      projectRoot: request.cwd,
      task: worktree.task,
    });
    const promptRoot = readProjectRegistration(stateDir, worktree.slug)?.root ?? request.cwd;
    const revivablePeer = readRevivableSeat(stateDir, {
      seatKind: "peer",
      projectSlug: worktree.slug,
      task: worktree.task,
    });
    return finalizeSessionOpen({
      role: "agent",
      envProject: { root: "", slug: worktree.slug },
      promptProject: { root: promptRoot, slug: worktree.slug },
      task: worktree.task,
      ...(record?.correlationId !== undefined ? { correlationId: record.correlationId } : {}),
      ...(revivablePeer !== undefined ? { fromRevivable: true } : {}),
    });
  }

  for (const product of listProductRegistrations(stateDir)) {
    if (request.agentId !== product.supervisor) continue;
    const primaryReg = readProjectRegistration(stateDir, product.primaryProject);
    if (primaryReg === undefined) continue;
    const record = resolveOrAssociate({
      role: "supervisor",
      projectSlug: primaryReg.slug,
      projectRoot: primaryReg.root,
    });
    return finalizeSessionOpen({
      role: "supervisor",
      envProject: primaryReg,
      promptProject: primaryReg,
      ...(record?.correlationId !== undefined ? { correlationId: record.correlationId } : {}),
    });
  }

  for (const registration of listProjectRegistrations(stateDir)) {
    const isDispatcher =
      Array.isArray(registration.dispatchers) &&
      registration.dispatchers.includes(request.agentId) &&
      (request.cwd === "" || request.cwd === registration.root || request.cwd.startsWith(`${registration.root}/`));
    const binding = resolveSupervisorBinding(stateDir, registration);
    if (!isHistoryOpen && binding.staleProjectSupervisor !== null) {
      selfHealProjectSupervisorIfStale(stateDir, registration.slug);
    }
    const seat =
      request.agentId === binding.supervisor || isDispatcher
        ? "supervisor"
        : request.agentId === registration.lead
          ? "lead"
          : undefined;
    if (seat === undefined) continue;
    const targetReg =
      seat === "supervisor"
        ? (() => {
            const product = findProductByProject(stateDir, registration.slug);
            return product !== undefined
              ? (readProjectRegistration(stateDir, product.primaryProject) ?? registration)
              : registration;
          })()
        : registration;
    const record = resolveOrAssociate({
      role: seat,
      projectSlug: targetReg.slug,
      projectRoot: targetReg.root,
    });
    return finalizeSessionOpen({
      role: seat,
      envProject: targetReg,
      promptProject: targetReg,
      ...(record?.correlationId !== undefined ? { correlationId: record.correlationId } : {}),
    });
  }

  // Revivable seat fallback (ADR 0090 §1): when `project.json` / `product.json`
  // seat binding was cleared during `Outside archive` and `resume` / `import` opens
  // via `agent.open.before` before re-binding completes, resolve identity from
  // `revivable-*.json` (matching `agentId`, `sessionId`, or `cwd` + labels).
  const findMatchingRevivableSeat = (): RevivableSeatRecord | undefined => {
    const candidates: RevivableSeatRecord[] = [];
    for (const product of listProductRegistrations(stateDir)) {
      const rec = readRevivableSeat(stateDir, { seatKind: "product-supervisor", productSlug: product.slug });
      if (rec !== undefined) candidates.push(rec);
    }
    for (const reg of listProjectRegistrations(stateDir)) {
      const lead = readRevivableSeat(stateDir, { seatKind: "lead", projectSlug: reg.slug });
      if (lead !== undefined) candidates.push(lead);
      const sup = readRevivableSeat(stateDir, { seatKind: "supervisor", projectSlug: reg.slug });
      if (sup !== undefined) candidates.push(sup);
      candidates.push(...listRevivablePeerRecords(stateDir, reg.slug));
    }
    if (candidates.length === 0) return undefined;

    const byAgentId = candidates.find((rec) => rec.agentId === request.agentId);
    if (byAgentId !== undefined) return byAgentId;

    const reqSessionId =
      nonEmptyString(request.sessionId) ??
      nonEmptyString(request.persistence?.sessionId) ??
      nonEmptyString(request.env?.PASEO_SESSION_ID);
    if (reqSessionId !== undefined) {
      const bySession = candidates.find((rec) => rec.persistence?.sessionId === reqSessionId);
      if (bySession !== undefined) return bySession;
    }

    if (request.reason !== "resume" && request.reason !== "import") {
      return undefined;
    }

    const reqSeat: RoleName | undefined =
      inferRoleFromProviderId(request.provider) ??
      parseRoleName(request.env?.PASEO_FACTORY_SEAT) ??
      (request.labels?.seat === "agent" || request.labels?.seat === "supervisor" || request.labels?.seat === "lead"
        ? request.labels.seat
        : undefined) ??
      inferRoleSeatFromTitleOrLabels(request.title, request.labels ? { ...request.labels } : undefined);
    const reqProject = nonEmptyString(request.labels?.project) ?? nonEmptyString(request.env?.PASEO_FACTORY_PROJECT);
    const reqProduct = nonEmptyString(request.labels?.product) ?? nonEmptyString(request.env?.PASEO_FACTORY_PRODUCT);
    const reqTask = nonEmptyString(request.labels?.task) ?? nonEmptyString(request.env?.PASEO_FACTORY_TASK);
    const reqCwd = nonEmptyString(request.cwd);

    return candidates.find((rec) => {
      if (rec.seatKind === "peer") {
        if (reqSeat !== undefined && reqSeat !== "agent") return false;
        if (reqTask !== undefined && rec.task === reqTask && (reqProject === undefined || rec.projectSlug === reqProject)) {
          return true;
        }
        return reqCwd !== undefined && rec.cwd !== "" && pathsMatch(reqCwd, rec.cwd);
      }
      if (rec.seatKind === "product-supervisor") {
        if (reqSeat !== "supervisor") return false;
        if (reqProduct !== undefined && rec.productSlug === reqProduct) return true;
        if (reqProject !== undefined && rec.projectSlug === reqProject) return true;
        return reqCwd !== undefined && rec.cwd !== "" && pathsMatch(reqCwd, rec.cwd);
      }
      if (rec.seatKind === "supervisor") {
        if (reqSeat !== "supervisor") return false;
        if (reqProject !== undefined && rec.projectSlug === reqProject) return true;
        return reqCwd !== undefined && rec.cwd !== "" && pathsMatch(reqCwd, rec.cwd);
      }
      // lead
      if (reqSeat !== "lead") return false;
      if (reqProject !== undefined && rec.projectSlug === reqProject) return true;
      return reqCwd !== undefined && rec.cwd !== "" && pathsMatch(reqCwd, rec.cwd);
    });
  };

  const revivableMatch = findMatchingRevivableSeat();
  if (revivableMatch !== undefined) {
    const role: RoleName =
      revivableMatch.seatKind === "peer"
        ? "agent"
        : revivableMatch.seatKind === "lead"
          ? "lead"
          : "supervisor";
    const product =
      revivableMatch.seatKind === "product-supervisor" && revivableMatch.productSlug !== undefined
        ? readProductRegistration(stateDir, revivableMatch.productSlug)
        : undefined;
    const projectSlug =
      product?.primaryProject ??
      revivableMatch.projectSlug ??
      nonEmptyString(request.labels?.project) ??
      "";
    if (projectSlug !== "") {
      const reg = readProjectRegistration(stateDir, projectSlug);
      const promptRoot = reg?.root ?? (revivableMatch.cwd || request.cwd);
      const isWorktreePeer =
        role === "agent" && parseTaskWorktreePath(stateDir, request.cwd || revivableMatch.cwd) !== null;
      const envProject: ProjectIdentity = {
        root: isWorktreePeer ? "" : promptRoot,
        slug: projectSlug,
      };
      const promptProject: ProjectIdentity = { root: promptRoot, slug: projectSlug };
      const record = isHistoryOpen
        ? undefined
        : resolveOrAssociate({
            role,
            projectSlug,
            projectRoot: promptRoot,
            ...(revivableMatch.task !== undefined ? { task: revivableMatch.task } : {}),
          });
      return finalizeSessionOpen({
        role,
        envProject,
        promptProject,
        ...(revivableMatch.task !== undefined ? { task: revivableMatch.task } : {}),
        ...(revivableMatch.productSlug !== undefined ? { productSlug: revivableMatch.productSlug } : {}),
        ...(record?.correlationId !== undefined ? { correlationId: record.correlationId } : {}),
        fromRevivable: true,
      });
    }
  }

  // The native role-provider channel (v0.0.27, ADR 0017 §2): a
  // `factory-supervisor` / `factory-lead` session (or one stamped
  // `PASEO_FACTORY_SEAT`) opening at a Git repository binds its `agentId` to
  // the Project's seat in `project.json` — never displacing another bound
  // session — and re-carries its factory env, so a native `Supervisor
  // (Factory)` chat needs no custom bootstrap to own the Project's mailbox.
  // The third arm (v0.0.91, ADR 0026): the provider was rewritten onto the
  // base runtime provider at create time and the env arrives empty on a cold
  // reopen — the Paseo 0.14.0/0.15.0 `title`/`labels` request fields carry
  // the deterministic seat identity instead.
  const labelAgentSeat: RoleName | undefined =
    request.labels?.seat === "agent"
      ? "agent"
      : request.labels?.seat === undefined && nonEmptyString(request.labels?.task) !== undefined
        ? "agent"
        : undefined;
  const identitySeat: RoleName | undefined =
    inferRoleFromProviderId(request.provider) ??
    parseRoleName(request.env?.PASEO_FACTORY_SEAT) ??
    labelAgentSeat ??
    inferRoleSeatFromTitleOrLabels(request.title, request.labels ? { ...request.labels } : undefined);
  if (identitySeat === "agent") {
    const task =
      nonEmptyString(request.labels?.task) ??
      nonEmptyString(request.env?.PASEO_FACTORY_TASK);
    const labeledSlug =
      nonEmptyString(request.labels?.project) ??
      nonEmptyString(request.env?.PASEO_FACTORY_PROJECT);
    const resolvedProject =
      labeledSlug === undefined && nonEmptyString(request.cwd) !== undefined
        ? resolveProject(request.cwd)
        : undefined;
    const projectSlug = labeledSlug ?? (resolvedProject?.ok ? resolvedProject.slug : undefined);
    if (projectSlug !== undefined) {
      const reg = readProjectRegistration(stateDir, projectSlug);
      const promptRoot = reg?.root ?? request.cwd;
      const isWorktreePeer = parseTaskWorktreePath(stateDir, request.cwd) !== null;
      const record = isHistoryOpen
        ? undefined
        : resolveOrAssociate({
            role: "agent",
            projectSlug,
            projectRoot: promptRoot,
            ...(task !== undefined ? { task } : {}),
          });
      return finalizeSessionOpen({
        role: "agent",
        envProject: { root: isWorktreePeer ? "" : promptRoot, slug: projectSlug },
        promptProject: { root: promptRoot, slug: projectSlug },
        ...(task !== undefined ? { task } : {}),
        ...(record?.correlationId !== undefined ? { correlationId: record.correlationId } : {}),
      });
    }
  }
  if (identitySeat === "supervisor" || identitySeat === "lead") {
    const project = resolveOrBootstrapProject(request.cwd, { stateDir, userHome });
    if (project.ok) {
      let targetIdentity: ProjectIdentity = project;
      let productSlug: string | undefined;
      if (identitySeat === "supervisor") {
        const product = findProductByProject(stateDir, project.slug);
        if (product !== undefined) {
          productSlug = product.slug;
          const primaryReg = readProjectRegistration(stateDir, product.primaryProject);
          if (primaryReg !== undefined) {
            targetIdentity = { slug: primaryReg.slug, root: primaryReg.root };
          }
        }
      }
      // The history-open fence (v0.0.91): reading an old conversation with a
      // recognized seat identity re-carries the seat env but never registers
      // the Project, binds the seat, persists a workspaceId, or issues a new
      // Correlation token.
      const reviveInFlight = isReviveInFlight({
        stateDir,
        seat: identitySeat,
        projectSlug: targetIdentity.slug,
        ...(productSlug !== undefined ? { productSlug } : {}),
        agentId: request.agentId,
        ...(nonEmptyString(request.sessionId) ?? nonEmptyString(request.persistence?.sessionId)
          ? { sessionId: nonEmptyString(request.sessionId) ?? nonEmptyString(request.persistence?.sessionId) }
          : {}),
      });
      if (!isHistoryOpen && !reviveInFlight) {
        ensureProjectRegistered(stateDir, project);
        selfHealProjectSupervisorIfStale(stateDir, project.slug);
        if (targetIdentity.slug !== project.slug) {
          selfHealProjectSupervisorIfStale(stateDir, targetIdentity.slug);
        }
        // Same law as the correlation arm above: only a session that actually
        // holds the seat persists its workspaceId (Implementation Decision 1).
        if (
          bindSeatAgentId(stateDir, targetIdentity.slug, targetIdentity.root, identitySeat, request.agentId) &&
          targetIdentity.slug === project.slug
        ) {
          persistSeatWorkspaceId(stateDir, targetIdentity.slug, targetIdentity.root, request.workspaceId, identitySeat);
        }
      }
      const record = isHistoryOpen ? undefined : resolveOrAssociate({
        role: identitySeat,
        projectSlug: targetIdentity.slug,
        projectRoot: targetIdentity.root,
      });
      return finalizeSessionOpen({
        role: identitySeat,
        envProject: targetIdentity,
        promptProject: targetIdentity,
        ...(productSlug !== undefined ? { productSlug } : {}),
        ...(record?.correlationId !== undefined ? { correlationId: record.correlationId } : {}),
      });
    }
  }
  return undefined;
}

/** Async pre-create sync keeps filesystem provisioning synchronous and never starts stdio helpers. */
export async function syncPeerHelpersBeforeCreate(request: AgentCreateRequest, stateDir: string, userHome?: string): Promise<void> {
  const labels = (request as { labels?: Record<string, string> }).labels ?? (request.config as { labels?: Record<string, string> }).labels;
  const role = inferRoleFromProviderId(request.config.provider) ?? parseRoleName(request.env?.PASEO_FACTORY_SEAT) ?? inferRoleSeatFromTitleOrLabels(request.config.title, labels);
  if (role === "agent" || (role === undefined && parseTaskWorktreePath(stateDir, request.config.cwd))) {
    await syncHelperMcps({ stateDir, userHome });
  }
}
