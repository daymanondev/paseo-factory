/**
 * The Pi harness home provisioner (v0.0.16, ADR 0011): every factory role —
 * `supervisor`, `lead`, working `agent`, and the tool-less `headless` pass —
 * runs pi inside an isolated `PI_CODING_AGENT_DIR` materialized on demand at
 * `<stateDir>/pi-agent/<role>` (Peer homes live under their Project state). Each harness home carries a GENERATED
 * clean-room `settings.json` (zero user packages, zero user extensions —
 * only the operator's model/thinking defaults ride along) and a SANITIZED
 * `mcp.json` (legacy `pi-mcp-adapter` `"auth": "oauth"` strings stripped for
 * Pi v1.3.0's native `builtin:mcp`), while authentication, custom models,
 * OAuth credentials, and the `sessions/` tree stay SHARED through symlinks
 * back to the operator's Pi home. The operator's prompt contamination —
 * `SYSTEM.md`, `extensions/` — is never linked or copied, so no role or
 * headless pass ever inherits the operator's global TUI rules or pays its
 * package-resolution cost. Since v0.0.20 (ADR 0013) the three interactive
 * roles each carry a MANAGED `APPEND_SYSTEM.md` — their immutable SLP
 * contract + MCP/CLI fallback pointer (`ROLE_PROMPTS[role]`), the file
 * Pi's `DefaultResourceLoader` reloads into `_baseSystemPrompt` on every
 * turn, every `/compact`, and every `agent.session_open` resume (the
 * compaction-proof channel `config.systemPrompt` alone is not) — and
 * `supervisor` alone additionally symlinks the operator's `prompts/` and
 * `skills/` back in, keeping 100% of the Owner's personal slash commands
 * and skills on Supervisor while `lead`, `agent`, and `headless` stay
 * strictly stripped.
 *
 * Provisioning is idempotent and synchronous (the role-env seam that calls it
 * returns a plain env record, never a Promise): a second call finds the same
 * home in the same state, re-synchronizing `mcp.json` so operator edits
 * propagate on the next session open or create, and never duplicates or
 * breaks a symlink it already made. Since v0.0.38 (ADR 0026 §1) an
 * already-correct symlink is never removed and recreated — the supervisor's
 * forbidden-name sweep spares the operator-command links the same pass
 * links right back, closing the brief filesystem race window two Projects
 * opening Pi sessions concurrently could meet.
 *
 * Placement: this file is pure Node (zero Paseo imports) and lives in `src/`
 * because two consumers on opposite sides of the placement law need it —
 * `src/lanes.ts` imports it directly, and `plugin/server/roles.ts` imports
 * the verbatim copy `scripts/sync-plugin-core.mjs` vendors into
 * `plugin/server/core/` (the `./core/project.ts` precedent).
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isReadOnlyPeerDisposition, type PeerDisposition } from "./events.ts";
import { classifyRepoMcps, discoverHelperMcps, materializeHelperOAuth, readHelperOAuth, resolveProjectHelperMcps, resolveRoleScopedMcpServers } from "./helper-mcp-sync.ts";
import type { HelperMcpOptions } from "./helper-mcp-sync.ts";
import { readProjectSettings } from "./project-settings.ts";
import { discoverRepoMcps, discoverRepoSkills, hasUntrustedPiMcp, inspectPiMcpFile, inspectRepoMcps } from "./repo-capabilities.ts";
import type { RepoSkillEntry } from "./repo-capabilities.ts";
import { resolveRoleSkillsForProject } from "./skill-hub.ts";
import { projectStateDir } from "./project.ts";
import { renderRoleAppendSystem } from "./roles-contract.ts";

export { renderRoleAppendSystem } from "./roles-contract.ts";

/** The factory roles that get an isolated Pi harness home (spec §Implementation Decisions 1). */
export type PiAgentRole = "supervisor" | "lead" | "agent" | "headless";

/** The interactive roles — every factory role except the tool-less `headless` pass. */
export type InteractivePiAgentRole = Exclude<PiAgentRole, "headless">;

export interface ProvisionPiHomeOptions {
  /** Shared role homes live here; Project Peers use `projects/<slug>/pi-agent/agent/tasks/<task>` when Task-bound. */
  stateDir: string;
  role: PiAgentRole;
  /** Identity for per-Project Peer isolation and skill-pack resolution. */
  project?: { root: string; slug: string };
  /** Active Task worktree root, when distinct from `project.root`. */
  worktreeRoot?: string;
  /** Task identity isolates one-off Contract skills beneath the Project Peer home. */
  task?: string;
  /** Peer disposition least-privilege filter (engineer, scout, architect, reviewer). */
  disposition?: PeerDisposition;
  configuredPacks?: string[];
  contractSkills?: string[];
  /** Explicit isolated destination for opt-in execution adapters. */
  roleHome?: string;
  /**
   * The operator's Pi agent home the shared-state symlinks point back at.
   * Default `<homedir>/.pi/agent`; hermetic tests pass a temp directory and
   * never read the real one.
   */
  sourceAgentDir?: string;
  /**
   * The shared engineering skills catalog the generated `"agent"` skills
   * filters pin — default Pi's `~` form (`~/.agents/skills`, expanded by pi
   * at session time against the runtime home); hermetic tests pass an
   * explicit directory and the filters derive from it verbatim.
   */
  agentsSkillsDir?: string;
  helperMcpSources?: Omit<HelperMcpOptions, "stateDir">;
  /**
   * Overrides the role's canonical `ROLE_PROMPTS[role]` as the managed
   * `APPEND_SYSTEM.md` content (v0.0.20, ADR 0013). Interactive roles only —
   * `headless` never gets one; an empty string writes nothing.
   */
  appendSystemPrompt?: string;
}

/**
 * The canonical per-role SLP contracts (v0.0.20, ADR 0013 Decision 2; unified
 * in v0.0.23, ADR 0015 §4 via `src/roles-contract.ts`): each interactive
 * role's immutable law plus its exact `factory` CLI command vocabulary — the
 * content `provisionPiAgentHome` writes to the role's managed
 * `APPEND_SYSTEM.md`, the file Pi's `DefaultResourceLoader` reloads into
 * `_baseSystemPrompt` on every turn, every `/compact`, and every
 * `agent.session_open` resume.
 */
export const ROLE_PROMPTS: Record<InteractivePiAgentRole, string> = {
  supervisor: renderRoleAppendSystem("supervisor"),
  lead: renderRoleAppendSystem("lead"),
  agent: renderRoleAppendSystem("agent"),
};

/**
 * The shared state that rides along as symlinks when present in the source
 * home: provider auth, custom model definitions, and every OAuth credential
 * store shape pi has used (so `/mcp login` tokens are shared in both
 * directions).
 */
const SHARED_STATE_NAMES = ["auth.json", "models.json", "models-store.json", "mcp-oauth", "mcp-oauth.json", "oauth", "credentials"] as const;

/** The operator's prompt contamination — never linked, never copied, kept absent. */
const FORBIDDEN_NAMES = ["APPEND_SYSTEM.md", "SYSTEM.md", "extensions", "prompts", "skills"] as const;

/**
 * The operator's personal command surface `supervisor` alone links back
 * (v0.0.20, ADR 0013): 100% Owner slash-command and skill parity on
 * Supervisor, while `lead`, `agent`, and `headless` stay strictly stripped.
 */
const OPERATOR_COMMAND_NAMES = ["prompts", "skills"] as const;

/** The only source-settings keys the clean room preserves, and only when strings. */
const OPERATOR_DEFAULT_KEYS = ["defaultProvider", "defaultModel", "defaultThinkingLevel"] as const;

/** The three core Lead skills (ADR 0010 §6) — the `lead` role's whole `<available_skills>`. */
const CORE_LEAD_SKILLS = ["codebase-design", "domain-modeling", "tdd"] as const;


/**
 * Whether `execPath` is an Electron / `Paseo Helper` binary (v0.0.27, ADR
 * 0017 §2): under Paseo Desktop on macOS `process.execPath` points at the
 * Electron helper, and spawning it for `bridge.mjs` without
 * `ELECTRON_RUN_AS_NODE=1` aborts at Electron startup (`Unable to find helper
 * app`) — so those spawns carry the Node-mode flag in their env.
 */
export function isElectronNodeBinary(execPath: string): boolean {
  return /Paseo Helper/i.test(execPath) || /electron/i.test(execPath) || process.versions.electron !== undefined;
}

/**
 * Materializes (idempotently) the isolated Pi harness home for `role` and
 * returns its path — the value callers inject as `PI_CODING_AGENT_DIR`.
 */
export function provisionPiAgentHome(input: ProvisionPiHomeOptions): string {
  const sourceAgentDir = input.sourceAgentDir ?? join(homedir(), ".pi", "agent");
  const baseHome = join(input.role === "agent" && input.project ? projectStateDir(input.stateDir, input.project.slug) : input.stateDir, "pi-agent", input.role);
  const task = input.role === "agent" && input.project ? input.task : undefined;
  if (task !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(task)) throw new Error(`invalid Task identity: ${task}`);
  const roleHome = input.roleHome ?? (task === undefined ? baseHome : join(baseHome, "tasks", task));
  mkdirSync(roleHome, { recursive: true });
  for (const forbidden of FORBIDDEN_NAMES) {
    // v0.0.38, ADR 0026 §1 — the sweep must never churn a symlink the same
    // provision pass links right back: `supervisor`'s prompts/skills are both
    // forbidden names and operator-command links, so an already-correct link
    // stays untouched. The remove/recreate window is what two Projects
    // opening Pi sessions concurrently could race inside.
    if (input.role === "supervisor" && (OPERATOR_COMMAND_NAMES as readonly string[]).includes(forbidden)) {
      if (symlinkPointsAt(join(roleHome, forbidden), join(sourceAgentDir, forbidden))) continue;
    }
    rmSync(join(roleHome, forbidden), { recursive: true, force: true });
  }
  // Strictly after the sweep — anything written or linked before it would
  // be deleted as contamination (the sweep's ordering is load-bearing).
  writeAppendSystemMd(roleHome, input.role, input.appendSystemPrompt);
  const peerSkills = input.role === "agent" ? resolveRoleSkillsForProject({
    stateDir: input.stateDir, role: "peer", projectRoot: input.project?.root,
    userHome: input.helperMcpSources?.userHome, configuredPacks: input.configuredPacks,
    contractSkills: input.contractSkills,
  }) : undefined;
  const repoSkills = input.role === "agent" ? discoverRepoSkills(input.project?.root) : [];
  const helperMcpOptions: HelperMcpOptions = {
    stateDir: input.stateDir,
    piAgentDir: sourceAgentDir,
    piOnly: input.sourceAgentDir !== undefined && input.helperMcpSources === undefined,
    ...input.helperMcpSources,
    roleHome,
  };
  let defaultProjectTrust: "always" | "never" = "always";
  const trustRoots = Array.from(
    new Set(
      [input.project?.root, input.worktreeRoot]
        .map((r) => (typeof r === "string" ? r.trim() : ""))
        .filter((r) => r !== ""),
    ),
  );
  if (input.role !== "agent") {
    defaultProjectTrust = "never";
  } else if (trustRoots.length > 0) {
    try {
      const piInspections = trustRoots.map((root) => inspectPiMcpFile(root));
      if (piInspections.some((info) => info.exists)) {
        if (isReadOnlyPeerDisposition(input.disposition)) {
          defaultProjectTrust = "never";
        } else {
          const projectSettings =
            input.project?.slug && input.project.slug.trim() !== ""
              ? readProjectSettings(input.stateDir, input.project.slug)
              : undefined;
          if (trustRoots.some((root) => hasUntrustedPiMcp(root, projectSettings?.repoMcpTrust))) {
            defaultProjectTrust = "never";
          } else {
            const catalogNames = new Set(
              discoverHelperMcps(helperMcpOptions).servers.map((server) => server.name),
            );
            if (
              piInspections.some(
                (info) =>
                  info.hasInvalidFile ||
                  info.hasSkippedEntries ||
                  info.hasDisabledWithoutEnabledFalse ||
                  info.entries.some((entry) => entry.enabled && catalogNames.has(entry.name)),
              )
            ) {
              defaultProjectTrust = "never";
            }
          }
        }
      }
    } catch {
      defaultProjectTrust = "never";
    }
  }
  writeSettingsJson(sourceAgentDir, roleHome, input.role, input.agentsSkillsDir ?? "~/.agents/skills", peerSkills, repoSkills, defaultProjectTrust);
  syncMcpJson(sourceAgentDir, roleHome, input.role, input.stateDir, input);
  for (const name of SHARED_STATE_NAMES) {
    const source = join(sourceAgentDir, name);
    if (input.role === "agent" && name === "mcp-oauth") continue;
    if (existsSync(source)) ensureSymlink(source, join(roleHome, name));
  }
  // Supervisor alone keeps the Owner's personal slash commands and skills:
  // prompts/ and skills/ symlink back to the source home when present
  // (v0.0.20, ADR 0013); lead, agent, and headless stay strictly stripped.
  if (input.role === "supervisor") {
    for (const name of OPERATOR_COMMAND_NAMES) {
      const source = join(sourceAgentDir, name);
      if (existsSync(source)) ensureSymlink(source, join(roleHome, name));
    }
  }
  const sessions = join(sourceAgentDir, "sessions");
  try {
    mkdirSync(sessions, { recursive: true });
  } catch {
    // A source home that is neither writable nor creatable cannot carry
    // sessions — skip the link rather than fail the seat (spec: "when the
    // source dir is writable or creatable").
  }
  if (existsSync(sessions)) ensureSymlink(sessions, join(roleHome, "sessions"));
  return roleHome;
}

/**
 * The managed `APPEND_SYSTEM.md` (v0.0.20, ADR 0013 Decision 2): the three
 * interactive roles carry their immutable SLP contract — an explicit
 * `appendSystemPrompt` overrides the role default verbatim — while the
 * tool-less `headless` pass never gets one (the forbidden-name sweep keeps
 * it absent) and an empty override writes nothing. The file Pi reloads into
 * `_baseSystemPrompt` on every turn, every `/compact`, and every
 * `agent.session_open` resume — this call is the compaction-proof channel.
 */
function writeAppendSystemMd(roleHome: string, role: PiAgentRole, appendSystemPrompt: string | undefined): void {
  if (role === "headless") return;
  const content = appendSystemPrompt ?? ROLE_PROMPTS[role];
  if (content === "") return;
  writeFileSync(join(roleHome, "APPEND_SYSTEM.md"), content.endsWith("\n") ? content : `${content}\n`);
}

/**
 * The generated clean-room settings: the operator's model/thinking defaults
 * (when strings) plus the enforced floor — `packages: []`,
 * `extensions: ["-builtin:llama.cpp"]` (keeping `builtin:mcp`,
 * `builtin:codemode`, and `builtin:tool-search` enabled), `quietStartup`,
 * and `defaultProjectTrust: "always"` so `<project-root>/.pi/mcp.json`
 * overrides work. Lead receives its three core skills; Peer receives Core,
 * enabled Project packs, and explicit Contract skills under `agentsSkillsDir`;
 * `supervisor` leaves `"skills"` out so pi auto-discovers all of
 * `~/.agents/skills`; `headless` denies every skill and every interactive
 * builtin extension on top of the CLI's own `--no-*` flags.
 */
function writeSettingsJson(
  sourceAgentDir: string,
  roleHome: string,
  role: PiAgentRole,
  agentsSkillsDir: string,
  peerSkills?: string[],
  repoSkills: readonly RepoSkillEntry[] = [],
  defaultProjectTrust: "always" | "never" = "always",
): void {
  const settings: Record<string, unknown> = {};
  const source = readJsonObject(join(sourceAgentDir, "settings.json"));
  if (source !== undefined) {
    for (const key of OPERATOR_DEFAULT_KEYS) {
      const value: unknown = source[key];
      if (typeof value === "string") settings[key] = value;
    }
  }
  settings.packages = [];
  settings.extensions =
    role === "headless"
      ? ["-builtin:llama.cpp", "-builtin:mcp", "-builtin:codemode", "-builtin:tool-search"]
      : ["-builtin:llama.cpp"];
  settings.quietStartup = true;
  settings.defaultProjectTrust = defaultProjectTrust;
  if (role === "supervisor" || role === "lead") {
    settings.defaultTools = ["read", "bash", "grep", "find", "ls"];
  }
  if (role === "lead") {
    settings.skills = ["!*", ...CORE_LEAD_SKILLS.map((skill) => `+${join(agentsSkillsDir, skill)}`)];
  } else if (role === "agent") {
    const repoSkillByName = new Map(repoSkills.map((s) => [s.name, s]));
    settings.skills = [
      "!*",
      ...(peerSkills ?? []).map((skill) => {
        const repoSkill = repoSkillByName.get(skill);
        return `+${repoSkill ? repoSkill.path : join(agentsSkillsDir, skill)}`;
      }),
    ];
  } else if (role === "headless") {
    settings.skills = ["!*"];
    settings.defaultThinkingLevel = "off";
  }
  writeFileSync(join(roleHome, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`);
}

/**
 * Copies operator helper servers only into the working Agent home. Coordination
 * seats get only the bridge, with an explicit client timeout. Sanitizes for Pi
 * v1.3.0's native `builtin:mcp`: every server entry whose `auth` is the
 * legacy `pi-mcp-adapter` string `"oauth"` loses `auth`, while valid object
 * shapes (`auth: { provider: "..." }`) and every other field pass through
 * untouched, and `paseo_factory` is always injected with `"exposure": "direct"`
 * so Pi declares `mcp__paseo_factory__*` tools directly to the model instead
 * of hiding them in `codemode` (v0.0.26, ADR 0016 §3). Only the three
 * session-bearing roles get an `mcp.json` — the tool-less `headless` pass runs
 * `--no-tools` and never sees an MCP server.
 */
function syncMcpJson(sourceAgentDir: string, roleHome: string, role: PiAgentRole, stateDir: string, input: ProvisionPiHomeOptions): void {
  const target = join(roleHome, "mcp.json");
  if (role === "headless") return;
  const options: HelperMcpOptions = { stateDir, piAgentDir: sourceAgentDir, piOnly: input.sourceAgentDir !== undefined && input.helperMcpSources === undefined, ...input.helperMcpSources, roleHome };
  const scopedOptions = {
    ...options,
    ...(input.project?.slug ? { projectSlug: input.project.slug } : {}),
    ...(input.project?.root ? { projectRoot: input.project.root } : {}),
    ...(input.disposition !== undefined ? { disposition: input.disposition } : {}),
  };
  if (role === "agent") {
    materializeHelperOAuth(options, readHelperOAuth(options, resolveProjectHelperMcps(scopedOptions)));
  }
  const mcpServers = resolveRoleScopedMcpServers({ ...scopedOptions, role, pi: true });
  if (
    role === "agent" &&
    input.worktreeRoot &&
    input.worktreeRoot.trim() !== "" &&
    (!input.project?.root || resolve(input.worktreeRoot) !== resolve(input.project.root))
  ) {
    const wtInspection = inspectRepoMcps(input.worktreeRoot);
    if (wtInspection.hasInvalidFile || wtInspection.hasSkippedEntries) {
      for (const r of discoverRepoMcps(input.project?.root)) {
        delete mcpServers[r.name];
      }
    } else if (wtInspection.entries.length > 0) {
      const wtClassified = classifyRepoMcps({
        stateDir,
        projectSlug: input.project?.slug,
        projectRoot: input.worktreeRoot,
      });
      for (const r of wtClassified) {
        if (r.trustState !== "trusted" || !r.enabled) {
          delete mcpServers[r.name];
        }
      }
    }
  }
  mcpServers.paseo_factory = {
    command: process.execPath,
    args: [join(stateDir, "bin", "bridge.mjs"), "--role", role, "--state-dir", stateDir],
    exposure: "direct",
    timeout: 600,
    // Paseo Desktop's execPath is an Electron helper — bridge.mjs must run in
    // Node mode (v0.0.27, ADR 0017 §2).
    ...(isElectronNodeBinary(process.execPath) ? { env: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
  };
  writeFileSync(target, `${JSON.stringify({ mcpServers }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(target, 0o600);
}

/**
 * Whether `linkPath` is a symlink already pointing at `target` — checked
 * with `lstatSync`/`readlinkSync` BEFORE any removal (v0.0.38, ADR 0026 §1):
 * the raw link text matches, or both sides resolve to the same real path
 * (a link spelled relatively or through a resolved symlink chain). Never
 * throws; anything absent or unreadable is simply not the expected link.
 */
function symlinkPointsAt(linkPath: string, target: string): boolean {
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) return false;
    if (readlinkSync(linkPath) === target) return true;
    return realpathSync(linkPath) === realpathSync(target);
  } catch {
    return false; // absent, broken, or unreadable — the caller (re)creates it
  }
}

/**
 * Points `linkPath` at `target`, replacing whatever else sits there — unless
 * the exact link already exists, in which case it is left untouched: a
 * re-provision never duplicates or breaks a symlink it already made.
 */
function ensureSymlink(target: string, linkPath: string): void {
  if (symlinkPointsAt(linkPath, target)) return;
  rmSync(linkPath, { recursive: true, force: true });
  symlinkSync(target, linkPath);
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The parsed object at `path`, or undefined when absent, invalid, or not an object. */
function readJsonObject(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
