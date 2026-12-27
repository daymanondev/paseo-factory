/**
 * Persistent Design Lead Runner & Ephemeral Design Peer Orchestrator (ADR 0102).
 *
 * Keeps 100% of design iteration traffic, pin feedback, and mechanical Design
 * Gate checks outside `Supervisor`, `Engineering Lead`, and `ledger.jsonl`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  DESIGN_LEAD_DEFAULT_TIMEOUT_MS,
  DESIGN_LEAD_MAX_TURN_TIMEOUT_MS,
  DESIGN_PEER_MAX_ATTEMPTS,
  TRUSTED_DESIGN_COMMIT_PREFIX,
  appendDesignLeadMessage,
  appendDesignWaveSummary,
  backupDesignDirectory,
  buildDesignLeadHandoffExtractionPrompt,
  buildDesignLeadKickoffContext,
  buildDesignLeadOwnerPrompt,
  buildDesignPeerPrompt,
  buildDesignPeerReportToLead,
  clearDesignBackup,
  designBackupDir,
  designLeadHandoffPath,
  designLeadStatePath,
  designNotebookPath,
  findDirtyNonDesignPaths,
  readDesignLeadHandoff,
  readDesignLeadState,
  readDesignNotebook,
  recoverInterruptedDesignLeadState,
  restoreDesignDirectoryFromBackup,
  runMechanicalDesignGate,
  toDesignLeadPublicView,
  writeDesignLeadHandoff,
  writeDesignLeadState,
  writeDesignNotebook,
  type DesignLeadPublicView,
  type DesignPeerDisposition,
} from "./core/design-lead.ts";
import {
  defaultBrandStyleProfile,
  readBrandStyle,
  readDesignState,
  writeBrandStyle,
  writeDesignState,
  type BrandStyleArchetypeId,
  type DesignPinComment,
} from "./core/design-studio/brand-style.ts";
import { loadLanes, parseLane } from "./core/lanes.ts";
import { listProjectRegistrations, readProjectRegistration, resolveProject } from "./core/project.ts";
import { withProjectIngressLock } from "./core/project-ingress-lock.ts";
import { commitDesignStudioFilesOnRoot } from "./core/workspace.ts";
import { readLeadContextTokens } from "./context-tokens.ts";
import { isPaseoWorkspaceArchivedOnDisk, restoreDaemonWorkspaceViaWs, stopAgentViaCli } from "./daemon-cli.ts";
import { handoffMarkTokens } from "./handoff-limits.ts";
import { laneProviderConfig } from "./provider-lanes.ts";
import type { SurfaceAgentSnapshot } from "./surface-rpc.ts";
import { refetchTurnTimeline, type TurnTimelineSource } from "./turn-timeline.ts";

export interface DesignLeadDaemonApi {
  agents: {
    list(options?: {
      includeBackground?: boolean;
      filter?: { labels?: Record<string, string>; includeArchived?: boolean; includeBackground?: boolean };
    }): Promise<{ entries: { agent: SurfaceAgentSnapshot }[] }>;
    create(options: {
      config: { provider: string; thinkingOptionId?: string; featureValues?: Record<string, unknown> };
      cwd: string;
      title: string;
      labels: Record<string, string>;
      prompt?: string;
      workspaceId?: string;
    }): Promise<{ id: string }>;
    ref(id: string): {
      send(text: string): Promise<void>;
      archive(): Promise<unknown>;
      timeline?: Pick<TurnTimelineSource, "refetch">;
    };
  };
  workspaces?: {
    open?(input: { cwd: string }): Promise<{ id?: string; projectId?: string }>;
    ref(id: string): {
      agents: {
        create(options: {
          config: { provider: string; thinkingOptionId?: string; featureValues?: Record<string, unknown> };
          title: string;
          labels: Record<string, string>;
          prompt?: string;
        }): Promise<{ id: string }>;
      };
    };
  };
}

export interface DesignLeadRunnerDeps {
  stateDir: string;
  home: string;
  daemon: () => DesignLeadDaemonApi | undefined;
  onLog?: (message: string) => void;
  onStateChange?: (event: { projectSlug: string; projectRoot: string; status: string }) => void;
  onInvalidateSnapshot?: () => void;
  stopAgent?: (agentId: string, home?: string) => Promise<unknown>;
  markPluginArchive?: (agentId: string) => void;
  clearPluginArchive?: (agentId: string) => void;
  inactivityTimeoutMs?: number;
  maxTurnTimeoutMs?: number;
  handoffTimeoutMs?: number;
}

type TurnWaitOutcome =
  | { outcome: "completed"; assistantText?: string }
  | { outcome: "error"; error: string }
  | { outcome: "timeout"; error: string }
  | { outcome: "cancelled" };

interface PendingWaiter {
  agentId: string;
  resolve: (res: TurnWaitOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
  maxTimer: ReturnType<typeof setTimeout>;
  cancel: () => void;
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function extractTimelineTexts(entries: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim() !== "") {
      out.push(item.text.trim());
      continue;
    }
    if (item.item && typeof item.item === "object") {
      const nested = item.item as Record<string, unknown>;
      if (nested.type === "assistant_message" && typeof nested.text === "string" && nested.text.trim() !== "") {
        out.push(nested.text.trim());
        continue;
      }
    }
    if (item.kind === "assistant_message" && typeof item.text === "string" && item.text.trim() !== "") {
      out.push(item.text.trim());
      continue;
    }
    if (item.role === "assistant") {
      if (typeof item.text === "string" && item.text.trim() !== "") {
        out.push(item.text.trim());
      } else if (typeof item.content === "string" && item.content.trim() !== "") {
        out.push(item.content.trim());
      } else if (Array.isArray(item.content)) {
        const joined = item.content
          .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
          .join("\n")
          .trim();
        if (joined) out.push(joined);
      }
    }
  }
  return out;
}

function revertUncommittedNonDesignIfNeeded(projectRoot: string): void {
  try {
    const dirty = findDirtyNonDesignPaths(projectRoot);
    if (dirty.length === 0) return;
    execFileSync("git", ["checkout", "--", ...dirty], {
      cwd: projectRoot,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    });
  } catch {
    // best-effort revert for read-only / stray paths
  }
}

export function createDesignLeadRunner(deps: DesignLeadRunnerDeps) {
  const log = deps.onLog ?? (() => {});
  const inactivityTimeoutMs = deps.inactivityTimeoutMs ?? DESIGN_LEAD_DEFAULT_TIMEOUT_MS;
  const maxTurnTimeoutMs = deps.maxTurnTimeoutMs ?? DESIGN_LEAD_MAX_TURN_TIMEOUT_MS;
  const handoffTimeoutMs = deps.handoffTimeoutMs ?? 90_000;

  const activeWaiters = new Map<string, PendingWaiter>();
  const activeAgentIds = new Set<string>();
  const cancelledProjects = new Set<string>();
  const serialLanes = new Map<string, Promise<unknown>>();
  const leadQueues = new Map<string, string[]>();
  const leadTurnInFlight = new Set<string>();
  const freshLeadContextPending = new Set<string>();

  const runSerial = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = serialLanes.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    serialLanes.set(key, next.then(() => {}, () => {}));
    return next;
  };

  const emitChange = (slug: string, root: string, status: string) => {
    deps.onStateChange?.({ projectSlug: slug, projectRoot: root, status });
    deps.onInvalidateSnapshot?.();
  };

  const resolveTarget = (input: { projectRoot?: string; project?: string }): { ok: true; slug: string; root: string } | { ok: false; code: string; error: string } => {
    if (input.project && input.project.trim() !== "") {
      const reg = readProjectRegistration(deps.stateDir, input.project.trim());
      if (reg) return { ok: true, slug: reg.slug, root: reg.root };
    }
    if (input.projectRoot && input.projectRoot.trim() !== "") {
      const resolved = resolveProject(input.projectRoot.trim());
      if (resolved.ok) {
        const reg = readProjectRegistration(deps.stateDir, resolved.slug);
        return { ok: true, slug: resolved.slug, root: reg?.root ?? resolved.root };
      }
      return { ok: false, code: "project-not-found", error: resolved.reason };
    }
    return { ok: false, code: "project-required", error: "projectRoot or project slug is required." };
  };

  const waitForTurn = (
    agentId: string,
    timeoutMs = inactivityTimeoutMs,
    hardMaxMs = maxTurnTimeoutMs,
  ): { promise: Promise<TurnWaitOutcome>; cancel: () => void } => {
    const existing = activeWaiters.get(agentId);
    if (existing) existing.cancel();

    let settled = false;
    let resolveFn!: (res: TurnWaitOutcome) => void;
    const promise = new Promise<TurnWaitOutcome>((resolve) => {
      resolveFn = resolve;
    });

    const finish = (res: TurnWaitOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(maxTimer);
      activeWaiters.delete(agentId);
      resolveFn(res);
    };

    const timer = setTimeout(() => finish({ outcome: "timeout", error: `Agent stalled for ${timeoutMs}ms` }), timeoutMs);
    timer.unref?.();
    const maxTimer = setTimeout(() => finish({ outcome: "timeout", error: `Agent exceeded ${hardMaxMs}ms turn ceiling` }), hardMaxMs);
    maxTimer.unref?.();

    const waiter: PendingWaiter = {
      agentId,
      resolve: finish,
      timer,
      maxTimer,
      cancel: () => finish({ outcome: "cancelled" }),
    };
    activeWaiters.set(agentId, waiter);
    return { promise, cancel: waiter.cancel };
  };

  const archiveAgentQuietly = async (agentId: string | undefined) => {
    if (!agentId) return;
    activeAgentIds.delete(agentId);
    const waiter = activeWaiters.get(agentId);
    if (waiter) waiter.cancel();
    deps.markPluginArchive?.(agentId);
    try {
      const daemon = deps.daemon();
      await daemon?.agents?.ref(agentId).archive();
    } catch {
      deps.clearPluginArchive?.(agentId);
    }
  };

  const listAgents = async (): Promise<SurfaceAgentSnapshot[]> => {
    const daemon = deps.daemon();
    if (!daemon) return [];
    try {
      const page = await daemon.agents.list({ filter: { includeArchived: false, includeBackground: true } });
      return (page?.entries ?? []).map((e) => e.agent);
    } catch {
      return [];
    }
  };

  const readLatestAssistantText = async (agentId: string): Promise<string> => {
    const daemon = deps.daemon();
    const timeline = daemon?.agents?.ref(agentId).timeline;
    if (!timeline?.refetch) return "";
    try {
      const entries = await refetchTurnTimeline(timeline);
      const texts = extractTimelineTexts(entries);
      if (texts.length > 0) return texts[texts.length - 1]!;
      const fallbackPage = await timeline.refetch({ direction: "tail", limit: 20 });
      const fallbackTexts = extractTimelineTexts(fallbackPage.entries ?? []);
      return fallbackTexts.length > 0 ? fallbackTexts[fallbackTexts.length - 1]! : "";
    } catch {
      return "";
    }
  };

  const createWorkspaceAgent = async (input: {
    slug: string;
    projectRoot: string;
    title: string;
    labels: Record<string, string>;
    lane: string;
    thinkingOverride?: string;
  }): Promise<{ id: string }> => {
    const daemon = deps.daemon();
    if (!daemon) throw new Error("Paseo daemon is unavailable.");
    const parsed = parseLane(input.lane);
    const providerCfg = parsed ? laneProviderConfig(input.lane) : undefined;
    const workerConfig = {
      provider: providerCfg ? `${providerCfg.provider}/${providerCfg.model}` : input.lane,
      ...(input.thinkingOverride
        ? { thinkingOptionId: input.thinkingOverride }
        : providerCfg?.thinkingOptionId
          ? { thinkingOptionId: providerCfg.thinkingOptionId }
          : {}),
    };
    const reg = readProjectRegistration(deps.stateDir, input.slug);
    const realProjectRoot = safeRealpath(input.projectRoot);
    const liveAgents = await listAgents();
    const seatWorkspaceCandidates: string[] = [];
    for (const agent of liveAgents) {
      if (agent.labels?.project !== input.slug) continue;
      if (agent.labels?.seat !== "supervisor" && agent.labels?.seat !== "lead") continue;
      const wsId = typeof agent.workspaceId === "string" ? agent.workspaceId.trim() : "";
      if (wsId === "") continue;
      if (typeof agent.cwd === "string" && agent.cwd.trim() !== "" && safeRealpath(agent.cwd) !== realProjectRoot) {
        continue;
      }
      if (!seatWorkspaceCandidates.includes(wsId)) {
        seatWorkspaceCandidates.push(wsId);
      }
    }
    const candidateWorkspaceIds = [
      ...seatWorkspaceCandidates,
      ...(typeof reg?.workspaceId === "string" &&
      reg.workspaceId.trim() !== "" &&
      !seatWorkspaceCandidates.includes(reg.workspaceId.trim())
        ? [reg.workspaceId.trim()]
        : []),
    ];
    let targetWorkspaceId =
      candidateWorkspaceIds.find((id) => !isPaseoWorkspaceArchivedOnDisk(deps.home, id)) ??
      candidateWorkspaceIds[0];
    if (targetWorkspaceId && isPaseoWorkspaceArchivedOnDisk(deps.home, targetWorkspaceId)) {
      await restoreDaemonWorkspaceViaWs(deps.home, targetWorkspaceId).catch(() => {});
    }
    if (!targetWorkspaceId && typeof daemon.workspaces?.open === "function") {
      try {
        const reopened = await daemon.workspaces.open({ cwd: input.projectRoot });
        if (typeof reopened?.id === "string" && reopened.id.trim() !== "") {
          targetWorkspaceId = reopened.id.trim();
        }
      } catch (err) {
        log(`design-lead: workspaces.open(${input.projectRoot}) failed (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    if (targetWorkspaceId && daemon.workspaces?.ref) {
      const createInWs = (wsId: string) =>
        daemon.workspaces!.ref(wsId).agents.create({
          config: workerConfig,
          title: input.title,
          labels: input.labels,
        });
      try {
        return await createInWs(targetWorkspaceId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/Invalid provider|Unrecognized key/i.test(msg)) throw err;
        log(`design-lead: workspace ${targetWorkspaceId} create failed (${msg}) — recovering`);
        const restored = await restoreDaemonWorkspaceViaWs(deps.home, targetWorkspaceId);
        if (restored.ok) {
          try {
            return await createInWs(targetWorkspaceId);
          } catch {
            // fall through
          }
        }
        if (typeof daemon.workspaces.open === "function") {
          try {
            const reopened = await daemon.workspaces.open({ cwd: input.projectRoot });
            if (typeof reopened?.id === "string" && reopened.id.trim() !== "") {
              return await createInWs(reopened.id.trim());
            }
          } catch {
            // fall through
          }
        }
      }
    }
    return await daemon.agents.create({
      config: workerConfig,
      cwd: input.projectRoot,
      title: input.title,
      labels: input.labels,
    });
  };

  const buildKickoffString = (slug: string, projectRoot: string): string => {
    const notebook = readDesignNotebook(deps.stateDir, slug);
    const handoff = readDesignLeadHandoff(deps.stateDir, slug);
    const brand = readBrandStyle(projectRoot);
    const ds = readDesignState(projectRoot);
    return buildDesignLeadKickoffContext({
      projectSlug: slug,
      projectRoot,
      notebook,
      handoff,
      ...(brand ? { brandStyleSummary: `${brand.archetype}${brand.locked ? " (locked)" : " (inferred)"}` } : {}),
      ...(ds ? { designStatusSummary: `${ds.status} · rev ${ds.revision}` } : {}),
    });
  };

  const rotateDesignLeadIfNeeded = async (slug: string, projectRoot: string, liveAgent: SurfaceAgentSnapshot): Promise<boolean> => {
    const tokens = readLeadContextTokens(liveAgent);
    if (tokens.usedTokens === null) return false;
    const mark = handoffMarkTokens("lead", tokens.maxTokens);
    if (tokens.usedTokens < mark) return false;

    const daemon = deps.daemon();
    if (!daemon) return false;
    log(`design-lead: ${slug} reached ${tokens.usedTokens}/${mark} tokens — rotating with handoff`);
    const cur = readDesignLeadState(deps.stateDir, slug);
    writeDesignLeadState(deps.stateDir, slug, { ...cur, status: "handing_over" });
    emitChange(slug, projectRoot, "handing_over");

    let summary = "";
    try {
      const waiter = waitForTurn(liveAgent.id, handoffTimeoutMs, handoffTimeoutMs);
      await daemon.agents.ref(liveAgent.id).send(buildDesignLeadHandoffExtractionPrompt(designNotebookPath(deps.stateDir, slug)));
      const res = await waiter.promise;
      if (res.outcome === "completed") {
        summary = res.assistantText?.trim() || (await readLatestAssistantText(liveAgent.id));
      }
    } catch {
      // degraded handoff fallback
    }

    const fallbackSummary =
      summary.trim() ||
      `Previous Design Lead session rotated at ${tokens.usedTokens} tokens without extraction output. Rely on design-notebook.md and design/ state.`;
    writeDesignLeadHandoff(deps.stateDir, slug, fallbackSummary);
    await archiveAgentQuietly(liveAgent.id);

    const after = readDesignLeadState(deps.stateDir, slug);
    const { leadAgentId: _old, ...rest } = after;
    writeDesignLeadState(deps.stateDir, slug, {
      ...rest,
      status: "idle",
      handoffCount: after.handoffCount + 1,
    });
    return true;
  };

  const ensureLeadUnlocked = async (slug: string, projectRoot: string): Promise<{ ok: true; agentId: string; created: boolean } | { ok: false; code: string; error: string }> => {
    const daemon = deps.daemon();
    if (!daemon) return { ok: false, code: "daemon-unavailable", error: "Paseo daemon is unavailable." };
    const state = readDesignLeadState(deps.stateDir, slug);
    const agents = await listAgents();
    let live = state.leadAgentId ? agents.find((a) => a.id === state.leadAgentId) : undefined;
    if (!live) {
      live = agents.find((a) => a.labels?.factoryInternal === "design-lead" && a.labels?.project === slug);
    }
    if (live) {
      if (live.status === "error") {
        await archiveAgentQuietly(live.id);
        live = undefined;
      } else if (state.status !== "running_lead" && state.status !== "running_peer") {
        const rotated = await rotateDesignLeadIfNeeded(slug, projectRoot, live);
        if (rotated) live = undefined;
      }
    }
    if (live) {
      activeAgentIds.add(live.id);
      if (state.leadAgentId !== live.id) {
        writeDesignLeadState(deps.stateDir, slug, { ...readDesignLeadState(deps.stateDir, slug), leadAgentId: live.id });
      }
      return { ok: true, agentId: live.id, created: false };
    }
    const lanes = loadLanes(deps.stateDir, slug);
    const leadLane = lanes.ok ? lanes.lanes.lead : "pi/zcode/glm-5.3";
    const created = await createWorkspaceAgent({
      slug,
      projectRoot,
      title: "Design Lead",
      labels: { factoryInternal: "design-lead", project: slug },
      lane: leadLane,
    });
    activeAgentIds.add(created.id);
    freshLeadContextPending.add(created.id);
    const cur = readDesignLeadState(deps.stateDir, slug);
    writeDesignLeadState(deps.stateDir, slug, {
      ...cur,
      leadAgentId: created.id,
      status: cur.activePeer ? "running_peer" : "idle",
    });
    emitChange(slug, projectRoot, cur.activePeer ? "running_peer" : "idle");
    return { ok: true, agentId: created.id, created: true };
  };

  const pumpLeadQueue = async (slug: string, projectRoot: string): Promise<void> => {
    if (leadTurnInFlight.has(slug)) return;
    const queue = leadQueues.get(slug);
    if (!queue || queue.length === 0) return;

    const ensured = await ensureLeadUnlocked(slug, projectRoot);
    if (!ensured.ok) {
      leadQueues.delete(slug);
      const cur = readDesignLeadState(deps.stateDir, slug);
      writeDesignLeadState(deps.stateDir, slug, { ...cur, status: "idle", lastError: ensured.error });
      emitChange(slug, projectRoot, "idle");
      return;
    }

    const promptText = queue.shift()!;
    if (queue.length === 0) leadQueues.delete(slug);

    const daemon = deps.daemon();
    if (!daemon) return;

    leadTurnInFlight.add(slug);
    const cur = readDesignLeadState(deps.stateDir, slug);
    if (!cur.activePeer) {
      writeDesignLeadState(deps.stateDir, slug, { ...cur, status: "running_lead", lastError: undefined });
      emitChange(slug, projectRoot, "running_lead");
    }

    const needsContext = freshLeadContextPending.delete(ensured.agentId);
    const fullPrompt = needsContext
      ? `${buildKickoffString(slug, projectRoot)}\n\n${promptText}`
      : promptText;

    const baselineReply = await readLatestAssistantText(ensured.agentId);
    const waiter = waitForTurn(ensured.agentId);
    try {
      await daemon.agents.ref(ensured.agentId).send(fullPrompt);
    } catch (err) {
      waiter.cancel();
      leadTurnInFlight.delete(slug);
      const after = readDesignLeadState(deps.stateDir, slug);
      writeDesignLeadState(deps.stateDir, slug, {
        ...after,
        status: after.activePeer ? "running_peer" : "idle",
        lastError: `Failed to message Design Lead: ${err instanceof Error ? err.message : String(err)}`,
      });
      emitChange(slug, projectRoot, after.activePeer ? "running_peer" : "idle");
      return;
    }

    void waiter.promise.then(async (turnRes) => {
      leadTurnInFlight.delete(slug);
      if (turnRes.outcome === "completed") {
        const reply = turnRes.assistantText?.trim() || (await readLatestAssistantText(ensured.agentId));
        if (reply && reply !== baselineReply) {
          appendDesignLeadMessage(deps.stateDir, slug, { role: "lead", text: reply });
        }
      } else if (turnRes.outcome === "error" || turnRes.outcome === "timeout") {
        appendDesignLeadMessage(deps.stateDir, slug, {
          role: "system",
          text: `Design Lead turn ended (${turnRes.outcome}): ${turnRes.error}`,
        });
      }
      const latest = readDesignLeadState(deps.stateDir, slug);
      if (!latest.activePeer) {
        writeDesignLeadState(deps.stateDir, slug, {
          ...latest,
          status: "idle",
          ...(turnRes.outcome === "error" || turnRes.outcome === "timeout" ? { lastError: turnRes.error } : { lastError: undefined }),
        });
        emitChange(slug, projectRoot, "idle");
      }
      if ((leadQueues.get(slug)?.length ?? 0) > 0) {
        void pumpLeadQueue(slug, projectRoot);
      }
    });
  };

  const enqueueToLead = async (slug: string, projectRoot: string, prompt: string) => {
    const queue = leadQueues.get(slug) ?? [];
    queue.push(prompt);
    leadQueues.set(slug, queue);
    await pumpLeadQueue(slug, projectRoot);
  };

  const runPeerWave = async (input: {
    slug: string;
    projectRoot: string;
    task: string;
    disposition: DesignPeerDisposition;
    brief: string;
    peerAgentId: string;
    startedAt: string;
    backupPath: string;
  }) => {
    const { slug, projectRoot, task, disposition, brief, peerAgentId, startedAt, backupPath } = input;
    const daemon = deps.daemon();
    const isDesigner = disposition === "designer";
    let attempts = 1;
    let outcome: "complete" | "failed" | "cancelled" = "failed";
    let commitSha: string | undefined;
    let changedScreens: Array<{ id: string; change: "new" | "modified" }> | undefined;
    let summary = "";
    let errorMsg: string | undefined;

    try {
      if (!daemon) throw new Error("Paseo daemon unavailable during Design Peer run.");
      const notebook = readDesignNotebook(deps.stateDir, slug);

      while (attempts <= (isDesigner ? DESIGN_PEER_MAX_ATTEMPTS : 1)) {
        if (cancelledProjects.has(slug)) {
          outcome = "cancelled";
          errorMsg = "Cancelled by Owner.";
          break;
        }
        const cur = readDesignLeadState(deps.stateDir, slug);
        if (cur.activePeer?.agentId === peerAgentId) {
          writeDesignLeadState(deps.stateDir, slug, {
            ...cur,
            activePeer: { ...cur.activePeer, attempts },
          });
        }
        const prompt =
          attempts === 1
            ? buildDesignPeerPrompt({ task, disposition, brief, projectSlug: slug, projectRoot, notebook })
            : [
                `Mechanical Design Gate failed on attempt ${attempts - 1}/${DESIGN_PEER_MAX_ATTEMPTS}.`,
                "Fix ONLY these violations inside `design/` (never touch non-design files or commit):",
                errorMsg ?? "Unknown gate failure.",
              ].join("\n");

        const waiter = waitForTurn(peerAgentId);
        await daemon.agents.ref(peerAgentId).send(prompt);
        const turnRes = await waiter.promise;

        if (cancelledProjects.has(slug) || turnRes.outcome === "cancelled") {
          outcome = "cancelled";
          errorMsg = "Cancelled by Owner.";
          break;
        }
        if (turnRes.outcome === "error" || turnRes.outcome === "timeout") {
          errorMsg = turnRes.error;
          break;
        }

        summary = turnRes.assistantText?.trim() || (await readLatestAssistantText(peerAgentId));

        if (!isDesigner) {
          revertUncommittedNonDesignIfNeeded(projectRoot);
          outcome = "complete";
          break;
        }

        const gate = runMechanicalDesignGate(projectRoot);
        if (gate.ok) {
          changedScreens = (gate.changedScreens ?? []).filter(
            (s): s is { id: string; change: "new" | "modified" } => s.change === "new" || s.change === "modified",
          );
          const prevDs = readDesignState(projectRoot);
          writeDesignState(projectRoot, {
            schemaVersion: 1,
            source: "factory-native",
            status: "draft",
            revision: (prevDs?.revision ?? 0) + 1,
            ...(prevDs?.approvedCommit ? { approvedCommit: prevDs.approvedCommit } : {}),
            ...(prevDs?.approvedDigest ? { approvedDigest: prevDs.approvedDigest } : {}),
            ...(prevDs?.approvedAt ? { approvedAt: prevDs.approvedAt } : {}),
            ...(prevDs?.adoptionMode ? { adoptionMode: prevDs.adoptionMode } : {}),
            ...(summary ? { summary: summary.slice(0, 400) } : prevDs?.summary ? { summary: prevDs.summary } : {}),
            changedScreens,
            pins: prevDs?.pins ?? [],
          });
          const commitRes = await withProjectIngressLock(deps.stateDir, slug, async () =>
            commitDesignStudioFilesOnRoot(projectRoot, {
              commitMessage: `${TRUSTED_DESIGN_COMMIT_PREFIX}${task} design revision`,
            }),
          );
          if (!commitRes.ok) {
            errorMsg = commitRes.message;
            break;
          }
          commitSha = commitRes.committed ? commitRes.commitSha : commitRes.headSha;
          clearDesignBackup(backupPath);
          outcome = "complete";
          break;
        }

        errorMsg = gate.errors.map((e) => `- ${e}`).join("\n");
        if (attempts >= DESIGN_PEER_MAX_ATTEMPTS) {
          errorMsg = `Mechanical Design Gate failed after ${DESIGN_PEER_MAX_ATTEMPTS} attempts:\n${errorMsg}`;
          break;
        }
        attempts += 1;
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      if (isDesigner && outcome !== "complete") {
        restoreDesignDirectoryFromBackup(projectRoot, backupPath);
      } else if (!isDesigner) {
        revertUncommittedNonDesignIfNeeded(projectRoot);
      }
      cancelledProjects.delete(slug);
      await archiveAgentQuietly(peerAgentId);

      const finishedAt = new Date().toISOString();
      appendDesignWaveSummary(deps.stateDir, slug, {
        task,
        disposition,
        outcome,
        startedAt,
        finishedAt,
        attempts,
        ...(commitSha ? { commitSha } : {}),
        ...(changedScreens ? { changedScreens } : {}),
        ...(summary ? { summary: summary.slice(0, 600) } : {}),
        ...(errorMsg ? { error: errorMsg.slice(0, 600) } : {}),
      });
      const cur = readDesignLeadState(deps.stateDir, slug);
      const { activePeer: _done, ...rest } = cur;
      writeDesignLeadState(deps.stateDir, slug, {
        ...rest,
        status: "idle",
        ...(outcome !== "complete" && errorMsg ? { lastError: errorMsg } : { lastError: undefined }),
      });
      appendDesignLeadMessage(deps.stateDir, slug, {
        role: "system",
        task,
        ...(commitSha ? { commitSha } : {}),
        text:
          outcome === "complete"
            ? `${disposition} wave "${task}" completed${commitSha ? ` (${commitSha.slice(0, 7)})` : ""}.`
            : `${disposition} wave "${task}" ${outcome}: ${errorMsg ?? "failed"}`,
      });
      emitChange(slug, projectRoot, "idle");

      const report = buildDesignPeerReportToLead({
        task,
        disposition,
        outcome,
        attempts,
        ...(commitSha ? { commitSha } : {}),
        ...(changedScreens ? { changedScreens } : {}),
        ...(summary ? { summary } : {}),
        ...(errorMsg ? { error: errorMsg } : {}),
      });
      await enqueueToLead(slug, projectRoot, report).catch((err) => {
        log(`design-lead: failed to wake Design Lead after peer wave ${task}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  };

  return {
    isActiveAgent(agentId: string): boolean {
      return activeAgentIds.has(agentId);
    },

    notifyTurnAfter(input: {
      agentId: string;
      timeline?: readonly unknown[];
      outcome: { kind: string; error?: string; message?: string };
    }): void {
      const waiter = activeWaiters.get(input.agentId);
      if (!waiter) return;
      if (input.outcome.kind === "failed" || input.outcome.kind === "error") {
        waiter.resolve({ outcome: "error", error: input.outcome.error ?? input.outcome.message ?? "Turn failed" });
        return;
      }
      if (input.outcome.kind === "cancelled" || input.outcome.kind === "aborted") {
        waiter.resolve({ outcome: "cancelled" });
        return;
      }
      const texts = extractTimelineTexts(input.timeline ?? []);
      const assistantText = texts.length > 0 ? texts[texts.length - 1] : undefined;
      waiter.resolve({ outcome: "completed", ...(assistantText ? { assistantText } : {}) });
    },

    async recoverInterruptedRuns(): Promise<void> {
      for (const reg of listProjectRegistrations(deps.stateDir)) {
        const state = readDesignLeadState(deps.stateDir, reg.slug);
        if (state.leadAgentId) activeAgentIds.add(state.leadAgentId);
        const backup = designBackupDir(deps.stateDir, reg.slug);
        if (state.activePeer?.disposition === "designer" && existsSync(backup)) {
          restoreDesignDirectoryFromBackup(reg.root, backup);
        } else if (existsSync(backup)) {
          clearDesignBackup(backup);
        }
        if (state.status !== "idle" || state.activePeer) {
          recoverInterruptedDesignLeadState(deps.stateDir, reg.slug);
        }
      }
    },

    async ensureLead(input: { projectRoot?: string; project?: string }) {
      const target = resolveTarget(input);
      if (!target.ok) return target;
      return runSerial(`lead:${target.slug}`, async () => {
        const ensured = await ensureLeadUnlocked(target.slug, target.root);
        if (!ensured.ok) return ensured;
        return {
          ok: true as const,
          agentId: ensured.agentId,
          created: ensured.created,
          slug: target.slug,
          projectRoot: target.root,
          designLead: toDesignLeadPublicView(readDesignLeadState(deps.stateDir, target.slug)),
        };
      });
    },

    async sendOwnerMessage(input: {
      projectRoot?: string;
      project?: string;
      text: string;
      pins?: readonly DesignPinComment[];
      activeScreen?: string;
      mode?: "new" | "adopt-incremental" | "adopt-full" | "feature-update";
      archetype?: BrandStyleArchetypeId;
      lockStyle?: boolean;
    }) {
      const target = resolveTarget(input);
      if (!target.ok) return target;
      return runSerial(`lead:${target.slug}`, async () => {
        if (input.archetype) {
          await withProjectIngressLock(deps.stateDir, target.slug, async () => {
            const prev = readBrandStyle(target.root);
            const profile = defaultBrandStyleProfile(input.archetype!, {
              source: "owner",
              locked: input.lockStyle === true,
              palette: prev && prev.archetype === input.archetype ? prev.palette : undefined,
              typography: prev && prev.archetype === input.archetype ? prev.typography : undefined,
              customNotes: prev?.customNotes,
            });
            writeBrandStyle(target.root, profile);
            commitDesignStudioFilesOnRoot(target.root, {
              commitMessage: `${TRUSTED_DESIGN_COMMIT_PREFIX}set brand style profile`,
            });
          });
        }
        const trimmedText = input.text.trim();
        const pins = input.pins ?? [];
        appendDesignLeadMessage(deps.stateDir, target.slug, {
          role: "owner",
          text: trimmedText || (input.mode ? `Prepare Design (${input.mode})` : `${pins.length} pin comment(s)`),
          ...(pins.length > 0 ? { pinCount: pins.length } : {}),
          ...(input.activeScreen ? { activeScreen: input.activeScreen } : {}),
        });
        const prompt = buildDesignLeadOwnerPrompt({
          text: trimmedText,
          pins,
          activeScreen: input.activeScreen,
          mode: input.mode,
        });
        await enqueueToLead(target.slug, target.root, prompt);
        const view = toDesignLeadPublicView(readDesignLeadState(deps.stateDir, target.slug));
        return { ok: true as const, message: "Sent to Design Lead.", designLead: view };
      });
    },

    async dispatchPeer(input: {
      projectRoot?: string;
      project?: string;
      task: string;
      disposition: DesignPeerDisposition;
      brief: string;
      thinking?: string;
      skills?: string[];
    }) {
      const target = resolveTarget(input);
      if (!target.ok) return { ok: false as const, code: target.code, message: target.error };
      const state = readDesignLeadState(deps.stateDir, target.slug);
      if (state.activePeer) {
        return {
          ok: false as const,
          code: "design-peer-busy",
          message: `Design Peer "${state.activePeer.task}" (${state.activePeer.disposition}) is already active.`,
        };
      }
      const backupPath = designBackupDir(deps.stateDir, target.slug);
      let hadDesignDir = false;
      if (input.disposition === "designer") {
        const dirty = findDirtyNonDesignPaths(target.root);
        if (dirty.length > 0) {
          return {
            ok: false as const,
            code: "dirty-project-root",
            message: `Refusing writable designer wave while non-design files are dirty: ${dirty.slice(0, 8).join(", ")}`,
          };
        }
        hadDesignDir = backupDesignDirectory(target.root, backupPath).hadDesignDir;
      }

      const lanes = loadLanes(deps.stateDir, target.slug);
      const effectiveLane =
        lanes.ok
          ? (lanes.dispositionLanes?.[input.disposition] ?? lanes.lanes.worker)
          : "pi/zcode/glm-5.3";
      const created = await createWorkspaceAgent({
        slug: target.slug,
        projectRoot: target.root,
        title: `Design Peer · ${input.task} (${input.disposition})`,
        labels: {
          factoryInternal: "design-peer",
          designDisposition: input.disposition,
          project: target.slug,
          task: input.task,
        },
        lane: effectiveLane,
        ...(input.thinking ? { thinkingOverride: input.thinking } : {}),
      });
      activeAgentIds.add(created.id);
      const startedAt = new Date().toISOString();
      writeDesignLeadState(deps.stateDir, target.slug, {
        ...readDesignLeadState(deps.stateDir, target.slug),
        status: "running_peer",
        activePeer: {
          task: input.task,
          disposition: input.disposition,
          agentId: created.id,
          startedAt,
          attempts: 1,
          brief: input.brief.slice(0, 500),
          hadDesignDir,
        },
      });
      emitChange(target.slug, target.root, "running_peer");

      void runPeerWave({
        slug: target.slug,
        projectRoot: target.root,
        task: input.task,
        disposition: input.disposition,
        brief: input.brief,
        peerAgentId: created.id,
        startedAt,
        backupPath,
      });

      return { ok: true as const, peerAgentId: created.id, task: input.task, disposition: input.disposition };
    },

    updateNotebook(input: { projectRoot?: string; project?: string; content: string }) {
      const target = resolveTarget(input);
      if (!target.ok) return { ok: false as const, code: target.code, message: target.error };
      try {
        const path = writeDesignNotebook(deps.stateDir, target.slug, input.content);
        return { ok: true as const, summary: `Updated design-notebook.md (${path}).` };
      } catch (err) {
        return {
          ok: false as const,
          code: "design-notebook-limit-exceeded",
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async cancelActiveWork(input: { projectRoot?: string; project?: string }) {
      const target = resolveTarget(input);
      if (!target.ok) return { ok: false as const, code: target.code, message: target.error };
      cancelledProjects.add(target.slug);
      leadQueues.delete(target.slug);
      const state = readDesignLeadState(deps.stateDir, target.slug);
      const stop = deps.stopAgent ?? stopAgentViaCli;
      if (state.activePeer) {
        const waiter = activeWaiters.get(state.activePeer.agentId);
        if (waiter) waiter.cancel();
        await stop(state.activePeer.agentId, deps.home).catch(() => {});
        if (state.activePeer.disposition === "designer") {
          restoreDesignDirectoryFromBackup(target.root, designBackupDir(deps.stateDir, target.slug));
        }
        await archiveAgentQuietly(state.activePeer.agentId);
      } else if (state.leadAgentId && state.status === "running_lead") {
        const waiter = activeWaiters.get(state.leadAgentId);
        if (waiter) waiter.cancel();
        await stop(state.leadAgentId, deps.home).catch(() => {});
      }
      const { activePeer: _removed, ...rest } = readDesignLeadState(deps.stateDir, target.slug);
      writeDesignLeadState(deps.stateDir, target.slug, { ...rest, status: "idle" });
      emitChange(target.slug, target.root, "idle");
      return { ok: true as const, message: "Cancelled active Design Lead work." };
    },

    getStatus(input: { projectRoot?: string; project?: string }): DesignLeadPublicView | null {
      const target = resolveTarget(input);
      if (!target.ok) return null;
      return toDesignLeadPublicView(readDesignLeadState(deps.stateDir, target.slug));
    },

    async archiveProjectAgents(slug: string): Promise<void> {
      cancelledProjects.add(slug);
      leadQueues.delete(slug);
      const state = readDesignLeadState(deps.stateDir, slug);
      await archiveAgentQuietly(state.activePeer?.agentId);
      await archiveAgentQuietly(state.leadAgentId);
      for (const path of [
        designLeadStatePath(deps.stateDir, slug),
        designNotebookPath(deps.stateDir, slug),
        designLeadHandoffPath(deps.stateDir, slug),
      ]) {
        rmSync(path, { force: true });
      }
      clearDesignBackup(designBackupDir(deps.stateDir, slug));
    },
  };
}

export type DesignLeadRunner = ReturnType<typeof createDesignLeadRunner>;
