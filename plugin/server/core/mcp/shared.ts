import { PLAY_ACTIONS } from "../play-actions.ts";
import { DEFAULT_CONTRACT_TIMEOUT_SECONDS, MAX_CONTRACT_TIMEOUT_SECONDS, MIN_CONTRACT_TIMEOUT_SECONDS } from "../constants.ts";

/** Shared schema fragments; transport and invocation stay in the standalone bridge. */
export const MCP_TOOL_TIMEOUT_MS = 600_000;
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: { type: string; properties: Record<string, unknown>; required?: string[] };
  _meta?: { timeoutMs?: number };
}
export function extendTool(tool: ToolDefinition, properties: Record<string, unknown>): ToolDefinition {
  return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, ...properties } } };
}
export const sharedTools: Record<string, ToolDefinition> = {
  supervisor_dispatch_lead: {
    name: "supervisor_dispatch_lead",
    description:
      "Dispatch an implementation directive to the Project's Lead seat via the serialized Lead mailbox. Pass `release` when the Owner wants to record a Release intent (optional pinned `version` X.Y.Z), or `storeRelease` when the Owner wants to record a Store release intent (`assets` | `staging` | `production`, optional `platforms`, optional `resumeRunId` + `resolution` to resume a paused Hole). After calling this tool, end your turn immediately and wait for Lead's wave report.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Relay the full directive in English. Preserve literal copy, exclusions and stop conditions. One criterion per line, @code ID description (default), @review ID description for non-code, @constraint ID description, @stop production|store|publish|all reason, @receipt ID stage|submit|publish details. Split independently verifiable variants. To amend, begin with @replace REVISION reason and restate all scope. @defer or @cancel REVISION reason must stand alone." },
        workspace: { type: "string", description: "Optional Project root path (defaults to current project root)." },
        project: { type: "string", description: "Optional Member Project slug within the Product (required in >= 2-member Products when workspace is omitted)." },
        dispatchId: { type: "string", description: "Optional safe dispatch identifier for Product waitFor chaining (generated automatically when in a Product)." },
        waitFor: {
          type: "array",
          items: { type: "string" },
          description: "Optional upstream dispatchIds in the same Product that must settle cleanly before delivering this directive.",
        },
        release: {
          type: "object",
          description: "Optional Owner release intent for `on-request` / `auto` Release modes.",
          properties: {
            version: { type: "string", description: "Optional exact target semver X.Y.Z; omit when Owner did not pin a version." },
          },
        },
        storeRelease: {
          type: "object",
          description:
            "For Play writes pin platforms [android], resumeRunId to the staged run and resolution {playAction, plan, approved:true} from the Owner-approved audit. Use staging for sync-listing/create-draft and production for submit-review. Optional Owner Store release intent (`assets`, `staging`, or `production`, optional `platforms`, optional `resumeRunId` + `resolution` to resume a paused Hole). Note: `lead_store_release` auto-pushes Gate-accepted unpushed `HEAD` commits to `origin/<branch>` server-side on `github-actions` targets (Store release remote sync) without `lead_release`, manual `git push`, or version bumps.",
          properties: {
            target: {
              type: "string",
              enum: ["assets", "staging", "production"],
              description: "Intended Store release target (`assets` for Store assets prep / Studio review, `staging`, or `production`; defaults to `staging`).",
            },
            platforms: {
              type: "array",
              items: { type: "string", enum: ["android", "ios"] },
              description: "Optional platform filter (`android` and/or `ios`).",
            },
            executionTarget: {
              type: "string",
              enum: ["local", "github-actions"],
              description: "Optional one-shot `--executor` override (`local` | `github-actions`) for this Store release request without changing host settings.json.",
            },
            screenshots: {
              type: "object", required: ["mode"], additionalProperties: false,
              properties: {
                mode: { type: "string", enum: ["reuse", "partial", "full"] },
                slots: { type: "array", items: { type: "string" }, description: "Partial only: locale/scene.png" },
              },
            },
            resumeRunId: { type: "string", description: "Optional paused release-lab run ID to resume." },
            resolution: { description: "Optional Hole resolution payload for `resumeRunId`." },
          },
        },
      },
      required: ["message"],
    },
  },
  supervisor_accept_task: {
    name: "supervisor_accept_task",
    description: "Accept a green Attempt of a Task on the Owner's behalf (`by: supervisor`).",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Task ID to accept." },
        attempt: { type: "number", description: "1-indexed Attempt number to accept." },
        acknowledgeWatch: {
          type: "string",
          description:
            "Optional Watch soft-block acknowledgement reason (>= 10 non-whitespace chars) required when Watch flagged `test-weakened >= 0.5` or `secret-leak >= 0.5` (ADR 0074).",
        },
        workspace: { type: "string", description: "Optional Project root path." },
      },
      required: ["task", "attempt"],
    },
  },
  lead_set_contract: {
    name: "lead_set_contract",
    description:
      "Register a Task's provisional Contract (`gate`, optional `gateTier`, optional `description` or structured 4-Part Brief fields, `reopenConditions`, `referenceTasks`, `artifact`, `skills`, `watch`, `disposition`, `timeoutSeconds`) before spawning its working Agent. Re-contracting an unaccepted Task updates the Brief/Gate in place and preserves the live Peer unless `resetPeer: true`. The Brief must carry all four canonical sections (1. Bounded Outcome, 2. Contract Boundary & Regression Invariants, 3. Excluded / Deferred, 4. Verification) — via `description` or the structured fields.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Unique Task ID (letters, digits, '.', '_', '-')." },
        gate: { type: "string", description: "Gate command to verify the Task's outcome and regression invariants. Workers run focused checks only. Leave full suites to one checkpoint. When inputs come only from tracked code outside docs/verification and stable host env, put # factory:reuse-verification-docs alone on line 1 of identical checkpoint commands to reuse a fresh green build for report-only edits. Emit [factory-stage] build, typecheck, tests, tests:pos, tests:api or registry before each phase. Mandatory for writable dispositions (engineer | designer); optional (defaults to empty) for scout | architect | reviewer (ADR 0054)." },
        gateTier: {
          type: "string",
          enum: ["wave", "checkpoint"],
          description:
            "Verification gate tier: `wave` (default — fast compile/typecheck + targeted slice/module tests, <=45s) or `checkpoint` (full regression suite + app build/E2E at milestones, shared-core/schema changes, every ~4–5 writable waves, and pre-release). Omit on gate-less read-only tasks.",
        },
        artifact: { type: "string", description: "Optional workspace-relative deliverable file path that must exist and be non-empty when specified. Refused on read-only dispositions." },
        scope: { type: "array", items: { type: "string" }, description: "Workspace-relative allowed paths. Normalized to empty on read-only dispositions." },
        base: { type: "string", description: "Optional base commit SHA." },
        skills: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of SKILL.md names the working Agent must open first.",
        },
        watch: { type: "boolean", description: "Enable the post-verdict watch pass." },
        description: { type: "string", description: "Task assignment Brief in English stating desired outcome and regression invariants — must carry all four canonical sections (ADR 0054); preserve non-English only for literal product UI/i18n copy." },
        outcome: { type: "string", description: "Structured 4-Part Brief, section 1 (Bounded Outcome) — synthesized into Contract.description when `description` is omitted (ADR 0054)." },
        invariants: { type: "string", description: "Structured 4-Part Brief, section 2 (Contract Boundary & Regression Invariants) — synthesized into Contract.description when `description` is omitted (ADR 0054)." },
        exclusions: { type: "string", description: "Structured 4-Part Brief, section 3 (Excluded / Deferred) — synthesized into Contract.description when `description` is omitted (ADR 0054)." },
        verification: { type: "string", description: "Structured 4-Part Brief, section 4 (Verification) — synthesized into Contract.description when `description` is omitted; defaults on a gate-less read-only disposition to the clean-worktree handoff law (ADR 0054)." },
        reopenConditions: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of concrete premise/scope conditions under which the Peer should challenge or reopen this Contract via `agent_ask` (rendered prominently as `Reopen if:` in the Peer brief; max 8 items, <= 240 chars each).",
        },
        referenceTasks: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of up to 4 completed Task IDs (typically `scout` or `architect` waves) whose verified `file:line` findings are injected directly into the Peer's prompt so it does not re-scout the repo (max 4 items; <= 20 KB inline with automatic `.paseo-ref/` overflow).",
        },
        disposition: { type: "string", enum: ["engineer", "designer", "architect", "reviewer", "scout"], description: "The Peer's SLP disposition (ADR 0053, ADR 0096; defaults to engineer when omitted; use designer for pure visual/UX/Store-asset waves)." },
        timeoutSeconds: {
          type: "integer",
          minimum: MIN_CONTRACT_TIMEOUT_SECONDS,
          maximum: MAX_CONTRACT_TIMEOUT_SECONDS,
          description: `Optional Gate timeout in seconds (integer ${MIN_CONTRACT_TIMEOUT_SECONDS}..${MAX_CONTRACT_TIMEOUT_SECONDS}, defaults to ${DEFAULT_CONTRACT_TIMEOUT_SECONDS}s). Starts when the Gate begins executing.`,
        },
        resetPeer: { type: "boolean", description: "Cancel and archive the live bound Peer before the fresh Contract epoch (default false — the Peer keeps its accumulated context)." },
        workspace: { type: "string", description: "Optional Project root path (defaults to current project root)." },
      },
      required: ["task"],
    },
  },
  lead_spawn_agent: {
    name: "lead_spawn_agent",
    description:
      "Allocate isolated Task worktrees (`<projectStateDir>/worktrees/<task>` on branch `factory/<task>`) and dispatch working Agent(s) for the contracted Task(s). Enforces at most one active writable Peer (`engineer` | `designer`) per Project at a time (read-only `scout` | `architect` | `reviewer` Peers may run concurrently). After calling this tool, end your turn immediately and wait for the completion report.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          items: { type: "string" },
          description: "Task IDs to spawn working Agents for.",
        },
        provider: {
          type: "string",
          description: "Optional `<provider>/<model>[:<thinking>]` override (defaults to `lanes.worker`).",
        },
        thinking: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description:
            "Optional per-dispatch reasoning effort tier (v0.5.0, ADR 0054 §4) — resolved provider-adaptively against the worker lane's model catalog; fixed-effort models ignore it.",
        },
        thinkingReason: {
          type: "string",
          description: "One sentence explaining why this Task warrants the requested effort tier — required when `thinking` is supplied.",
        },
        workspace: { type: "string", description: "Optional Project root path." },
      },
      required: ["tasks"],
    },
  },
  lead_accept_task: {
    name: "lead_accept_task",
    description:
      "Accept a green Attempt after Lead diff inspection (`by: lead`) and land its Task worktree commit. Use integration HEAD as the next base. On merge-blocked stop writable waves and report to Supervisor for recovery.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Task ID to accept." },
        attempt: { type: "number", description: "1-indexed Attempt number to accept." },
        acknowledgeWatch: {
          type: "string",
          description:
            "Optional Watch soft-block acknowledgement reason (>= 10 non-whitespace chars) required when Watch flagged `test-weakened >= 0.5` or `secret-leak >= 0.5` (ADR 0074).",
        },
        workspace: { type: "string", description: "Optional Project root path." },
      },
      required: ["task", "attempt"],
    },
  },
  lead_reply_peer: {
    name: "lead_reply_peer",
    description:
      "Deliver a Lead ruling directly into the live Peer session (answer, reconciled boundary decision, or re-contract follow-up) prefixed with the task/disposition context and the refreshed Active Contract Snapshot. Message-bearing reconciliation turns are never capped by the one-per-task Denial-stall limit.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Task ID to reply to." },
        message: {
          type: "string",
          description:
            "Non-empty Lead ruling text in English (answer, reconciled boundary decision) delivered verbatim into the live Peer session, prefixed with the task/disposition context and the updated Brief.",
        },
        agent: { type: "string", description: "Optional target Agent ID (resolved automatically from task when omitted)." },
        workspace: { type: "string", description: "Optional Project root path." },
      },
      required: ["task", "message"],
    },
  },
  lead_repoke_agent: {
    name: "lead_repoke_agent",
    description:
      "Spend the Task's single automatic re-poke on a stalled working Agent — or, with `message`, deliver a Lead ruling directly into the live Peer session (ADR 0053: message-bearing reconciliation turns are never capped by the one-per-task law).",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Task ID to re-poke." },
        agent: { type: "string", description: "Optional target Agent ID (resolved automatically from task when omitted)." },
        message: {
          type: "string",
          description:
            "Optional Lead ruling text in English (answer, reconciled boundary decision) delivered verbatim into the live Peer session, prefixed with the task/disposition context and the updated Brief; omitted sends the fixed Denial-stall continuation.",
        },
        workspace: { type: "string", description: "Optional Project root path." },
      },
      required: ["task"],
    },
  },
  lead_update_notebook: {
    name: "lead_update_notebook",
    description:
      "Replace the Project notebook (`<projectStateDir>/notebook.md`) with `content` through the plugin's single writer — never write `.scratch/notebook.md` inside <project-root> (ADR 0052 §1). Requires both headings (`## 1. Verification & Run Recipe`, `## 2. Recurrence Guard`), `<= 80` lines, `<= 4,096` UTF-8 bytes, and `<= 12` active Recurrence Guard rows; over-limit or malformed content is refused with `notebook-limit-exceeded` / `notebook-schema-invalid` naming the exact counts — fold/graduate rows, the writer never truncates.",
    inputSchema: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "The full notebook text in English — both required headings, within the line/byte/row caps.",
        },
        workspace: { type: "string", description: "Optional Project root path (defaults to current project root)." },
      },
      required: ["content"],
    },
  },
  lead_needs_human: {
    name: "lead_needs_human",
    description:
      "Record a terminal `needs_human` escalation for a Task with its corroborating ledger sequence evidence.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Task ID." },
        reason: {
          type: "string",
          enum: ["denied-again", "silent-after-repoke", "attempt-ceiling", "died-after-respawn", "stalled-life-signal"],
          description: "Escalation reason.",
        },
        evidenceSeqs: {
          type: "array",
          items: { type: "number" },
          description: "Optional ledger event sequence number(s) corroborating `reason` (auto-resolved from ledger when omitted).",
        },
        summary: { type: "string", description: "Human-readable escalation summary in English." },
        workspace: { type: "string", description: "Optional Project root path." },
      },
      required: ["task", "reason", "summary"],
    },
  },
  lead_close_task: {
    name: "lead_close_task",
    description:
      "Retire a superseded or split Task cleanly (ADR 0054 §5): appends `task_closed`, cancels and archives the bound live Peer, and removes the Task worktree and `factory/<task>` branch. Refuses unknown, already-accepted, already-closed, or mid-gate Tasks. Never for work that should land — accept that instead.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Task ID to close." },
        reason: { type: "string", description: "Why the Task is retired — one sentence; the ledger keeps it." },
        workspace: { type: "string", description: "Optional Project root path." },
      },
      required: ["task", "reason"],
    },
  },
  lead_report_to_supervisor: {
    name: "lead_report_to_supervisor",
    description:
      "Send a wave completion or escalation report to the Project's Supervisor mailbox (`to: supervisor`, `from: lead`, `kind: report`). After calling this tool, end your turn immediately.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Report message for Supervisor in English (Supervisor adapts to Owner's active conversation language when replying to Owner)." },
        workspace: { type: "string", description: "Optional Project root path." },
        dispatchId: { type: "string", description: "Required with revision for acceptance and completion." },
        revision: {type:"string",description:"Immutable revision from lead_read_ledger requirements. Omitted outcome means progress only."},
        proofs: {type:"array",description:"Explicit Lead acceptance by criterion. Send on progress before release. Code needs task, contractSeq, attempt and exact green sha. Receipts need the run ID or published tag.",items:{type:"object",properties:{
          id:{type:"string"},verification:{type:"string",description:"Specific behavior verified, method and result"},task:{type:"string"},contractSeq:{type:"integer"},attempt:{type:"integer"},sha:{type:"string"},receipt:{type:"string"}
        },required:["id","verification"]}},
        outcome: {
          type: "string",
          enum: ["progress", "complete", "blocked", "needs_human"],
          description: "Optional outcome classification (`complete` settles waitFor dependents; `blocked` / `needs_human` fails them closed).",
        },
        contractDigest: {
          type: "object",
          description: "Optional structured Contract Handoff Digest details for downstream Product siblings.",
          properties: {
            summary: { type: "string", description: "Concise contract change summary." },
            contractFiles: { type: "array", items: { type: "string" }, description: "Changed files intersecting declared contractPaths." },
            breakingChanges: { type: "array", items: { type: "string" }, description: "Optional breaking contract notes." },
            exports: { type: "array", items: { type: "string" }, description: "Optional exported symbols/endpoints." },
            migrationNotes: { type: "array", items: { type: "string" }, description: "Optional downstream migration notes." },
          },
        },
      },
      required: ["message"],
    },
  },
  lead_release: {
    name: "lead_release",
    description:
      "Use action checkpoint with full integration sha before release. Sync upstream and reuse or queue the latest accepted checkpoint without a Peer. Review changed HEAD on base-moved. End turn if queued. Publish separately at `version` (`vX.Y.Z`): creates an annotated tag on HEAD, fast-forward pushes the configured Release branch to `origin`, pushes the tag, and creates the GitHub Release (within the Owner's Release mode).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["checkpoint", "publish"], description: "Defaults to publish. Checkpoint never pushes or tags." },
        sha: { type: "string", description: "Required for checkpoint only. Full integration HEAD." },
        version: { type: "string", description: "Semver version to release (e.g. \"0.14.0\")." },
        workspace: { type: "string", description: "Optional Project root path." },
      },
      required: [],
    },
  },
  lead_store_release: {
    name: "lead_store_release",
    description:
      "Store changes use official APIs only. Console UI belongs to the Owner. For TestFlight only use stage with platforms [ios] to skip metadata and review. Run the deterministic factory-release-lab store runner server-side (`probe`, `assets`, `stage`, `submit`, or `resume` a paused Hole). On `github-actions` targets, `stage`, `submit`, `assets`, and `store-assets-approval` `resume` automatically fast-forward push Gate-accepted unpushed `HEAD` commits to `origin/<branch>` server-side (Store release remote sync — never halt on `release-fence` / `git push` or bump versions just to push). `probe` returns synchronous Vault/platform/store readiness JSON; `assets` runs `screenshot-studio` (no Vault credentials needed); `stage`, `submit`, and `resume` execute asynchronously at zero seat tokens and wake Lead via mailbox on completion, Hole pause, or failure. Never run release-lab inside a seat shell.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["probe", "assets", "stage", "submit", "resume", ...PLAY_ACTIONS],
          description: "Android: inspect-store reads lifecycle. Use reconcile-store with the upload run before retrying. audit-listing and prepare-production return a plan. validate-release discards its draft. sync-listing, create-draft and submit-review require one matching Owner-approved plan. watch-review checks once. These actions return JSON synchronously.",
        },
        platforms: {
          type: "array",
          items: { type: "string", enum: ["android", "ios"] },
          description: "Optional platform filter (`android` and/or `ios`).",
        },
        executionTarget: {
          type: "string",
          enum: ["local", "github-actions"],
          description: "Optional one-shot `--executor` override (`local` | `github-actions`) for `assets`, `stage`, or `resume`.",
        },
        runId: {
          type: "string",
          description: "Existing release-lab run ID. For Play provide the staged Android run except for optional scoping on inspect-store, audit-listing and sync-listing.",
        },
        resolution: {
          description: "Optional Hole resolution payload for `resume`.",
        },
        workspace: { type: "string", description: "Optional Project root path." },
      },
      required: ["action"],
    },
  },
  supervisor_record_store_note: {
    name: "supervisor_record_store_note",
    description:
      "Record a cross-project rejection lesson (`target: \"lessons\"`, capped at <= 120 lines) or a per-app Store notebook card (`target: \"app\"`) into `<paseoHome>/vault-runtime/store-memory/` (`0o400`) and sync to Private vault without touching `<project-root>`.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          enum: ["lessons", "app"],
          description: "Which Store notebook tier to update: `lessons` (`lessons.md`, <= 120 lines) or `app` (`apps/<appKey>.md`).",
        },
        content: {
          type: "string",
          description: "Full Markdown content to write into the target Store notebook file.",
        },
        appKey: {
          type: "string",
          description: "Optional canonical app key for `target: \"app\"` (resolved from Project manifest/slug when omitted).",
        },
        workspace: { type: "string", description: "Optional Project root path." },
        sync: {
          type: "boolean",
          description: "Whether to push to Private vault when configured (defaults to true).",
        },
      },
      required: ["target", "content"],
    },
  },
  supervisor_inspect_factory: {
    name: "supervisor_inspect_factory",
    description:
      "Inspect secret-free, context-bounded Factory readiness for the Project — or when in a multi-member Product and `workspace` is omitted, return a bounded summary across all Member Projects (isMobile, detectedPlatforms, hasOrigin, hasStoreManifest, companions, release, storeRelease, skillPacks, helperMcps with transportMode, osSandbox, openDesign, docsAlignment 1-line status summary, boolean vault, ghAuth with `owners` and `defaultRepoName` when `!hasOrigin && ghAuth.authenticated`, and pending Setup Proposal summary). Context-triggered only — never call on clear Turn-1 implementation directives.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string", description: "Optional Project root path (defaults to current project root, or whole Product when omitted inside a Product)." },
      },
    },
  },
  supervisor_setup_factory: {
    name: "supervisor_setup_factory",
    description:
      "Validate, canonically order, and execute or propose Factory setup actions (Tier 1 local plumbing applied directly: vault_hydrate, factory-skills-pack, set_skill_pack, set_project_helper_mcp, sync_open_design, align_project_docs; Tier 2 external/daemon/machine-wide/repo-trust/product-contract changes bundled into one atomic Setup Proposal for Owner approval in Needs you: factory-release-lab, publish_github_private, connect_github_origin, set_release_mode, set_store_release_mode, set_store_execution_target, set_helper_mcp, approve_repo_mcp, set_product_member_contract).",
    inputSchema: {
      type: "object",
      properties: {
        actions: {
          type: "array",
          description: "1..16 Factory setup actions. Each item is a flat object with `kind` and the fields required for that kind.",
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: [
                  "install_companion",
                  "publish_github_private",
                  "connect_github_origin",
                  "set_release_mode",
                  "set_store_release_mode",
                  "set_store_execution_target",
                  "set_skill_pack",
                  "set_helper_mcp",
                  "set_project_helper_mcp",
                  "approve_repo_mcp",
                  "sync_open_design",
                  "set_product_member_contract",
                  "vault_hydrate",
                  "align_project_docs",
                ],
                description: "Setup action kind.",
              },
              id: {
                type: "string",
                enum: ["factory-release-lab", "factory-skills-pack"],
                description: "Companion ID for `install_companion` (`factory-skills-pack` is Tier 1; `factory-release-lab` is Tier 2).",
              },
              owner: {
                type: "string",
                description: "GitHub user or organization login (must belong to `ghAuth.owners`) for `publish_github_private` or `connect_github_origin`.",
              },
              mode: {
                type: "string",
                description: "Mode for `set_release_mode` (`off` | `on-request` | `auto`) or `set_store_release_mode` (`off` | `on-request` | `auto-staging`).",
              },
              target: {
                type: "string",
                enum: ["local", "github-actions"],
                description: "Execution target for `set_store_execution_target` (`local` | `github-actions`).",
              },
              branch: {
                type: "string",
                description: "Optional safe git branch ref for `set_release_mode`.",
              },
              pack: {
                type: "string",
                description: "Skill pack ID for `set_skill_pack`.",
              },
              enabled: {
                type: "boolean",
                description: "Enable/disable flag for `set_skill_pack`, `set_helper_mcp`, or `set_project_helper_mcp`.",
              },
              name: {
                type: "string",
                description: "GitHub repository name (`publish_github_private` / `connect_github_origin`) or Helper/Repo MCP server name (`set_helper_mcp`, `set_project_helper_mcp`, `approve_repo_mcp`).",
              },
              description: {
                type: "string",
                description: "Optional repository description (<= 350 chars) for `publish_github_private`.",
              },
              sha256: {
                type: "string",
                description: "64-hex SHA-256 digest of the repo MCP server config for `approve_repo_mcp`.",
              },
              projectId: {
                type: "string",
                description: "Open Design project ID for `sync_open_design`.",
              },
              project: {
                type: "string",
                description: "Target Member Project slug for `set_product_member_contract`.",
              },
              role: {
                type: "string",
                description: "Optional descriptive role for `set_product_member_contract`.",
              },
              dependsOn: {
                type: "array",
                items: { type: "string" },
                description: "Optional upstream sibling slugs for `set_product_member_contract`.",
              },
              contractPaths: {
                type: "array",
                items: { type: "string" },
                description: "Optional workspace-relative read-only contract paths for `set_product_member_contract` ([] clears exposed paths).",
              },
              contractPolicy: {
                type: "string",
                enum: ["read-only"],
                description: "Read-only contract policy for `set_product_member_contract`.",
              },
            },
            required: ["kind"],
          },
        },
        reason: {
          type: "string",
          description: "Single-paragraph reason (<= 500 chars) shown to the Owner on Setup Proposals and recorded in setup-audit.jsonl.",
        },
        workspace: { type: "string", description: "Optional Project root path (defaults to current project root)." },
      },
      required: ["actions", "reason"],
    },
  },
  agent_claim: {
    name: "agent_claim",
    description:
      "Submit a Claim for your bound Task in the Task worktree with the mandatory 6-Field Handoff (`outcome`, `scope`, `verification`, `unknowns`, optional `ownership`). For `outcome: \"complete\"`, validates clean tree, commit SHA, and handoff synchronously, queues automated Gate verification asynchronously (returning `queued` immediately so you end your turn and wait), or returns immediate synthetic `GREEN` for read-only empty gates. For `reopen`, `blocked`, or `partial`, delivers your handback directly without running the Gate or burning an Attempt. Write all handoff fields in English (preserve non-English only for literal product UI/i18n copy).",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Optional Task ID (defaults to your bound correlation Task)." },
        commit: { type: "string", description: "Git commit SHA the Claim attests — mandatory for writable dispositions (engineer | designer); for the read-only dispositions (scout | architect | reviewer) it is optional and defaults to `git rev-parse HEAD` in the Task worktree at admission." },
        outcome: { type: "string", enum: ["complete", "partial", "blocked", "reopen"], description: "6-Field Handoff: where the work stands (ADR 0053)." },
        scope: { type: "string", description: "6-Field Handoff: files changed or read, with paths." },
        verification: { type: "string", description: "6-Field Handoff: commands run, real output summary, and what was deliberately skipped." },
        unknowns: { type: "string", description: "6-Field Handoff: assumptions stood on, open risks, or \"none\"." },
        ownership: { type: "string", description: "6-Field Handoff: optional ownership note (defaults to \"lease returned\")." },
      },
      required: ["outcome", "scope", "verification", "unknowns"],
    },
  },
  agent_ask: {
    name: "agent_ask",
    description:
      "Challenge a Brief premise, Gate mismatch, missing dependency, behavior-changing ambiguity, or external blocker. CONTRA selectivity: use ONLY when repository code or spec contradicts the Brief or Gate, an unowned prerequisite is missing, or an ambiguity changes observable code behavior — never for routine implementation details you can decide independently. Keeps your session alive and paused for a ruling without burning an Attempt.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["reopen_premise", "gate_mismatch", "dependency", "clarify", "blocked"],
          description: "Challenge or question category.",
        },
        layer: {
          type: "string",
          enum: ["foundation", "dependency", "lifecycle", "API", "ownership", "verification"],
          description: "Reopened contract layer — required when `kind` is `reopen_premise`.",
        },
        summary: {
          type: "string",
          description: "Concise English statement of the contradiction, mismatch, missing dependency, or blocker.",
        },
        evidence: {
          type: "string",
          description: "Concrete repository evidence (`file:line`, failing command/output, or spec quote).",
        },
        proposal: {
          type: "string",
          description: "Optional suggested direction or narrowed Contract option.",
        },
      },
      required: ["kind", "summary", "evidence"],
    },
  },
  agent_escalate_blocker: {
    name: "agent_escalate_blocker",
    description:
      "Escalate an unresolvable blocker (e.g., an edit required outside `--scope` or contradictory Contract criteria) to the Project's Lead mailbox.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Detailed blocker explanation for Lead." },
      },
      required: ["message"],
    },
  },
  factory_dispatch_supervisor: {
    name: "factory_dispatch_supervisor",
    description: "Route an Owner directive into a Project's Supervisor mailbox (`to: supervisor`).",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string", description: "Project repository root path." },
        message: { type: "string", description: "Directive message for Supervisor." },
        allowUnregistered: {
          type: "boolean",
          description: "Optional explicit opt-in to hold a directive for an unregistered git workspace (default false).",
        },
      },
      required: ["workspace", "message"],
    },
  },
  linked_list_files: {
    name: "linked_list_files",
    description:
      "List committed HEAD files inside a linked sibling Member Project's declared read-only contractPaths (available only in multi-repo Products; excludes secrets and uncommitted files).",
    inputSchema: {
      type: "object",
      properties: {
        project: {
          type: "string",
          description: "Target sibling Member Project slug (or exact Project name) within the same Product.",
        },
        pathPrefix: {
          type: "string",
          description: "Optional workspace-relative directory or path prefix filter.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 1000,
          description: "Optional maximum files to return (default 500).",
        },
      },
      required: ["project"],
    },
  },
  linked_read_file: {
    name: "linked_read_file",
    description:
      "Read committed HEAD lines of a file inside a linked sibling Member Project's declared read-only contractPaths (available only in multi-repo Products; locked to landed HEAD, bounded at 800 lines / 46,080 bytes).",
    inputSchema: {
      type: "object",
      properties: {
        project: {
          type: "string",
          description: "Target sibling Member Project slug (or exact Project name) within the same Product.",
        },
        path: {
          type: "string",
          description: "Workspace-relative file path within the target member's contractPaths.",
        },
        startLine: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based starting line number (default 1).",
        },
        endLine: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based inclusive ending line number (capped at 800 lines / 46,080 bytes per call).",
        },
      },
      required: ["project", "path"],
    },
  },
  factory_status: {
    name: "factory_status",
    description: "Return the Project's folded Ledger task digest. By default for seats (`lead_read_ledger` / `supervisor_read_ledger`), settled (`accepted` / `closed`) Tasks collapse into one summary line and only active unaccepted Tasks expand (`LEAN_HISTORY`); pass `full: true` to return every historical row.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string", description: "Optional Project root path filter." },
        requirements: {type:"object",description:"Lead or Supervisor only. List requirement revisions or read literal source and evidence by revision. Follow next and nextCriterion until null.",properties:{revision:{type:"string"},offset:{type:"integer"},criterionOffset:{type:"integer"}}},
        full: { type: "boolean", description: "When true, return every historical Task row instead of collapsing settled Tasks." },
      },
    },
  },
  design_lead_dispatch_peer: {
    name: "design_lead_dispatch_peer",
    description:
      "Dispatch an ephemeral Design Peer inside the Project workspace (`designer` writes strictly `design/**` and runs the Mechanical Design Gate + auto-commit; `scout` and `reviewer` are read-only). End your turn immediately after calling this tool and wait for the verified completion report.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Short safe task slug (letters, digits, '.', '_', '-')." },
        disposition: {
          type: "string",
          enum: ["designer", "scout", "reviewer"],
          description: "Design Peer role: `designer` (writable `design/**`), `scout` (read-only codebase/UI inspection), or `reviewer` (read-only visual critique).",
        },
        brief: { type: "string", description: "Clear task brief for the Design Peer (<= 5,000 chars)." },
        thinking: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description: "Optional reasoning effort hint.",
        },
        skills: {
          type: "array",
          items: { type: "string" },
          description: "Optional skill names for the Design Peer to consult.",
        },
        workspace: { type: "string", description: "Optional Project root path (defaults to current project root)." },
      },
      required: ["task", "disposition", "brief"],
    },
  },
  design_lead_update_notebook: {
    name: "design_lead_update_notebook",
    description:
      "Persist durable visual/brand/UX taste decisions in `<projectStateDir>/design-notebook.md` (<= 80 lines / <= 4,096 UTF-8 bytes).",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "Full replacement markdown content for design-notebook.md." },
        workspace: { type: "string", description: "Optional Project root path." },
      },
      required: ["content"],
    },
  },
  design_lead_status: {
    name: "design_lead_status",
    description:
      "Read the Project's Design Lead state, design-notebook.md, brand-style.json, design-state.json, and screen count.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string", description: "Optional Project root path." },
      },
    },
  },
};


export const sharedRoles = {
  supervisor: ["supervisor_accept_task", "supervisor_dispatch_lead", "supervisor_read_ledger", "supervisor_record_store_note", "supervisor_inspect_factory", "supervisor_setup_factory", "supervisor_end_cycle", "linked_list_files", "linked_read_file"],
  lead: ["lead_reply_peer", "lead_needs_human", "lead_set_contract", "lead_dispatch_agent", "lead_verify", "lead_merge", "lead_release", "lead_store_release", "lead_record_store_note", "lead_report_to_supervisor", "lead_close_task", "lead_update_notebook", "lead_read_ledger", "linked_list_files", "linked_read_file"],
  agent: ["agent_claim", "agent_ask", "linked_list_files", "linked_read_file"],
  design_lead: ["design_lead_dispatch_peer", "design_lead_update_notebook", "design_lead_status", "linked_list_files", "linked_read_file"],
  design_peer: ["linked_list_files", "linked_read_file"],
  unbound: ["factory_dispatch_supervisor", "factory_status"],
};

export const LEGACY_ROLE_TOOL_ALIASES: Record<string, readonly string[]> = {
  supervisor: ["lead_close_task", "lead_retire_task"],
  lead: ["lead_repoke_agent", "lead_retire_task", "lead_create_worktree", "lead_remove_worktree"],
  agent: ["agent_escalate_blocker"],
};
sharedTools.supervisor_read_ledger = { ...sharedTools.factory_status, name: "supervisor_read_ledger" };
sharedTools.lead_read_ledger = extendTool({ ...sharedTools.factory_status, name: "lead_read_ledger" }, {
  shadowPair:{type:"object",description:"Optional Lead-only shadow check of two ready current-wave engineers. Logs a decision. Execution stays serial. Supply verified base SHA and two candidates. Use file:path, api:name, data:name, lifecycle:name, fixture:name, port:number, device:name or resource:name. List effects including migrations and shared API changes. Set complete only when all dependencies and resources are known.",properties:{
    base:{type:"string"},candidates:{type:"array",minItems:2,maxItems:2,items:{type:"object",properties:{
      task:{type:"string"},contractSeq:{type:"integer"},ready:{type:"boolean"},independent:{type:"boolean"},complete:{type:"boolean"},
      inputs:{type:"array",items:{type:"object",properties:{task:{type:"string"},sha:{type:"string"}}}},
      reads:{type:"array",items:{type:"string"}},writes:{type:"array",items:{type:"string"}},
      exclusive:{type:"array",items:{type:"string"}},effects:{type:"array",items:{type:"string"}}
    }}}
  }}
});
sharedTools.lead_record_store_note = { ...sharedTools.supervisor_record_store_note, name: "lead_record_store_note" };
sharedTools.supervisor_end_cycle = { name: "supervisor_end_cycle", description: "Finish this Supervisor turn and await the next Owner directive or Lead report.", inputSchema: { type: "object", properties: {} } };
for (const [name, source] of Object.entries({ lead_dispatch_agent: "lead_spawn_agent", lead_merge: "lead_accept_task", lead_retire_task: "lead_close_task" })) {
  sharedTools[name] = { ...sharedTools[source], name };
}
for (const [name, description] of Object.entries({ lead_create_worktree: "Create an isolated worktree for a contracted Task. Refuses a retired Task (`already-closed`) — the close removed the worktree and its factory/<task> branch, and the retirement is terminal (ADR 0054 §5).", lead_verify: "Verify a committed Task SHA through its Contract Gate.", lead_remove_worktree: "Remove a clean worktree after its Task has been accepted." })) {
  sharedTools[name] = { name, description, inputSchema: { type: "object", properties: { task: { type: "string" }, commit: { type: "string" } }, required: ["task"] } };
}
for (const tool of Object.values(sharedTools)) {
  tool._meta ??= { timeoutMs: MCP_TOOL_TIMEOUT_MS };
}
export interface Catalog { tools: Record<string, ToolDefinition>; roles: Record<string, string[]> }
