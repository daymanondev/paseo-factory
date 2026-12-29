import { HandoffProgressSchema } from "./handoff.ts";
import { BrandStyleArchetypeSchema, OpenDesignProjectLinkSchema } from "./view.ts";
/**
 * The Factory surface's RPC contracts (v0.0.13, ADR 0009 §2/§4) — the one
 * vocabulary both halves import. Every method name is `factory.*` (the
 * daemon validates `[a-z][a-z0-9._-]*` and uniqueness); every output is a
 * discriminated union on `ok` so a refusal is data, never an exception
 * (PigMonitor's `Failure` pattern). The handlers run inside the plugin
 * server process that owns the single Factory instance — the in-process
 * single-writer amendment to ADR 0004: Owner acts from the UI invoke the
 * in-process handlers directly, never through the spool.
 */
import * as paseoPlugin from "@getpaseo/plugin";
import { z } from "zod";
import { CodexAccountViewSchema, DispositionLanesSchema, DocsAlignmentViewSchema, FactoryOverviewViewSchema, GateQueueViewSchema, GitHubPublishPreflightViewSchema, HelperMcpViewSchema, ImportMaterializationSchema, ImportStatusSchema, FactoryViewSchema, LaneNameSchema, LaneProfileViewSchema, LanesSchema, LanesUpdateSchema, PeerDispositionSchema, ProductSummaryViewSchema, ProjectDirectoryEntrySchema, ProjectHelperMcpViewSchema, ProjectQuotaFallbackConfigSchema, ProjectQuotaFallbackViewSchema, ProjectViewSchema, ReleaseModeSchema, ReleaseSettingsViewSchema, SeatDirectoryEntrySchema, StoreAssetsStatusSchema, StoreExecutionTargetSchema, StoreReleaseModeSchema, StoreReleaseViewSchema, VaultProjectInspectSchema, VaultStatusViewSchema } from "./view.ts";

const { defineRpc } = paseoPlugin;

/** Every handler's refusal shape: a stable machine code plus the human sentence. */
export const Failure = z.object({ ok: z.literal(false), code: z.string(), error: z.string() });

export { ImportStatusSchema } from "./view.ts";

export const snapshot = defineRpc({
  name: "factory.snapshot",
  input: z.object({
    /**
     * The Project scope (v0.0.14, ADR 0010 §1): any directory inside the
     * Project's repository — the workspace panel's dir, or a root picked in
     * the global Project Selector. Omitted, the snapshot is the unscoped
     * global view. An unresolvable path degrades to the global view (the
     * panel must render outside git repos too), never a guess.
     */
    projectRoot: z.string().optional(),
  }),
  output: z.union([z.object({ ok: z.literal(true), view: FactoryViewSchema }), Failure]),
});

export const lanesSet = defineRpc({
  name: "factory.lanes.set",
  input: z.object({
    lane: LaneNameSchema,
    value: z.string().min(1),
    /** The Project scope — the save targets its override file and the model sync finds its seat agent. */
    projectRoot: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      lanes: z.object({
        supervisor: z.string(),
        lead: z.string(),
        worker: z.string(),
        watch: z.string(),
        freshEyes: z.string(),
      }),
      /** What the live seat model sync did: applied / skipped (no live seat agent) / failed (reason). */
      modelSync: z.string(),
    }),
    Failure,
  ]),
});

// The atomic batch lane save (v0.0.38, ADR 0026 §1 — the dual-save race
// fix): every lane in `lanes` lands in ONE write, so two cards never race on
// `lanes.json` or the daemon config reload. (The spec's camelCase spelling
// `factory.lanes.setBatch` ships as `factory.lanes.set.batch` — method names
// must match /^[a-z][a-z0-9._-]*$/, the `factory.task.detail` precedent.)
export const lanesSetBatch = defineRpc({
  name: "factory.lanes.set.batch",
  input: z.object({
    /** The lanes to persist — at least one; a refused lane writes nothing, anywhere. */
    lanes: LanesUpdateSchema.refine((update) => Object.values(update).some((value) => value !== undefined), {
      message: "lanes must name at least one lane",
    }),
    /** The Project scope — the batch targets its override file and the seat sync finds its seat agents. */
    projectRoot: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      lanes: LanesSchema,
      /** What the live seat transition did per seat: applied in-place / retired / skipped (no live seat) / failed (reason). */
      modelSync: z.string(),
    }),
    Failure,
  ]),
});

export const lanesSetDisposition = defineRpc({
  name: "factory.lanes.set.disposition",
  input: z.object({
    disposition: PeerDispositionSchema.optional(),
    /** Provider/model[:thinking] string to set override, or null to inherit/clear. */
    value: z.string().min(1).nullable().optional(),
    /** Whether a 429/cooldown on an overridden disposition lane temporarily borrows Default worker (default true). */
    fallbackToWorker: z.boolean().optional(),
    projectRoot: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      lanes: LanesSchema,
      dispositionLanes: DispositionLanesSchema,
      dispositionFallbackToWorker: z.boolean(),
    }),
    Failure,
  ]),
});

// The per-Project override reset (v0.0.38, ADR 0026 §2): removes the Project's
// `lanes.json` so it inherits the machine table again.
export const lanesReset = defineRpc({
  name: "factory.lanes.reset",
  input: z.object({
    /** The Project whose override file is removed — required; the machine table has nothing to reset. */
    projectRoot: z.string().min(1),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      lanes: LanesSchema,
      /** Whether a `<projectStateDir>/lanes.json` override actually existed and was removed. */
      removed: z.boolean(),
      /** What the live seat transition did per seat: applied in-place / retired / skipped / failed (reason). */
      modelSync: z.string(),
    }),
    Failure,
  ]),
});

// The `Lane profile` CRUD + apply (v0.0.38, ADR 0026 §2/§5) — Owner-authored
// 6-lane presets in `<stateDir>/profiles.json`, applied Copy-on-Apply.
export const profilesSave = defineRpc({
  name: "factory.profiles.save",
  input: z.object({
    /** The profile id — a normalized slug (`[a-z0-9][a-z0-9-_]{0,63}`); omitted derives one from `name`. */
    id: z.string().optional(),
    name: z.string().min(1),
    description: z.string().optional(),
    /** The 6 lanes whole; omitted saves the scope's current effective table (`projectRoot`'s, else the machine's). */
    lanes: LanesSchema.optional(),
    /** The scope whose CURRENT lanes become the profile when `lanes` is omitted. */
    projectRoot: z.string().optional(),
  }),
  output: z.union([
    z.object({ ok: z.literal(true), profile: LaneProfileViewSchema, summary: z.string() }),
    Failure,
  ]),
});

export const profilesApply = defineRpc({
  name: "factory.profiles.apply",
  input: z.object({
    profileId: z.string().min(1),
    /** The Project scope — omitted applies Copy-on-Apply to the machine table (the "All projects" act). */
    projectRoot: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      lanes: LanesSchema,
      /** What the live seat transition did per seat: applied in-place / retired / skipped / failed (reason). */
      modelSync: z.string(),
    }),
    Failure,
  ]),
});

export const profilesDelete = defineRpc({
  name: "factory.profiles.delete",
  input: z.object({
    profileId: z.string().min(1),
  }),
  output: z.union([
    z.object({ ok: z.literal(true), deleted: z.boolean(), summary: z.string() }),
    Failure,
  ]),
});

// The all-Projects seat directory (v0.6.1 W4 spike, ADR 0057 §8/§11): the one
// read the client's header-button/composer-pill starter polls every 20
// seconds — every live seat across every registered Project, plus each
// Project's root workspace and Needs-you count (the header label's badge).
// Read-only by construction; the daemon-half law holds (an unreachable daemon
// degrades to an empty seat list with `daemonError` set, never a refusal).
export const seatsDirectory = defineRpc({
  name: "factory.seats.directory",
  input: z.object({}),
  output: z.union([
    z.object({
      ok: z.literal(true),
      seats: z.array(SeatDirectoryEntrySchema),
      projects: z.array(ProjectDirectoryEntrySchema),
      gateQueue: z.object({
        paused: z.boolean(),
        concurrency: z.number().int().min(1),
        runningCount: z.number().int().nonnegative(),
        queuedCount: z.number().int().nonnegative(),
      }).optional(),
      storeReleases: z.object({
        runningCount: z.number().int().nonnegative(),
        pausedHoleCount: z.number().int().nonnegative(),
      }).optional(),
      daemonError: z.string().nullable(),
    }),
    Failure,
  ]),
});

/**
 * Machine-wide Factory overview snapshot (ADR 0068): combines the live
 * `Gate queue` (`paused`, `concurrency`, `running`, FIFO `queued`) with
 * compact summary rows for every registered Project. Read-only by construction.
 */
export const overview = defineRpc({
  name: "factory.overview",
  input: z.object({}),
  output: z.union([z.object({ ok: z.literal(true) }).merge(FactoryOverviewViewSchema), Failure]),
});

export const integrationRetry = defineRpc({
  name:"factory.integration.retry",
  input:z.object({project:z.string().min(1)}),
  output:z.union([z.object({ok:z.literal(true),summary:z.string()}),Failure]),
});

export const gateQueuePause = defineRpc({
  name: "factory.gate.queue.pause",
  input: z.object({}),
  output: z.union([z.object({ ok: z.literal(true), gateQueue: GateQueueViewSchema }), Failure]),
});

export const gateQueueResume = defineRpc({
  name: "factory.gate.queue.resume",
  input: z.object({}),
  output: z.union([z.object({ ok: z.literal(true), gateQueue: GateQueueViewSchema }), Failure]),
});

export const gateQueueConcurrency = defineRpc({
  name: "factory.gate.queue.concurrency",
  input: z.object({
    concurrency: z.number().int().min(1),
  }),
  output: z.union([z.object({ ok: z.literal(true), gateQueue: GateQueueViewSchema }), Failure]),
});

export const gateQueueCancel = defineRpc({
  name: "factory.gate.queue.cancel",
  input: z.object({
    queueId: z.string().min(1).optional(),
    id: z.string().min(1).optional(),
    projectSlug: z.string().min(1).optional(),
    projectRoot: z.string().min(1).optional(),
    task: z.string().min(1).optional(),
  }).refine(
    (value) =>
      value.queueId !== undefined ||
      value.id !== undefined ||
      (value.task !== undefined && (value.projectSlug !== undefined || value.projectRoot !== undefined)),
    { message: "provide queueId (or id), or task with projectSlug/projectRoot" },
  ),
  output: z.union([
    z.object({
      ok: z.literal(true),
      cancelledCount: z.number().int().nonnegative(),
      cancelledIds: z.array(z.string()),
      gateQueue: GateQueueViewSchema,
    }),
    Failure,
  ]),
});

// "Use this chat as Supervisor" (v0.6.1 W2, ADR 0057 §5): adopt a live
// candidate chat in the Project's workspace as the Supervisor — label it, bind
// it through the state writer, send the Seat kickoff packet, deliver held
// reports, and release the previous Supervisor. The panel's candidate row is
// the caller (W3 wires the client button).
export const supervisorAdopt = defineRpc({
  name: "factory.supervisor.adopt",
  input: z.object({
    /** The Project scope — any directory inside its repository. */
    projectRoot: z.string().min(1),
    /** The live chat to adopt, named by its agent id. */
    agentId: z.string().min(1),
  }),
  output: z.union([
    z.object({ ok: z.literal(true), agentId: z.string(), slug: z.string(), summary: z.string() }),
    Failure,
  ]),
});

export const supervisorEnsure = defineRpc({
  name: "factory.supervisor.ensure",
  input: z.object({
    /** The Project to seat — any directory inside its repository (v0.0.14, ADR 0010 §1). */
    projectRoot: z.string(),
    message: z.string().optional(),
  }),
  output: z.union([
    z.object({ ok: z.literal(true), agentId: z.string(), created: z.boolean(), projectRoot: z.string(), slug: z.string() }),
    Failure,
  ]),
});

// The Supervisor seat start (v0.6.0 W6, ADR 0056 amending ADR 0017 §4): the
// vacant Supervisor row's Start Supervisor (and the onboarding commit) — it
// creates the seat through the role provider and refuses while one is live.
// There is no Lead twin: the Lead is dispatched only by the Supervisor.
export const supervisorStart = defineRpc({
  name: "factory.supervisor.start",
  input: z.object({
    projectRoot: z.string().min(1),
    /** The Owner's optional first directive — the seat's first user message. */
    directive: z.string().optional(),
  }),
  output: z.union([
    z.object({ ok: z.literal(true), agentId: z.string(), created: z.boolean(), projectRoot: z.string(), slug: z.string() }),
    Failure,
  ]),
});

// The Lead seat's lifecycle (v0.0.14, ADR 0010 §2): ensure finds-or-creates
// the standing seat=lead agent at <project-root>; rotate cancels + archives
// it so the next dispatch starts a fresh Lead grounded in the Ledger.
export const leadEnsure = defineRpc({
  name: "factory.lead.ensure",
  input: z.object({ projectRoot: z.string(), message: z.string().optional() }),
  output: z.union([
    z.object({ ok: z.literal(true), agentId: z.string(), created: z.boolean(), projectRoot: z.string(), slug: z.string() }),
    Failure,
  ]),
});

export const seatReopen = defineRpc({
  name: "factory.seat.reopen",
  input: z.object({
    projectRoot: z.string().optional(),
    project: z.string().optional(),
    product: z.string().optional(),
    seat: z.enum(["supervisor", "lead"]),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      seat: z.enum(["supervisor", "lead"]),
      agentId: z.string(),
      revived: z.boolean(),
      summary: z.string(),
    }),
    Failure,
  ]),
});

const HandoffInput = z.object({ projectRoot: z.string(), seat: z.string(), lane: z.string().optional() });
const HandoffOutput = z.union([z.object({ ok: z.literal(true), progress: HandoffProgressSchema.nullable(), text: z.string().optional(), source: z.enum(["extracted", "substitute"]).optional() }), Failure]);
/** Deprecated compatibility alias: starts a Supervisor handoff; never plain retirement. */
export const supervisorRevoke = defineRpc({ name: "factory.supervisor.revoke", input: z.object({ projectRoot: z.string().optional() }), output: HandoffOutput });
export const handoffStart = defineRpc({ name: "factory.handoff.start", input: HandoffInput, output: HandoffOutput });
// The SDK requires lowercase dotted methods: spec replaceNow is replace.now (lanes.set.batch precedent).
export const handoffReplaceNow = defineRpc({ name: "factory.handoff.replace.now", input: HandoffInput, output: HandoffOutput });
export const handoffCancel = defineRpc({ name: "factory.handoff.cancel", input: HandoffInput, output: HandoffOutput });
export const handoffRetry = defineRpc({ name: "factory.handoff.retry", input: HandoffInput, output: HandoffOutput });
export const handoffHandover = defineRpc({ name: "factory.handoff.handover", input: HandoffInput, output: HandoffOutput });

const PeerActInput = z.object({
  projectRoot: z.string().optional(),
  project: z.string().optional(),
  task: z.string().min(1),
  note: z.string().optional(),
  message: z.string().optional(),
});

export const peerResume = defineRpc({
  name: "factory.peer.resume",
  input: PeerActInput,
  output: z.union([
    z.object({
      ok: z.literal(true),
      project: z.string(),
      task: z.string(),
      agentId: z.string(),
      summary: z.string(),
      reopened: z.boolean().optional(),
      fallbackReplaced: z.boolean().optional(),
    }),
    Failure,
  ]),
});

export const peerHandBack = defineRpc({
  name: "factory.peer.hand_back",
  input: PeerActInput,
  output: z.union([
    z.object({
      ok: z.literal(true),
      project: z.string(),
      task: z.string(),
      worktree: z.string().nullable(),
      branch: z.string().nullable(),
      commitsAhead: z.number().int().nonnegative(),
      dirtyFiles: z.array(z.string()),
      mailId: z.string(),
      summary: z.string(),
    }),
    Failure,
  ]),
});

export const projectReset = defineRpc({
  name: "factory.project.reset",
  input: z.object({
    projectRoot: z.string().optional(),
    project: z.string().optional(),
    keepSeats: z.boolean().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      project: z.string(),
      projectRoot: z.string(),
      purgedEvents: z.number().int(),
      tasks: z.array(z.string()),
      removedFiles: z.number().int(),
      archivedSeats: z.array(z.string()),
      archivedAgents: z.array(z.string()),
      summary: z.string(),
      view: FactoryViewSchema.optional(),
    }),
    Failure,
  ]),
});

/**
 * Rotate seats (ADR 0060): the Owner-only, no-handover retirement of a
 * Project's Supervisor and Lead. Refused with `peers-live` while any live
 * Peer holds an unsettled Task; keeps the notebook, lanes, Ledger, usage and
 * worktrees. `archivedSeats` is empty when no seat was bound.
 */
export const projectRotate = defineRpc({
  name: "factory.project.rotate",
  input: z.object({
    projectRoot: z.string().optional(),
    project: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      project: z.string(),
      projectRoot: z.string(),
      archivedSeats: z.array(z.string()),
      summary: z.string(),
      view: FactoryViewSchema.optional(),
    }),
    Failure,
  ]),
});

// The onboarding wizard's two doors (v0.6.0 W7, ADR 0056 + the ADR 0017
// amendment), replacing the folder picker and the pasted path. `inspect` is the
// read-only look at the workspace's folder the first two steps render — Git,
// commits, a Lead or Supervisor already running there, the prerequisite
// status; it never writes. `commit` is the last step's Start: it registers the
// Project, initialises Git only when asked, persists the model choices and the
// Open Design link, and starts the Supervisor (never a Lead) with the Owner's
// optional first directive as its first message.
export const OnboardingPrerequisiteSchema = z.object({
  id: z.string(),
  title: z.string(),
  ready: z.boolean(),
  /** What is wrong with a prerequisite that is not ready; null when it is. */
  detail: z.string().nullable(),
});
export type OnboardingPrerequisite = z.infer<typeof OnboardingPrerequisiteSchema>;

export const OnboardingBrowseEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  gitRepo: z.boolean(),
});
export type OnboardingBrowseEntry = z.infer<typeof OnboardingBrowseEntrySchema>;

export const onboardingBrowse = defineRpc({
  name: "factory.onboarding.browse",
  input: z.object({
    path: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      path: z.string(),
      parent: z.string().nullable(),
      home: z.string(),
      entries: z.array(OnboardingBrowseEntrySchema),
    }),
    Failure,
  ]),
});

export const onboardingInspect = defineRpc({
  name: "factory.onboarding.inspect",
  input: z.object({
    /** The workspace panel's folder — never browsed for, never pasted. */
    folder: z.string(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      /** The folder as the server resolved it (absolute, symlinks resolved). */
      folder: z.string(),
      gitRepo: z.boolean(),
      hasCommits: z.boolean(),
      /** A Project is already registered for the folder's repository. */
      registered: z.boolean(),
      existingLead: z.boolean(),
      existingSupervisor: z.boolean(),
      prerequisites: z.array(OnboardingPrerequisiteSchema),
      /** The titles of the prerequisites that are not ready — what Install all would fix. */
      missingPrerequisites: z.array(z.string()),
    }),
    Failure,
  ]),
});

export const onboardingCommit = defineRpc({
  name: "factory.onboarding.commit",
  input: z.object({
    folder: z.string(),
    /** Initialise Git when the folder is not a repository; without it a non-Git folder is refused. */
    initGit: z.boolean().optional(),
    /** Optional saved Lane profile to apply before any per-seat model overrides. */
    profileId: z.string().min(1).optional(),
    /** The step-3 choices; only lanes that differ from the baseline (profile or machine defaults) persist as the Project's override. */
    models: z.object({ supervisor: z.string().optional(), lead: z.string().optional(), worker: z.string().optional() }).optional(),
    /** An Open Design project id from the host catalog to link before the Supervisor starts. */
    openDesignProjectId: z.string().optional(),
    /** The Owner's optional first directive — the Supervisor's first user message. */
    directive: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      agentId: z.string(),
      projectRoot: z.string(),
      slug: z.string(),
      /** Git was initialised as part of this commit. */
      bootstrapped: z.boolean(),
      summary: z.string(),
    }),
    Failure,
  ]),
});

export const OnboardingPhaseIdSchema = z.enum([
  "checking",
  "init-git",
  "register-and-lanes",
  "open-design",
  "start-supervisor",
  "open-workspace",
]);
export type OnboardingPhaseId = z.infer<typeof OnboardingPhaseIdSchema>;

export const OnboardingPhaseStatusSchema = z.enum(["pending", "running", "done", "failed"]);
export type OnboardingPhaseStatus = z.infer<typeof OnboardingPhaseStatusSchema>;

export const OnboardingPhaseSchema = z.object({
  id: OnboardingPhaseIdSchema,
  label: z.string(),
  status: OnboardingPhaseStatusSchema,
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type OnboardingPhase = z.infer<typeof OnboardingPhaseSchema>;

export const OnboardingRunStatusSchema = z.enum(["running", "succeeded", "failed"]);
export type OnboardingRunStatus = z.infer<typeof OnboardingRunStatusSchema>;

export const OnboardingRunResultSchema = z.object({
  agentId: z.string(),
  projectRoot: z.string(),
  slug: z.string(),
  bootstrapped: z.boolean(),
  summary: z.string(),
});
export type OnboardingRunResult = z.infer<typeof OnboardingRunResultSchema>;

export const OnboardingRunSchema = z.object({
  runId: z.string(),
  folder: z.string(),
  status: OnboardingRunStatusSchema,
  phases: z.array(OnboardingPhaseSchema),
  startedAt: z.string(),
  updatedAt: z.string(),
  result: OnboardingRunResultSchema.nullable(),
  error: z.string().nullable(),
  errorCode: z.string().nullable(),
});
export type OnboardingRun = z.infer<typeof OnboardingRunSchema>;

export const onboardingStart = defineRpc({
  name: "factory.onboarding.start",
  input: onboardingCommit.input,
  output: z.union([
    z.object({ ok: z.literal(true), run: OnboardingRunSchema }),
    Failure,
  ]),
});

export const onboardingStatus = defineRpc({
  name: "factory.onboarding.status",
  input: z.object({
    runId: z.string().optional(),
    folder: z.string().optional(),
  }),
  output: z.union([
    z.object({ ok: z.literal(true), run: OnboardingRunSchema.nullable() }),
    Failure,
  ]),
});

export const projectDelete = defineRpc({
  name: "factory.project.delete",
  input: z.object({
    projectRoot: z.string().optional(),
    projectSlug: z.string().optional(),
    project: z.string().optional(),
    seat: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      project: z.string(),
      projectRoot: z.string(),
      purgedEvents: z.number().int(),
      tasks: z.array(z.string()),
      removedFiles: z.number().int(),
      archivedSeats: z.array(z.string()),
      archivedAgents: z.array(z.string()),
      summary: z.string(),
      view: FactoryViewSchema.optional(),
    }),
    Failure,
  ]),
});

// The UI's quick dispatch (v0.0.20, ADR 0013 §4): the third internal caller
// of the in-process `enqueueLeadMail()` pipeline — the same door the spool's
// `lead_dispatch` rides (auto-ensure the Lead seat, queue the directive in
// `<projectStateDir>/mailbox.jsonl`, pump the per-Project lane), reached
// from the Factory surface instead of the CLI.
export const leadDispatch = defineRpc({
  name: "factory.lead.dispatch",
  input: z.object({
    /** The Project scope — any directory inside its repository (the seat bridges' law). */
    projectRoot: z.string().optional(),
    /** The registered Project slug — the registry door when no root is at hand. */
    project: z.string().optional(),
    /** Whose act the mail records — the UI's two seats (peers ride the hook, never dispatch). */
    from: z.enum(["supervisor", "owner"]).optional(),
    message: z.string().min(1),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      project: z.string(),
      leadAgentId: z.string(),
      mailId: z.string(),
      rotationState: z.string(),
      summary: z.string(),
    }),
    Failure,
  ]),
});

// The companion plugin lifecycle (v0.0.17, ADR 0012 §3): install from the
// catalog's canonical GitHub sources (or a developer's custom source/ref —
// never a probed `../` sibling), then manage the five lifecycle acts. Every
// call targets the daemon home serving this surface, and a daemon-side
// failure refuses as data — `{ ok: false, code: "daemon_failed", error }` —
// never an exception.
export const pluginsInstall = defineRpc({
  name: "factory.plugins.install",
  input: z.object({
    /** Target plugin or companion tool id ("paseo-factory" | "factory-release-lab" | "factory-skills-pack") or "all" for batch install of uninstalled companions. */
    target: z.enum(["paseo-factory", "factory-release-lab", "factory-skills-pack", "all"]),
    /** Optional custom source override (Git source, npm spec, or explicit local directory path). Omitted uses canonicalSource. */
    source: z.string().optional(),
    /** Optional Git branch, tag, or commit ref when installing from a Git source. */
    ref: z.string().optional(),
    /** When true with target: "all", also installs any uninstalled public companion tools (`factory-skills-pack`). */
    includeTools: z.boolean().optional(),
    mergeLedgers: z.boolean().optional(),
    overwriteConfigs: z.boolean().optional(),
  }),
  output: z.union([z.object({ ok: z.literal(true), installed: z.array(z.string()), summary: z.string() }), Failure]),
});

export const pluginsManage = defineRpc({
  name: "factory.plugins.manage",
  input: z.object({
    pluginId: z.enum(["paseo-factory", "factory-release-lab", "factory-skills-pack", "all"]),
    action: z.enum(["enable", "disable", "reload", "update", "remove"]),
    includeTools: z.boolean().optional(),
  }),
  output: z.union([z.object({ ok: z.literal(true), pluginId: z.string(), action: z.string(), summary: z.string() }), Failure]),
});

export const pluginsCheckUpdates = defineRpc({
  name: "factory.plugins.check.updates",
  input: z.object({}),
  output: z.union([
    z.object({
      ok: z.literal(true),
      checkedAt: z.string(),
      updatesAvailable: z.array(z.string()),
      summary: z.string(),
    }),
    Failure,
  ]),
});

// The Factory tab's self-update (ticket 11): `status` compares the installed
// version with the highest release tag and only reports `updateAvailable` when
// Paseo's own update target is that tag's commit (never a downgrade); `apply`
// re-runs the status and then asks the daemon to update this very plugin — the
// reply may never arrive, because applying reloads the plugin that answers.
export const selfUpdateStatus = defineRpc({
  name: "factory.self.update.status",
  input: z.object({ force: z.boolean().optional() }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      current: z.string(),
      latest: z.string().nullable(),
      updateAvailable: z.boolean(),
      checkedAt: z.string(),
      note: z.string().optional(),
    }),
    Failure,
  ]),
});

export const selfUpdateApply = defineRpc({
  name: "factory.self.update.apply",
  input: z.object({}),
  output: z.union([z.object({ ok: z.literal(true), from: z.string(), to: z.string() }), Failure]),
});

// The Private vault surface (v0.0.21, ADR 0014 §4; v0.0.22 unified sync &
// 1-click key import): configure persists the Owner's repo/branch/passphrase
// to the `0o600` `<stateDir>/vault-config.json` and returns the refreshed
// status; hydrate streams the zero-clone Direct hydrate tarball, pull runs
// the two-way Vault sync checkout, push packages this machine's runtime tree
// back to the remote, sync runs the unified smart bidirectional sync (with
// automatic `<ghUser>/factory-vault` creation on unconfigured homes), and
// import seals keys from disk into `vault-runtime/secrets/` and optionally
// syncs. Every refusal is data — the vendored core's own `vault-*`
// FactoryError codes ride the Failure union — never an exception.
export const vaultConfigure = defineRpc({
  name: "factory.vault.configure",
  input: z.object({
    /** The private GitHub `owner/repo` slug (or a local git path for tests). */
    repo: z.string().min(1),
    branch: z.string().min(1),
    /** Absent preserves the persisted passphrase; an empty string clears it. */
    passphrase: z.string().optional(),
  }),
  output: z.union([z.object({ ok: z.literal(true), vault: VaultStatusViewSchema, summary: z.string() }), Failure]),
});

export const vaultHydrate = defineRpc({
  name: "factory.vault.hydrate",
  input: z.object({
    /**
     * Repo override for this hydrate — omitted uses the persisted config's
     * repo. On a home with no saved config the override is persisted as the
     * vault config of record (the hydrate that named the repo is the hydrate
     * that configured the home).
     */
    repo: z.string().optional(),
    /** The tarball ref — omitted uses the configured branch. */
    ref: z.string().optional(),
    mergeLedgers: z.boolean().optional(),
    overwriteConfigs: z.boolean().optional(),
  }),
  output: z.union([z.object({ ok: z.literal(true), vault: VaultStatusViewSchema, hydratedFiles: z.array(z.string()), summary: z.string(), materialization: ImportMaterializationSchema.optional(), historyImports: z.array(ImportStatusSchema).optional() }), Failure]),
});

export const vaultPull = defineRpc({
  name: "factory.vault.pull",
  input: z.object({
    /** Reconcile the vault's `state/nodes/*` ledger snapshots into this machine's ledgers after hydrating. */
    mergeLedgers: z.boolean().optional(),
  }),
  output: z.union([z.object({ ok: z.literal(true), vault: VaultStatusViewSchema, hydratedFiles: z.array(z.string()), summary: z.string(), materialization: ImportMaterializationSchema.optional(), historyImports: z.array(ImportStatusSchema).optional() }), Failure]),
});

export const vaultPush = defineRpc({
  name: "factory.vault.push",
  input: z.object({
    /** Snapshot this machine's ledgers under its node namespace before pushing. */
    includeLedgers: z.boolean().optional(),
  }),
  output: z.union([z.object({ ok: z.literal(true), vault: VaultStatusViewSchema, pushedFiles: z.array(z.string()), summary: z.string() }), Failure]),
});

export const vaultSync = defineRpc({
  name: "factory.vault.sync",
  input: z.object({
    repo: z.string().optional(),
    branch: z.string().optional(),
    passphrase: z.string().optional(),
    mergeLedgers: z.boolean().optional(),
    includeLedger: z.boolean().optional(),
    overwriteConfigs: z.boolean().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      vault: VaultStatusViewSchema,
      materialization: ImportMaterializationSchema.optional(), historyImports: z.array(ImportStatusSchema).optional(),
      createdRepo: z.boolean(),
      hydratedFiles: z.array(z.string()),
      pushedFiles: z.array(z.string()),
      pushed: z.boolean(),
      summary: z.string(),
    }),
    Failure,
  ]),
});

export const vaultImport = defineRpc({
  name: "factory.vault.import",
  input: z.object({
    ascKeyPath: z.string().optional(),
    ascKeyId: z.string().optional(),
    ascIssuer: z.string().optional(),
    teamId: z.string().optional(),
    gplayKeyPath: z.string().optional(),
    eyeConfigPath: z.string().optional(),
    appKey: z.string().optional(),
    keystorePath: z.string().optional(),
    storePass: z.string().optional(),
    keyAlias: z.string().optional(),
    firebaseProjectId: z.string().optional(),
    googleServicesJsonPath: z.string().optional(),
    googleServiceInfoPlistPath: z.string().optional(),
    envLocalPath: z.string().optional(),
    storeDefaultsPath: z.string().optional(),
    syncAfterImport: z.boolean().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      vault: VaultStatusViewSchema,
      materialization: ImportMaterializationSchema.optional(), historyImports: z.array(ImportStatusSchema).optional(),
      importedFiles: z.array(z.string()),
      pushed: z.boolean(),
      summary: z.string(),
    }),
    Failure,
  ]),
});

export const vaultInspectProjects = defineRpc({
  name: "factory.vault.inspect_projects",
  input: z.object({
    projectRoot: z.string().optional(),
    project: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      projects: z.array(VaultProjectInspectSchema),
    }),
    Failure,
  ]),
});


export const historyImport = defineRpc({ name: "factory.history.import", input: z.object({ project: z.string().optional(), sources: z.array(z.object({ nodeId: z.string(), lines: z.string() })).optional() }), output: z.object({ ok: z.literal(true), imports: z.array(ImportStatusSchema) }) });
export const historyImports = defineRpc({ name: "factory.history.imports", input: z.object({}), output: z.object({ ok: z.literal(true), imports: z.array(ImportStatusSchema) }) });

export const historyUpgrade = defineRpc({
  name: "factory.history.upgrade",
  input: z.object({ action: z.enum(["preflight", "apply", "resume", "restore"]), transactionId: z.string().optional(), projectSlug: z.string().optional() }),
  output: z.union([z.object({ ok: z.literal(true), result: z.unknown() }), Failure]),
});

export const helperMcpsSyncAndProbe = defineRpc({
  name: "factory.helper_mcps.sync_and_probe",
  input: z.object({}),
  output: z.union([z.object({ ok: z.literal(true), helperMcps: z.array(HelperMcpViewSchema) }), Failure]),
});
export const helperMcpsSetEnabled = defineRpc({
  name: "factory.helper_mcps.set_enabled",
  input: z.object({
    name: z.string().min(1), enabled: z.boolean().optional(),
    targetProviders: z.array(z.enum(["pi", "claude", "codex", "opencode"])).optional(),
    vaultSync: z.boolean().optional(),
  }),
  output: z.union([z.object({ ok: z.literal(true), helperMcps: z.array(HelperMcpViewSchema) }), Failure]),
});
export const helperMcpsSetToken = defineRpc({
  name: "factory.helper_mcps.set_token",
  input: z.object({ name: z.string().min(1), bearerToken: z.string().min(1) }),
  output: z.union([z.object({ ok: z.literal(true), helperMcps: z.array(HelperMcpViewSchema) }), Failure]),
});
export const helperMcpsClearAuth = defineRpc({
  name: "factory.helper_mcps.clear_auth",
  input: z.object({ name: z.string().min(1) }),
  output: z.union([z.object({ ok: z.literal(true), helperMcps: z.array(HelperMcpViewSchema) }), Failure]),
});
export const helperMcpsStartOAuth = defineRpc({
  name: "factory.helper_mcps.start_oauth",
  input: z.object({ name: z.string().min(1) }),
  output: z.union([z.object({ ok: z.literal(true), sessionId: z.string(), authUrl: z.string() }), Failure]),
});
export const helperMcpsOAuthStatus = defineRpc({
  name: "factory.helper_mcps.oauth_status",
  input: z.object({ sessionId: z.string().min(1) }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      state: z.enum(["pending", "completed", "failed", "cancelled"]),
      error: z.string().optional(),
      helperMcps: z.array(HelperMcpViewSchema).optional(),
    }),
    Failure,
  ]),
});

export const helperMcpsSetProject = defineRpc({
  name: "factory.helper_mcps.set_project",
  input: z.object({
    projectRoot: z.string().min(1),
    name: z.string().min(1),
    enabled: z.boolean(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      summary: z.string(),
      projectHelperMcps: z.array(ProjectHelperMcpViewSchema).optional(),
      projectHelperMcpsExplicit: z.boolean().optional(),
    }),
    Failure,
  ]),
});

export const helperMcpsResetProject = defineRpc({
  name: "factory.helper_mcps.reset_project",
  input: z.object({
    projectRoot: z.string().min(1),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      summary: z.string(),
      projectHelperMcps: z.array(ProjectHelperMcpViewSchema).optional(),
      projectHelperMcpsExplicit: z.boolean().optional(),
    }),
    Failure,
  ]),
});

export const helperMcpsApproveRepo = defineRpc({
  name: "factory.helper_mcps.approve_repo",
  input: z.object({
    projectRoot: z.string().min(1),
    name: z.string().min(1),
    sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      summary: z.string(),
      projectHelperMcps: z.array(ProjectHelperMcpViewSchema).optional(),
      projectHelperMcpsExplicit: z.boolean().optional(),
    }),
    Failure,
  ]),
});

const OpenDesignProjectSchema = OpenDesignProjectLinkSchema.omit({ syncedAt: true, files: true });
const OpenDesignBundleSchema = z.object({ project: OpenDesignProjectSchema, files: z.array(z.object({ path: z.string(), contentBase64: z.string() })) });
export const openDesignCatalog = defineRpc({ name: 'factory.open_design.catalog', input: z.object({}), output: z.union([z.object({ ok: z.literal(true), projects: z.array(OpenDesignProjectSchema.extend({ files: z.array(z.string()), hasIndexHtml: z.boolean(), hasScreensHtml: z.boolean() })) }), Failure]) });
export const openDesignExport = defineRpc({ name: 'factory.open_design.export', input: z.object({ projectId: z.string() }), output: z.union([z.object({ ok: z.literal(true), bundle: OpenDesignBundleSchema }), Failure]) });
export const openDesignStatus = defineRpc({ name: 'factory.open_design.status', input: z.object({ projectRoot: z.string() }), output: z.union([z.object({ ok: z.literal(true), link: OpenDesignProjectLinkSchema.nullable(), updateAvailable: z.boolean(), sourceAvailable: z.boolean(), syncRequestId: z.string().optional() }), Failure]) });
export const openDesignSync = defineRpc({ name: 'factory.open_design.sync', input: z.object({ projectRoot: z.string(), projectId: z.string().optional(), bundle: OpenDesignBundleSchema.optional(), syncRequestId: z.string().optional(), expectedDigest: z.string().optional() }), output: z.union([z.object({ ok: z.literal(true), link: OpenDesignProjectLinkSchema }), Failure]) });
export const openDesignUnlink = defineRpc({ name: 'factory.open_design.unlink', input: z.object({ projectRoot: z.string() }), output: z.union([z.object({ ok: z.literal(true) }), Failure]) });
export const openDesignPreview = defineRpc({ name: 'factory.open_design.preview', input: z.object({ projectRoot: z.string(), operation: z.enum(['preview.url', 'preview.bundle']).optional() }), output: z.union([z.object({ ok: z.literal(true), bundle: z.unknown().optional(), url: z.string().optional(), urls: z.array(z.string()).optional() }), Failure]) });

export const designStudioStatus = defineRpc({
  name: 'factory.design_studio.status',
  input: z.object({ projectRoot: z.string() }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      source: z.enum(['none', 'factory-native', 'open-design-link']),
      status: z.enum(['not-set', 'draft', 'approved']),
      bundleReady: z.boolean(),
      brandStyle: z.unknown().nullable(),
      designState: z.unknown().nullable(),
      archetypes: z.array(z.unknown()),
      openDesignLink: OpenDesignProjectLinkSchema.nullable(),
      approvedCommit: z.string().nullable(),
      designLead: z.unknown().nullable().optional(),
    }),
    Failure,
  ]),
});

export const designLeadOpen = defineRpc({
  name: 'factory.design_studio.open_lead',
  input: z.object({ projectRoot: z.string() }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      agentId: z.string(),
      created: z.boolean(),
      slug: z.string(),
      projectRoot: z.string(),
      designLead: z.unknown().nullable().optional(),
    }),
    Failure,
  ]),
});

export const designStudioSetStyle = defineRpc({
  name: 'factory.design_studio.set_style',
  input: z.object({
    projectRoot: z.string(),
    archetype: BrandStyleArchetypeSchema,
    locked: z.boolean(),
    customNotes: z.string().max(800).optional(),
    palette: z.record(z.string(), z.unknown()).optional(),
    typography: z.record(z.string(), z.unknown()).optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      brandStyle: z.unknown(),
      commitSha: z.string().optional(),
    }),
    Failure,
  ]),
});

export const designStudioAdoptOpenDesign = defineRpc({
  name: 'factory.design_studio.adopt_open_design',
  input: z.object({
    projectRoot: z.string(),
    archetype: BrandStyleArchetypeSchema.optional(),
    lockStyle: z.boolean().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      brandStyle: z.unknown(),
      designState: z.unknown(),
      commitSha: z.string().optional(),
    }),
    Failure,
  ]),
});

export const designStudioPrep = defineRpc({
  name: 'factory.design_studio.prep',
  input: z.object({
    projectRoot: z.string(),
    mode: z.enum(['new', 'adopt-incremental', 'adopt-full', 'feature-update']),
    brief: z.string().max(2000).optional(),
    archetype: BrandStyleArchetypeSchema.optional(),
    lockStyle: z.boolean().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      agentId: z.string(),
      created: z.boolean(),
      slug: z.string(),
      projectRoot: z.string(),
      mode: z.enum(['new', 'adopt-incremental', 'adopt-full', 'feature-update']),
    }),
    Failure,
  ]),
});

export const skillsImport = defineRpc({
  name: 'factory.skills.import', input: z.object({ id: z.string().min(1) }),
  output: z.union([z.object({ ok: z.literal(true), summary: z.string() }), Failure]),
});
export const skillsTogglePack = defineRpc({
  name: 'factory.skills.toggle_pack', input: z.object({ projectRoot: z.string(), pack: z.string().min(1), enabled: z.boolean() }),
  output: z.union([z.object({ ok: z.literal(true), summary: z.string() }), Failure]),
});

export const skillsPackSave = defineRpc({ name: 'factory.skills.pack.save', input: z.object({ id: z.string().optional(), name: z.string().min(1), description: z.string().optional(), skills: z.array(z.string()) }), output: z.union([z.object({ok: z.literal(true), pack: z.object({ id: z.string(), name: z.string(), description: z.string().optional(), skills: z.array(z.string()), updatedAt: z.string() })}), Failure]) });
export const skillsPackDelete = defineRpc({ name: 'factory.skills.pack.delete', input: z.object({id: z.string()}), output: z.union([z.object({ok: z.literal(true), summary: z.string()}), Failure]) });
export const skillsPackReset = defineRpc({ name: 'factory.skills.pack.reset', input: z.object({projectRoot: z.string()}), output: z.union([z.object({ok: z.literal(true), summary: z.string()}), Failure]) });

export const releaseSettingsRead = defineRpc({
  name: "factory.release.settings.read",
  input: z.object({
    projectRoot: z.string().optional(),
    project: z.string().optional(),
  }),
  output: z.union([z.object({ ok: z.literal(true), settings: ReleaseSettingsViewSchema }), Failure]),
});

export const releaseSettingsWrite = defineRpc({
  name: "factory.release.settings.write",
  input: z.object({
    projectRoot: z.string().optional(),
    project: z.string().optional(),
    mode: ReleaseModeSchema.optional(),
    branch: z.string().nullable().optional(),
    clearPendingRequest: z.boolean().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      droppedPendingRequest: z.boolean(),
      settings: ReleaseSettingsViewSchema,
    }),
    Failure,
  ]),
});

export const storeReleaseRead = defineRpc({
  name: "factory.store_release.read",
  input: z.object({
    projectRoot: z.string().optional(),
    project: z.string().optional(),
  }),
  output: z.union([z.object({ ok: z.literal(true), settings: StoreReleaseViewSchema }), Failure]),
});

export const storeReleaseWrite = defineRpc({
  name: "factory.store_release.write",
  input: z.object({
    projectRoot: z.string().optional(),
    project: z.string().optional(),
    mode: StoreReleaseModeSchema.optional(),
    executionTarget: StoreExecutionTargetSchema.optional(),
    clearPendingRequest: z.boolean().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      droppedPendingRequest: z.boolean(),
      settings: StoreReleaseViewSchema,
      refreshedSeats: z.array(z.enum(["supervisor", "lead"])).optional(),
      supervisorNeedsHandoff: z.boolean().optional(),
    }),
    Failure,
  ]),
});

export const storeReleaseStudioOpen = defineRpc({
  name: "factory.store_release.studio_open",
  input: z.object({
    projectRoot: z.string().min(1).optional(),
    project: z.string().min(1).optional(),
    runId: z.string().min(1).optional(),
    tab: z.enum(["brand", "screenshots"]).optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      url: z.string(),
      urls: z.array(z.string()),
      commandHint: z.string(),
    }),
    Failure,
  ]),
});

export const storeReleaseAssetsPrep = defineRpc({
  name: "factory.store_release.assets_prep",
  input: z.object({
    projectRoot: z.string().min(1).optional(),
    project: z.string().min(1).optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      agentId: z.string(),
      created: z.boolean(),
      slug: z.string(),
      projectRoot: z.string(),
      mode: StoreReleaseModeSchema,
      assetsStatus: StoreAssetsStatusSchema,
    }),
    Failure,
  ]),
});

export const githubPublishPreflight = defineRpc({
  name: "factory.github.publish.preflight",
  input: z.object({
    projectRoot: z.string().optional(),
    project: z.string().optional(),
  }),
  output: z.union([
    z.object({ ok: z.literal(true) }).merge(GitHubPublishPreflightViewSchema),
    Failure,
  ]),
});

export const githubPublish = defineRpc({
  name: "factory.github.publish",
  input: z.object({
    projectRoot: z.string().optional(),
    project: z.string().optional(),
    owner: z.string().min(1),
    name: z.string().min(1),
    description: z.string().optional(),
    visibility: z.enum(["private", "public"]),
    confirmPublicName: z.string().optional(),
    allowSensitiveFiles: z.boolean().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      slug: z.string(),
      remoteUrl: z.string(),
      visibility: z.enum(["private", "public"]),
      url: z.string().nullable(),
      settings: ReleaseSettingsViewSchema,
    }),
    Failure,
  ]),
});

export const SetupProposalActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("install_companion"), id: z.enum(["factory-skills-pack", "factory-release-lab"]) }),
  z.object({
    kind: z.literal("publish_github_private"),
    owner: z.string(),
    name: z.string(),
    description: z.string().optional(),
  }),
  z.object({
    kind: z.literal("connect_github_origin"),
    owner: z.string(),
    name: z.string(),
  }),
  z.object({ kind: z.literal("set_release_mode"), mode: ReleaseModeSchema, branch: z.string().nullable().optional() }),
  z.object({ kind: z.literal("set_store_release_mode"), mode: StoreReleaseModeSchema }),
  z.object({ kind: z.literal("set_store_execution_target"), target: StoreExecutionTargetSchema }),
  z.object({ kind: z.literal("set_skill_pack"), pack: z.string(), enabled: z.boolean() }),
  z.object({ kind: z.literal("set_helper_mcp"), name: z.string(), enabled: z.boolean() }),
  z.object({ kind: z.literal("set_project_helper_mcp"), name: z.string(), enabled: z.boolean() }),
  z.object({ kind: z.literal("approve_repo_mcp"), name: z.string(), sha256: z.string() }),
  z.object({ kind: z.literal("sync_open_design"), projectId: z.string() }),
  z.object({
    kind: z.literal("set_product_member_contract"),
    project: z.string(),
    role: z.string().optional(),
    dependsOn: z.array(z.string()).optional(),
    contractPaths: z.array(z.string()).optional(),
    contractPolicy: z.literal("read-only").optional(),
  }),
  z.object({ kind: z.literal("vault_hydrate") }),
  z.object({ kind: z.literal("align_project_docs") }),
]);

export const SetupProposalStepSchema = z.object({
  index: z.number().int().nonnegative(),
  action: SetupProposalActionSchema,
  tier: z.union([z.literal(1), z.literal(2)]),
  status: z.enum(["pending", "done", "failed", "skipped"]),
  summary: z.string().optional(),
  error: z.string().optional(),
});

export const setupProposalApprove = defineRpc({
  name: "factory.setup_proposal.approve",
  input: z.object({
    projectRoot: z.string().optional(),
    project: z.string().optional(),
    proposalId: z.string().min(1),
    actionsHash: z.string().min(1).optional(),
    seat: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      project: z.string(),
      projectRoot: z.string(),
      proposalId: z.string(),
      actionsHash: z.string(),
      applied: z.literal(true),
      steps: z.array(SetupProposalStepSchema),
      refreshedSeats: z.array(z.enum(["supervisor", "lead"])).optional(),
      supervisorNeedsHandoff: z.boolean().optional(),
      summary: z.string(),
    }),
    Failure,
  ]),
});

export const setupProposalDecline = defineRpc({
  name: "factory.setup_proposal.decline",
  input: z.object({
    projectRoot: z.string().optional(),
    project: z.string().optional(),
    proposalId: z.string().min(1),
    seat: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      project: z.string(),
      projectRoot: z.string(),
      proposalId: z.string(),
      summary: z.string(),
    }),
    Failure,
  ]),
});

export const setupProposalDismiss = defineRpc({
  name: "factory.setup_proposal.dismiss",
  input: z.object({
    projectRoot: z.string().optional(),
    project: z.string().optional(),
    proposalId: z.string().min(1),
    seat: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      project: z.string(),
      projectRoot: z.string(),
      proposalId: z.string(),
      summary: z.string(),
    }),
    Failure,
  ]),
});

export const docsAlignmentInspect = defineRpc({
  name: "factory.docs_alignment.inspect",
  input: z.object({
    projectRoot: z.string().min(1),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      project: z.string().nullable(),
      projectRoot: z.string(),
      docsAlignment: DocsAlignmentViewSchema,
    }),
    Failure,
  ]),
});

export const docsAlignmentRun = defineRpc({
  name: "factory.docs_alignment.run",
  input: z.object({
    projectRoot: z.string().min(1),
    reason: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      started: z.boolean(),
      project: z.string(),
      projectRoot: z.string(),
      docsAlignment: DocsAlignmentViewSchema,
    }),
    Failure,
  ]),
});

export const productList = defineRpc({
  name: "factory.product.list",
  input: z.object({}),
  output: z.union([
    z.object({ ok: z.literal(true), products: z.array(ProductSummaryViewSchema) }),
    Failure,
  ]),
});

export const productCreate = defineRpc({
  name: "factory.product.create",
  input: z.object({
    slug: z.string().optional(),
    name: z.string().min(1),
    primaryProject: z.string().min(1),
    members: z.array(
      z.object({
        project: z.string().min(1),
        role: z.string().optional(),
        dependsOn: z.array(z.string()).optional(),
        contractPaths: z.array(z.string()).optional(),
      }),
    ).min(1),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      product: ProductSummaryViewSchema,
      summary: z.string(),
      supervisorNeedsHandoff: z.boolean().optional(),
      refreshedSeats: z.array(z.string()).optional(),
    }),
    Failure,
  ]),
});

export const productAddMember = defineRpc({
  name: "factory.product.add_member",
  input: z.object({
    product: z.string().min(1),
    project: z.string().min(1),
    role: z.string().optional(),
    dependsOn: z.array(z.string()).optional(),
    contractPaths: z.array(z.string()).optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      product: ProductSummaryViewSchema,
      summary: z.string(),
      supervisorNeedsHandoff: z.boolean().optional(),
      refreshedSeats: z.array(z.string()).optional(),
    }),
    Failure,
  ]),
});

export const productRemoveMember = defineRpc({
  name: "factory.product.remove_member",
  input: z.object({
    product: z.string().min(1),
    project: z.string().min(1),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      product: ProductSummaryViewSchema,
      dissolved: z.boolean().optional(),
      summary: z.string(),
      supervisorNeedsHandoff: z.boolean().optional(),
      refreshedSeats: z.array(z.string()).optional(),
    }),
    Failure,
  ]),
});

export const productSetMemberContract = defineRpc({
  name: "factory.product.set_member_contract",
  input: z.object({
    product: z.string().min(1),
    project: z.string().min(1),
    role: z.string().optional(),
    dependsOn: z.array(z.string()).optional(),
    contractPaths: z.array(z.string()).optional(),
    contractPolicy: z.literal("read-only").optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      product: ProductSummaryViewSchema,
      summary: z.string(),
      supervisorNeedsHandoff: z.boolean().optional(),
    }),
    Failure,
  ]),
});

export const productSetPrimary = defineRpc({
  name: "factory.product.set_primary",
  input: z.object({
    product: z.string().min(1),
    project: z.string().min(1),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      product: ProductSummaryViewSchema,
      summary: z.string(),
    }),
    Failure,
  ]),
});

export const productDelete = defineRpc({
  name: "factory.product.delete",
  input: z.object({
    product: z.string().min(1),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      summary: z.string(),
    }),
    Failure,
  ]),
});

export const productCancelDispatch = defineRpc({
  name: "factory.product.cancel_dispatch",
  input: z.object({
    product: z.string().min(1),
    dispatchId: z.string().min(1),
    reason: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      dispatchId: z.string(),
      canceledIds: z.array(z.string()),
      summary: z.string(),
    }),
    Failure,
  ]),
});

const defineSubscriptionFn =
  typeof (paseoPlugin as { defineSubscription?: unknown }).defineSubscription === "function"
    ? (paseoPlugin as { defineSubscription: typeof paseoPlugin.defineSubscription }).defineSubscription
    : undefined;

/** True when the host `@getpaseo/plugin` runtime exports `defineSubscription` (>= 0.16.0). */
export const supportsSubscriptionContract: boolean = defineSubscriptionFn !== undefined;

const StateUpdatesInputSchema = z.object({
  projectRoot: z.string().optional(),
});

const StateUpdatesEventSchema = z.object({
  seq: z.number().int(),
  reasons: z.array(z.string()),
  projectSlug: z.string().optional(),
  projectRoot: z.string().optional(),
  at: z.string(),
});

const stateUpdatesDefinition = {
  name: "factory.state.updates",
  input: StateUpdatesInputSchema,
  event: StateUpdatesEventSchema,
};

/**
 * Coalesced Factory state-invalidation stream (`>= 0.16.0`). Falls back to a
 * plain contract descriptor on `< 0.16.0` hosts where `defineSubscription` is
 * absent so module load never crashes.
 */
export const accountsAgentSwitch = defineRpc({
  name: "factory.accounts.agent_switch",
  input: z.discriminatedUnion("action", [
    z.object({ action: z.literal("sync") }),
    z.object({ action: z.literal("disconnect") }),
    z.object({ action: z.literal("bind"), slug: z.string().min(1), profileId: z.string().regex(/^[a-f0-9]{32}$/).nullable() }),
  ]),
  output: z.union([z.object({ ok: z.literal(true) }), Failure]),
});

export const accountsImportCodex = defineRpc({
  name: "factory.accounts.import_codex",
  input: z.object({
    id: z.string().min(1),
    label: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      account: CodexAccountViewSchema,
      accounts: z.array(CodexAccountViewSchema),
    }),
    Failure,
  ]),
});

export const accountsLoginCodex = defineRpc({
  name: "factory.accounts.login_codex",
  input: z.object({
    id: z.string().min(1),
    label: z.string().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      status: z.enum(["started", "authenticated"]),
      account: CodexAccountViewSchema,
      accounts: z.array(CodexAccountViewSchema),
      message: z.string(),
    }),
    Failure,
  ]),
});

export const accountsTestCodex = defineRpc({
  name: "factory.accounts.test_codex",
  input: z.object({
    id: z.string().min(1),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      account: CodexAccountViewSchema,
      accounts: z.array(CodexAccountViewSchema),
    }),
    Failure,
  ]),
});

export const accountsRemoveCodex = defineRpc({
  name: "factory.accounts.remove_codex",
  input: z.object({
    id: z.string().min(1),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      accounts: z.array(CodexAccountViewSchema),
    }),
    Failure,
  ]),
});

export const quotaFallbackSet = defineRpc({
  name: "factory.quota_fallback.set",
  input: z.object({
    projectRoot: z.string().min(1),
    config: ProjectQuotaFallbackConfigSchema,
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      quotaFallback: ProjectQuotaFallbackViewSchema,
    }),
    Failure,
  ]),
});

export const quotaFallbackRefresh = defineRpc({
  name: "factory.quota_fallback.refresh",
  input: z.object({
    projectRoot: z.string().optional(),
    includeAntigravity: z.boolean().optional(),
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      codexAccounts: z.array(CodexAccountViewSchema),
      quotaFallback: ProjectQuotaFallbackViewSchema.optional(),
    }),
    Failure,
  ]),
});

export const stateUpdates: paseoPlugin.PluginSubscriptionContract<
  typeof StateUpdatesInputSchema,
  typeof StateUpdatesEventSchema
> = defineSubscriptionFn !== undefined ? defineSubscriptionFn(stateUpdatesDefinition) : stateUpdatesDefinition;
