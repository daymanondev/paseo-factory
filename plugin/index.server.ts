/**
 * paseo-factory plugin server entry — the shell around the pure core.
 *
 * The plugin process owns the whole loop (ADR 0004): it opens the ledger once
 * at boot (recovering interrupted attempts per ADR 0003), keeps the factory
 * instance for its lifetime as the single Ledger writer and Gate runner, and
 * serves the spool that the CLIs submit through. It also puts the Claim CLI
 * and the git shim on every agent's PATH, and — since v0.0.4 — runs the
 * choke: every permit ask from a contracted agent is judged, answered via
 * `respondToPermission()`, and recorded (`plugin/server/choke.ts`). The Owner
 * reaches the same loop through `plugin/bin/factory.mjs` (`contract`,
 * `accept`), which is never on an agent PATH.
 */
import { isDeepStrictEqual } from "node:util";
import { homedir } from "node:os";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { SleepInhibitor } from "./server/core/sleep-inhibitor.ts";
import { join, resolve } from "node:path";
import type { PluginHookContext, PluginHookEvents, PluginHookRequests, PluginHookResult, PluginServerContext } from "@getpaseo/plugin/server";
import { pendingUpgradeFor } from "./server/core/upgrade-state.ts";
import { ensureFactoryBinScripts, provisionAgyPlugin, resolveAgyPluginsDir } from "./server/core/agy-home.ts";
import { PLUGIN_ID, pluginDirFor, resolvePaseoHome, stateDirFor } from "./server/paths.ts";
import { ensureFactorySkillRootsSafe } from "./server/core/skill.ts";
import { ensureCompanionPluginSkills } from "./server/core/skill-hub.ts";
import { hasExpiringFactoryOAuth, syncHelperMcps } from "./server/core/helper-mcp-sync.ts";
import { cancelAllFactoryOAuthFlows } from "./server/core/helper-mcp-oauth-flow.ts";
import { provisionPiAgentHome } from "./server/core/pi-home.ts";
import { effectiveLanesForReconcile, healFactoryRoleProvidersInConfig, reconcilePaseoRoleProviders } from "./server/core/role-providers.ts";
import { closeDaemonWsPool, createWsReviveDaemonBridge, reloadDaemonConfigViaWs, stopAgentViaCli, warmPluginDaemonApiViaWs } from "./server/daemon-cli.ts";
import { isReviveInFlight } from "./server/core/revivable-seats.ts";
import { claimCliBinDir, ensureClaimCli, ensureGitShim, ensureOwnerCli, injectClaimCliPath, ownerCliPath } from "./server/shell.ts";
import { createChoke, normalizeAgentCreateRequest, startGitBlockIngestion } from "./server/choke.ts";
import { createTimelineFetcher } from "./server/timeline.ts";
import type { TimelineSourceApi } from "./server/timeline.ts";
import { onReleaseProgress } from "./server/release-progress.ts";
import { createGateQueueSettler, spoolRootFor, startSpool } from "./server/spool.ts";
import { createGateQueue } from "./server/gate-queue.ts";
import { createUsageRuntime } from "./server/usage-rollup.ts";
import { createSurfaceHandlers, registerSurfaceRpc } from "./server/surface-rpc.ts";
import { createQuotaReader } from "./server/quota-reader.ts";
import { createQuotaTurnMonitor } from "./server/quota-turn-hook.ts";
import { sweepSettledTaskArtifacts } from "./server/commands.ts";
import { createStateHub } from "./server/state-hub.ts";
import { onHandoffProgressChange } from "./server/handoff-progress.ts";
import { stateUpdates, supportsSubscriptionContract } from "./shared/rpc.ts";
import { createLeadMailRuntime, type LeadTurnEndedInput } from "./server/lead-mailbox.ts";
import { createProductService } from "./server/product-service.ts";
import { createDesignLeadRunner } from "./server/design-lead-runner.ts";
import { createDocsAlignmentRunner } from "./server/docs-alignment-runner.ts";
import { syncPeerHelpersBeforeCreate, injectRoleOnCreate, prefersCodexAutoReview, injectSessionEnv, sanitizeAgentCreateHookResult } from "./server/roles.ts";
import { factoryRegistryFor } from "./server/projects.ts";
import { selfHealAllProductMembers } from "./server/seat-binding.ts";
import { listProjectRegistrations } from "./server/core/project.ts";
import { listProductRegistrations } from "./server/core/products.ts";
import { CorrelationRegistry } from "./server/core/correlations.ts";
import { FACTORY_SETUP_RECOVERED_APPLYING_ERROR, recoverInterruptedSetupProposal } from "./server/core/factory-setup.ts";
import { migrateLegacyExecutionState } from "./server/core/project-settings.ts";
// The one-time root-to-Project split & compact migration (v0.0.89, ADR 0045
// §2): lands from src/ledger-migration.ts through the vendored core copy —
// the binding signature is
// migrateLegacyRootState(stateDir, { projects: Array<{ slug, gitRoot? }> }).
import { migrateLegacyRootState } from "./server/core/ledger-migration.ts";
import { consumeStudioEventsSweep, hasActiveStoreReleases, onStoreReleaseActivityChange } from "./server/store-release.ts";
import { readJsonObject } from "./server/core/store-release-probe.ts";

const SHELL_VERSION = "0.70.0";

const log = (message: string) => console.log(`[${PLUGIN_ID}] ${message}`);

export interface SleepInhibitionMonitorDeps {
  stateDir: string;
  leadMail: { hasActiveWork(): Promise<boolean> };
  gateQueue: { hasRunning(): boolean; hasQueued(): boolean };
  hasActiveStoreReleases?: () => boolean;
  onStoreReleaseActivityChange?: (listener: () => void) => () => void;
  sleepInhibitor?: Pick<SleepInhibitor, "poke" | "stop">;
  platform?: NodeJS.Platform;
  watchStateDir?: boolean;
  sweepIntervalMs?: number;
  log?: (message: string) => void;
}

/** Coordinates macOS `SleepInhibitor` (`caffeinate -i`) across active seats, gates, and Store releases. */
export function createSleepInhibitionMonitor(deps: SleepInhibitionMonitorDeps): {
  refresh: () => Promise<void>;
  stop: () => void;
} {
  const platform = deps.platform ?? process.platform;
  const logError = deps.log ?? log;
  const sleepInhibitor =
    deps.sleepInhibitor ?? new SleepInhibitor({ onError: (error) => logError(`sleep inhibition unavailable: ${String(error)}`) });
  const checkActiveStoreReleases = deps.hasActiveStoreReleases ?? hasActiveStoreReleases;
  const subscribeStoreRelease = deps.onStoreReleaseActivityChange ?? onStoreReleaseActivityChange;

  let sleepCheckInFlight = false;
  let sleepCheckPending = false;
  let sleepStopped = false;

  const refresh = async (): Promise<void> => {
    if (platform !== "darwin" || sleepStopped) return;
    if (sleepCheckInFlight) {
      sleepCheckPending = true;
      return;
    }
    sleepCheckInFlight = true;
    try {
      const active =
        checkActiveStoreReleases() ||
        deps.gateQueue.hasRunning() ||
        deps.gateQueue.hasQueued() ||
        (await deps.leadMail.hasActiveWork());
      if (!sleepStopped) sleepInhibitor.poke(active);
    } catch (error) {
      logError(`sleep activity check deferred: ${String(error)}`);
    } finally {
      sleepCheckInFlight = false;
      if (sleepCheckPending && !sleepStopped) {
        sleepCheckPending = false;
        void refresh();
      }
    }
  };

  // Ledger, mailbox, spool writes, and Store release callbacks cover active
  // work transitions; the sweep also observes daemon-only state changes.
  let activityWatcher: FSWatcher | undefined;
  if (platform === "darwin" && deps.watchStateDir !== false) {
    try {
      activityWatcher = watch(deps.stateDir, { recursive: true, persistent: false }, (_event, file) => {
        if (file && /(?:ledger\.jsonl|mailbox\.jsonl|supervisor-mailbox\.jsonl|gate-queue\.json|project\.json|product\.json|dispatch-deps\.json|spool[/\\])/.test(String(file))) {
          void refresh();
        }
      });
      activityWatcher.on("error", (error) => logError(`sleep activity watch unavailable: ${String(error)}`));
    } catch (error) {
      logError(`sleep activity watch unavailable: ${String(error)}`);
    }
  }

  const offStoreRelease = subscribeStoreRelease(() => {
    void refresh();
  });
  const sleepSweepTimer = setInterval(() => {
    void refresh();
  }, deps.sweepIntervalMs ?? 5_000);
  sleepSweepTimer.unref?.();
  void refresh();

  return {
    refresh,
    stop: () => {
      sleepStopped = true;
      offStoreRelease();
      activityWatcher?.close();
      clearInterval(sleepSweepTimer);
      sleepInhibitor.stop();
    },
  };
}

export default function contribute(server: PluginServerContext) {
  // Single synchronous capability gate (ADR 0067): Paseo >=0.17.1 exposes
  // registerWorktreeManager and live role contracts via agent.open.before
  // appendSystemPrompt.
  const supportsV0171Host = typeof server.registerWorktreeManager === "function";
  // Antigravity ACP (`agy 1.5.14`) forces per-session ACP `mcpServers` into
  // EAGER tool mode with a strict eager-tool context budget (`status=3`) that
  // evicts and disables `supervisor_dispatch_lead` (1,683 B), `lead_set_contract`
  // (3,279 B), and `agent_claim` (1,544 B) even with `paseoTools` disabled.
  // Keep `antigravity` on plugin `~/.gemini/config/plugins/paseo-factory/mcp_config.json`
  // (Lazy mode via `call_mcp_tool`, zero eager-budget eviction) until `agy`
  // supports lazy loading for per-session ACP MCP servers.
  const usePerSessionAgyMcp = false;
  // Paseo's `CodexProviderOptionsSchema` is `.strict()` and rejects unknown keys
  // (`ProviderOptionsValidationError` on `providerOptions.skills`), so keep
  // `[[skills.config]]` denylist emission off in live host launches until
  // Paseo exposes a supported Codex skill config field.
  const useCodexSkillConfig = false;
  const home = resolvePaseoHome(process.env, homedir());
  const stateDir = stateDirFor(home);
  let pluginDir = pluginDirFor(home);

  const reconcileAgyPluginForHost = (activePluginDir: string | undefined): void => {
    const userHome = homedir();
    const hasExistingAgyPlugin = existsSync(join(resolveAgyPluginsDir({ stateDir, userHome }), "paseo-factory"));
    if (!supportsV0171Host && !hasExistingAgyPlugin) return;
    try {
      provisionAgyPlugin({
        stateDir,
        userHome,
        ...(activePluginDir === undefined ? {} : { pluginDir: activePluginDir }),
        perSessionMcp: usePerSessionAgyMcp,
      });
    } catch (error) {
      log(`antigravity: could not reconcile plugin bundle — ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const reconcileGlobalFactorySkills = (activePluginDir: string | undefined, logReconciled = false): void => {
    const quoted = (value: string) => (/\s/.test(value) ? `"${value}"` : value);
    const shimPath = ownerCliPath(stateDir);
    const factoryCmd = activePluginDir !== undefined || existsSync(shimPath) ? quoted(shimPath) : "factory";
    for (const skillPath of ensureFactorySkillRootsSafe(homedir(), { factoryCmd }, log)) {
      if (logReconciled) log(`skill: /factory reconciled at ${skillPath}`);
    }
    for (const skillName of ensureCompanionPluginSkills({ userHome: homedir(), paseoHome: home, stateDir }, log)) {
      if (logReconciled) log(`skill: companion ${skillName} reconciled`);
    }
  };

  const refreshPluginInstallation = (): void => {
    const latest = pluginDirFor(home);
    if (latest !== undefined && latest !== pluginDir) {
      pluginDir = latest;
      ensureClaimCli(stateDir, pluginDir, process.execPath);
      ensureGitShim(stateDir, pluginDir, process.execPath);
      ensureFactoryBinScripts(stateDir, pluginDir);
      ensureOwnerCli(stateDir, pluginDir, process.execPath);
      reconcileAgyPluginForHost(pluginDir);
      reconcileGlobalFactorySkills(pluginDir, false);
      log(`re-synced plugin checkout -> ${pluginDir}`);
    }
  };

  // The watch's feed (v0.0.6): every hook receives the process's one
  // long-lived PaseoApi (ticket 02 §a) — capture it from whichever fires
  // first (create, session open, a permit ask, a surface RPC since v0.0.27)
  // and the factory's watch pass can read the claiming agent's timeline at
  // verdict. One variable, written idempotently; undefined until the first
  // hook fires.
  const stateHub = createStateHub({ stateDir, onLog: log });
  const resolvedStateDir = resolve(stateDir);
  const offHandoffProgress = onHandoffProgressChange((event) => {
    if (resolve(event.stateDir) !== resolvedStateDir) return;
    stateHub.emit("handoff.progress", {
      projectSlug: event.projectSlug,
      ...(event.productSlug !== undefined ? { productSlug: event.productSlug } : {}),
    });
  });
  let paseoApi: TimelineSourceApi | undefined;
  let onPaseoCaptured: (() => void) | undefined;
  let stopped = false;
  let rpcRegistered = false;
  const paseoWaiters = new Set<() => void>();
  const notifyPaseoWaiters = (): void => {
    for (const resolveWaiter of [...paseoWaiters]) {
      paseoWaiters.delete(resolveWaiter);
      resolveWaiter();
    }
  };
  const waitForPaseoOrDelay = (delayMs: number): Promise<void> => {
    if (paseoApi !== undefined || stopped) return Promise.resolve();
    return new Promise<void>((resolveWaiter) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        paseoWaiters.delete(done);
        resolveWaiter();
      };
      paseoWaiters.add(done);
      timer = setTimeout(done, delayMs);
      timer.unref?.();
    });
  };
  const waitForPaseoCapture = (): Promise<void> => {
    if (paseoApi !== undefined || stopped) return Promise.resolve();
    return new Promise<void>((resolveWaiter) => {
      const done = (): void => {
        paseoWaiters.delete(done);
        resolveWaiter();
      };
      paseoWaiters.add(done);
    });
  };
  const capturePaseo = (context: { paseo?: unknown }): void => {
    if (paseoApi === undefined && context.paseo !== undefined) {
      paseoApi = context.paseo as unknown as TimelineSourceApi;
      log("watch: captured the daemon API — timeline feeds are live");
      notifyPaseoWaiters();
      onPaseoCaptured?.();
    }
    if (context.paseo !== undefined) {
      stateHub.attachDaemon(context.paseo);
    }
  };
  const fetchTimeline = createTimelineFetcher(() => paseoApi);
  let paseoWarmupPromise: Promise<void> | undefined;
  const ensurePaseoApi = (): Promise<void> => {
    if (paseoApi !== undefined || stopped) return Promise.resolve();
    if (paseoWarmupPromise !== undefined) return paseoWarmupPromise;
    paseoWarmupPromise = (async () => {
      await waitForPaseoOrDelay(50);
      for (let attempt = 0; attempt < 3 && paseoApi === undefined && !stopped; attempt += 1) {
        if (attempt > 0) await waitForPaseoOrDelay(75);
        if (paseoApi !== undefined || stopped) break;
        const warmed = await Promise.race([
          waitForPaseoCapture().then(() => true),
          warmPluginDaemonApiViaWs(home),
        ]);
        if (paseoApi !== undefined || stopped) break;
        if (!warmed && !existsSync(join(home, "paseo.pid"))) break;
      }
    })().finally(() => {
      paseoWarmupPromise = undefined;
    });
    return paseoWarmupPromise;
  };

  // The one-time legacy root split (v0.0.89, ADR 0045 §2), BEFORE any Factory
  // opens, the Spool watcher starts, or an RPC is served: a legacy root
  // ledger is partitioned into the registered Projects' own
  // `<stateDir>/projects/<slug>/ledger.jsonl` files (compacted, identity-
  // preserving, archived), so every per-Project Factory that opens below —
  // and every routed command after it — reads and writes isolated state from
  // the very first act of this lifetime.
  try {
    const migration = migrateLegacyRootState(stateDir, {
      projects: listProjectRegistrations(stateDir).map((registration) => ({
        slug: registration.slug,
        gitRoot: registration.root,
      })),
    });
    if (migration.migrated) {
      log(
        `migration: legacy root state split into ${migration.projects.length} Project ledger(s)` +
          `${migration.archiveDir === undefined ? "" : ` — original archived at ${migration.archiveDir}`}`,
      );
    }
  } catch (error) {
    log(`migration: legacy root split deferred — ${error instanceof Error ? error.message : String(error)}`);
  }

  // The Per-Project Factory Registry (v0.0.89, ADR 0045 §1): each registered
  // Project owns its own lazy Factory instance — its own serialized writer
  // lane, its own ledger.jsonl, reports, gate logs, and retro files under
  // `<stateDir>/projects/<slug>/`. Independent Projects never block one
  // another; the single-writer invariant holds within each Project. The root
  // Factory stays as the lightweight fallback for unbound machine-level
  // operations (upgrade, machine lanes).
  //
  // Opening validates any existing ledger (fail closed — a corrupt ledger
  // fails the plugin loudly) and closes attempts interrupted by a previous
  // lifetime: red, reported, and logged, never silently dropped (ADR 0003).
  const registry = factoryRegistryFor(stateDir, {
    fetchTimeline,
    onLog: log,
    onLedgerMutate: ({ projectSlug, method }) => {
      stateHub.emit(`ledger.${method}`, projectSlug === undefined ? undefined : { projectSlug });
    },
  });
  const factory = registry.root;
  factory.history.start();
  for (const { task, attempt } of factory.recoveredAttempts) {
    log(`recovered on open: attempt ${attempt} of task ${task} closed red — interrupted by a restart`);
  }

  const activeSetupProposalRuns = new Map<string, string>();
  const docsAlignmentRunner = createDocsAlignmentRunner({
    stateDir,
    home,
    userHome: homedir(),
    factory,
    registry,
    daemon: () => paseoApi as never,
    onLog: log,
    onStateChange: ({ projectSlug, projectRoot }) => {
      stateHub.emit("surface.docs_alignment", { projectSlug, projectRoot });
    },
  });

  const designLeadRunner = createDesignLeadRunner({
    stateDir,
    home,
    daemon: () => paseoApi as never,
    onLog: log,
    onStateChange: ({ projectSlug, projectRoot }) => {
      stateHub.emit("surface.design_lead", { projectSlug, projectRoot });
    },
    markPluginArchive: (agentId: string) => leadMail.markPluginArchive(agentId),
    clearPluginArchive: (agentId: string) => leadMail.clearPluginArchive(agentId),
  });

  let booted = false;
  const initializeOrdinaryRuntime = (): void => {
    if (booted || pendingUpgradeFor(stateDir) !== undefined) return;
    void docsAlignmentRunner.recoverInterruptedRuns().catch((err) => {
      log(`docs-alignment: startup recovery deferred — ${err instanceof Error ? err.message : String(err)}`);
    });
    void designLeadRunner.recoverInterruptedRuns().catch((err) => {
      log(`design-lead: startup recovery deferred — ${err instanceof Error ? err.message : String(err)}`);
    });
    factory.history.runSync(() => {
      for (const reg of listProjectRegistrations(stateDir)) {
        try {
          const recovered = recoverInterruptedSetupProposal(stateDir, reg.slug, activeSetupProposalRuns);
          if (
            recovered?.status === "failed" &&
            recovered.steps.some((step) => step.error === FACTORY_SETUP_RECOVERED_APPLYING_ERROR)
          ) {
            log(`setup-proposal: recovered interrupted applying proposal ${recovered.id} for ${reg.slug} -> failed`);
          }
        } catch (err) {
          log(`setup-proposal: startup recovery skipped for ${reg.slug} — ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // The one-time v0.6.0 cleanup (ADR 0056): legacy execution records become
      // project-settings.json and every Scrum artefact is removed. Idempotent
      // and crash-convergent, so it simply runs at every ordinary boot.
      try {
        const cleaned = migrateLegacyExecutionState(stateDir);
        if (cleaned.migrated.length > 0) log(`migration: ${cleaned.migrated.length} Project execution record(s) moved to project-settings.json`);
        if (cleaned.unreadable.length > 0) log(`migration: unreadable legacy execution record left in place for ${cleaned.unreadable.join(", ")}`);
      } catch (error) {
        log(`migration: legacy execution cleanup deferred — ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        const healed = selfHealAllProductMembers(stateDir, { onLog: log });
        if (healed.length > 0) {
          log(`seat-binding: boot self-healed ${healed.length} Product member project(s)`);
        }
      } catch (error) {
        log(`seat-binding: boot self-heal deferred — ${error instanceof Error ? error.message : String(error)}`);
      }
      pluginDir = pluginDirFor(home) ?? pluginDir;
      if (pluginDir === undefined) {
        ensureFactoryBinScripts(stateDir);
        log(`up v${SHELL_VERSION} — WARNING: plugin directory not recorded in ${home}/config.json; ` +
          `factory-claim and the git shim cannot be put on agent PATHs until the plugin is installed from a directory`);
      } else {
        ensureClaimCli(stateDir, pluginDir, process.execPath);
        ensureGitShim(stateDir, pluginDir, process.execPath);
        ensureFactoryBinScripts(stateDir, pluginDir);
        ensureOwnerCli(stateDir, pluginDir, process.execPath);
        log(`up v${SHELL_VERSION} — state ${stateDir}, plugin ${pluginDir}, claim CLI + git shim ${claimCliBinDir(stateDir)}`);
      }

      // The global `/factory` skill (v0.0.20, ADR 0013 §3; v0.0.23, ADR 0015 §5):
      // reconcile `~/.agents/skills/factory/SKILL.md` (pi / opencode),
      // `~/.claude/skills/factory/SKILL.md` (claude) and
      // `~/.pi/agent/skills/factory/SKILL.md` (pi agent dir, ADR 0036) at boot so the Owner can type
      // `/factory <directive>` in any session and bootstrap or dispatch into the
      // Project's SLP loop via `factory supervisor dispatch`. The skill carries
      // this install's exact factory CLI invocation (the seats' `factoryCmd`
      // precedent) but never a `--home` — the file is global across daemons, so
      // the body names the default-home law and the override instead. The SAFE
      // door: unlike the stateDir writes above, `~/.agents` and `~/.claude` are
      // operator-global and not preconditions the plugin depends on, so an
      // unwritable skills root warns and the boot continues (choke, spool,
      // mailbox runtime) — a skill never kills a boot.
      reconcileAgyPluginForHost(pluginDir);
      reconcileGlobalFactorySkills(pluginDir, true);

      for (const role of ["supervisor", "lead", "agent"] as const) {
        try {
          provisionPiAgentHome({ stateDir, role });
        } catch (err) {
          log(`pi-home: could not pre-provision ${role} home — ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // The native role providers (v0.0.27, ADR 0017 §1): reconcile
      // `factory-supervisor`, `factory-lead`, and `factory-peer` plus the single
      // `Supervisor (Factory)` picker profile into `<home>/config.json at boot —
      // sweeping the orphaned `sw2-*` leftovers — so Paseo's native New Chat
      // picker starts a fenced Supervisor with zero custom bootstrap buttons. The
      // lane table is the machine `lanes.json`, or — when the machine never named
      // its lanes — the cleanest effective table across the registered projects'
      // overrides. A broken config.json or lanes.json is a named warning, never
      // a failed boot (the daemon reload is non-blocking by construction).
      const bootLanes = effectiveLanesForReconcile(stateDir);
      if (bootLanes.ok) {
        const reconciled = reconcilePaseoRoleProviders(home, bootLanes.lanes, { reloadDaemon: reloadDaemonConfigViaWs });
        if (reconciled.ok) {
          log(reconciled.changed ? "role providers: <home>/config.json reconciled — daemon reload requested" : "role providers: <home>/config.json already reconciled");
        } else {
          log(`role providers: <home>/config.json not reconciled — ${reconciled.reason}`);
        }
      } else {
        if (healFactoryRoleProvidersInConfig(home)) {
          log("role providers: healed invalid factory-* extends in <home>/config.json");
          reloadDaemonConfigViaWs(home);
        }
        log(`role providers: lanes unreadable — ${bootLanes.reason}`);
      }
    });
    booted = true;
  };
  initializeOrdinaryRuntime();
  if (!booted) log(`up v${SHELL_VERSION} — incomplete upgrade; recovery/read entrances available, ordinary startup deferred`);

  // The choke (v0.0.4): judge every permit ask from a contracted agent,
  // answer it, and leave one ledger line per judged ask. The permission mode
  // is pinned at create so asks always surface (a blinded choke is the shim
  // alone).
  const choke = createChoke({ factory, homeDir: homedir(), onLog: log });
  // The dual lifecycle registration adapter (v0.0.91, ticket 01): Paseo
  // 0.14.0/0.15.0 unify every plugin lifecycle hook under
  // `server.addHook("<subject>.<operation>.<before|after>")` and deprecate
  // `server.on` / `server.before` (removal scheduled after 2027-04-30);
  // 0.13.x daemons and minimal test doubles expose only the legacy pair.
  // The two APIs agree on payload shapes — event hooks receive the event
  // itself, request hooks the same `{ request }` wrapper — so each handler
  // body below is written once and only the registration channel differs:
  // `addHook` handlers must return a Promise, which the adapter's
  // `Promise.resolve` wrap supplies. Both channels return the unsubscriber
  // the cleanup block at the bottom calls.
  const activeTurnAgents = new Set<string>();
  const supportsAddHook = typeof server.addHook === "function";
  const registerLifecycleHook = <Payload, Result>(
    modern: (handler: (payload: Payload, context: PluginHookContext) => Promise<Result | void>) => () => void,
    legacy: (handler: (payload: Payload, context: PluginHookContext) => Result | void | Promise<Result | void>) => () => void,
    body: (payload: Payload, context: PluginHookContext) => Result | void | Promise<Result | void>,
  ): (() => void) =>
    supportsAddHook
      ? modern((payload, context) => Promise.resolve(body(payload, context)))
      : legacy(body);
  const offTurnBefore =
    supportsV0171Host && supportsAddHook
      ? server.addHook("agent.turn.before", async (event, context) => {
          capturePaseo(context);
          if (typeof event?.agent?.id === "string" && event.agent.id !== "") {
            activeTurnAgents.add(event.agent.id);
          }
        })
      : undefined;
  const offAgentClose =
    supportsV0171Host && supportsAddHook
      ? server.addHook("agent.close.after", async (event) => {
          if (typeof event?.agent?.id === "string" && event.agent.id !== "") {
            activeTurnAgents.delete(event.agent.id);
          }
        })
      : undefined;
  const offPermissionAsked = registerLifecycleHook<PluginHookEvents["agent.permission.before"], void>(
    (handler) => server.addHook("agent.permission.before", handler),
    (handler) => server.on("agent.permission_requested", handler),
    (event, context) => {
      capturePaseo(context);
      if (typeof event?.agent?.id === "string" && event.agent.id !== "") {
        activeTurnAgents.add(event.agent.id);
      }
      const cwd = typeof event?.agent?.cwd === "string" && event.agent.cwd.trim() !== "" ? event.agent.cwd : undefined;
      stateHub.emit("hook.agent.permission.before", cwd === undefined ? undefined : { projectRoot: cwd });
      void choke.onPermissionAsked(event, context.paseo).catch((error) => log(`choke: permission recording deferred — ${String(error)}`));
    },
  );
  // Older Paseo hosts lack listModes. A cold or failed catalog must never
  // block creation or escalate to Full Access.
  const supportsCodexAutoReview = async (context: PluginHookContext, cwd: string): Promise<boolean> => {
    const providers = context.paseo?.providers;
    if (typeof providers?.listModes !== "function") return false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        providers.listModes("codex", { cwd }),
        new Promise<undefined>(resolve => { timeout = setTimeout(() => resolve(undefined), 1500); }),
      ]);
      return !result?.error && result?.modes?.some(mode => mode.id === "auto-review") === true;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
    }
  };
  const offAgentCreate = registerLifecycleHook<{ request: PluginHookRequests["agent.create.before"] }, Exclude<PluginHookResult<"agent.create.before">, void>>(
    (handler) => server.addHook("agent.create.before", handler),
    (handler) => server.before("agent.create", handler),
    ({ request }, context) => factory.history.runOperation(async () => {
      capturePaseo(context);
      const createCwd = typeof request?.config?.cwd === "string" && request.config.cwd.trim() !== "" ? request.config.cwd : undefined;
      stateHub.emit("hook.agent.create.before", createCwd === undefined ? undefined : { projectRoot: createCwd });
      refreshPluginInstallation();
      let next = request;
      const normalized = normalizeAgentCreateRequest(next, { stateDir, providers: surface.cachedProviders() });
      if (normalized !== next) {
        log(`choke: normalized agent.create in ${next.config.cwd} (provider=${normalized.config.provider})`);
        next = normalized;
      }
      const nextLabels =
        (next as { labels?: Record<string, string> }).labels ??
        (next.config as { labels?: Record<string, string> }).labels;
      const pinned = choke.pinCreateMode(next.config, nextLabels);
      if (pinned !== undefined) {
        log(`choke: pinned permission mode to Always Ask for the new agent in ${next.config.cwd}`);
        next = { ...next, config: pinned };
      }
      // The additive role injection (v0.0.14, ADR 0010 §1–§2/§6; amended by ADR
      // 0067): on <0.17.1 or Pi, creates carry their role contract in
      // config.systemPrompt (and APPEND_SYSTEM.md for Pi); on >=0.17.1 non-Pi
      // hosts, agent.create stamps PASEO_FACTORY_CONTRACT_MODE=live so
      // agent.open.before injects the live contract via appendSystemPrompt.
      const userHome = homedir();
      try { await syncPeerHelpersBeforeCreate(next, stateDir, userHome); }
      catch { log("helpers: pre-spawn MCP sync failed; cached configuration remains available"); }
      const injected = injectRoleOnCreate(next, stateDir, userHome, {
        perSessionAgyMcp: usePerSessionAgyMcp,
        liveRoleContract: supportsV0171Host,
        codexSkillConfig: useCodexSkillConfig,
      });
      if (injected !== undefined) {
        if (prefersCodexAutoReview(injected, stateDir)) {
          if (await supportsCodexAutoReview(context, injected.config.cwd)) injected.config.modeId = "auto-review";
          else log("roles: Codex Auto-review unavailable, using Default Permissions");
        }
        log(`roles: injected the ${injected.env?.PASEO_FACTORY_SEAT ?? "agent"} contract into the agent created in ${next.config.cwd}`);
      }
      const candidate = injected === undefined ? (next === request ? undefined : next) : injected;
      if (candidate === undefined) return undefined;
      const result = sanitizeAgentCreateHookResult(candidate);
      // A canonical registered cwd can cause normalization to add reserved
      // labels on every retry. The host never receives those internal labels.
      return injected === undefined && isDeepStrictEqual(result, request) ? undefined : result;
    }),
  );

  // The per-Project usage rollup runtime (v0.0.87, ADR 0043): the single
  // writer around each Project's `<projectStateDir>/usage.json` — the
  // debounced turn-ended capture, the terminal-boundary flushes, the Tier-1
  // `meter_written` meter at Gate boundaries, and the one-time lazy backfill
  // the snapshot gather rides. Its daemon is the same captured PaseoApi
  // every other runtime falls back to.
  const usage = createUsageRuntime({
    factory,
    stateDir,
    paseoHome: home,
    daemon: () => paseoApi as never,
    onLog: log,
  });
  // The Factory surface's RPC handlers (v0.0.13, ADR 0009 §4): every
  // `factory.*` call runs in-process against this same single Factory
  // instance — the UI's Owner acts never round-trip through the spool. Each
  // handler prefers the PaseoApi the daemon hands it; the captured one is
  // the fallback for calls whose context carries none. The spool's
  // lead_rotate kind (v0.0.14) reuses the same handlers — one daemon actor.
  const reviveBridge = createWsReviveDaemonBridge(home);
  const surfaceDeps = {
    factory,
    registry,
    stateDir,
    home,
    userHome: homedir(),
    activeSetupProposalRuns,
    docsAlignmentRunner,
    designLeadRunner,
    ...(pluginDir === undefined ? {} : { pluginDir }),
    daemon: () => paseoApi as never,
    reviveBridge,
    usage,
    onLog: log,
  };
  // The Lead-mailbox doors the surface defers to (the runtime is created
  // right below — its own seat doors are the surface's leadEnsure and
  // leadRotate, so the two objects are mutually late-bound; these arrows
  // only ever fire once RPCs are registered, after both exist):
  // `onLeadRetired` settles a rotated Lead's mailbox (`mail_requeued`,
  // reason "lead-rotated" — ADR 0013 §4's last arm), `leadDispatch` is the
  // UI quick-dispatch door onto the same enqueueLeadMail + pumpProjectLead
  // pipeline the spool's lead_dispatch rides.
  const productService = createProductService({
    stateDir,
    home,
    daemon: () => paseoApi as never,
    stopAgent: (agentId, agentHome) => stopAgentViaCli(agentId, agentHome ?? home),
    markPluginArchive: (agentId) => leadMail.markPluginArchive(agentId),
    clearPluginArchive: (agentId) => leadMail.clearPluginArchive(agentId),
    isSeatStarted: (agent) => leadMail.isSeatStarted(agent),
    retireSeat: async (seat, _slug, root) =>
      seat === "supervisor"
        ? surface.supervisorRevoke({ projectRoot: root })
        : surface.leadRotate({ projectRoot: root }),
    handoff: (input) => leadMail.handoff(input),
    pumpProductSupervisor: (productSlug) => leadMail.pumpProductSupervisor(productSlug),
    pumpProjectLead: (projectSlug) => leadMail.pumpProjectLead(projectSlug),
    onStateChange: ({ handler, productSlug, projectSlug }) => {
      const target =
        productSlug === undefined && projectSlug === undefined
          ? undefined
          : {
              ...(productSlug !== undefined ? { productSlug } : {}),
              ...(projectSlug !== undefined ? { projectSlug } : {}),
            };
      stateHub.emit(handler, target);
    },
    onLog: log,
  });

  const quotaReader = createQuotaReader({
    stateDir,
    userHome: homedir(),
    onLog: log,
  });

  const surface = createSurfaceHandlers({
    ...surfaceDeps,
    quotaReader,
    stateHub,
    productService,
    handoff: input => leadMail.handoff(input),
    handoffPending: slug => leadMail.hasPendingHandoff(slug),
    onLeadRetired: (input) => leadMail.settleLeadRotation(input.slug),
    onSeatKickoffSent: (input) => leadMail.markKickoffSent(input.agentId),
    isSeatStarted: (agent) => leadMail.isSeatStarted(agent),
    markPluginArchive: (input) => leadMail.markPluginArchive(input.agentId),
    clearPluginArchive: (input) => leadMail.clearPluginArchive(input.agentId),
    reopenSeat: (input: { projectRoot?: string; project?: string; product?: string; seat: "supervisor" | "lead" }) => leadMail.reopenSeat(input),
    resetProjectMailbox: (slug) => leadMail.resetProjectMailbox(slug),
    rotateProjectMailbox: (slug) => leadMail.rotateProjectMailbox(slug),
    rotateProductSupervisorMailbox: (productSlug) => leadMail.rotateProductSupervisorMailbox(productSlug),
    gateQueue: () => gateQueue,
    leadDispatch: (request, options) => leadMail.dispatchLead(request, options),
    supervisorReport: (request) => leadMail.reportSupervisor(request),
    enqueueLeadMail: (slug, mail) => leadMail.enqueueLeadMail(slug, mail),
    pumpProjectLead: (slug) => leadMail.pumpProjectLead(slug),
    peerWatchdog: () => leadMail.watchdog,
    // v0.6.1 (ADR 0057 §5): a newly bound Supervisor receives its Seat kickoff
    // packet plus every held report through the mailbox's own drain.
    pumpSupervisorMailbox: (slug) => leadMail.pumpProjectSupervisor(slug),
    pumpProductSupervisorMailbox: (productSlug) => leadMail.pumpProductSupervisor(productSlug),
    notifySupervisorSetup: (slug, requestId, text) => leadMail.notifySupervisorSetup(slug, requestId, text),
    onStateChange: ({ handler, projectSlug, projectRoot }) => {
      const target =
        projectSlug === undefined && projectRoot === undefined
          ? undefined
          : {
              ...(projectSlug !== undefined ? { projectSlug } : {}),
              ...(projectRoot !== undefined ? { projectRoot } : {}),
            };
      stateHub.emit(handler.includes(".") ? handler : `surface.${handler}`, target);
    },
  });
  // The Lead mailbox runtime (v0.0.20, ADR 0013 §4–§5): the single writer
  // around each Project's mailbox.jsonl. Its seat doors are the surface's
  // leadEnsure (the spec's ensureProjectSeat("lead")) and leadRotate (the
  // handoff's retire sequence); its daemon is the same captured PaseoApi the
  // handlers fall back to. Startup recovery first — any delivery a crashed
  // lifetime left un-acked returns to queued before new mail moves.
  const leadMail = createLeadMailRuntime({
    factory,
    stateDir,
    home,
    daemon: () => paseoApi as never,
    reviveBridge,
    usage,
    quotaReader,
    ensureLead: (input) => surface.leadEnsure(input),
    // v0.6.1 (ADR 0057 §5): no `ensureSupervisor` door — the mailbox never creates a Supervisor.
    retireLead: (input) => surface.leadRotate(input),
    // v0.6.1 review fix (ADR 0057 §4): an outside archive of a parented Lead
    // settles the released Supervisors waiting on it — the surface's settle
    // door is the implementation.
    settleReleasedSupervisor: (input) => surface.settleReleasedSupervisor(input),
    productService,
    isGateActive: (slug, task) => {
      const snap = gateQueue.snapshot();
      return (
        snap.running.some((item) => item.task === task && (item.projectSlug === slug || item.useRootFactory === true)) ||
        snap.queued.some((item) => item.task === task && (item.projectSlug === slug || item.useRootFactory === true))
      );
    },
    onStateChange: ({ projectSlug, kind }) => {
      stateHub.emit(`mailbox.${kind}`, { projectSlug });
    },
    onLog: log,
  });
  let sleepMonitor: ReturnType<typeof createSleepInhibitionMonitor> | undefined;
  const gateQueue = createGateQueue({
    stateDir,
    factory,
    registry,
    log,
    onStateChange: () => {
      stateHub.emit("gate.queue");
      void sleepMonitor?.refresh();
    },
    onSettled: createGateQueueSettler({
      rootFactory: factory,
      registry,
      usageMeter: (meterInput) => usage.meterTaskBoundary(meterInput),
      peerMail: leadMail.notifyPeer,
      daemon: () => paseoApi as never,
      onLog: log,
    }),
  });
  sleepMonitor = createSleepInhibitionMonitor({
    stateDir,
    leadMail,
    gateQueue,
    hasActiveStoreReleases,
    onStoreReleaseActivityChange,
    log,
  });
  const startStateDirWatcher = (): FSWatcher | undefined => {
    const onFsEvent = (_event: string, file: string | Buffer | null): void => {
      const rel = file === null ? "" : String(file).replace(/\\/g, "/");
      if (rel !== "" && /(?:^|\/)(?:ledger-owner\.json|ledger-owner-acquire)(?:$|\/)|(?:\.lock|\.tmp)$/.test(rel)) return;
      const projectMatch = /^projects\/([^/]+)(?:\/|$)/.exec(rel);
      const productMatch = /^products\/([^/]+)(?:\/|$)/.exec(rel);
      const target =
        projectMatch?.[1]
          ? { projectSlug: projectMatch[1] }
          : productMatch?.[1]
            ? { productSlug: productMatch[1] }
            : undefined;
      stateHub.emit("state.fs", target);
    };
    try {
      const watcher = watch(stateDir, { recursive: true, persistent: false }, onFsEvent);
      watcher.on("error", (error) => log(`state-hub: stateDir watch error — ${String(error)}`));
      return watcher;
    } catch {
      try {
        const watcher = watch(stateDir, { persistent: false }, onFsEvent);
        watcher.on("error", (error) => log(`state-hub: stateDir watch error — ${String(error)}`));
        return watcher;
      } catch (error) {
        log(`state-hub: stateDir watch unavailable — ${String(error)}`);
        return undefined;
      }
    }
  };
  const stateWatcher = startStateDirWatcher();
  let releaseLabRunsWatcher: FSWatcher | undefined;
  let releaseLabWatchingRunsDir = false;
  const ensureReleaseLabRunsWatcher = (): void => {
    if (stopped) return;
    const runsDir = join(home, "release-lab", "runs");
    const labDir = join(home, "release-lab");
    if (releaseLabRunsWatcher !== undefined) {
      if (releaseLabWatchingRunsDir || !existsSync(runsDir)) return;
      try { releaseLabRunsWatcher.close(); } catch {}
      releaseLabRunsWatcher = undefined;
    }
    const targetDir = existsSync(runsDir) ? runsDir : existsSync(labDir) ? labDir : null;
    if (targetDir === null) return;
    releaseLabWatchingRunsDir = targetDir === runsDir;
    const onRunFsEvent = (_event: string, file: string | Buffer | null): void => {
      if (stopped) return;
      if (!releaseLabWatchingRunsDir && existsSync(runsDir)) {
        ensureReleaseLabRunsWatcher();
      }
      const name = file === null ? "" : String(file).replace(/\\/g, "/");
      if (name !== "" && (/(?:\.lock|\.tmp)$/.test(name) || (!name.endsWith(".json") && name !== "runs"))) return;
      let target: { projectSlug?: string; projectRoot?: string } | undefined;
      if (name.endsWith(".json")) {
        const record = readJsonObject(join(runsDir, name.replace(/^runs\//, "")));
        if (record !== null) {
          const slug = typeof record.projectSlug === "string" && record.projectSlug.trim() !== "" ? record.projectSlug.trim() : undefined;
          const root = typeof record.projectRoot === "string" && record.projectRoot.trim() !== "" ? record.projectRoot.trim() : undefined;
          if (slug !== undefined || root !== undefined) {
            target = { ...(slug !== undefined ? { projectSlug: slug } : {}), ...(root !== undefined ? { projectRoot: root } : {}) };
          }
        }
      }
      stateHub.emit("store-release.fs", target);
    };
    try {
      releaseLabRunsWatcher = watch(targetDir, { persistent: false }, onRunFsEvent);
      releaseLabRunsWatcher.on("error", (error) => log(`state-hub: release-lab watch error — ${String(error)}`));
    } catch (error) {
      log(`state-hub: release-lab watch unavailable — ${String(error)}`);
      releaseLabRunsWatcher = undefined;
    }
  };
  ensureReleaseLabRunsWatcher();
  let studioEventsWatcher: FSWatcher | undefined;
  let releaseLabWatchingStudioEventsDir = false;
  let studioSweepInFlight = false;
  let studioSweepPending = false;
  const sweepStudioEvents = async (): Promise<void> => {
    if (stopped || !booted || paseoApi === undefined || pendingUpgradeFor(stateDir) !== undefined) {
      return;
    }
    if (studioSweepInFlight) {
      studioSweepPending = true;
      return;
    }
    studioSweepInFlight = true;
    try {
      await consumeStudioEventsSweep({
        paseoHome: home,
        stateDir,
        ensureSupervisorWakeup: async ({ projectSlug, projectRoot }) => {
          try {
            const ensured = await surface.ensureSupervisorForStoreReleaseWakeup({ projectSlug, projectRoot });
            if (!ensured.ok) {
              log(`studio-events: Supervisor ensure deferred for ${projectSlug} (${ensured.code}: ${ensured.error})`);
            }
          } catch (error) {
            log(`studio-events: Supervisor ensure deferred for ${projectSlug} — ${error instanceof Error ? error.message : String(error)}`);
          }
        },
        notifySupervisor: async ({ projectSlug, requestId, text }) => {
          await leadMail.enqueueLeadMail(projectSlug, {
            requestId,
            to: "supervisor",
            from: "system",
            kind: "report",
            storeRelease: true,
            text,
          });
          await leadMail.pumpProjectSupervisor(projectSlug);
          stateHub.emit("store-release.fs", { projectSlug });
        },
        onLog: log,
      });
    } catch (error) {
      log(`studio-events: sweep deferred — ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      studioSweepInFlight = false;
      if (studioSweepPending && !stopped && booted && paseoApi !== undefined && pendingUpgradeFor(stateDir) === undefined) {
        studioSweepPending = false;
        void sweepStudioEvents();
      }
    }
  };
  const ensureStudioEventsWatcher = (): void => {
    if (stopped) return;
    const studioEventsDir = join(home, "release-lab", "studio-events");
    const labDir = join(home, "release-lab");
    if (studioEventsWatcher !== undefined) {
      if (releaseLabWatchingStudioEventsDir || !existsSync(studioEventsDir)) return;
      try { studioEventsWatcher.close(); } catch {}
      studioEventsWatcher = undefined;
    }
    const targetDir = existsSync(studioEventsDir) ? studioEventsDir : existsSync(labDir) ? labDir : null;
    if (targetDir === null) return;
    releaseLabWatchingStudioEventsDir = targetDir === studioEventsDir;
    const onStudioFsEvent = (_event: string, file: string | Buffer | null): void => {
      if (stopped) return;
      if (!releaseLabWatchingStudioEventsDir && existsSync(studioEventsDir)) {
        ensureStudioEventsWatcher();
      }
      const name = file === null ? "" : String(file).replace(/\\/g, "/");
      if (
        name !== "" &&
        (/(?:\.lock|\.tmp)/.test(name) ||
          name === "processed" ||
          name.startsWith("processed/") ||
          (!name.endsWith(".json") && name !== "studio-events"))
      ) {
        return;
      }
      void sweepStudioEvents();
    };
    try {
      studioEventsWatcher = watch(targetDir, { persistent: false }, onStudioFsEvent);
      studioEventsWatcher.on("error", (error) => log(`state-hub: studio-events watch error — ${String(error)}`));
      if (releaseLabWatchingStudioEventsDir) {
        void sweepStudioEvents();
      }
    } catch (error) {
      log(`state-hub: studio-events watch unavailable — ${String(error)}`);
      studioEventsWatcher = undefined;
    }
  };
  ensureStudioEventsWatcher();
  const offReleaseStateHub = onReleaseProgress(stateDir, projectSlug => {
    stateHub.emit("release.activity", { projectSlug });
  });
  const offStoreReleaseStateHub = onStoreReleaseActivityChange(() => {
    ensureReleaseLabRunsWatcher();
    ensureStudioEventsWatcher();
    void sweepStudioEvents();
    stateHub.emit("store-release.activity");
  });
  let mailRecovered = false;
  let settledSweepStarted = false;
  let gateQueueRecovered = false;
  let gateQueueRecoveryPromise: Promise<void> | undefined;
  const ensureGateQueueRecovered = (): void => {
    if (
      !rpcRegistered ||
      gateQueueRecovered ||
      gateQueueRecoveryPromise !== undefined ||
      stopped ||
      pendingUpgradeFor(stateDir) !== undefined
    ) {
      return;
    }
    gateQueueRecoveryPromise = (async () => {
      if (gateQueue.hasRunning() || gateQueue.hasQueued()) {
        await ensurePaseoApi();
      } else {
        void ensurePaseoApi();
      }
      if (stopped || pendingUpgradeFor(stateDir) !== undefined) return;
      await gateQueue.startupRecovery();
      gateQueueRecovered = true;
    })()
      .catch((error) => {
        log(`gate-queue: recovery deferred — ${String(error)}`);
      })
      .finally(() => {
        gateQueueRecoveryPromise = undefined;
      });
  };
  const resumeOrdinaryRuntime = (): void => {
    if (stopped || pendingUpgradeFor(stateDir) !== undefined) return;
    initializeOrdinaryRuntime();
    refreshPluginInstallation();
    if (!mailRecovered) {
      leadMail.startupRecovery();
      mailRecovered = true;
    }
    ensureGateQueueRecovered();
    if (paseoApi !== undefined) {
      ensureStudioEventsWatcher();
      void sweepStudioEvents();
      void leadMail.pumpAll().catch((error) => log(`lead-mailbox: pump deferred — ${String(error)}`));
      if (!settledSweepStarted) {
        settledSweepStarted = true;
        const daemon = paseoApi as never;
        void (async () => {
          for (const reg of listProjectRegistrations(stateDir)) {
            if (stopped) break;
            await sweepSettledTaskArtifacts({
              stateDir,
              slug: reg.slug,
              root: reg.root,
              daemon,
              home,
              log,
            });
          }
        })().catch((error) => log(`settled-task sweep deferred — ${String(error)}`));
      }
    }
  };
  resumeOrdinaryRuntime();
  onPaseoCaptured = resumeOrdinaryRuntime;
  const postReadySyncTimer = setTimeout(() => {
    if (booted) refreshPluginInstallation();
  }, 250);
  postReadySyncTimer.unref?.();
  const recoveryTimer = setInterval(() => {
    if (!booted || !mailRecovered) resumeOrdinaryRuntime();
  }, 100);
  recoveryTimer.unref?.();
  let peerSweepInFlight = false;
  const peerSweepTimer = setInterval(() => {
    if (!booted || !mailRecovered || !paseoApi || peerSweepInFlight || pendingUpgradeFor(stateDir) !== undefined) return;
    if (!releaseLabWatchingStudioEventsDir) {
      ensureStudioEventsWatcher();
      void sweepStudioEvents();
    }
    peerSweepInFlight = true;
    void leadMail.sweepPeers().catch(error => log(`Peer context sweep deferred: ${String(error)}`)).finally(() => { peerSweepInFlight = false; });
  }, 5_000);
  peerSweepTimer.unref?.();
  let helperKeepaliveInFlight = false;
  const helperMcpKeepaliveTimer = setInterval(() => {
    if (stopped || !booted || helperKeepaliveInFlight || pendingUpgradeFor(stateDir) !== undefined) return;
    const userHome = homedir();
    if (!hasExpiringFactoryOAuth({ stateDir, userHome }, 600)) return;
    helperKeepaliveInFlight = true;
    void syncHelperMcps({ stateDir, userHome, refreshWindowSeconds: 600 })
      .then(() => {
        provisionPiAgentHome({
          stateDir,
          role: "agent",
          sourceAgentDir: join(userHome, ".pi/agent"),
          helperMcpSources: { userHome },
        });
        reconcileAgyPluginForHost(pluginDir);
      })
      .catch(error => log(`helper-mcp keepalive deferred: ${String(error)}`))
      .finally(() => {
        helperKeepaliveInFlight = false;
      });
  }, 5 * 60_000);
  helperMcpKeepaliveTimer.unref?.();
  // The turn boundary (v0.0.20, ADR 0013 §5; v0.0.23, ADR 0015 §3): every
  // `agent.turn_ended` hands the Lead-mailbox runtime the event — it settles
  // the in-flight batch (`mail_acked` on completed, `mail_requeued` otherwise)
  // for both registered Lead and registered Supervisor seats and drives the
  // Lead-mark (160k) rotation state machine for the Project whose registered Lead ended
  // the turn.
  const quotaTurnMonitor = createQuotaTurnMonitor({
    stateDir,
    quotaReader,
    handoff: (input) => leadMail.handoff(input),
    lookupAgent: async (agentId) => {
      const api = paseoApi as { agents?: { ref?: (id: string) => { refresh?: () => Promise<unknown> } } } | undefined;
      const fetched = await api?.agents?.ref?.(agentId)?.refresh?.();
      if (!fetched || typeof fetched !== "object") return null;
      const rawAgent = (fetched as { agent?: unknown }).agent;
      if (!rawAgent || typeof rawAgent !== "object") return null;
      const a = rawAgent as { provider?: unknown; model?: unknown; labels?: unknown; metadata?: unknown };
      return {
        provider: typeof a.provider === "string" ? a.provider : null,
        model: typeof a.model === "string" ? a.model : null,
        labels: a.labels && typeof a.labels === "object" ? (a.labels as Record<string, string>) : undefined,
        metadata: a.metadata && typeof a.metadata === "object" ? (a.metadata as Record<string, unknown>) : undefined,
      };
    },
    listProjectSlugs: () => listProjectRegistrations(stateDir).map((reg) => reg.slug),
    listLiveAgents: async () => {
      const api = paseoApi as {
        agents?: {
          list?: (options?: { filter?: { includeArchived?: boolean; includeBackground?: boolean } }) => Promise<{
            entries?: readonly { agent?: Record<string, unknown> }[];
          }>;
        };
      } | undefined;
      const page = await api?.agents?.list?.({ filter: { includeArchived: false, includeBackground: true } });
      if (!page?.entries) return [];
      const out: Array<{
        id: string;
        status?: string;
        provider?: string | null;
        model?: string | null;
        labels?: Record<string, string>;
        metadata?: Record<string, unknown>;
      }> = [];
      for (const entry of page.entries) {
        const a = entry.agent;
        if (!a || typeof a.id !== "string" || a.archivedAt !== null) continue;
        out.push({
          id: a.id,
          ...(typeof a.status === "string" ? { status: a.status } : {}),
          provider: typeof a.provider === "string" ? a.provider : null,
          model: typeof a.model === "string" ? a.model : null,
          labels: a.labels && typeof a.labels === "object" ? (a.labels as Record<string, string>) : undefined,
          metadata: a.metadata && typeof a.metadata === "object" ? (a.metadata as Record<string, unknown>) : undefined,
        });
      }
      return out;
    },
    onLog: log,
  });

  let quotaProactiveInFlight = false;
  const quotaProactiveTimer = setInterval(() => {
    if (stopped || !booted || !mailRecovered || !paseoApi || quotaProactiveInFlight || pendingUpgradeFor(stateDir) !== undefined) return;
    quotaProactiveInFlight = true;
    void quotaTurnMonitor
      .sweepProactive()
      .catch((error) => log(`quota-routing: proactive sweep deferred — ${String(error)}`))
      .finally(() => {
        quotaProactiveInFlight = false;
      });
  }, 60_000);
  quotaProactiveTimer.unref?.();

  const isStandingSeatAgent = (agentId: string): boolean => {
    try {
      for (const reg of listProjectRegistrations(stateDir)) {
        if (reg.lead === agentId || reg.supervisor === agentId) return true;
      }
      for (const product of listProductRegistrations(stateDir)) {
        if (product.supervisor === agentId) return true;
      }
      const corr = new CorrelationRegistry(stateDir).resolve(agentId);
      return corr?.role === "lead" || corr?.role === "supervisor";
    } catch {
      return false;
    }
  };

  type TurnEndedAgentInfo = {
    id: string;
    cwd?: string;
    provider?: string;
    model?: string;
    metadata?: Record<string, unknown>;
  };

  const settleTurn = (input: LeadTurnEndedInput, context: PluginHookContext, agentInfo?: TurnEndedAgentInfo): void => {
    capturePaseo(context);
    activeTurnAgents.delete(input.agentId);
    const projectRoot = agentInfo?.cwd;
    stateHub.emit("hook.agent.turn.after", projectRoot !== undefined && projectRoot.trim() !== "" ? { projectRoot } : undefined);
    // The debounced usage capture (v0.0.87, ADR 0043 §3): every Supervisor,
    // Lead, and Peer turn incrementally extracts its session usage and
    // schedules the atomic rollup flush — zero Ledger lines per turn.
    usage.recordTurnEnd(input.agentId).catch((error) => log(`usage: turn capture deferred — ${String(error)}`));
    docsAlignmentRunner.notifyTurnAfter({ agentId: input.agentId, outcome: input.outcome });
    designLeadRunner.notifyTurnAfter({
      agentId: input.agentId,
      timeline: input.timeline,
      outcome: {
        kind: input.outcome.kind,
        ...(typeof input.outcome.error === "string"
          ? { error: input.outcome.error }
          : input.outcome.error && typeof input.outcome.error === "object" && "message" in input.outcome.error
            ? { error: String(input.outcome.error.message) }
            : {}),
      },
    });
    const quotaAgent = agentInfo
      ? {
          ...(typeof agentInfo.provider === "string" ? { provider: agentInfo.provider } : {}),
          ...(typeof agentInfo.model === "string" ? { model: agentInfo.model } : {}),
          ...(agentInfo.metadata ? { metadata: agentInfo.metadata } : {}),
        }
      : undefined;
    if (input.outcome.kind === "failed") {
      if (isStandingSeatAgent(input.agentId)) {
        const suppressRetry = quotaTurnMonitor.willHandleReactiveFailure({
          agentId: input.agentId,
          outcome: input.outcome,
          ...(quotaAgent ? { agent: quotaAgent } : {}),
        });
        void (async () => {
          await leadMail
            .onLeadTurnEnded({ ...input, ...(suppressRetry ? { suppressFailedBatchRetry: true } : {}) })
            .catch((error) => log(`lead-mailbox: turn settle deferred — ${String(error)}`));
          await quotaTurnMonitor
            .handleTurnAfter({
              agentId: input.agentId,
              outcome: input.outcome,
              ...(quotaAgent ? { agent: quotaAgent } : {}),
            })
            .catch((error) => log(`quota-routing: turn monitor deferred — ${String(error)}`));
        })();
      } else {
        void (async () => {
          const qRes = await quotaTurnMonitor
            .handleTurnAfter({
              agentId: input.agentId,
              outcome: input.outcome,
              ...(quotaAgent ? { agent: quotaAgent } : {}),
            })
            .catch((error) => {
              log(`quota-routing: turn monitor deferred — ${String(error)}`);
              return { handled: false as const };
            });
          await leadMail
            .onLeadTurnEnded({
              ...input,
              ...(qRes.handled && qRes.role === "worker" ? { suppressPeerFailureMail: true } : {}),
            })
            .catch((error) => log(`lead-mailbox: turn settle deferred — ${String(error)}`));
        })();
      }
      return;
    }
    void leadMail.onLeadTurnEnded(input).catch((error) => log(`lead-mailbox: turn settle deferred — ${String(error)}`));
    void quotaTurnMonitor
      .handleTurnAfter({
        agentId: input.agentId,
        outcome: input.outcome,
        ...(quotaAgent ? { agent: quotaAgent } : {}),
      })
      .catch((error) => log(`quota-routing: turn monitor deferred — ${String(error)}`));
  };
  // The unified hook removed timeline in 0.16. Legacy on() hosts may still
  // supply it and may have no turn identity at all.
  type TurnEndedEvent = Omit<LeadTurnEndedInput, "agentId"> & { agent: TurnEndedAgentInfo };
  const offTurnEnded = supportsAddHook
    ? server.addHook("agent.turn.after", async (event: TurnEndedEvent, context) => {
      settleTurn({ agentId: event.agent.id, outcome: event.outcome, turnId: event.turnId ?? null, timeline: [] }, context, event.agent);
    })
    : server.on("agent.turn_ended", (event: TurnEndedEvent, context) => {
      settleTurn({ agentId: event.agent.id, outcome: event.outcome, turnId: event.turnId ?? null, timeline: event.timeline ?? [] }, context, event.agent);
    });
  // The lost-Lead door (v0.6.1, ADR 0057 §4): every daemon archive event hands
  // the Lead-mailbox runtime the archived agent id. The runtime tells plugin
  // archives (marked beforehand through `markPluginArchive` by the surface's
  // own archive doors) from outside ones; an outside archive of a bound Lead
  // clears the binding, requeues un-acked mail (`lead_lost`) and pumps a
  // successor with the on-disk handover plus a staleness line.
  const offAgentArchived = registerLifecycleHook<PluginHookEvents["agent.archive.after"], void>(
    (handler) => server.addHook("agent.archive.after", handler),
    (handler) => server.on("agent.archived", handler),
    (event) => {
      const cwd = typeof event?.agent?.cwd === "string" && event.agent.cwd.trim() !== "" ? event.agent.cwd : undefined;
      const rawStatus = (event.agent as { status?: unknown }).status;
      const wasRunningAtArchive =
        activeTurnAgents.has(event.agent.id) ||
        rawStatus === "running" ||
        rawStatus === "initializing";
      activeTurnAgents.delete(event.agent.id);
      stateHub.emit("hook.agent.archive.after", cwd === undefined ? undefined : { projectRoot: cwd });
      void leadMail.onAgentArchived({ agentId: event.agent.id, wasRunningAtArchive }).catch((error) => log(`lead-mailbox: archive settle deferred — ${String(error)}`));
    },
  );
  const spool = startSpool(stateDir, factory, {
    ordinaryReady: () => booted && mailRecovered && gateQueueRecovered,
    onLog: log,
    quotaReader,
    ask: choke.spoolAskHandler,
    // Legacy CLI spelling now enters the same handoff engine as the Owner surface.
    leadRotate: async (request) => {
      const reply = await surface.handoff({ projectRoot: request.projectRoot, seat: "lead" }, "start", { paseo: paseoApi as never });
      return reply.ok
        ? { id: request.id, ok: true as const, summary: `Lead handoff ${reply.progress?.state ?? "scheduled"}` }
        : { id: request.id, ok: false as const, code: reply.code, message: reply.error };
    },
    leadDispatch: (request) => leadMail.dispatchLead(request),
    checkLeadQuietYieldHint: (slug) => leadMail.checkLeadQuietYieldHint(slug),
    supervisorDispatch: (request) => leadMail.dispatchSupervisor(request),
    supervisorReport: (request) => leadMail.reportSupervisor(request),
    projectReset: async (request) => {
      const reply = await surface.projectReset(
        {
          ...(request.workspace !== undefined ? { projectRoot: request.workspace } : {}),
          ...(request.project !== undefined ? { project: request.project } : {}),
          ...(request.keepSeats !== undefined ? { keepSeats: request.keepSeats } : {}),
        },
        { paseo: paseoApi as never },
      );
      return reply.ok
        ? {
            id: request.id,
            ok: true as const,
            summary: reply.summary,
            project: reply.project,
            purgedEvents: reply.purgedEvents,
            tasks: reply.tasks,
            removedFiles: reply.removedFiles,
            archivedSeats: reply.archivedSeats,
            archivedAgents: reply.archivedAgents,
          }
        : {
            id: request.id,
            ok: false as const,
            code: reply.code,
            message: reply.error,
          };
    },
    projectRotate: async (request) => {
      const reply = await surface.projectRotate(
        {
          ...(request.workspace !== undefined ? { projectRoot: request.workspace } : {}),
          ...(request.project !== undefined ? { project: request.project } : {}),
        },
        { paseo: paseoApi as never, ...(request.seat !== undefined ? { seat: request.seat } : {}) },
      );
      return reply.ok
        ? {
            id: request.id,
            ok: true as const,
            summary: reply.summary,
            project: reply.project,
            projectRoot: reply.projectRoot,
            archivedSeats: reply.archivedSeats,
          }
        : {
            id: request.id,
            ok: false as const,
            code: reply.code,
            message: reply.error,
          };
    },
    projectDelete: async (request) => {
      const reply = await surface.projectDelete(
        {
          ...(request.projectRoot !== undefined
            ? { projectRoot: request.projectRoot }
            : request.workspace !== undefined
              ? { projectRoot: request.workspace }
              : {}),
          ...(request.projectSlug !== undefined ? { projectSlug: request.projectSlug } : {}),
          ...(request.project !== undefined ? { project: request.project } : {}),
          ...(request.seat !== undefined ? { seat: request.seat } : {}),
        },
        { paseo: paseoApi as never },
      );
      return reply.ok
        ? {
            id: request.id,
            ok: true as const,
            summary: reply.summary,
            project: reply.project,
            projectRoot: reply.projectRoot,
            purgedEvents: reply.purgedEvents,
            tasks: reply.tasks,
            removedFiles: reply.removedFiles,
            archivedSeats: reply.archivedSeats,
            archivedAgents: reply.archivedAgents,
          }
        : {
            id: request.id,
            ok: false as const,
            code: reply.code,
            message: reply.error,
          };
    },
    projectRegister: async (request) => {
      const reply = await surface.projectRegister(
        { workspace: request.workspace },
        { paseo: paseoApi as never, ...(request.seat !== undefined ? { seat: request.seat } : {}) },
      );
      return reply.ok
        ? {
            id: request.id,
            ok: true as const,
            summary: reply.summary,
            project: reply.slug,
            projectRoot: reply.root,
            bootstrapped: reply.bootstrapped,
            alreadyRegistered: reply.alreadyRegistered,
          }
        : {
            id: request.id,
            ok: false as const,
            code: reply.code,
            message: reply.error,
          };
    },
    runDocsAlignment: (alignInput) => docsAlignmentRunner.run(alignInput),
    isDocsAlignmentRunActive: docsAlignmentRunner.isRunActive,
    designLeadRunner,
    peerMail: leadMail.notifyPeer,
    usageMeter: (input) => usage.meterTaskBoundary(input),
    recordUsage: async (input) => {
      // Retired Peers get the FULL boundary act — the rollup flush AND the
      // conditional Tier-1 line (spec §3); a Peer with no task label (never
      // true for bound peers) still gets its rollup flush.
      if (input.task !== undefined) await usage.meterAgentBoundary({ task: input.task, agent: input.agent, slug: input.slug });
      else await usage.flushAgent(input.agent, { slug: input.slug });
    },
    daemon: () => paseoApi as never,
    markPluginArchive: (agentId: string) => leadMail.markPluginArchive(agentId),
    clearPluginArchive: (agentId: string) => leadMail.clearPluginArchive(agentId),
    sanitizeLane: (lane) => surface.sanitizeLane(lane),
    // The accept path's worktree-record sweep targets the real daemon home —
    // never the PASEO_HOME-env fallback (v0.0.27, ADR 0017 §4).
    home,
    userHome: homedir(),
    activeSetupProposalRuns,
    onStateChange: ({ handler, projectSlug, projectRoot }) => {
      const target =
        projectSlug === undefined && projectRoot === undefined
          ? undefined
          : {
              ...(projectSlug !== undefined ? { projectSlug } : {}),
              ...(projectRoot !== undefined ? { projectRoot } : {}),
            };
      stateHub.emit(handler.includes(".") ? handler : `surface.${handler}`, target);
    },
    ...(pluginDir === undefined ? {} : { pluginDir }),
    // The Per-Project Factory registry (v0.0.89, ADR 0045 §1): every
    // Project-scoped command routes onto the target Project's own Factory.
    registry,
    gateQueue,
    productService,
    storeReleaseNotify: async ({ slug, text }) => {
      await leadMail.enqueueLeadMail(slug, { from: "system", kind: "report", storeRelease: true, text });
      await leadMail.pumpProjectLead(slug);
    },
  });

  log(`spool listening on ${spoolRootFor(stateDir)}/{requests,replies,processed}`);
  // The `factory.*` RPC registrations also capture the daemon's PaseoApi
  // (v0.0.27, ADR 0017 §4): the first surface call — which can arrive before
  // any agent hook fires — hands the same long-lived API the hooks capture,
  // so `paseoApi` exists from the Owner's first UI act alone.
  registerSurfaceRpc(server, surface, (context) => {
    if (context.paseo !== undefined) capturePaseo(context);
  });
  if (supportsSubscriptionContract && typeof server.handle === "function") {
    server.handle(stateUpdates, (input, context) => {
      capturePaseo(context);
      stateHub.subscribe(input, context);
    });
  }
  rpcRegistered = true;
  ensureGateQueueRecovered();

  const gitBlocks = startGitBlockIngestion(factory, { onLog: log });

  const offSessionOpen = registerLifecycleHook<{ request: PluginHookRequests["agent.open.before"] }, PluginHookRequests["agent.open.before"]>(
    (handler) => server.addHook("agent.open.before", handler),
    (handler) => server.before("agent.session_open", handler),
    ({ request }, context) => factory.history.runOperation(() => {
      capturePaseo(context);
      const openCwd = typeof request?.cwd === "string" && request.cwd.trim() !== "" ? request.cwd : undefined;
      stateHub.emit("hook.agent.open.before", openCwd === undefined ? undefined : { projectRoot: openCwd });
      refreshPluginInstallation();
      let next = request;
      if (pluginDir !== undefined) {
        const withCli = injectClaimCliPath(next, claimCliBinDir(stateDir));
        if (withCli !== next) {
          log(`factory-claim on PATH for agent ${request.agentId} (${request.reason})`);
          next = withCli;
        }
      }
      // The role identity re-applies on every provider launch (v0.0.14): a
      // seat's or worker's shell can always ask which seat it is.
      const withEnv = injectSessionEnv(next, stateDir, homedir(), {
        perSessionAgyMcp: usePerSessionAgyMcp,
        liveRoleContract: supportsV0171Host,
      });
      // The Supervisor auto-bind door (v0.6.1, ADR 0057 §5): every non-history
      // session open hands the surface the agent + cwd, and the FIRST candidate
      // to open a session binds when the bound Supervisor is archived or
      // missing — the held reports deliver with its kickoff. Fire-and-forget:
      // the session never waits on the bind, and a live Supervisor is never
      // displaced.
      if (request.purpose !== "history") {
        leadMail.onPeerSessionOpen({
          agentId: request.agentId,
          cwd: next.cwd,
          ...(request.purpose === undefined ? {} : { purpose: request.purpose }),
          ...(request.reason === undefined ? {} : { reason: request.reason }),
        });
        const openLabels = (next as { labels?: Record<string, string> }).labels;
        const isFactoryInternal =
          (typeof openLabels?.factoryInternal === "string" && openLabels.factoryInternal.trim() !== "") ||
          docsAlignmentRunner.isWorktreeCwd(next.cwd) ||
          docsAlignmentRunner.isActiveAgent(request.agentId) ||
          designLeadRunner.isActiveAgent(request.agentId);
        if (!isFactoryInternal) {
          const openedWorkspaceId =
            typeof next.workspaceId === "string" && next.workspaceId.trim() !== "" ? next.workspaceId.trim() : undefined;
          void surface.supervisorSessionOpened(
            { agentId: request.agentId, cwd: next.cwd, ...(openedWorkspaceId !== undefined ? { workspaceId: openedWorkspaceId } : {}) },
            { paseo: paseoApi },
          ).catch((error) => log(`supervisor: session-open bind of ${request.agentId} deferred — ${String(error)}`));
        }
      }
      // The new-Supervisor session sweep (v0.0.31, ADR 0017 §5): a Supervisor
      // session opening/binding for a Project archives that Project's orphaned
      // `local_checkout` workspaces over the daemon records — the same sweep
      // `ensureSeat("supervisor")` and `projectReset` run. Fire-and-forget:
      // the session never waits on the sweep, and its rules never touch the
      // active Supervisor/Lead workspace or any workspace hosting a live agent.
      // A history open (v0.0.91) reads an old conversation — it never binds the
      // seat, so it must not sweep either.
      if (withEnv !== undefined && withEnv.env?.PASEO_FACTORY_SEAT === "supervisor" && request.purpose !== "history") {
        const openingWorkspaceId =
          typeof next.workspaceId === "string" && next.workspaceId.trim() !== "" ? next.workspaceId.trim() : undefined;
        log(`session-open sweep: supervisor ${request.agentId} opened at ${next.cwd} (${request.purpose ?? "no purpose"})`);
        void surface.sweepProjectWorkspaces({
          projectRoot: next.cwd,
          ...(openingWorkspaceId !== undefined ? { keepWorkspaceIds: [openingWorkspaceId] } : {}),
        });
      }
      if (
        withEnv !== undefined &&
        (request.reason === "resume" || request.reason === "import") &&
        request.purpose === "interactive" &&
        typeof withEnv.env?.PASEO_FACTORY_PROJECT === "string" &&
        withEnv.env.PASEO_FACTORY_PROJECT.trim() !== ""
      ) {
        const resumedSlug = withEnv.env.PASEO_FACTORY_PROJECT.trim();
        const resumedSeat = withEnv.env.PASEO_FACTORY_SEAT;
        const resumedProduct =
          typeof withEnv.env.PASEO_FACTORY_PRODUCT === "string" && withEnv.env.PASEO_FACTORY_PRODUCT.trim() !== ""
            ? withEnv.env.PASEO_FACTORY_PRODUCT.trim()
            : undefined;
        const reviveActive = isReviveInFlight({
          stateDir,
          ...(resumedSeat === "lead" || resumedSeat === "supervisor" || resumedSeat === "agent"
            ? { seat: resumedSeat }
            : {}),
          projectSlug: resumedSlug,
          ...(resumedProduct !== undefined ? { productSlug: resumedProduct } : {}),
          agentId: request.agentId,
        });
        if (!reviveActive && (resumedSeat === "lead" || resumedSeat === "supervisor")) {
          const resumePumpTimer = setTimeout(() => {
            void (resumedSeat === "lead"
              ? leadMail.pumpProjectLead(resumedSlug)
              : leadMail.pumpProjectSupervisor(resumedSlug)
            ).catch(() => {});
          }, 150);
          resumePumpTimer.unref?.();
        }
      }
      if (withEnv !== undefined) return withEnv;
      if ((!supportsV0171Host || request.purpose === "history") && "appendSystemPrompt" in next) {
        const { appendSystemPrompt: _ignored, ...rest } = next;
        return rest;
      }
      return next === request ? undefined : next;
    }),
  );

  return () => {
    stopped = true;
    notifyPaseoWaiters();
    offHandoffProgress();
    offReleaseStateHub();
    offStoreReleaseStateHub();
    releaseLabRunsWatcher?.close();
    studioEventsWatcher?.close();
    stateWatcher?.close();
    stateHub.stop();
    sleepMonitor.stop();
    clearTimeout(postReadySyncTimer);
    clearInterval(recoveryTimer);
    clearInterval(peerSweepTimer);
    clearInterval(helperMcpKeepaliveTimer);
    clearInterval(quotaProactiveTimer);
    cancelAllFactoryOAuthFlows();
    offPermissionAsked();
    offTurnBefore?.();
    offAgentClose?.();
    offAgentCreate();
    offSessionOpen();
    offTurnEnded();
    offAgentArchived();
    activeTurnAgents.clear();
    gitBlocks.stop();
    gateQueue.stop();
    spool.stop();
    leadMail.stop();
    usage.stop();
    surface.stop();
    closeDaemonWsPool(home);
    // The registry stops every per-Project Factory it created plus the root
    // fallback (v0.0.89) — each Project's writer lane closes its own ledger.
    registry.stop();
    log(`down v${SHELL_VERSION}`);
  };
}
