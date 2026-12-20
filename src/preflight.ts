import { linkedDesignSpecification } from "./linked-design.ts";
import { readRepoManifest } from "./docs-alignment.ts";
import { filterHelperMcpRosterForProject, renderHelperMcpRoster, resolveProjectHelperMcpRoster } from "./helper-mcp-sync.ts";
import type { ProjectHelperMcpRosterEntry } from "./helper-mcp-sync.ts";
import { projectMemoryPresence } from "./project-memory.ts";
/**
 * Seat kickoff packet builder (v0.0.26, ADR 0016 §4) — deterministic, <50ms
 * Node-side repository preflight prepended to Turn 1 of every newly created
 * or rotated `Supervisor` or `Lead` seat.
 *
 * Eliminates the 6-12 exploratory tool calls (`git status`, `ls`, `cat
 * package.json`, `factory status`) that otherwise burn turns and context
 * before `Supervisor` or `Lead` acts.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  LEAD_STORE_RELEASE_LAW,
  LEAD_WAVE_LAWS,
  SUPERVISOR_OUTCOME_BOUNDARY,
  SUPERVISOR_STORE_RELEASE_BOUNDARY,
  SUPERVISOR_STORE_RELEASE_OFF_HINT,
} from "./roles-contract.ts";
import { projectNotebookPath, readProjectNotebook } from "./project.ts";
import { readProjectSettings, readReleaseSettings } from "./project-settings.ts";
import type { ProjectSettings } from "./project-settings.ts";
import { resolveStoreReleaseCapability } from "./store-release-capability.ts";
import { derivePaseoHomeFromStateDir, detectMobilePlatforms } from "./store-release-probe.ts";
import { readVaultStoreReadiness, storeMemoryDir } from "./vault-materialization.ts";
import type { LedgerEvent } from "./events.ts";
import type { LinkedProjectManifestEntry } from "./peer-prompt.ts";

export type { LinkedProjectManifestEntry } from "./peer-prompt.ts";

export interface KickoffProductTopology {
  slug: string;
  name: string;
  primaryProject: string;
  topologyRevision: number;
  members: LinkedProjectManifestEntry[];
}

/**
 * The plugin-owned Project notebook writer surface (v0.5.0, ADR 0052
 * Decision 1 — spec Implementation Decision 6 names `src/preflight.ts` as
 * this surface's home). The law itself lives beside the notebook path
 * helpers in `src/project.ts` so `readProjectNotebook` can trigger the same
 * promotion without a module cycle; the Spool `notebook` handler and every
 * other consumer import the writer from here.
 */
export {
  writeProjectNotebook,
  syncLegacyScratchNotebook,
  PROJECT_NOTEBOOK_MAX_GUARD_ROWS,
  type LegacyNotebookSync,
} from "./project.ts";

export interface SeatKickoffPacketInput {
  role: "supervisor" | "lead";
  projectSlug: string;
  projectRoot: string;
  ledgerEvents: readonly LedgerEvent[];
  lanes?: Record<string, string>;
  helperMcps?: ProjectHelperMcpRosterEntry[];
  projectSettings?: ProjectSettings;
  userHome?: string;
  /**
   * The factory `stateDir` (v0.1.0, ADR 0048 §3). When present, the packet
   * carries the Project notebook's slug-dependent path (`- Project notebook
   * path: …`) plus its bounded content — or the clean empty-state placeholder
   * when the notebook has not been initialized yet — so `Lead` and
   * `Supervisor` never guess `<projectStateDir>/notebook.md`. Omitted: no
   * notebook lines (backward-compatible standalone callers).
   */
  stateDir?: string;
  /**
   * Optional Paseo home directory (`<paseoHome>`) used to probe Vault store
   * readiness and render the read-only Store notebook directory on mobile
   * Projects. Derived from `stateDir` when omitted if `stateDir` sits at
   * `<paseoHome>/plugin-state/paseo-factory`.
   */
  paseoHome?: string;
  /**
   * Omits the static blocks the seat's `config.systemPrompt` already carries
   * (the `linkedDesignSpecification` block, the helper-MCP roster, and the
   * `LEAD_WAVE_LAWS` / `SUPERVISOR_OUTCOME_BOUNDARY` law lines) when the
   * packet is prepended to a system-prompted seat on Turn 1 (v0.0.97, ADR
   * 0047 §1). The `Fire-and-End-Turn` law and every dynamic repository
   * preflight line stay. Default `false`: standalone callers keep the
   * complete self-contained packet.
   */
  omitSystemPromptDuplicates?: boolean;
  /**
   * Emits the Project-gated Store Release law/hint block even when
   * `omitSystemPromptDuplicates: true` (ADR 0071). Set for Pi seats on Turn 1
   * and post-`Handoff` successor kickoffs because shared `Pi harness home`
   * `APPEND_SYSTEM.md` stays Project-agnostic without Store Release rules.
   */
  includeDynamicStoreReleaseContract?: boolean;
  /** Optional Multi-Repo Product topology for Product Supervisor & Member Lead kickoffs (ADR 0085). */
  productTopology?: KickoffProductTopology;
}

function runGitFast(cwd: string, args: readonly string[]): string {
  try {
    const res = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 1_500,
    });
    if (res.status === 0 && typeof res.stdout === "string") {
      return res.stdout.trim();
    }
  } catch {
    // ignore git failures on non-git or transient directories
  }
  return "";
}

function summarizePackageScripts(projectRoot: string): string {
  const pkgPath = join(projectRoot, "package.json");
  const markers = ["Makefile", "Cargo.toml", "go.mod", "pyproject.toml"].filter((m) =>
    existsSync(join(projectRoot, m)),
  );
  let scriptsLine = "";
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        name?: unknown;
        scripts?: Record<string, unknown>;
      };
      if (parsed && typeof parsed.scripts === "object" && parsed.scripts !== null) {
        const entries = Object.entries(parsed.scripts)
          .filter(([, v]) => typeof v === "string")
          .slice(0, 12)
          .map(([k, v]) => `${k}: \`${String(v)}\``);
        if (entries.length > 0) {
          scriptsLine = entries.join(", ");
        }
      }
    } catch {
      // ignore malformed package.json
    }
  }
  const parts: string[] = [];
  if (scriptsLine !== "") parts.push(`package.json scripts (${scriptsLine})`);
  if (markers.length > 0) parts.push(`markers (${markers.join(", ")})`);
  return parts.length > 0 ? parts.join(" · ") : "(no package.json scripts or build markers detected)";
}

function summarizeTopLevelEntries(projectRoot: string): { entries: string; memoryDocs: string } {
  let names: string[] = [];
  try {
    names = readdirSync(projectRoot)
      .filter((name) => name !== ".git" && name !== "node_modules")
      .sort()
      .slice(0, 40);
  } catch {
    // ignore unreadable directory
  }
  const memoryMarkers = [
    "AGENTS.md",
    "CLAUDE.md",
    "CONTEXT.md",
    "ARCHITECTURE.md",
    "GLOSSARY.md",
    ".paseo-factory/manifest.json",
    ".scratch",
  ].filter((m) => existsSync(join(projectRoot, m)));
  return {
    entries: names.length > 0 ? names.join(", ") : "(empty)",
    memoryDocs: memoryMarkers.length > 0 ? memoryMarkers.join(", ") : "(none present yet)",
  };
}

function summarizeLedgerTasks(projectRoot: string, events: readonly LedgerEvent[]): string {
  const tasks = new Map<
    string,
    { task: string; status: string; attempts: number; latestVerdict: string }
  >();
  for (const evt of events) {
    if (evt.event === "contract_set") {
      if (
        projectRoot !== "" &&
        evt.workspace !== projectRoot &&
        !evt.workspace.startsWith(`${projectRoot}/`)
      ) {
        continue;
      }
      tasks.set(evt.task, {
        task: evt.task,
        status: "contracted",
        attempts: 0,
        latestVerdict: "none",
      });
    } else if ("task" in evt && typeof evt.task === "string") {
      const row = tasks.get(evt.task);
      if (!row) continue;
      if (evt.event === "spawn_dispatched") {
        row.status = "running";
      } else if (evt.event === "gate_finished") {
        row.attempts = Math.max(row.attempts, evt.attempt);
        row.latestVerdict = evt.verdict;
        row.status = evt.verdict === "green" ? "green" : "red";
      } else if (evt.event === "attempt_accepted") {
        row.status = `accepted (by ${evt.accepted_by ?? "owner"})`;
      } else if (evt.event === "task_closed") {
        row.status = `closed (by ${evt.closed_by ?? "owner"})`;
      } else if (evt.event === "needs_human") {
        row.status = `needs_human (${evt.reason})`;
      }
    }
  }
  if (tasks.size === 0) return "none (clean slate)";
  const rows = [...tasks.values()];
  // v0.5.0 (ADR 0054 §5, ticket 05): a clean retirement is closed history like
  // an acceptance — it collapses, never occupies an open row.
  const settledClosed = (row: { status: string }): boolean => row.status.startsWith("accepted") || row.status.startsWith("closed");
  const acceptedRows = rows.filter(settledClosed);
  const activeRows = rows.filter((row) => !settledClosed(row));
  const renderRow = (t: { task: string; status: string; attempts: number; latestVerdict: string }): string =>
    `${t.task} [${t.status}, attempts=${t.attempts}, verdict=${t.latestVerdict}]`;
  // ADR 0047 §1.3: once accepted history grows past 3 tasks, closed tasks
  // collapse into one count + latest-tail prefix so the preflight summary
  // stays bounded regardless of total Project history length; unaccepted
  // tasks always keep their full [status, attempts, verdict] entry.
  if (acceptedRows.length > 3) {
    const acceptedSummary = `${acceptedRows.length} accepted/closed (latest: ${acceptedRows.slice(-3).map((r) => r.task).join(", ")})`;
    return activeRows.length > 0 ? `${acceptedSummary}; ${activeRows.map(renderRow).join("; ")}` : acceptedSummary;
  }
  return rows.map(renderRow).join("; ");
}

function resolveKickoffReleaseBranch(
  projectRoot: string,
  configuredBranch: string | undefined,
  currentBranch: string,
): string {
  if (configuredBranch !== undefined && configuredBranch.trim() !== "") {
    return configuredBranch.trim();
  }
  const originHead = runGitFast(projectRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead !== "") {
    return originHead.startsWith("origin/") ? originHead.slice("origin/".length) : originHead;
  }
  return currentBranch === "(detached/unborn)" ? "main" : currentBranch;
}

function resolveKickoffPaseoHome(explicitHome?: string, stateDir?: string): string | undefined {
  if (explicitHome !== undefined && explicitHome.trim() !== "") return explicitHome.trim();
  return derivePaseoHomeFromStateDir(stateDir);
}

/**
 * Folds `store_release_{started,paused,completed,failed}` chronologically by
 * `runId` and renders `- Active store release: ...` for the latest unresolved
 * run (`running` or `paused`), or `undefined` when all runs are resolved or absent.
 */
export function summarizeActiveStoreRelease(events: readonly LedgerEvent[]): string | undefined {
  const runs = new Map<
    string,
    {
      runId: string;
      action: string;
      platforms: readonly string[];
      status: "running" | "paused" | "resolved";
      phase?: string;
      holeKind?: string;
      guidePath?: string;
    }
  >();

  for (const evt of events) {
    if (evt.event === "store_release_started") {
      runs.delete(evt.runId);
      runs.set(evt.runId, {
        runId: evt.runId,
        action: evt.action,
        platforms: evt.platforms,
        status: "running",
      });
    } else if (evt.event === "store_release_paused") {
      const prior = runs.get(evt.runId);
      runs.delete(evt.runId);
      runs.set(evt.runId, {
        runId: evt.runId,
        action: prior?.action ?? "unknown",
        platforms: prior?.platforms ?? [],
        status: "paused",
        phase: evt.phase,
        holeKind: evt.holeKind,
        ...(evt.guidePath === undefined ? {} : { guidePath: evt.guidePath }),
      });
    } else if (evt.event === "store_release_completed" || evt.event === "store_release_failed") {
      const prior = runs.get(evt.runId);
      runs.delete(evt.runId);
      runs.set(evt.runId, {
        runId: evt.runId,
        action: evt.action,
        platforms: prior?.platforms ?? [],
        status: "resolved",
      });
    }
  }

  const latest = [...runs.values()].reverse().find((r) => r.status === "running" || r.status === "paused");
  if (latest === undefined) return undefined;
  const platformsLabel = latest.platforms.length > 0 ? latest.platforms.join(", ") : "none";
  if (latest.status === "running") {
    return `- Active store release: runId=${latest.runId}, action=${latest.action}, platforms=[${platformsLabel}], status=running`;
  }
  const guideSuffix =
    typeof latest.guidePath === "string" && latest.guidePath.trim() !== ""
      ? `, guide=${latest.guidePath}`
      : "";
  return `- Active store release: runId=${latest.runId}, action=${latest.action}, platforms=[${platformsLabel}], status=paused, phase=${latest.phase ?? "unknown"}, holeKind=${latest.holeKind ?? "unknown"}${guideSuffix}`;
}

export function buildSeatKickoffPacket(input: SeatKickoffPacketInput): string {
  const omitDuplicates = input.omitSystemPromptDuplicates === true;
  const branch = runGitFast(input.projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]) || "(detached/unborn)";
  const head = runGitFast(input.projectRoot, ["rev-parse", "--short", "HEAD"]) || "(no commits)";
  const statusRaw = runGitFast(input.projectRoot, ["status", "--porcelain"]);
  const statusLines = statusRaw === "" ? [] : statusRaw.split("\n").slice(0, 20);
  const statusSummary =
    statusLines.length === 0 ? "clean" : `${statusLines.length} modified/untracked: ${statusLines.join(" | ")}`;

  // The Supervisor never edits code — it dispatches a Lead and ends its turn —
  // so its packet leads with the one behavioural law and drops the Lead-only
  // repository inventory (top-level files, memory-docs scan, build/test
  // commands); `Project memory:` already names the files a seat may read.
  const isSupervisor = input.role === "supervisor";
  const leadOnlyLines: string[] = [];
  const leadOnlyBuildLines: string[] = [];
  if (!isSupervisor) {
    const { entries, memoryDocs } = summarizeTopLevelEntries(input.projectRoot);
    leadOnlyLines.push(`- Top-level files: ${entries}`, `- Memory/docs present: ${memoryDocs}`);
    leadOnlyBuildLines.push(`- Build/Test commands: ${summarizePackageScripts(input.projectRoot)}`);
  }
  const tasksSummary = summarizeLedgerTasks(input.projectRoot, input.ledgerEvents);
  const lanesSummary =
    input.lanes !== undefined && Object.keys(input.lanes).length > 0
      ? Object.entries(input.lanes)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ")
      : "default";

  const capability = resolveStoreReleaseCapability({
    projectRoot: input.projectRoot,
    stateDir: input.stateDir,
    projectSlug: input.projectSlug,
  });

  const hasLinkedContracts = input.productTopology !== undefined && input.productTopology.members.length >= 2;
  const linkedToolsSuffix = hasLinkedContracts ? ", `linked_list_files`, `linked_read_file`" : "";
  const roleTools =
    input.role === "supervisor"
      ? capability.supervisorTier === "full"
        ? `\`supervisor_dispatch_lead\`, \`supervisor_inspect_factory\`, \`supervisor_setup_factory\`, \`supervisor_read_ledger\`, \`supervisor_record_store_note\`, \`supervisor_end_cycle\`${linkedToolsSuffix}`
        : `\`supervisor_dispatch_lead\`, \`supervisor_inspect_factory\`, \`supervisor_setup_factory\`, \`supervisor_read_ledger\`, \`supervisor_end_cycle\`${linkedToolsSuffix}`
      : capability.leadEnabled
        ? `\`lead_set_contract\`, \`lead_dispatch_agent\`, \`lead_read_ledger\`, \`lead_verify\`, \`lead_merge\`, \`lead_release\`, \`lead_store_release\`, \`lead_record_store_note\`, \`lead_report_to_supervisor\`${linkedToolsSuffix}`
        : `\`lead_set_contract\`, \`lead_dispatch_agent\`, \`lead_read_ledger\`, \`lead_verify\`, \`lead_merge\`, \`lead_release\`, \`lead_report_to_supervisor\`${linkedToolsSuffix}`;

  const fireAndEndTurn =
    input.role === "supervisor"
      ? "Fire-and-End-Turn: call `supervisor_dispatch_lead` (or run `factory lead dispatch`) and IMMEDIATELY end your turn — never poll, never sleep, and never edit product source code."
      : "Fire-and-End-Turn: orient within <= 3 small boundary reads (dispatch a read-only `scout` or `architect` Peer first whenever deeper repo/design discovery is needed), outline the serial-wave roadmap, call `lead_set_contract` then `lead_dispatch_agent` (or `factory contract` + `factory run`) for the current wave only, and IMMEDIATELY end your turn — never poll, never sleep, never grep raw `ledger.jsonl` or `~/.paseo/plugins/**`, and never edit product source code on `<project-root>`.";

  // v0.1.0 (ADR 0048 §3): the Project notebook rides the packet as dynamic
  // state — its slug-dependent path plus the bounded content (or the clean
  // empty-state placeholder) — placed with the dynamic preflight lines so
  // `omitSystemPromptDuplicates` keeps it. Since v0.5.0 (ADR 0052 Decision 1)
  // the read promotes any legacy untracked `.scratch/notebook.md` first —
  // the seat's Turn 1 self-heals the working tree before a landing can trip.
  const releaseLines: string[] = [];
  const notebookLines: string[] = [];
  let hasNotebookRecipe = false;
  if (input.stateDir !== undefined) {
    const releaseSettings = readReleaseSettings(input.stateDir, input.projectSlug);
    const releaseBranch = resolveKickoffReleaseBranch(input.projectRoot, releaseSettings.branch, branch);
    releaseLines.push(`- Release: mode=${releaseSettings.mode}, branch=${releaseBranch}`);

    const notebookPath = projectNotebookPath(input.stateDir, input.projectSlug);
    const notebook = readProjectNotebook(input.stateDir, input.projectSlug, input.projectRoot);
    hasNotebookRecipe = notebook !== undefined;
    notebookLines.push(`- Project notebook path: ${notebookPath}`);
    notebookLines.push(
      notebook !== undefined
        ? `- Project notebook (${notebookPath}):\n${notebook}`
        : `- Project notebook (${notebookPath}): (none yet — initialize on first verified Gate or observed failure mechanism)`,
    );
  }

  const manifestContextLines: string[] = [];
  if (!isSupervisor) {
    const manifestRes = readRepoManifest(input.projectRoot);
    if (manifestRes.ok) {
      const { verification, defaults } = manifestRes.manifest;
      if (!hasNotebookRecipe) {
        const verificationParts: string[] = [];
        if (verification.fastSlice) verificationParts.push(`fastSlice=\`${verification.fastSlice}\``);
        if (verification.fullGate) verificationParts.push(`fullGate=\`${verification.fullGate}\``);
        if (verification.sequentialFlag) verificationParts.push(`sequentialFlag=\`${verification.sequentialFlag}\``);
        if (verificationParts.length > 0) {
          manifestContextLines.push(`- Repo manifest verification (Turn-1 fallback): ${verificationParts.join(" · ")}`);
        }
      }
      if (defaults.worktreeInclude !== undefined && defaults.worktreeInclude.length > 0) {
        manifestContextLines.push(
          `- Advisory worktree include (not auto-copied): ${defaults.worktreeInclude.join(", ")}`,
        );
      }
    }
  }

  const activeStoreRelease = summarizeActiveStoreRelease(input.ledgerEvents);
  const fullStoreInfo = isSupervisor ? capability.supervisorTier === "full" : capability.leadEnabled;
  if (fullStoreInfo) {
    const detectedPlatforms = detectMobilePlatforms(input.projectRoot);
    const effectivePaseoHome = resolveKickoffPaseoHome(input.paseoHome, input.stateDir);
    const vault = effectivePaseoHome !== undefined
      ? readVaultStoreReadiness(effectivePaseoHome)
      : { ascKey: false, appleTeamId: false, gplayJson: false };
    const storeNotebookDir = effectivePaseoHome !== undefined
      ? storeMemoryDir(effectivePaseoHome)
      : "<paseoHome>/vault-runtime/store-memory";
    const platformsLabel = detectedPlatforms.length > 0 ? detectedPlatforms.join(", ") : "none";
    releaseLines.push(
      `- Store release: mode=${capability.mode}, platforms=[${platformsLabel}], vault={ascKey=${vault.ascKey}, appleTeamId=${vault.appleTeamId}, gplayJson=${vault.gplayJson}}`,
    );
    if (activeStoreRelease !== undefined) releaseLines.push(activeStoreRelease);
    releaseLines.push(
      `- Store notebook (read-only): ${storeNotebookDir} (lessons.md, apps/<canonical-app>.md)`,
    );
  } else {
    if (isSupervisor && capability.supervisorTier === "off-hint") {
      releaseLines.push(`- ${SUPERVISOR_STORE_RELEASE_OFF_HINT}`);
    }
    if (activeStoreRelease !== undefined) {
      releaseLines.push(activeStoreRelease);
    }
  }

  const emitStoreReleaseLaw = !omitDuplicates || input.includeDynamicStoreReleaseContract === true;
  const dynamicStoreReleaseLawLines = emitStoreReleaseLaw
    ? input.role === "lead"
      ? capability.leadEnabled
        ? [`- Law: ${LEAD_STORE_RELEASE_LAW}`]
        : []
      : capability.supervisorTier === "full"
        ? [`- Law: ${SUPERVISOR_STORE_RELEASE_BOUNDARY}`]
        : []
    : [];

  const linkedDesign = !omitDuplicates ? linkedDesignSpecification(input.projectRoot, undefined, input.role) : "";
  let resolvedHelperMcps: ProjectHelperMcpRosterEntry[] = [];
  if (input.role === "lead" && !omitDuplicates) {
    if (input.helperMcps !== undefined) {
      if (input.projectSettings !== undefined || input.stateDir !== undefined) {
        const settings =
          input.projectSettings ??
          (input.stateDir ? readProjectSettings(input.stateDir, input.projectSlug) : undefined);
        resolvedHelperMcps = filterHelperMcpRosterForProject(input.helperMcps, {
          projectRoot: input.projectRoot,
          ...(settings !== undefined ? { projectSettings: settings } : {}),
        });
      } else {
        resolvedHelperMcps = input.helperMcps;
      }
    } else if (input.stateDir !== undefined && input.userHome !== undefined) {
      resolvedHelperMcps = resolveProjectHelperMcpRoster({
        stateDir: input.stateDir,
        userHome: input.userHome,
        projectSlug: input.projectSlug,
        projectRoot: input.projectRoot,
        includeApprovalRequiredRepoMcps: true,
      });
    }
  }
  const helperRoster = input.role === "lead" && !omitDuplicates ? renderHelperMcpRoster(resolvedHelperMcps) : "";
  const staticLawLines = omitDuplicates
    ? []
    : input.role === "lead"
      ? LEAD_WAVE_LAWS.map((law) => `- Law: ${law}`)
      : [`- Law: ${SUPERVISOR_OUTCOME_BOUNDARY}`];

  const section1Lines = [
    "## 1. Role & Core Goal",
    `- Seat: ${input.role} (project ${input.projectSlug})`,
    `- Role MCP tools (paseo_factory): ${roleTools}`,
    ...(linkedDesign === "" ? [] : [linkedDesign]),
  ];

  const section2Lines = [
    "## 2. Front-Loaded Rules & Negative Constraints",
    `- Law: ${fireAndEndTurn}`,
    ...staticLawLines,
    ...dynamicStoreReleaseLawLines,
  ];

  const section3Lines = [
    "## 3. Repository & Task State",
    `- Workspace: ${input.projectRoot}`,
    `- Git: branch=\`${branch}\`, head=\`${head}\`, status=${statusSummary}`,
    ...releaseLines,
    ...leadOnlyLines,
    `- ${projectMemoryPresence(input.projectRoot)}`,
    ...leadOnlyBuildLines,
    `- Active lanes: ${lanesSummary}`,
    `- Ledger tasks: ${tasksSummary}`,
  ];

  const section4Lines = [
    "## 4. Verification, Notebook & Helper Context",
    ...notebookLines,
    ...manifestContextLines,
    ...(notebookLines.length === 0
      ? [
          isSupervisor
            ? "- Verification gate: delegated to Lead via `supervisor_dispatch_lead`."
            : "- Verification gate: run Contract `gate` via `lead_verify` / `agent_claim`.",
        ]
      : []),
    ...(helperRoster === "" ? [] : [helperRoster]),
  ];

  const section5Lines = [
    "## 5. Output & Turn Protocol",
    `- Turn protocol: ${
      isSupervisor
        ? "relay measured Ledger/Gate/Watch/report facts via `supervisor_dispatch_lead` or Owner chat; never edit product code."
        : "contract and dispatch one bounded wave via `lead_set_contract` + `lead_dispatch_agent` (or report completion via `lead_report_to_supervisor`), then end turn."
    }`,
  ];

  const productTopologyLines: string[] = [];
  if (input.productTopology !== undefined) {
    const topo = input.productTopology;
    const formatMemberLine = (m: LinkedProjectManifestEntry, prefix: string): string => {
      const roleLabel = m.role ? `role=${m.role}, ` : "";
      const depsLabel = m.dependsOn.length > 0 ? m.dependsOn.join(",") : "none";
      const headLabel = m.headSha ? m.headSha.slice(0, 7) : "unborn";
      const contractsLabel = m.contractPaths.length > 0 ? m.contractPaths.join(", ") : "(none)";
      const primaryTag = m.isPrimary ? " [primary]" : "";
      return `- ${prefix} ${m.slug}${primaryTag}: ${roleLabel}dependsOn=[${depsLabel}], root=${m.root}, head=${headLabel}, contracts=[${contractsLabel}]`;
    };
    if (isSupervisor) {
      productTopologyLines.push(
        `## Product Topology (${topo.slug} · rev ${topo.topologyRevision})`,
        `- Product: ${topo.name} (${topo.slug}), primaryProject=${topo.primaryProject}`,
        "- Coordination: `supervisor_dispatch_lead` targets a member (`project` or `workspace`) and accepts `dispatchId` + `waitFor`; `supervisor_setup_factory` supports `set_product_member_contract`; inspect contracts read-only via `linked_list_files` / `linked_read_file`.",
        ...topo.members.map((m) => formatMemberLine(m, "Member")),
      );
    } else {
      const siblings = topo.members.filter((m) => m.slug !== input.projectSlug);
      productTopologyLines.push(
        `## Linked Projects (Read-Only Contracts — ${topo.slug} · rev ${topo.topologyRevision})`,
        `- Product: ${topo.name} (${topo.slug}), primaryProject=${topo.primaryProject}`,
        "- Cross-repo access: use `linked_list_files` / `linked_read_file` for read-only sibling contract reads, and `lead_report_to_supervisor` (`dispatchId` / `outcome` / `contractDigest`) for contract handoffs.",
        ...(siblings.length > 0
          ? siblings.map((m) => formatMemberLine(m, "Sibling"))
          : ["- (No sibling members configured yet)"]),
      );
    }
  }

  return [
    `--- [paseo-factory seat kickoff packet · role=${input.role} · project=${input.projectSlug}] ---`,
    ...section1Lines,
    ...section2Lines,
    ...section3Lines,
    ...productTopologyLines,
    ...section4Lines,
    ...section5Lines,
    `--- [end seat kickoff packet] ---`,
    "",
  ].join("\n");
}
