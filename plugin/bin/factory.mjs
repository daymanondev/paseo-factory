#!/usr/bin/env node
/**
 * factory — the Owner's CLI (ADR 0002 / ADR 0004). Never placed on an agent's
 * PATH: setting the Contract and accepting an Attempt are the Owner's acts.
 * Since v0.0.9 the delegated Owner seat (the Supervisor, ADR 0006) runs this
 * same CLI from an explicit path — still never symlinked onto agent PATHs —
 * and every contract/accept stamps who submitted from the shell's env
 * ($PASEO_AGENT_ID, else `owner`), so the ledger names whose act each line is.
 *
 *   factory [--home <paseoHome>] contract --task <id> --workspace <dir> \
 *       --gate <command> --artifact <path> [--scope <p1,p2,...>] [--wait-secs <n>]
 *   factory [--home <paseoHome>] accept <task> --attempt <n> [--by owner|supervisor|lead] [--wait-secs <n>]
 *   factory [--home <paseoHome>] run <task> [<task>…] [--provider <provider[/model]>]
 *   factory [--home <paseoHome>] lanes [get [<lane>] | set <lane> <value>]
 *   factory [--home <paseoHome>] status
 *   factory [--home <paseoHome>] cost
 *   factory [--home <paseoHome>] vault status | hydrate | pull | push | seal | sync | import
 *
 * contract and accept submit through the spool and wait for the plugin's
 * reply — the CLI never writes the ledger directly for loop acts (the sole
 * offline exception is ADR 0014 §3.4's `vault pull --merge-ledgers` / `vault sync`
 * multi-node ledger snapshot reconciliation). run (v0.0.5) is the driver: per
 * task it submits a `spawn` request through the same spool (the plugin
 * ledgered `spawn_dispatched`/`spawn_refused` either way), creates the agent
 * over the daemon's own WebSocket RPC, and watches to verdict — the heavy
 * half lives in plugin/bin/driver.mjs. status is a local, read-only view
 * of the ledger: one line per task, no plugin needed (it reads the same file
 * the single writer maintains, never touching it). cost (v0.0.8) is the
 * same local read shaped for the Cost row: per-task rows plus per-lane and
 * corpus totals, duration-only where no meter ever ran.
 *
 * The home defaults to `PASEO_HOME` or `~/.paseo`; against the trial daemon
 * pass `--home ~/.paseo-factory`.
 *
 * Exit codes: 0 the command succeeded · 2 it did not (bad usage, rejected by
 * the factory, no reply from the plugin, or an unreadable ledger).
 */
import { parseArgs } from "node:util";
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { readLedgerEvents } from "./ledger-read.mjs";
import { taskStatusLines } from "./task-status.mjs";
import { awaitReply, randomId, resolveHome, resolveHomeSource, spoolRootFor, stampedSeatFromEnv, stateDirFor, submit } from "./spool-client.mjs";
import {
  DISPOSITION_LANE_KEYS,
  LANE_NAMES,
  applyLaneProfile,
  deleteLaneProfile,
  findLaneProfile,
  listLaneProfiles,
  loadLanes,
  laneProfilesPath,
  resolveRunProvider,
  resetProjectLanes,
  saveDispositionLanes,
  saveLaneProfile,
  saveLanes,
} from "./lanes-config.mjs";
import { resolveProject } from "./project.mjs";
import { isValidProductSlug, listProductRegistrations, resolveProductRegistration } from "./product-read.mjs";
import { diagnose, formatDiagnosis, readProjectRegistrations, readRecentCommits, workspaceRegistrationState } from "./project-read.mjs";

// The contract stanza's authoring-law block mirrors docs/runbooks/live-run.md
// step 3 (the ratified R2–R6 batch, ticket 02 / v0.0.8) — help text and
// runbook move together.
const usage = `usage: factory [--home <paseoHome>] <command> [options]

commands:
  transcript <agent-id | supervisor | lead> [--project <dir>] [--format md|html]
             [--out <path>] [--conversations-dir <dir>] (read-only, no daemon needed)
  open-design stage|lint|inspect|sync|od [--dir <mockupsDir>]
  helper-mcp list|check|set-token|login|clear-auth (Peer Helper MCP credentials)

  contract   Set a task's done-criteria (the Owner's act — fixed before the
             agent starts; one contract per task id, the ledger is append-only)
             Contract authoring law (v0.0.8 — each clause paid for by ledger
             evidence): the gate
             command pins its executables absolutely, never PATH-resolved —
             the gate runs under the daemon's env, which has no nvm (R6); the
             description never requires an edit outside --scope — widen the
             scope or forbid the edit (R4); the description says so when the
             intended work loosens test assertions — without that opt-in,
             exact-to-loose rewrites read as suspect weakening (R2); a task
             that forbids running tests never asks for "all tests pass" —
             prescribe "implementation complete; tests not run locally" (R3);
             a config-reading bootstrap step may confirm completion but must
             not echo, commit, or summarize secret values (R5).

             --task <id> --workspace <dir> --gate <command> --artifact <path>
             [--project <slug>]      the target Project (v0.0.89) — usually
                                     redundant (the workspace resolves it);
                                     pins the target when two Projects share
                                     a Task id
             [--scope <p1,p2,...>]   workspace-relative prefixes the task may touch
             [--fresh-eyes]          mark the fresh-eyes pass ON for this task
                                     (dispatches through lanes.freshEyes in
                                     <stateDir>/lanes.json, default pi/zcode/glm-5.3,
                                     or <stateDir>/eye.json when set to "eye.json";
                                     advisory, runs only on green verdicts;
                                     defaults to ON when Lead sets a contract
                                     and the freshEyes lane is usable)
             [--no-fresh-eyes]       explicitly opt out of the fresh-eyes pass
                                     (leaves fresh-eyes OFF even when called by Lead)
             [--watch]               mark the watch pass ON for this task
                                     (dispatches through lanes.watch in
                                     <stateDir>/lanes.json, default pi/zcode/glm-5.3;
                                     record-only, one watch_written line
                                     after EVERY verdict)
             [--description <text>]  the task's assignment in the Owner's words —
                                     the driver's brief carries it (v0.0.6)
             [--reopen-if <text>]    repeatable condition under which the Peer
                                     should challenge or reopen the Contract
                                     (max 8 items, <= 240 chars each)
             [--skills <s1,s2,...>]  SKILL.md workflows the working agent must
                                     open first (v0.0.14) — the Lead mandates
                                     a method, not just an outcome; the
                                     driver's brief renders them at the top
             [--timeout-seconds <n>] Gate timeout in seconds (integer 60..3600;
                                     defaults to 900 seconds when omitted)

  integration  prepare | verify --sha <HEAD> --gate-file <path> | retry --project <slug>
               Prepare an isolated merge, verify its exact commit and settle pending approvals.
  accept     Accept one green attempt of a task (the Owner's act)
             accept <task> --attempt <n> [--by owner|supervisor|lead] [--ack-watch "<reason>"] [--project <slug>]
             --by names the accepting seat (v0.0.14): owner/supervisor are
             the unconditional override, lead accepts green + CONCERN-free;
             --ack-watch provides >= 10 non-whitespace chars to acknowledge a
             Watch soft-block (test-weakened >= 0.5 or secret-leak >= 0.5);
             --project (v0.0.89) pins the target Project when two Projects
             share a Task id

  close      Retire a superseded or split Task cleanly (v0.5.0, ADR 0054 §5):
             appends task_closed, cancels and archives the bound live Peer,
             archives the temporary Paseo workspace, and removes the Task
             worktree and factory/<task> branch. Never for work that should
             land — accept that instead. Refuses unknown, already-accepted,
             already-closed, and mid-gate Tasks, and any working-Agent seat.
             close --task <id> --reason "<text>" [--by owner|supervisor|lead]
                                   [--project <slug>]

  repoke     Spend the Task's one automatic re-poke on a stalled working
             Agent — or, with --message, deliver a Lead ruling directly
             into the live Peer session (ADR 0053 Decision 3). A
             message-bearing repoke is a live reconciliation turn: never
             capped by the one-per-task law, delivered prefixed with the
             task/disposition context and the updated Brief. Without
             --message the fixed Denial-stall continuation text is sent and
             the one spend applies verbatim.
             repoke --task <id> [--agent <id>] [--message "<ruling text>"]
                                     [--project <slug>]
             --agent resolves from the task's last agent-bearing ledger
             line when omitted; --project (v0.0.89) pins the target Project
             when two Projects share a Task id.

  notebook   Update the Project notebook through the plugin single writer
             (v0.5.0, ADR 0052 §1): the spool validates the content (both
             required headings — "## 1. Verification & Run Recipe" and
             "## 2. Recurrence Guard" — plus <= 80 lines, <= 4,096 UTF-8
             bytes, and <= 12 active Recurrence Guard rows) and persists
             <projectStateDir>/notebook.md in-process. OS-sandboxed Lead
             seats (codex Seatbelt) update the notebook without shell-
             writing <project-root>; over-limit or malformed content is
             refused with notebook-limit-exceeded / notebook-schema-invalid
             naming the exact counts — fold/graduate rows, the writer never
             truncates the bottom of the table.
             notebook (--content <text> | --file <path>) [--project <dir|slug>]

  run        Run contracted tasks' agents to verdict (the driver, v0.0.5):
             one agent per task on the daemon, watched to its verdict.
             run <task> [<task>…] [--provider <provider[/model]>]
             --provider is optional since v0.0.13: omitted reads the worker
             lane from <stateDir>/lanes.json (default pi/zcode/glm-5.3); an
             explicit --provider overrides the lane (ADR 0009 §3). Since
             v0.0.38 (ADR 0026 §3) the omitted path is Project-scoped: the
             first task's Contract.workspace (or the current working
             directory) resolves its Project, whose
             <stateDir>/projects/<slug>/lanes.json worker override is
             honored before the machine table.
             The task count is the parallelism ceiling (no --parallel knob);
             arity ≥ 2 requires scoped contracts. The driver creates the
             branch named after the task, submits one spawn request per task
             through the spool, and exits 0 only when every task ended green
             with zero refusals. Each agent's brief carries its contract's
             --description, when one was set.

  lanes      Inspect or set the Lane config (v0.0.13, ADR 0009 §3; the lead
             lane and --project arrive in v0.0.14, ADR 0010) — the one place
             every model-bearing role's provider/model is named: supervisor,
             lead, worker, watch, freshEyes (all defaulting to
             pi/zcode/glm-5.3). A lane is provider/model with both halves
             non-empty, or "eye.json" for freshEyes alone (the legacy direct
             HTTP config in <stateDir>/eye.json). A local read/write of
             <stateDir>/lanes.json — the plugin need not be running.
             lanes [get [<lane>]] [--project <dir>]
                                     print one lane, or all six when omitted;
                                     --project overlays the Project's
                                     <stateDir>/projects/<slug>/lanes.json
             lanes set <lane> <value> [--project <dir>]
                                      validate and write one lane into the
                                      machine file, or the Project's override
                                      file under --project (only the lanes
                                      ever named persist — a refused value
                                      writes nothing, exit 2)
             lanes reset --project <dir> [--json]
                                      (v0.0.38, ADR 0026 §2) remove the
                                      Project's override file so it inherits
                                      the machine-wide Lane config again, and
                                      clear its active Lane profile pointer

  profile    The Owner's Lane profile store (v0.0.38, ADR 0026 §2) — named
             6-lane tables saved in <stateDir>/profiles.json and applied
             Copy-on-Apply in one act. Zero built-ins: every profile is
             created here or on the Factory surface. A local read/write —
             the plugin need not be running.
             profile list [--project <dir>] [--json]
                                      every saved profile (sorted by name,
                                      then id); --project also reports the
                                      scope's active profile
             profile show <id> [--json]
                                      one profile's six lanes (the id or the
                                      exact name)
             profile save <id-or-name> [--name <label>] [--description <text>]
                          [--project <dir>] [--json]
                                      save the scope's current effective
                                      6-lane table (--project reads that
                                      Project's merged table) as a profile —
                                      a positional matching a saved profile's
                                      id or name UPDATES it, anything else is
                                      a new id ([a-z0-9][a-z0-9-_]{0,63},
                                      derived from --name when omitted)
             profile apply <id> [--project <dir> | --global] [--json]
                                      copy all six lanes into the Project's
                                      override file (--project) or the
                                      machine table (--global, the default)
                                      in one atomic write, recording the
                                      scope's active profile
             profile delete <id> [--json]
                                      remove the profile (a tombstone keeps
                                      the vault merge's deletion record);
                                      every scope pointer naming it goes

  lead       Schedule a Project's Lead handoff or dispatch into its mailbox.
             lead rotate --project <dir>   schedules an Owner-requested Handoff,
                                          waiting for unsettled Peers before
                                          extracting a handover and creating
                                          the successor. Submits through the
                                          spool; the plugin is the one daemon
                                          actor. --project is any directory
                                          inside the Project's repository.
             lead dispatch [--project <slug>] [--workspace <dir>] --message "<text>"
                                          (v0.0.20, ADR 0013 §4) queue one
                                          directive in the Project's Lead
                                          mailbox (<projectStateDir>/
                                          mailbox.jsonl): the plugin
                                          auto-ensures the Project's Lead
                                          seat, appends mail_queued, and
                                          delivers the batch when the Lead is
                                          idle — the mail holds (never lost)
                                          while the Lead runs. Exactly one
                                          target: the registry slug or a
                                          directory inside the Project's
                                          repository; the message may ride as
                                          one positional instead of --message.

  supervisor Seat-aware directive dispatch or Lead -> Supervisor reporting
             (v0.0.23, ADR 0015 §3/§5).
             supervisor dispatch [--project <slug>] [--workspace <dir>] [--allow-unregistered] (--message "<text>" | --message-stdin | --message-file <path>)
                                           route a directive into the Project's
                                           Supervisor mailbox (to="supervisor")
                                           when called from a normal chat, or
                                           transparently into Lead (to="lead")
                                           when called from Supervisor.
                                           --message-stdin and --message-file
                                           preserve multi-line, $, and backtick
                                           directives verbatim (mutually
                                           exclusive with --message and
                                           positional text).
                                           With --workspace from a normal chat the
                                           folder must be a registered Project:
                                           otherwise it exits 2 naming "project
                                           register" / "project list" and queues
                                           nothing. --allow-unregistered restores
                                           the legacy held dispatch (mail held for
                                           a Supervisor seated later).
             supervisor report [--project <slug>] [--workspace <dir>] (--message "<text>" | --message-stdin | --message-file <path>)
                                           queue a Lead wave-completion or
                                           escalation report in the Project's
                                           Supervisor mailbox (to="supervisor",
                                           from="lead", kind="report").

  project register
             Owner-only, idempotent: turn a folder into a registered factory
             Project. The plugin — never the CLI — writes the registration
             (single writer, ADR 0004): a non-Git folder is first bootstrapped
             (git init + an empty initial commit; the user home and the
             filesystem root are refused, ADR 0024), then the Project is
             registered; an already-registered Project is reported and nothing
             is written. The reply names the daemon home it was registered
             under (--home > $PASEO_HOME > ~/.paseo). Needs the plugin running:
             with it down the command exits 2 naming the recovery step.
             project register [--workspace <dir>] [--json] [--wait-secs <n>]
             --workspace defaults to the current directory (resolved up to its
             git root); --json prints {ok, slug, root, home, alreadyRegistered,
             bootstrapped}; failures exit 2 with "factory: <code>: <message>".

  project rotate
             Owner-only: replace a Project's seats with no handover (ADR 0060).
             The plugin archives the Lead, then the Supervisor, drops held mail
             and every handover record, and clears the seat bindings; the
             notebook, lanes, Ledger, open Tasks and worktrees stay. Refused
             peers-live while a Peer still holds an unsettled Task (nothing
             is touched): finish or close the Task, then run it again. The
             reply names the archived seats, the home, and the next step:
             open a New Chat with the \`Supervisor (Factory)\` profile at the
             Project root. Needs the plugin running (exit 2 otherwise).
             project rotate [--workspace <dir> | --project <slug>] [--json]
                            [--wait-secs <n>]
             with neither flag the single registered Project is rotated
             (several: exit 2 naming --project); --json prints {ok, project,
             root, home, archivedSeats, summary}; failures exit 2 with
             "factory: <code>: <message>" and the command to run next.

  reset      Owner-only clean-slate Project reset (v0.0.24, ADR 0015 §6):
             purges the Project's ledger events, task reports/worktrees, and
             per-Project state directory (<stateDir>/projects/<slug>/), and
             archives live worker/seat sessions unless --keep-seats is set.
             reset [--workspace <dir>] [--project <slug>] [--keep-seats]


  status     Print one line per task from the ledger — attempts, last verdict,
             attested sha (short), accepted, last fresh-eyes outcome, and the
             task's choke counts (permit asks allowed / denied, git refusals
             bound to the task) — plus a needs-human key when the Lead ever
             wrote one (v0.0.10: the glance's needs-human marker). A local read; the
             plugin need not be running. Since v0.0.89 each Project's ledger
             lives under <stateDir>/projects/<slug>/ledger.jsonl:
             --project <slug> reads that one Project, and unscoped every
             registered Project's rows render, each prefixed with its
             [<slug>] (Task ids are scoped per Project — two Projects may
             both run T-01); with no registered Project the legacy root
             ledger reads as before.
             status [--project <slug>]

  gate-queue Inspect or configure the daemon-wide Gate queue (ADR 0068, ADR 0075):
             gate-queue status [--json]
             gate-queue pause --confirm [--json]
             gate-queue resume [--json]
             gate-queue concurrency <n> [--json]  (integer >= 1)
             gate-queue cancel <queueId> --confirm [--note <text>] [--json]

  cost       Print the Cost read over the whole ledger (v0.0.8): one row per
             task — lane, attempts, wall (first spawn → last verdict,
             ts-derived), gate time (summed over attempts), and a cost cell
             with three honest states: the metered USD figure · "$0 marginal
             (subscription lane)" for the copilot lane, stated as a lane fact
             · "—" when capture ran but the lane reported nothing. Below the
             rows: per-lane totals (task count, median + total wall, metered
             dollars, unmetered rows) and the corpus count. Tasks no meter
             ever covered (pre-0.0.8) render duration-only — never a
             fabricated zero. Whole ledger always, no filters in v1. A local
             read; the plugin need not be running.

  project list [--json]
             Every registered Project — slug, root and the daemon home it
             belongs to — read locally from <stateDir>/projects/<slug>/
             project.json (only well-formed registrations count; the plugin
             need not be running, nothing is written). --json prints
             {"home": "<home>", "projects": [{"slug", "root", "home"}]}.

  product    Manage Multi-Repo Products (ADR 0085):
             product list [--json]
             product show <product> [--json]
             product create <name> [--slug <slug>] --primary <project> [--member <project>...] [--json]
             product add-member <product> --project <project> [--role <role>] [--depends-on <csv>] [--contract <csv>] [--json]
             product remove-member <product> --project <project> [--json]
             product set-contract <product> --project <project> [--role <role>] [--depends-on <csv>] [--contract <csv>] [--json]
             product set-primary <product> --project <project> [--json]
             product delete <product> [--json]
             product cancel-dispatch <product> <dispatchId> [--reason <text>] [--json]

  preflight [--workspace <dir>] [--door <path>] [--json]
             Consolidated local-only Mode A preflight, never prompts: runs the
             doctor check (CLI door + recorded plugin install + home +
             workspace resolution + registration) plus registered projects,
             recentCommits (git log --oneline -5 when resolved, []
             otherwise), and profileCount in one call. Exit 2 only when the
             CLI door or recorded plugin install is stale (or flags are bad).

  doctor [--workspace <dir>] [--door <path>] [--json]
             Local-only preflight, never prompts: the CLI door (this script, or
             the --door path a skill baked in) and the plugin install the home
             records — both flagged stale when missing (exit 2, with the
             repair command) — the home in effect and which rung chose it
             (--home | PASEO_HOME | default), the folder's slug (walking up to
             the git root), whether that Project is registered, and the next
             command to run. --json prints {ok, home, homeSource, cli{path,
             exists}, install{path, exists}, cwd, workspace{resolved, dir,
             root, slug | reason}, registered, next}.

  upgrade    preflight | apply | resume | restore [--project <registered-slug>]\n             [--transaction <id>] [--dry-run] — explicit Owner-only history maintenance.\n\n  vault      The Private vault's seven verbs (v0.0.21–v0.0.22, ADR 0014):
             status | hydrate | pull | push | seal | sync | import against the
             Owner's private GitHub repository. Every verb prints one JSON
             object on stdout — vault operations script and verify mechanically
             (spec §User Story 11; exit 0 on success, 2 on any failure). The
             work rides the CLI's own engine mirror (plugin/bin/vault.mjs —
             the CLIs import no src/ code, ADR 0004), pinned to the core
             engine by test/vault-cli.test.ts.

             vault status        the VaultStatusView as JSON: configured,
                                 repo, branch, nodeId, hasPassphrase,
                                 cloneExists, hydration/push stamps, the four
                                 shared-secret pills, hydratedApps, gh CLI
                                 readiness, error. A pure local read of
                                 <stateDir>/vault-config.json and the
                                 <paseoHome>/vault-runtime probes — the plugin
                                 need not be running
             vault sync [--repo <owner/repo>] [--branch <branch>] [--passphrase <pass>] [--overwrite-configs]
                                 one-command unified sync: pull remote into
                                 <paseoHome>/vault (provisioning via gh repo
                                 create --private when missing, or
                                 bootstrapping an empty remote), hydrate
                                 <paseoHome>/vault-runtime, materialize per-
                                 Project secrets and machine configs, reconcile
                                 multi-node ledgers, then collect local state
                                 and push any changes + ledger snapshots back
             vault import [--asc-key <path>] [--asc-key-id <id>] [--asc-issuer <id>] [--team-id <id>] [--gplay-key <path>] [--eye-config <path>] [--store-defaults <path>] [--app <key>] [--keystore <path>] [--store-pass <pass>] [--key-alias <alias>] [--env-local <path>] [--no-sync]
                                 stage shared credentials (ASC .p8 + Key ID /
                                 Issuer ID, Google Play service account JSON,
                                 eye.json) and/or per-app signing & env (Android
                                 release.keystore + signing.json, .env.local)
                                 into <paseoHome>/vault-runtime, rebuild
                                 env.json, materialize into registered Projects,
                                 and run a full vault sync unless --no-sync is
                                 set
             vault hydrate [--repo <owner/repo>] [--ref <ref>] [--merge-ledgers] [--overwrite-configs] [--runtime-only] [--project <dir>] [--app <key>]
                                 Direct hydrate (zero-clone): stream the repo
                                 tarball through the machine's gh api
                                 session, unseal envelopes in memory, write
                                 <paseoHome>/vault-runtime/ (0o600 under
                                 secrets/) plus the env.json pointer index,
                                 and materialize per-Project secrets and
                                 machine configs (--overwrite-configs replaces
                                 existing lanes.json / profiles.json files;
                                 --merge-ledgers reconciles multi-node ledgers;
                                 --runtime-only updates vault-runtime/ and
                                 env.json atomically without touching daemon
                                 locks or plugin-state/; --project <dir>
                                 materializes only that git checkout, with
                                 optional --app <key> canonical override)
                                 — no .git checkout is left behind. --repo
                                 defaults to the saved config's repo (and on
                                 a home with no saved config it is persisted
                                 as the config of record, unless --runtime-only
                                 is set), --ref to the configured branch (main);
                                 a locked (aes-256-gcm) envelope unseals through
                                 FACTORY_VAULT_PASSPHRASE or the saved config
             vault pull [--merge-ledgers] [--overwrite-configs]
                                 Vault pull: clone (or git pull --rebase
                                 --autostash, or empty-remote bootstrap)
                                 <paseoHome>/vault from the configured repo,
                                 hydrate the runtime tree from the checkout,
                                 materialize per-app secrets into registered
                                 Projects and machine configs into <stateDir>
                                 (--overwrite-configs replaces existing files),
                                 and reconcile multi-node ledgers when
                                 --merge-ledgers is passed
             vault push [--include-ledger]
                                 collect local machine configs (lanes.json,
                                 profiles.json), registered
                                 Project .store-release/manifest.json files,
                                 and sealed eye.json, package
                                 <paseoHome>/vault-runtime back into the vault
                                 checkout under the re-seal law (a checkout
                                 path holding an envelope never receives raw
                                 plaintext back — unchanged content keeps the
                                 sealed bytes, changed content re-seals;
                                 env.json, the machine-local pointer, never
                                 rides), commit and push — a commit only when
                                 something changed, never an empty one.
                                 --include-ledger also snapshots the global
                                 ledger and every registered Project ledger
                                 under state/nodes/<nodeId>/
             vault seal <file> --to <vaultPath> [--passphrase <pass>]
                                 seal one local file into the runtime tree at
                                 <paseoHome>/vault-runtime/<vaultPath> —
                                 "vault push" publishes it from there.
                                 Without --passphrase: the zero-passphrase
                                 "obfuscated" envelope (the GitHub
                                 secret-scanning shield — hydrate unseals it
                                 with no prompt). With one: aes-256-gcm,
                                 which hydrate opens via
                                 FACTORY_VAULT_PASSPHRASE or the saved config
             vault keystore-writeback --project <dir> --keystore <path> [--keystore-properties <path>] [--app <key>] [--store-pass <pass>] [--key-pass <pass>] [--key-alias <alias>] [--no-sync]
                                 write back a generated Day-0 Android upload
                                 keystore into Private vault (sealed on remote),
                                 materialize into <project-root>, and register
                                 .git/info/exclude + .worktreeinclude
             vault store-note --file <path> [--app <key>] [--no-sync]
                                 write store-memory/lessons.md (<= 120 lines) or
                                 store-memory/apps/<key>.md read-only (0o400)
                                 and push to Private vault unless --no-sync

options:
  --home <paseoHome>   daemon home (default: $PASEO_HOME or ~/.paseo)
  --wait-secs <n>      how long to wait for the plugin's reply (default: 60)

attribution (v0.0.9): contract and accept stamp who submitted — the
  shell's $PASEO_AGENT_ID when the daemon env carries one (the delegated
  Owner seat), else "owner" (the human path). The stamp rides the spool
  request onto the ledger line (by: on contract_set, accepted_by: on
  attempt_accepted). Since v0.0.14 "accept --by owner|supervisor|lead" is
  the one flag that overrides the stamp — the acceptance authority seats
  (ADR 0010 §3); "lead" is judged at the factory, not trusted from here.`;

const DEFAULT_WAIT_SECS = 60;
/** `project register` answers a person at a terminal: a plugin that is down is reported after 30s, not 60. */
const REGISTER_WAIT_SECS = 30;

/**
 * The acceptance authority seats (v0.0.14, ADR 0010 §3): `owner` and
 * `supervisor` are the unconditional override, `lead` the intermediate
 * acceptance the factory judges (green + CONCERN-free + not escalated).
 */
const ACCEPT_SEATS = ["owner", "supervisor", "lead"];

/**
 * The v0.0.9 attribution stamp (ADR 0006): the submitting shell's identity —
 * the daemon injects PASEO_AGENT_ID into agent shells, so the delegated Owner
 * seat names itself; every other shell is the human path, `owner`. A blank
 * env value counts as absent (the spool refuses an empty stamp). Both paths
 * stamp; there is no flag to override it.
 */
const stampedAgent = typeof process.env.PASEO_AGENT_ID === "string" ? process.env.PASEO_AGENT_ID.trim() : "";
const stampedCorrelation =
  typeof process.env.PASEO_FACTORY_CORRELATION === "string" ? process.env.PASEO_FACTORY_CORRELATION.trim() : "";
const submitter = stampedAgent !== "" ? stampedAgent : stampedCorrelation !== "" ? stampedCorrelation : "owner";
const stampedSeat = stampedSeatFromEnv();

/** Pipe writes are asynchronous: immediate process.exit can truncate large machine-readable output. */
async function writeJsonAndExit(value, code = 0) {
  await new Promise((resolve, reject) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`, (error) => error ? reject(error) : resolve()));
  process.exit(code);
}

function fail(message) {
  console.error(`factory: ${message}\n\n${usage}`);
  process.exit(2);
}

// Split the global --home (and its value) out of argv, leaving the subcommand
// and its own options behind.
const argv = process.argv.slice(2);
let homeFlag;
const rest = [];
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--home") {
    if (i + 1 >= argv.length) fail("--home needs a value");
    homeFlag = argv[++i];
  } else if (typeof arg === "string" && arg.startsWith("--home=")) {
    homeFlag = arg.slice("--home=".length);
  } else {
    rest.push(arg);
  }
}

const command = rest.shift();
if (command === "--help" || command === "help" || command === undefined) {
  console.log(usage);
  process.exit(command === undefined ? 2 : 0);
}

const home = resolveHome(homeFlag);
const stateDir = stateDirFor(home);
const spoolRoot = spoolRootFor(stateDir);
/** The copy-pasteable `factory` prefix every recovery hint prints — `--home` named (and quoted) only when the Owner passed one. */
const factoryCmd = homeFlag === undefined ? "factory" : `factory --home "${home}"`;

function parseCommandOptions(spec) {
  try {
    return parseArgs({ strict: true, args: rest, options: spec, allowPositionals: true });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

if (command === "transcript") {
  const parsed = parseCommandOptions({ project: { type: "string" }, format: { type: "string" }, out: { type: "string" }, "conversations-dir": { type: "string" } });
  if (parsed.positionals.length !== 1) die("transcript requires one agent id, conversation id, supervisor, or lead");
  const format = parsed.values.format ?? "md";
  if (format !== "md" && format !== "html") die("transcript --format must be md or html");
  try {
    const { antigravityTranscript } = await import("./agy-transcript.mjs");
    const output = antigravityTranscript({ home, target: parsed.positionals[0], project: parsed.values.project, conversationsDir: parsed.values["conversations-dir"], format });
    if (parsed.values.out) writeFileSync(resolvePath(parsed.values.out), output, { mode: 0o600 });
    else await new Promise((resolve, reject) => process.stdout.write(output, error => error ? reject(error) : resolve()));
    process.exit(0);
  } catch (error) { die(`transcript: ${error instanceof Error ? error.message : String(error)}`); }
}

function waitSeconds(parsed, defaultSecs = DEFAULT_WAIT_SECS) {
  const raw = parsed.values["wait-secs"];
  if (raw === undefined) return defaultSecs;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) fail("--wait-secs must be a positive number");
  return n;
}

// No reply from the plugin: withdraw the request so it cannot surprise-apply on a
// later plugin start. The plugin may still have picked it up just before the
// unlink, so the message never claims nothing happened — `mayHave` says what to
// confirm, `then` what to run once Paseo Desktop is up. Always exits 2.
function withdrawUnansweredRequest(spoolRoot, id, { home, waitSecs, mayHave, then }) {
  try { unlinkSync(join(spoolRoot, "requests", `${id}.json`)); } catch { /* already picked up or gone */ }
  console.error(
    `factory: the paseo-factory plugin is not running — no reply from the plugin for home ${home} after ${waitSecs}s. ` +
      `The request was withdrawn, but a plugin that picked it up a moment ago may still have ${mayHave}\n` +
      `Start Paseo Desktop with the paseo-factory plugin enabled (for a remote machine pass --home <that machine's paseo home>), then ${then}`,
  );
  process.exit(2);
}

async function roundTrip(request, waitSecs) {
  const payload = {
    ...request,
    ...(request.submitter === undefined ? { submitter } : {}),
    ...(stampedSeat === undefined || request.seat !== undefined ? {} : { seat: stampedSeat }),
  };
  submit(spoolRoot, payload);
  const reply = await awaitReply(spoolRoot, payload.id, waitSecs * 1000);
  if (reply === null) {
    // The stop-on-timeout instruction (v0.0.31, ADR 0017 §6): the single
    // deduplicated request stays durably queued in spool/requests/ — reloading
    // the plugin resumes the pipeline — so the caller must stop retrying and
    // end its turn immediately.
    console.error(
      `factory: No reply from the factory plugin after ${waitSecs}s (request ${payload.id} remains queued in spool/requests/). ` +
        `The paseo-factory plugin may be stopped — DO NOT retry or call this tool again; end your turn immediately so the plugin can process the queued request when reloaded.`,
    );
    process.exit(2);
  }
  if (!reply.ok) {
    // The refusal's code rides the line (the driver's own refusal-log law):
    // a `lead-accept-refused` reads as itself at the terminal, not as prose.
    console.error(`factory: ${reply.code}: ${reply.message}`);
    process.exit(2);
  }
  return reply;
}

if (command === "upgrade") {
  const parsed = parseCommandOptions({ project: { type: "string" }, transaction: { type: "string" }, "dry-run": { type: "boolean" }, "wait-secs": { type: "string" } });
  const action = parsed.values["dry-run"] ? "preflight" : parsed.positionals[0] ?? "preflight";
  if (!["preflight", "apply", "resume", "restore"].includes(action) || parsed.positionals.length > 1) fail("upgrade: use preflight | apply | resume | restore [--project <registered-slug>] [--transaction <id>]");
  if ((action === "resume" || action === "restore") && parsed.values.transaction === undefined) fail("upgrade: --transaction <id> is required");
  const input = { action, ...(parsed.values.project === undefined ? {} : { projectSlug: parsed.values.project }), ...(parsed.values.transaction === undefined ? {} : { transactionId: parsed.values.transaction }) };
  if (action === "preflight") {
    const { preflightUpgrade } = await import("./history-upgrade.mjs");
    try { const result = preflightUpgrade(stateDir, input); await writeJsonAndExit(result, result.ok ? 0 : 2); }
    catch (error) { console.error(`factory: upgrade preflight: ${error.message}`); process.exit(2); }
  }
  const reply = await roundTrip({ id: randomId(), kind: "upgrade", ...input }, waitSeconds(parsed, 120));
  if (!reply.ok) { console.error(`factory: ${reply.code}: ${reply.message}`); process.exit(2); }
  await writeJsonAndExit(reply.upgrade);
}

if (command === "open-design") {
  const { openDesignCommand } = await import("./open-design.mjs");
  try {
    const parsed = rest[0] === "od" ? null : parseCommandOptions({ dir: { type: "string" } });
    const result = await openDesignCommand(rest[0], parsed?.values.dir ?? "", rest.slice(1));
    if (result.data !== null) await writeJsonAndExit(result.data, result.code);
    process.exit(result.code);
  } catch (error) { console.error(String(error)); process.exit(2); }
}

if (command === "helper-mcp") {
  const { helperMcpCommand } = await import("./helper-mcp.mjs");
  try {
    const code = await helperMcpCommand(rest, { stateDir });
    process.exit(code);
  } catch (error) {
    console.error(`factory: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}

if (command === "contract") {
  const parsed = parseCommandOptions({
    task: { type: "string" },
    workspace: { type: "string" },
    gate: { type: "string" },
    artifact: { type: "string" },
    scope: { type: "string" },
    skills: { type: "string" },
    "fresh-eyes": { type: "boolean", default: false },
    "no-fresh-eyes": { type: "boolean", default: false },
    watch: { type: "boolean", default: false },
    description: { type: "string" },
    outcome: { type: "string" },
    invariants: { type: "string" },
    exclusions: { type: "string" },
    verification: { type: "string" },
    "reopen-if": { type: "string", multiple: true },
    "ref-task": { type: "string", multiple: true },
    "gate-tier": { type: "string" },
    disposition: { type: "string" },
    "reset-peer": { type: "boolean", default: false },
    "timeout-seconds": { type: "string" },
    project: { type: "string" },
    "wait-secs": { type: "string" },
  });
  const v = parsed.values;
  if (typeof v.task !== "string") fail("contract: --task is required");
  if (typeof v.workspace !== "string") fail("contract: --workspace is required");
  if (v["fresh-eyes"] && v["no-fresh-eyes"]) fail("contract: pass either --fresh-eyes or --no-fresh-eyes, not both");
  if (typeof v.description === "string" && v.description.trim() === "") {
    fail("contract: --description must be a non-empty text — omit it when the task has no assignment text");
  }
  let reopenConditions;
  if (Array.isArray(v["reopen-if"]) && v["reopen-if"].length > 0) {
    reopenConditions = v["reopen-if"].map((item) => {
      const trimmed = typeof item === "string" ? item.trim() : "";
      if (trimmed === "") fail("contract: --reopen-if must be a non-empty text");
      return trimmed;
    });
  }
  let referenceTasks;
  if (Array.isArray(v["ref-task"]) && v["ref-task"].length > 0) {
    referenceTasks = v["ref-task"].map((item) => {
      const trimmed = typeof item === "string" ? item.trim() : "";
      if (trimmed === "") fail("contract: --ref-task must be a non-empty task id");
      return trimmed;
    });
  }
  if (v.disposition !== undefined && !["engineer", "designer", "architect", "reviewer", "scout"].includes(v.disposition)) {
    fail("contract: --disposition must be one of engineer|designer|architect|reviewer|scout — omit it for the engineer default");
  }
  if (v["gate-tier"] !== undefined && v["gate-tier"] !== "wave" && v["gate-tier"] !== "checkpoint") {
    fail('contract: --gate-tier must be "wave" or "checkpoint"');
  }
  let timeoutSeconds;
  if (v["timeout-seconds"] !== undefined) {
    const rawTimeout = v["timeout-seconds"].trim();
    if (!/^\d+$/.test(rawTimeout)) {
      fail("contract: --timeout-seconds must be an integer between 60 and 3600");
    }
    const parsedTimeout = Number(rawTimeout);
    if (!Number.isSafeInteger(parsedTimeout) || parsedTimeout < 60 || parsedTimeout > 3600) {
      fail("contract: --timeout-seconds must be an integer between 60 and 3600");
    }
    timeoutSeconds = parsedTimeout;
  }
  // ADR 0054 §2: --gate is the engineer disposition's requirement; the
  // read-only three (scout|architect|reviewer) may omit it (default "").
  const gateOptional = ["architect", "reviewer", "scout"].includes(v.disposition ?? "");
  if (typeof v.gate !== "string" && !gateOptional) {
    fail("contract: --gate is required for writable dispositions (engineer|designer) — the read-only dispositions (scout|architect|reviewer) may omit it");
  }
  if (parsed.positionals.length > 0) fail(`contract: unexpected positional "${parsed.positionals[0]}"`);

  const request = {
    id: randomId(),
    kind: "contract",
    task: v.task,
    workspace: resolvePath(v.workspace), // fixed, absolute — the agent never picks a cwd
    gate: typeof v.gate === "string" ? v.gate : "",
    ...(typeof v.artifact === "string" ? { artifact: v.artifact } : {}),
    ...(v.scope === undefined
      ? {}
      : { scope: v.scope.split(",").map((s) => s.trim()).filter((s) => s !== "") }),
    ...(v.skills === undefined
      ? {}
      : { skills: v.skills.split(",").map((s) => s.trim()).filter((s) => s !== "") }),
    ...(v["fresh-eyes"] ? { freshEyes: true } : v["no-fresh-eyes"] ? { freshEyes: false } : {}),
    ...(v.watch ? { watch: true } : {}),
    ...(v.description === undefined ? {} : { description: v.description }),
    // The structured 4-Part Brief fields (ADR 0054 §1) — the factory
    // synthesizes the canonical 4-section Brief when --description is omitted.
    ...(typeof v.outcome === "string" && v.outcome.trim() !== "" ? { outcome: v.outcome } : {}),
    ...(typeof v.invariants === "string" && v.invariants.trim() !== "" ? { invariants: v.invariants } : {}),
    ...(typeof v.exclusions === "string" && v.exclusions.trim() !== "" ? { exclusions: v.exclusions } : {}),
    ...(typeof v.verification === "string" && v.verification.trim() !== "" ? { verification: v.verification } : {}),
    ...(reopenConditions === undefined ? {} : { reopenConditions }),
    ...(referenceTasks === undefined ? {} : { referenceTasks }),
    ...(v["gate-tier"] === undefined ? {} : { gateTier: v["gate-tier"] }),
    // ADR 0053 §1/§3: the Peer's disposition and the explicit reset — a
    // re-contract preserves the live Peer unless --reset-peer is passed.
    ...(v.disposition === undefined ? {} : { disposition: v.disposition }),
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    ...(v["reset-peer"] ? { resetPeer: true } : {}),
    // v0.0.89 (ADR 0045 §1): the explicit target Project — the router's
    // top-priority context. Usually redundant (the workspace resolves it);
    // it pins the target when two Projects share a Task id.
    ...(typeof v.project === "string" && v.project.trim() !== "" ? { projectSlug: v.project.trim() } : {}),
    submitter,
  };
  const reply = await roundTrip(request, waitSeconds(parsed));
  console.log(`factory: ${reply.summary}`);
  process.exit(0);
}

if (command === "integration") {
  const parsed = parseCommandOptions({project:{type:"string"},sha:{type:"string"},"gate-file":{type:"string"},"wait-secs":{type:"string"}});
  const action = parsed.positionals[0];
  const projectSlug = parsed.values.project;
  if (!projectSlug || !["prepare","verify","retry"].includes(action) || parsed.positionals.length !== 1)
    fail("integration: specify prepare, verify or retry and --project <slug>");
  const sha = parsed.values.sha;
  const file = parsed.values["gate-file"];
  if (action === "verify" && (!file || !/^[0-9a-f]{40,64}$/.test(sha ?? ""))) fail("verify requires --gate-file and --sha <full revision>");
  const gate = action === "verify" ? readFileSync(file,"utf8").trim() : undefined;
  if (gate === "") fail("empty checkpoint");
  const reply = await roundTrip({id:randomId(),kind:"integration",action,projectSlug,sha,gate},waitSeconds(parsed,180));
  console.log(reply.summary);
  process.exit(0);
}

if (command === "accept") {
  const parsed = parseCommandOptions({
    attempt: { type: "string" },
    by: { type: "string" },
    "ack-watch": { type: "string" },
    project: { type: "string" },
    "wait-secs": { type: "string" },
  });
  const task = parsed.positionals[0];
  if (task === undefined) fail("accept: a task id is required (factory accept <task> --attempt <n> [--by owner|supervisor|lead])");
  if (parsed.positionals.length > 1) fail(`accept: unexpected positional "${parsed.positionals[1]}"`);
  const attempt = Number(parsed.values.attempt);
  if (!Number.isInteger(attempt) || attempt < 1) fail("accept: --attempt must be a positive integer");
  // The acceptance authority seats (v0.0.14, ADR 0010 §3): the flag claims
  // one explicitly; without it the shell's own stamp rides (the v0.0.9 law —
  // the delegated agent's id or "owner").
  let by;
  if (parsed.values.by !== undefined) {
    if (!ACCEPT_SEATS.includes(parsed.values.by)) {
      fail(`accept: --by must be one of owner|supervisor|lead — got "${parsed.values.by}"`);
    }
    by = parsed.values.by;
  }
  const acknowledgeWatch = parsed.values["ack-watch"];
  // v0.0.89: the explicit target Project (ADR 0045 §1) — the router's
  // top-priority context when two Projects share a Task id.
  const projectSlug =
    typeof parsed.values.project === "string" && parsed.values.project.trim() !== ""
      ? parsed.values.project.trim()
      : undefined;

  const reply = await roundTrip(
    {
      id: randomId(),
      kind: "accept",
      task,
      attempt,
      submitter,
      ...(by === undefined ? {} : { by }),
      ...(acknowledgeWatch === undefined ? {} : { acknowledgeWatch }),
      ...(projectSlug === undefined ? {} : { projectSlug }),
    },
    waitSeconds(parsed),
  );
  console.log(`factory: ${reply.summary}`);
  process.exit(0);
}

if (command === "close") {
  const parsed = parseCommandOptions({
    task: { type: "string" },
    reason: { type: "string" },
    by: { type: "string" },
    project: { type: "string" },
    "wait-secs": { type: "string" },
  });
  const v = parsed.values;
  if (typeof v.task !== "string" || v.task.trim() === "") fail("close: --task is required (factory close --task <id> --reason \"<text>\")");
  if (typeof v.reason !== "string" || v.reason.trim() === "") fail("close: --reason is required — the ledger keeps the one sentence that says why the Task retired");
  if (parsed.positionals.length > 0) fail(`close: unexpected positional "${parsed.positionals[0]}"`);
  // The accepting seats' law verbatim (v0.0.14): the flag claims a seat
  // explicitly; without it the shell's own stamp rides the close.
  let by;
  if (v.by !== undefined) {
    if (!ACCEPT_SEATS.includes(v.by)) {
      fail(`close: --by must be one of owner|supervisor|lead — got "${v.by}"`);
    }
    by = v.by;
  }
  const projectSlug =
    typeof v.project === "string" && v.project.trim() !== ""
      ? v.project.trim()
      : undefined;

  const reply = await roundTrip(
    { id: randomId(), kind: "close", task: v.task, reason: v.reason, submitter, ...(by === undefined ? {} : { by }), ...(projectSlug === undefined ? {} : { projectSlug }) },
    waitSeconds(parsed),
  );
  console.log(`factory: ${reply.summary}`);
  process.exit(0);
}

if (command === "repoke") {
  const parsed = parseCommandOptions({
    task: { type: "string" },
    agent: { type: "string" },
    message: { type: "string" },
    project: { type: "string" },
    "wait-secs": { type: "string" },
  });
  const v = parsed.values;
  const task = typeof v.task === "string" ? v.task.trim() : "";
  if (task === "") fail("repoke: --task is required");
  if (parsed.positionals.length > 0) fail(`repoke: unexpected positional "${parsed.positionals[0]}"`);
  // ADR 0053 Decision 3: the ruling rides only as a non-empty text — the
  // contract --description precedent; omit it for the Denial-stall continuation.
  if (typeof v.message === "string" && v.message.trim() === "") {
    fail("repoke: --message must be a non-empty ruling text — omit it when spending the Denial-stall continuation");
  }
  // The target: explicit --agent, else the task's last agent-bearing ledger
  // line (the bridge's resolution chain, on the same local read the status
  // rows use), else the task-named fallback the factory still judges.
  let agent = typeof v.agent === "string" && v.agent.trim() !== "" ? v.agent.trim() : undefined;
  const projectSlug = typeof v.project === "string" && v.project.trim() !== "" ? v.project.trim() : undefined;
  if (agent === undefined) {
    const readOne = (ledgerPath) => {
      const read = readLedgerEvents(ledgerPath);
      if (read.failed !== undefined || read.corrupt !== undefined || read.missing) return [];
      return read.events;
    };
    const streams = projectSlug !== undefined
      ? [readOne(join(stateDir, "projects", projectSlug, "ledger.jsonl"))]
      : [
          readOne(join(stateDir, "ledger.jsonl")),
          ...registeredProjectSlugs(stateDir).map((slug) => readOne(join(stateDir, "projects", slug, "ledger.jsonl"))),
        ];
    outer: for (const events of streams) {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const evt = events[i];
        if (evt.task === task && typeof evt.agent === "string" && evt.agent.trim() !== "") {
          agent = evt.agent.trim();
          break outer;
        }
      }
    }
  }
  if (agent === undefined) agent = `agent-${task}`;
  const reply = await roundTrip(
    {
      id: randomId(),
      kind: "repoke",
      task,
      agent,
      ...(v.message === undefined ? {} : { message: v.message }),
      ...(projectSlug === undefined ? {} : { projectSlug }),
    },
    waitSeconds(parsed),
  );
  console.log(`factory: ${reply.summary}`);
  process.exit(0);
}

if (command === "notebook") {
  const parsed = parseCommandOptions({
    content: { type: "string" },
    file: { type: "string" },
    project: { type: "string" },
    "wait-secs": { type: "string" },
  });
  const v = parsed.values;
  if (parsed.positionals.length > 0) fail(`notebook: unexpected positional "${parsed.positionals[0]}"`);
  if ((v.content === undefined) === (v.file === undefined)) {
    fail("notebook: pass exactly one of --content <text> or --file <path> (the full notebook text)");
  }
  let content;
  if (v.file !== undefined) {
    try {
      content = readFileSync(resolvePath(v.file), "utf8");
    } catch (error) {
      fail(`notebook: cannot read --file ${v.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    content = v.content;
  }
  // The Lead's single-writer door (v0.5.0, ADR 0052 §1): the content goes to
  // the plugin's spool writer, which validates and persists
  // <projectStateDir>/notebook.md in-process — the CLI (and the OS-sandboxed
  // Lead seat behind it) never writes the notebook itself.
  let projectSlug;
  let projectRoot;
  if (typeof v.project === "string" && v.project.trim() !== "") {
    const target = v.project.trim();
    if (target.includes("/") || existsSync(resolvePath(target))) {
      const resolved = resolveProjectSlug("notebook", target);
      projectSlug = resolved.slug;
      projectRoot = resolved.root;
    } else {
      projectSlug = target;
    }
  }
  const reply = await roundTrip(
    {
      id: randomId(),
      kind: "notebook",
      content,
      ...(projectSlug === undefined ? {} : { projectSlug }),
      ...(projectRoot === undefined ? {} : { projectRoot }),
    },
    waitSeconds(parsed),
  );
  console.log(`factory: ${reply.summary}`);
  process.exit(0);
}

if (command === "lanes") {
  const parsed = parseCommandOptions({ project: { type: "string" }, json: { type: "boolean" } });
  const sub = parsed.positionals[0] ?? "get";

  // v0.0.14 (ADR 0010 §5): --project <dir> resolves the directory's canonical
  // Project and targets its override file — get merges it over the machine
  // table, set writes into it alone, reset (v0.0.38) removes it.
  let projectSlug;
  if (typeof parsed.values.project === "string") {
    const resolved = resolveProjectSlug("lanes", parsed.values.project);
    projectSlug = resolved.slug;
  }

  if (sub === "get") {
    if (parsed.values.json) fail("lanes get: --json is not a get option");
    if (parsed.positionals.length > 2) fail(`lanes get: unexpected positional "${parsed.positionals[2]}"`);
    const lanes = loadLanes(stateDir, projectSlug);
    if (!lanes.ok) fail(`lanes: ${lanes.reason}`);
    const wanted = parsed.positionals[1];
    if (wanted !== undefined) {
      if (wanted === "disposition.fallbackToWorker") {
        console.log(`disposition.fallbackToWorker=${lanes.dispositionFallbackToWorker}`);
        process.exit(0);
      }
      if (wanted.startsWith("disposition.")) {
        const key = wanted.slice("disposition.".length);
        if (!DISPOSITION_LANE_KEYS.includes(key)) {
          fail(`lanes: unknown disposition lane "${key}" — the dispositions are ${DISPOSITION_LANE_KEYS.join(", ")}`);
        }
        console.log(`${wanted}=${lanes.dispositionLanes[key] ?? "inherit"}`);
        process.exit(0);
      }
      if (!LANE_NAMES.includes(wanted)) {
        fail(`lanes: unknown lane "${wanted}" — the lanes are ${LANE_NAMES.join(", ")}, disposition.<${DISPOSITION_LANE_KEYS.join("|")}>, disposition.fallbackToWorker`);
      }
      console.log(`${wanted}=${lanes.lanes[wanted]}`);
      process.exit(0);
    }
    for (const name of LANE_NAMES) {
      console.log(`${name}=${lanes.lanes[name]}`);
    }
    for (const key of DISPOSITION_LANE_KEYS) {
      const value = lanes.dispositionLanes[key];
      if (value !== undefined) console.log(`disposition.${key}=${value}`);
    }
    if (lanes.dispositionFallbackToWorker === false) {
      console.log("disposition.fallbackToWorker=false");
    }
    process.exit(0);
  }

  if (sub === "set") {
    if (parsed.values.json) fail("lanes set: --json is not a set option");
    const lane = parsed.positionals[1];
    const value = parsed.positionals[2];
    if (parsed.positionals.length !== 3) fail("lanes set: exactly two arguments — factory lanes set <lane> <value> [--project <dir>]");
    if (lane === "disposition.fallbackToWorker") {
      if (value !== "true" && value !== "false") {
        fail(`lanes set: disposition.fallbackToWorker must be "true" or "false"`);
      }
      const saved = saveDispositionLanes(stateDir, { fallbackToWorker: value === "true" }, projectSlug);
      if (!saved.ok) fail(`lanes set: ${saved.reason}`);
      console.log(`factory: disposition.fallbackToWorker=${saved.dispositionFallbackToWorker} (lanes.json updated)`);
      process.exit(0);
    }
    if (lane.startsWith("disposition.")) {
      const key = lane.slice("disposition.".length);
      if (!DISPOSITION_LANE_KEYS.includes(key)) {
        fail(`lanes set: unknown disposition lane "${key}" — the dispositions are ${DISPOSITION_LANE_KEYS.join(", ")}`);
      }
      const nextValue = value === "inherit" || value === "clear" ? null : value;
      const saved = saveDispositionLanes(stateDir, { lanes: { [key]: nextValue } }, projectSlug);
      if (!saved.ok) fail(`lanes set: ${saved.reason}`);
      console.log(`factory: ${lane}=${saved.dispositionLanes[key] ?? "inherit"} (lanes.json updated)`);
      process.exit(0);
    }
    if (!LANE_NAMES.includes(lane)) {
      fail(`lanes set: unknown lane "${lane}" — the lanes are ${LANE_NAMES.join(", ")}, disposition.<${DISPOSITION_LANE_KEYS.join("|")}>, disposition.fallbackToWorker`);
    }
    const saved = saveLanes(stateDir, { [lane]: value }, projectSlug);
    if (!saved.ok) fail(`lanes set: ${saved.reason}`);
    console.log(`factory: ${lane}=${saved.lanes[lane]} (lanes.json updated)`);
    process.exit(0);
  }

  if (sub === "reset") {
    // v0.0.38 (ADR 0026 §2): the Reset to Machine Default act — remove the
    // Project's override file so it inherits the machine-wide table again,
    // and clear the scope's active Lane profile pointer.
    if (parsed.positionals.length > 1) fail(`lanes reset: unexpected positional "${parsed.positionals[1]}"`);
    if (typeof parsed.values.project !== "string" || parsed.values.project.trim() === "") {
      fail("lanes reset: --project <dir> is required — any directory inside the Project's repository");
    }
    const reset = resetProjectLanes(stateDir, projectSlug);
    if (!reset.ok) fail(`lanes reset: ${reset.reason}`);
    if (parsed.values.json) {
      await writeJsonAndExit({ ok: true, project: projectSlug, lanes: reset.lanes, removed: reset.removed });
    }
    console.log(
      reset.removed
        ? `factory: project ${projectSlug} lanes reset to machine default (${reset.lanes.worker} worker stands)`
        : `factory: project ${projectSlug} had no lane override — the machine table already stands (${reset.lanes.worker} worker)`,
    );
    process.exit(0);
  }

  fail(`lanes: unknown subcommand "${sub}" — use "lanes [get [<lane>] | set <lane> <value>] [--project <dir>]" or "lanes reset --project <dir>"`);
}

/**
 * Resolves a --project <dir> flag to its canonical Project slug — the lanes
 * and profile commands' one shared door (v0.0.14 / v0.0.38). A directory git
 * cannot answer for is a named refusal (exit 2), never a guess.
 */
function resolveProjectSlug(commandName, projectDir) {
  const project = resolveProject(resolvePath(projectDir));
  if (!project.ok) {
    fail(`${commandName}: --project ${projectDir} does not resolve to a git repository — ${project.reason}`);
  }
  return { slug: project.slug, root: project.root };
}

/**
 * Every registered Project's slug (v0.0.89, ADR 0045 §1) — the durable
 * `<stateDir>/projects/<slug>/project.json` registry, read locally through
 * project-read.mjs (the CLIs import no src/ code, ADR 0004). Slug order; an
 * unreadable entry names no Project.
 */
function registeredProjectSlugs(stateDir) {
  return readProjectRegistrations(stateDir).map((registration) => registration.slug);
}

if (command === "profile") {
  // v0.0.38 (ADR 0026 §2): the Owner's Lane profile store — a local
  // read/write of <stateDir>/profiles.json (the plugin need not be running),
  // the same file the Factory surface's profiles.* RPCs edit. Copy-on-Apply:
  // applying writes all six lanes into the target scope in one atomic save.
  const parsed = parseCommandOptions({
    project: { type: "string" },
    name: { type: "string" },
    description: { type: "string" },
    global: { type: "boolean" },
    json: { type: "boolean" },
  });
  const sub = parsed.positionals[0];
  const values = parsed.values;
  const refuseOptions = (verb, allowed) => {
    for (const key of Object.keys(values)) {
      if (!allowed.includes(key)) fail(`profile ${verb}: --${key} is not a ${verb} option`);
    }
  };
  /** The profile JSON the CLI emits — description null when never set (the view's shape). */
  const profileJson = (profile) => ({
    id: profile.id,
    name: profile.name,
    description: typeof profile.description === "string" ? profile.description : null,
    lanes: profile.lanes,
    ...(profile.dispositionLanes !== undefined ? { dispositionLanes: profile.dispositionLanes } : {}),
    ...(profile.dispositionFallbackToWorker !== undefined ? { dispositionFallbackToWorker: profile.dispositionFallbackToWorker } : {}),
    updatedAt: profile.updatedAt,
  });

  if (sub === "list") {
    refuseOptions("list", ["project", "json"]);
    if (parsed.positionals.length > 1) fail(`profile list: unexpected positional "${parsed.positionals[1]}"`);
    const listed = listLaneProfiles(stateDir);
    if (!listed.ok) fail(`profile list: ${listed.reason}`);
    let scopeActive;
    if (typeof values.project === "string") {
      const resolved = resolveProjectSlug("profile", values.project);
      // The scope's active pointer, as profiles.json records it — null when
      // no profile was ever applied to this scope (or its file was reset).
      const raw = listRawScopes(stateDir);
      if (!raw.ok) fail(`profile list: ${raw.reason}`);
      scopeActive = raw.scopes[resolved.slug] ?? null;
    }
    if (values.json) {
      await writeJsonAndExit({
        profiles: listed.profiles.map(profileJson),
        ...(scopeActive === undefined ? {} : { scope: "project", activeProfileId: scopeActive }),
      });
    }
    if (listed.profiles.length === 0) {
      console.log("factory: no lane profiles yet — save one with `factory profile save <id-or-name>`");
      process.exit(0);
    }
    for (const profile of listed.profiles) {
      const active = scopeActive === profile.id ? " (active)" : "";
      console.log(`${profile.id}  ${profile.name}${active}  ${profile.updatedAt}`);
    }
    process.exit(0);
  }

  if (sub === "show") {
    refuseOptions("show", ["json"]);
    const target = parsed.positionals[1];
    if (target === undefined) fail("profile show: a profile id (or exact name) is required");
    if (parsed.positionals.length > 2) fail(`profile show: unexpected positional "${parsed.positionals[2]}"`);
    const found = findLaneProfile(stateDir, target);
    if (!found.ok) fail(`profile show: ${found.reason}`);
    if (found.profile === undefined) fail(`profile show: no lane profile "${target}" is saved`);
    if (values.json) await writeJsonAndExit({ profile: profileJson(found.profile) });
    console.log(`factory: ${found.profile.id} — ${found.profile.name}${typeof found.profile.description === "string" ? ` (${found.profile.description})` : ""}`);
    for (const name of LANE_NAMES) console.log(`${name}=${found.profile.lanes[name]}`);
    for (const key of DISPOSITION_LANE_KEYS) {
      const value = found.profile.dispositionLanes?.[key];
      if (value !== undefined) console.log(`disposition.${key}=${value}`);
    }
    if (found.profile.dispositionFallbackToWorker === false) {
      console.log("disposition.fallbackToWorker=false");
    }
    process.exit(0);
  }

  if (sub === "save") {
    refuseOptions("save", ["project", "name", "description", "json"]);
    const target = parsed.positionals[1];
    if (target === undefined) fail("profile save: an id-or-name is required (factory profile save <id-or-name> [--name <label>])");
    if (parsed.positionals.length > 2) fail(`profile save: unexpected positional "${parsed.positionals[2]}"`);
    let projectSlug;
    if (typeof values.project === "string") {
      const resolved = resolveProjectSlug("profile", values.project);
      projectSlug = resolved.slug;
    }
    // The positional resolves against the store first: a saved id or exact
    // name UPDATES that profile; anything else is a new id (validated by the
    // store's own slug law). --name carries the label (defaulting to the
    // positional on a fresh create).
    const existing = findLaneProfile(stateDir, target);
    if (!existing.ok) fail(`profile save: ${existing.reason}`);
    const updating = existing.profile;
    const id = updating !== undefined ? updating.id : target;
    const name = typeof values.name === "string" && values.name.trim() !== "" ? values.name.trim() : updating !== undefined ? updating.name : id;
    // The saved table is the scope's current effective 5 lanes + disposition overrides.
    const lanes = loadLanes(stateDir, projectSlug);
    if (!lanes.ok) fail(`profile save: ${lanes.reason}`);
    const saved = saveLaneProfile(stateDir, {
      id,
      name,
      ...(typeof values.description === "string" && values.description.trim() !== "" ? { description: values.description.trim() } : updating !== undefined && typeof updating.description === "string" ? { description: updating.description } : {}),
      lanes: lanes.lanes,
      ...(Object.keys(lanes.dispositionLanes).length > 0 ? { dispositionLanes: lanes.dispositionLanes } : {}),
      ...(lanes.dispositionFallbackToWorker === false ? { dispositionFallbackToWorker: false } : {}),
    });
    if (!saved.ok) fail(`profile save: ${saved.reason}`);
    if (values.json) await writeJsonAndExit({ profile: profileJson(saved.profile), created: saved.created });
    console.log(`factory: profile ${saved.profile.id} (${saved.profile.name}) ${saved.created ? "saved" : "updated"} — 6 lanes → ${laneProfilesPath(stateDir)}`);
    process.exit(0);
  }

  if (sub === "apply") {
    refuseOptions("apply", ["project", "global", "json"]);
    const target = parsed.positionals[1];
    if (target === undefined) fail("profile apply: a profile id (or exact name) is required");
    if (parsed.positionals.length > 2) fail(`profile apply: unexpected positional "${parsed.positionals[2]}"`);
    const hasProject = typeof values.project === "string" && values.project.trim() !== "";
    if (!hasProject && !values.global && values.project !== undefined) fail("profile apply: --project needs a directory");
    if (hasProject && values.global) fail("profile apply: name exactly one target — --project <dir> or --global");
    const found = findLaneProfile(stateDir, target);
    if (!found.ok) fail(`profile apply: ${found.reason}`);
    if (found.profile === undefined) fail(`profile apply: no lane profile "${target}" is saved`);
    let projectSlug;
    let scopeRoot;
    if (hasProject) {
      const resolved = resolveProjectSlug("profile", values.project);
      projectSlug = resolved.slug;
      scopeRoot = resolved.root;
    }
    const applied = applyLaneProfile(stateDir, found.profile.id, projectSlug);
    if (!applied.ok) fail(`profile apply: ${applied.reason}`);
    if (values.json) await writeJsonAndExit({ profile: profileJson(applied.profile), lanes: applied.lanes, path: applied.path, scope: projectSlug === undefined ? "global" : projectSlug });
    console.log(
      `factory: profile ${applied.profile.id} applied to ${projectSlug === undefined ? "the machine-wide Lane config" : `project ${projectSlug} (${scopeRoot})`} — ${applied.path}`,
    );
    process.exit(0);
  }

  if (sub === "delete") {
    refuseOptions("delete", ["json"]);
    const target = parsed.positionals[1];
    if (target === undefined) fail("profile delete: a profile id (or exact name) is required");
    if (parsed.positionals.length > 2) fail(`profile delete: unexpected positional "${parsed.positionals[2]}"`);
    const found = findLaneProfile(stateDir, target);
    if (!found.ok) fail(`profile delete: ${found.reason}`);
    if (found.profile === undefined) fail(`profile delete: no lane profile "${target}" is saved`);
    const deleted = deleteLaneProfile(stateDir, found.profile.id);
    if (!deleted.ok) fail(`profile delete: ${deleted.reason}`);
    if (values.json) await writeJsonAndExit({ deleted: deleted.deleted, id: found.profile.id });
    console.log(`factory: profile ${found.profile.id} (${found.profile.name}) deleted — a tombstone keeps the vault merge's record`);
    process.exit(0);
  }

  fail(`profile: unknown subcommand "${sub ?? "(none)"}" — use "profile list | show <id> | save <id-or-name> | apply <id> | delete <id>"`);
}

/** The raw activeProfileByScope map as profiles.json records it (list's --project annotation). */
function listRawScopes(stateDir) {
  let raw;
  try {
    raw = readFileSync(laneProfilesPath(stateDir), "utf8");
  } catch {
    return { ok: true, scopes: {} }; // no profiles.json yet — no scope was ever pointed
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: `${laneProfilesPath(stateDir)} is not valid JSON` };
  }
  return { ok: true, scopes: typeof parsed.activeProfileByScope === "object" && parsed.activeProfileByScope !== null ? parsed.activeProfileByScope : {} };
}

if (command === "lead") {
  const parsed = parseCommandOptions({ project: { type: "string" }, workspace: { type: "string" }, message: { type: "string" }, "wait-secs": { type: "string" } });
  const sub = parsed.positionals[0];

  if (sub === "rotate") {
    if (parsed.positionals.length > 1) fail(`lead rotate: unexpected positional "${parsed.positionals[1]}"`);
    if (typeof parsed.values.project !== "string" || parsed.values.project.trim() === "") {
      fail("lead rotate: --project <dir> is required — any directory inside the Project's repository");
    }
    // v0.0.14 (ADR 0010 §2): the rotation is a spool round trip — the CLI only
    // submits; the plugin cancels + archives the Project's seat=lead agent and
    // names it in the reply.
    const reply = await roundTrip(
      { id: randomId(), kind: "lead_rotate", projectRoot: resolvePath(parsed.values.project) },
      waitSeconds(parsed),
    );
    console.log(`factory: ${reply.summary}`);
    process.exit(0);
  }

  if (sub === "dispatch") {
    // v0.0.20 (ADR 0013 §4): the directive rides the same spool — the plugin
    // resolves the Project, auto-ensures its Lead seat, appends one
    // mail_queued to <projectStateDir>/mailbox.jsonl, and pumps the lane. The
    // reply names the project, the Lead agent, the mail id, and the rotation
    // state, so no raw Paseo agentId is ever needed here. The CLI leaves
    // `from` unset — the plugin's default records the owner side.
    const message = typeof parsed.values.message === "string" ? parsed.values.message : parsed.positionals[1];
    if (message === undefined || message.trim() === "") {
      fail('lead dispatch: --message "<text>" is required (or one positional message)');
    }
    if (parsed.positionals.length > 2) fail(`lead dispatch: unexpected positional "${parsed.positionals[2]}"`);
    if (parsed.values.message !== undefined && parsed.positionals.length > 1) {
      fail("lead dispatch: pass the message either as --message or as one positional, not both");
    }
    const hasProject = typeof parsed.values.project === "string" && parsed.values.project.trim() !== "";
    const hasWorkspace = typeof parsed.values.workspace === "string" && parsed.values.workspace.trim() !== "";
    if (!hasProject && !hasWorkspace) {
      fail("lead dispatch: --project <slug> or --workspace <dir> is required — the Project whose Lead receives the directive");
    }
    if (hasProject && hasWorkspace) {
      fail("lead dispatch: name exactly one target — --project <slug> or --workspace <dir>");
    }
    const reply = await roundTrip(
      {
        id: randomId(),
        kind: "lead_dispatch",
        ...(hasProject ? { project: parsed.values.project.trim() } : {}),
        ...(hasWorkspace ? { workspace: resolvePath(parsed.values.workspace) } : {}),
        message,
      },
      waitSeconds(parsed),
    );
    console.log(`factory: ${reply.summary}`);
    process.exit(0);
  }

  fail(`lead: unknown subcommand "${sub ?? "(none)"}" — use "lead rotate --project <dir>" or "lead dispatch --project <slug> --message \\"<text>\\""`);
}

/** The exact seat-opening step for a Project with no live Supervisor (ADR 0057 §5: the plugin never creates one). */
const SEAT_OPENING_STEP = (root) =>
  `open a New Chat in Paseo Desktop and select the \`Supervisor (Factory)\` profile at the Project root: ${root}`;

if (command === "supervisor") {
  const parsed = parseCommandOptions({
    project: { type: "string" },
    workspace: { type: "string" },
    message: { type: "string" },
    "message-stdin": { type: "boolean", default: false },
    "message-file": { type: "string" },
    "wait-secs": { type: "string" },
    "allow-unregistered": { type: "boolean", default: false },
  });
  const sub = parsed.positionals[0];

  if (sub === "dispatch" || sub === "report") {
    if (parsed.values["allow-unregistered"] === true && sub !== "dispatch") {
      fail("supervisor report: --allow-unregistered only applies to supervisor dispatch");
    }
    if (parsed.positionals.length > 2) fail(`supervisor ${sub}: unexpected positional "${parsed.positionals[2]}"`);
    const hasMessageFlag = parsed.values.message !== undefined;
    const hasPositional = parsed.positionals.length > 1;
    const hasStdinFlag = parsed.values["message-stdin"] === true;
    const hasFileFlag = parsed.values["message-file"] !== undefined;
    const messageSourceCount =
      Number(hasMessageFlag) + Number(hasPositional) + Number(hasStdinFlag) + Number(hasFileFlag);
    if (messageSourceCount === 0) {
      fail(`supervisor ${sub}: one of --message "<text>", --message-stdin, --message-file <path>, or one positional message is required`);
    }
    if (messageSourceCount > 1) {
      fail(`supervisor ${sub}: pass exactly one message source (--message, --message-stdin, --message-file, or one positional), not multiple`);
    }
    let message;
    if (hasMessageFlag) {
      message = parsed.values.message;
    } else if (hasPositional) {
      message = parsed.positionals[1];
    } else if (hasFileFlag) {
      const rawFile = parsed.values["message-file"];
      if (typeof rawFile !== "string" || rawFile.trim() === "") {
        fail(`supervisor ${sub}: --message-file requires a non-empty file path`);
      }
      const filePath = resolvePath(rawFile);
      try {
        message = readFileSync(filePath, "utf8");
      } catch (err) {
        fail(`supervisor ${sub}: cannot read --message-file "${filePath}" — ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      const chunks = [];
      for await (const chunk of process.stdin) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      }
      message = Buffer.concat(chunks).toString("utf8");
    }
    if (typeof message !== "string" || message.trim() === "") {
      fail(`supervisor ${sub}: message cannot be empty or whitespace-only`);
    }
    if (parsed.values.project !== undefined && parsed.values.project.trim() === "") {
      fail(`supervisor ${sub}: --project needs a slug`);
    }
    if (parsed.values.workspace !== undefined && parsed.values.workspace.trim() === "") {
      fail(`supervisor ${sub}: --workspace needs a directory`);
    }
    const hasProject = typeof parsed.values.project === "string" && parsed.values.project.trim() !== "";
    const hasWorkspace = typeof parsed.values.workspace === "string" && parsed.values.workspace.trim() !== "";
    if (!hasProject && !hasWorkspace) {
      fail(`supervisor ${sub}: --project <slug> or --workspace <dir> is required — the target Project`);
    }
    if (hasProject && hasWorkspace) {
      fail(`supervisor ${sub}: name exactly one target — --project <slug> or --workspace <dir>`);
    }
    // The dispatch guard (CLI Project onboarding): an Owner's directive aimed at
    // a folder that is not a registered Project would queue mail no Supervisor
    // will ever read — a fake success. Refuse it here, locally and prompt-free
    // (plugin-down safe, nothing written), naming the exact next commands.
    // Seat-stamped shells (a Supervisor dispatching to its Lead) are never
    // guarded; `--allow-unregistered` restores the legacy held dispatch.
    if (sub === "dispatch" && hasWorkspace && stampedSeat === undefined) {
      const workspaceDir = resolvePath(parsed.values.workspace);
      const state = workspaceRegistrationState(stateDir, workspaceDir);
      if (!state.resolved) {
        console.error(
          `factory: unknown-project: workspace ${workspaceDir} does not resolve to a git repository — ${state.reason}\n` +
            `  nothing was queued. next:\n` +
            `    ${factoryCmd} project register --workspace "${workspaceDir}"   (bootstraps a git repository for a greenfield folder)\n` +
            `    ${factoryCmd} project list   (pick an existing registered Project, then dispatch with --project <slug>)`,
        );
        process.exit(2);
      }
      if (!state.registered && parsed.values["allow-unregistered"] !== true) {
        console.error(
          `factory: unregistered-project: ${state.root} (slug ${state.slug}) is not a registered Project in home ${home} — nothing was queued; a directive for it would sit in a mailbox no Supervisor reads. next:\n` +
            `    ${factoryCmd} project register --workspace "${state.root}"   (then re-run this dispatch)\n` +
            `    ${factoryCmd} project list   (pick an existing registered Project, then dispatch with --project <slug>)\n` +
            `  No Supervisor is live for an unregistered Project. After registering, ${SEAT_OPENING_STEP(state.root)}\n` +
            `  Legacy (dispatch first, seat a Supervisor later): re-run with --allow-unregistered to hold the directive for the next Supervisor.`,
        );
        process.exit(2);
      }
    }
    const reply = await roundTrip(
      {
        id: randomId(),
        kind: sub === "dispatch" ? "supervisor_dispatch" : "supervisor_report",
        ...(hasProject ? { project: parsed.values.project.trim() } : {}),
        ...(hasWorkspace ? { workspace: resolvePath(parsed.values.workspace) } : {}),
        ...(sub === "dispatch" && parsed.values["allow-unregistered"] === true ? { allowUnregistered: true } : {}),
        message,
      },
      waitSeconds(parsed),
    );
    console.log(`factory: ${reply.summary}`);
    process.exit(0);
  }

  fail(`supervisor: unknown subcommand "${sub ?? "(none)"}" — use "supervisor dispatch --workspace <dir> --message \\"<text>\\"" or "supervisor report --workspace <dir> --message \\"<text>\\""`);
}

if (command === "project" && rest[0] === "register") {
  // `factory project register` (CLI Project onboarding): the Owner's one explicit,
  // idempotent act that turns a folder into a registered Project. The CLI only
  // submits — the plugin is the single writer (ADR 0004): it bootstraps a
  // greenfield non-Git folder (git init + empty commit; $HOME and / refused,
  // ADR 0024) and writes the registration through the seat/surface path's own
  // writer. Prompt-free by construction; failures exit 2.
  const parsed = parseCommandOptions({
    workspace: { type: "string" },
    json: { type: "boolean", default: false },
    "wait-secs": { type: "string" },
  });
  if (parsed.positionals.length > 1) fail(`project register: unexpected positional "${parsed.positionals[1]}"`);
  if (stampedSeat !== undefined) {
    console.error(
      `factory: seat-cannot-register: Seat ${stampedSeat} cannot call factory project register; registering a Project is an Owner-only action.`,
    );
    process.exit(2);
  }
  if (typeof parsed.values.workspace === "string" && parsed.values.workspace.trim() === "") {
    fail("project register: --workspace needs a directory");
  }
  const workspace = resolvePath(typeof parsed.values.workspace === "string" ? parsed.values.workspace : process.cwd());
  const waitSecs = waitSeconds(parsed, REGISTER_WAIT_SECS);
  const payload = { id: randomId(), kind: "project_register", workspace, submitter };
  submit(spoolRoot, payload);
  const reply = await awaitReply(spoolRoot, payload.id, waitSecs * 1000);
  if (reply === null) {
    withdrawUnansweredRequest(spoolRoot, payload.id, {
      home,
      waitSecs,
      mayHave: `registered this Project: confirm with\n  ${factoryCmd} project list`,
      then: `re-run if it is not listed:\n  ${factoryCmd} project register --workspace "${workspace}"`,
    });
  }
  if (!reply.ok) {
    console.error(`factory: ${reply.code}: ${reply.message}`);
    process.exit(2);
  }
  const result = {
    ok: true,
    slug: reply.project,
    root: reply.projectRoot,
    home,
    alreadyRegistered: reply.alreadyRegistered === true,
    bootstrapped: reply.bootstrapped === true,
  };
  if (parsed.values.json === true) await writeJsonAndExit(result);
  console.log(`factory: ${reply.summary} (home: ${home})`);
  process.exit(0);
}

// `factory project rotate` (ADR 0060): the Owner's one no-handover seat
// replacement. The CLI only submits — the plugin is the single writer (ADR 0004):
// it refuses while a Peer holds an unsettled Task, archives the Lead then the
// Supervisor, drops held mail and handover records, and clears the bindings.
// Its Spool kind is `project_rotate` (never the legacy `lead_rotate`). Failures exit 2.
if (command === "project" && rest[0] === "rotate") {
  const parsed = parseCommandOptions({
    workspace: { type: "string" },
    project: { type: "string" },
    json: { type: "boolean", default: false },
    "wait-secs": { type: "string" },
  });
  if (parsed.positionals.length > 1) fail(`project rotate: unexpected positional "${parsed.positionals[1]}"`);
  if (stampedSeat !== undefined) {
    console.error(
      `factory: seat-cannot-rotate: Seat ${stampedSeat} cannot call factory project rotate; rotating a Project's seats is an Owner-only action.`,
    );
    process.exit(2);
  }
  const hasWorkspace = typeof parsed.values.workspace === "string";
  const hasProject = typeof parsed.values.project === "string";
  if (hasWorkspace && parsed.values.workspace.trim() === "") fail("project rotate: --workspace needs a directory");
  if (hasProject && parsed.values.project.trim() === "") fail("project rotate: --project needs a slug");
  if (hasWorkspace && hasProject) fail("project rotate: name the Project with either --workspace <dir> or --project <slug>, not both");
  const workspace = hasWorkspace ? resolvePath(parsed.values.workspace) : undefined;
  const project = hasProject ? parsed.values.project.trim() : undefined;
  // The copy-pasteable "run it again" line: the same target the Owner named.
  const rotateCmd = `${factoryCmd} project rotate${workspace !== undefined ? ` --workspace "${workspace}"` : project !== undefined ? ` --project "${project}"` : ""}`;
  const waitSecs = waitSeconds(parsed);
  const payload = {
    id: randomId(),
    kind: "project_rotate",
    ...(workspace !== undefined ? { workspace } : {}),
    ...(project !== undefined ? { project } : {}),
    submitter,
  };
  submit(spoolRoot, payload);
  const reply = await awaitReply(spoolRoot, payload.id, waitSecs * 1000);
  if (reply === null) {
    withdrawUnansweredRequest(spoolRoot, payload.id, {
      home,
      waitSecs,
      mayHave: `rotated this Project's seats: look at the Project's Supervisor and Lead in Paseo Desktop before re-running.`,
      then: `run:\n  ${rotateCmd}`,
    });
  }
  if (!reply.ok) {
    console.error(`factory: ${reply.code}: ${reply.message}`);
    if (reply.code === "peers-live") {
      console.error(`Finish or close the Tasks named above, then run the same command again:\n  ${rotateCmd}`);
    } else if (reply.code === "handoff-in-progress") {
      console.error(`Let the Peer handoff named above finish, then run the same command again:\n  ${rotateCmd}`);
    } else if (reply.code === "ledger-unreadable") {
      console.error(`Nothing was touched. Repair or restore the Project's Ledger, then run the same command again:\n  ${rotateCmd}`);
    } else if (reply.code === "unknown-project") {
      console.error(`See what is registered, or register the folder, then run the rotate again:\n  ${factoryCmd} project list\n  ${factoryCmd} project register --workspace "<dir>"`);
    } else if (reply.code === "ambiguous-project") {
      console.error(`Name the Project to rotate:\n  ${factoryCmd} project rotate --project <slug>\n(${factoryCmd} project list shows the slugs)`);
    } else if (reply.code === "daemon-unavailable") {
      console.error(`Nothing was touched. Make sure Paseo Desktop is running, then run:\n  ${rotateCmd}`);
    }
    process.exit(2);
  }
  const archivedSeats = Array.isArray(reply.archivedSeats) ? reply.archivedSeats : [];
  const result = {
    ok: true,
    project: reply.project,
    root: reply.projectRoot,
    home,
    archivedSeats,
    summary: reply.summary,
  };
  if (parsed.values.json === true) await writeJsonAndExit(result);
  console.log(`factory: ${reply.summary} (home: ${home})`);
  if (archivedSeats.length > 0) console.log(`  archived seats: ${archivedSeats.join(", ")}`);
  process.exit(0);
}

// `project list` (ticket 01): a local read of the per-Project registry
// manifest — the plugin need not be running, nothing is written, nothing prompts.
if (command === "project" && rest[0] === "list") {
  const parsed = parseCommandOptions({ json: { type: "boolean", default: false } });
  if (parsed.positionals.length > 1) fail(`project list: unexpected positional "${parsed.positionals[1]}"`);
  const projects = readProjectRegistrations(stateDir).map((registration) => ({ slug: registration.slug, root: registration.root, home }));
  if (parsed.values.json === true) await writeJsonAndExit({ home, projects });
  if (projects.length === 0) {
    console.log(
      `factory: no registered Projects in ${home}\n  register this folder: ${factoryCmd} project register --workspace "$PWD"`,
    );
    process.exit(0);
  }
  console.log(`factory: ${projects.length} registered Project${projects.length === 1 ? "" : "s"} in ${home}`);
  for (const project of projects) console.log(`  ${project.slug}  ${project.root}  (home: ${project.home})`);
  process.exit(0);
}

// `preflight` (ADR 0075 Q1): consolidated local-only Mode A preflight —
// combines `doctor` diagnosis, registered `projects`, `recentCommits` (up to
// 5), and saved `profileCount` in one read-only invocation.
if (command === "preflight") {
  const parsed = parseCommandOptions({
    json: { type: "boolean", default: false },
    workspace: { type: "string" },
    door: { type: "string" },
  });
  if (parsed.positionals.length > 0) fail(`preflight: unexpected positional "${parsed.positionals[0]}"`);
  if (parsed.values.workspace !== undefined && parsed.values.workspace.trim() === "") {
    fail("preflight: --workspace needs a directory");
  }
  if (parsed.values.door !== undefined && parsed.values.door.trim() === "") {
    fail("preflight: --door needs a path");
  }
  const diagnosis = diagnose({
    home,
    homeSource: resolveHomeSource(homeFlag),
    stateDir,
    workspaceDir: resolvePath(parsed.values.workspace ?? process.cwd()),
    doorPath: resolvePath(parsed.values.door ?? process.argv[1]),
    cmd: factoryCmd,
  });
  const projects = readProjectRegistrations(stateDir).map((registration) => ({ slug: registration.slug, root: registration.root, home }));
  const recentCommits = diagnosis.workspace.resolved ? readRecentCommits(diagnosis.workspace.root, 5) : [];
  const listedProfiles = listLaneProfiles(stateDir);
  const profileCount = listedProfiles.ok ? listedProfiles.profiles.length : 0;
  const code = diagnosis.ok ? 0 : 2;
  if (parsed.values.json === true) {
    await writeJsonAndExit({ ...diagnosis, projects, recentCommits, profileCount }, code);
  }
  console.log(formatDiagnosis(diagnosis).replace(/^factory doctor/, "factory preflight"));
  console.log(`  projects:    ${projects.length}`);
  console.log(`  profiles:    ${profileCount}`);
  console.log(`  commits:     ${recentCommits.length}`);
  for (const commit of recentCommits) console.log(`    ${commit}`);
  process.exit(code);
}

// `doctor` (ticket 01): a local-only preflight — the active CLI door, the home
// in use, the folder's slug and registration state. Never needs the plugin,
// never prompts; exit 2 only when the door or the recorded install is stale.
if (command === "doctor") {
  const parsed = parseCommandOptions({
    json: { type: "boolean", default: false },
    workspace: { type: "string" },
    door: { type: "string" },
  });
  if (parsed.positionals.length > 0) fail(`doctor: unexpected positional "${parsed.positionals[0]}"`);
  const diagnosis = diagnose({
    home,
    homeSource: resolveHomeSource(homeFlag),
    stateDir,
    workspaceDir: resolvePath(parsed.values.workspace ?? process.cwd()),
    doorPath: resolvePath(parsed.values.door ?? process.argv[1]),
    cmd: factoryCmd,
  });
  const code = diagnosis.ok ? 0 : 2;
  if (parsed.values.json === true) await writeJsonAndExit(diagnosis, code);
  console.log(formatDiagnosis(diagnosis));
  process.exit(code);
}

if (command === "product") {
  const sub = rest[0];
  const validSubs = ["list", "show", "create", "add-member", "remove-member", "set-contract", "set-primary", "delete", "cancel-dispatch"];
  if (!validSubs.includes(sub ?? "")) {
    fail(`product: unknown subcommand "${sub ?? "(none)"}" — use ${validSubs.join(" | ")}`);
  }
  const parseCsvFlag = (raw) =>
    raw.trim() === ""
      ? []
      : raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);

  if (sub === "list") {
    const parsed = parseCommandOptions({ json: { type: "boolean", default: false } });
    if (parsed.positionals.length > 1) fail(`product list: unexpected positional "${parsed.positionals[1]}"`);
    const products = listProductRegistrations(stateDir);
    if (parsed.values.json === true) await writeJsonAndExit({ home, products });
    if (products.length === 0) {
      console.log(`factory: no registered Products in ${home}`);
      process.exit(0);
    }
    console.log(`factory: ${products.length} registered Product${products.length === 1 ? "" : "s"} in ${home}`);
    for (const product of products) {
      const memberSlugs = product.members.map((m) => (m.slug === product.primaryProject ? `${m.slug}*` : m.slug)).join(", ");
      console.log(`  ${product.slug}  name="${product.name}"  primary=${product.primaryProject}  members=[${memberSlugs}]  rev=${product.topologyRevision}`);
    }
    process.exit(0);
  }

  if (sub === "show") {
    const parsed = parseCommandOptions({
      product: { type: "string" },
      json: { type: "boolean", default: false },
    });
    const target = (parsed.values.product ?? parsed.positionals[1] ?? "").trim();
    if (target === "") fail("product show: pass <product> slug or name");
    const product = resolveProductRegistration(stateDir, target);
    if (product === undefined) {
      console.error(`factory: unknown-product: Product "${target}" does not exist in ${home}`);
      process.exit(2);
    }
    if (parsed.values.json === true) await writeJsonAndExit({ ok: true, home, product });
    console.log(`factory: product ${product.slug} ("${product.name}")`);
    console.log(`  primary:  ${product.primaryProject}`);
    console.log(`  rev:      ${product.topologyRevision}`);
    if (product.supervisor) console.log(`  supervisor: ${product.supervisor}`);
    for (const member of product.members) {
      const tags = [
        member.slug === product.primaryProject ? "primary" : "",
        member.role ? `role=${member.role}` : "",
        member.dependsOn.length > 0 ? `dependsOn=${member.dependsOn.join(",")}` : "",
        member.contractPaths.length > 0 ? `contracts=${member.contractPaths.join(",")}` : "",
      ].filter(Boolean);
      console.log(`  - ${member.slug}${tags.length > 0 ? ` (${tags.join(" ")})` : ""}`);
    }
    process.exit(0);
  }

  if (stampedSeat !== undefined) {
    console.error(
      `factory: seat-cannot-mutate-product: Seat ${stampedSeat} cannot call factory product ${sub}; Product management is an Owner-only action.`,
    );
    process.exit(2);
  }

  if (sub === "create") {
    const parsed = parseCommandOptions({
      name: { type: "string" },
      slug: { type: "string" },
      primary: { type: "string" },
      member: { type: "string", multiple: true },
      json: { type: "boolean", default: false },
      "wait-secs": { type: "string" },
    });
    const positionalSlug = (parsed.positionals[1] ?? "").trim();
    const flagSlug = typeof parsed.values.slug === "string" && parsed.values.slug.trim() !== "" ? parsed.values.slug.trim() : undefined;
    if (positionalSlug !== "" && !isValidProductSlug(positionalSlug)) {
      fail(`invalid-product-slug: "${positionalSlug}" is not a valid Product slug (expected ^[a-z0-9][a-z0-9-]{0,63}$)`);
    }
    if (flagSlug !== undefined && !isValidProductSlug(flagSlug)) {
      fail(`invalid-product-slug: "${flagSlug}" is not a valid Product slug (expected ^[a-z0-9][a-z0-9-]{0,63}$)`);
    }
    const slug = flagSlug ?? (positionalSlug !== "" ? positionalSlug : undefined);
    const flagName = typeof parsed.values.name === "string" ? parsed.values.name.trim() : "";
    const name = flagName !== "" ? flagName : (slug ?? "");
    const primaryProject = (parsed.values.primary ?? "").trim();
    if (name === "") fail("product create: <slug> or --name <name> is required");
    if (primaryProject === "") fail("product create: --primary <project> is required");

    const parseMemberSpec = (rawSpec) => {
      const parts = rawSpec.split(":");
      if (parts.length > 4) {
        fail(`product create: invalid --member "${rawSpec}" (expected <dir|slug>[:<role>[:<p1,p2>[:<dep1,dep2>]]])`);
      }
      const project = (parts[0] ?? "").trim();
      if (project === "") {
        fail(`product create: invalid --member "${rawSpec}" — missing project slug or directory`);
      }
      const role = parts[1] !== undefined && parts[1].trim() !== "" ? parts[1].trim() : undefined;
      const contractPaths = parts[2] !== undefined && parts[2].trim() !== "" ? parseCsvFlag(parts[2]) : undefined;
      const dependsOn = parts[3] !== undefined && parts[3].trim() !== "" ? parseCsvFlag(parts[3]) : undefined;
      return {
        project,
        ...(role !== undefined ? { role } : {}),
        ...(dependsOn !== undefined ? { dependsOn } : {}),
        ...(contractPaths !== undefined ? { contractPaths } : {}),
      };
    };

    const rawMembers = Array.isArray(parsed.values.member) ? parsed.values.member.map((m) => m.trim()).filter(Boolean) : [];
    const parsedMembers = rawMembers.map(parseMemberSpec);
    const membersByKey = new Map();
    membersByKey.set(primaryProject, { project: primaryProject });
    for (const m of parsedMembers) {
      membersByKey.set(m.project, m);
    }
    const members = [...membersByKey.values()];
    const reply = await roundTrip(
      {
        id: randomId(),
        kind: "product_create",
        name,
        ...(slug !== undefined ? { slug } : {}),
        primaryProject,
        members,
      },
      waitSeconds(parsed),
    );
    if (parsed.values.json === true) {
      await writeJsonAndExit({ ok: true, summary: reply.summary, ...(reply.data && typeof reply.data === "object" ? reply.data : {}) });
    }
    console.log(`factory: ${reply.summary}`);
    process.exit(0);
  }

  if (sub === "add-member") {
    const parsed = parseCommandOptions({
      product: { type: "string" },
      project: { type: "string" },
      role: { type: "string" },
      "depends-on": { type: "string" },
      contract: { type: "string" },
      paths: { type: "string" },
      json: { type: "boolean", default: false },
      "wait-secs": { type: "string" },
    });
    const product = (parsed.values.product ?? parsed.positionals[1] ?? "").trim();
    const project = (parsed.values.project ?? parsed.positionals[2] ?? "").trim();
    if (product === "" || project === "") {
      fail("product add-member: requires <product> and --project <project>");
    }
    const role = typeof parsed.values.role === "string" && parsed.values.role.trim() !== "" ? parsed.values.role.trim() : undefined;
    const dependsOn = typeof parsed.values["depends-on"] === "string" ? parseCsvFlag(parsed.values["depends-on"]) : undefined;
    const contractRaw = parsed.values.contract ?? parsed.values.paths;
    const contractPaths = typeof contractRaw === "string" ? parseCsvFlag(contractRaw) : undefined;
    const reply = await roundTrip(
      {
        id: randomId(),
        kind: "product_add_member",
        product,
        project,
        ...(role !== undefined ? { role } : {}),
        ...(dependsOn !== undefined ? { dependsOn } : {}),
        ...(contractPaths !== undefined ? { contractPaths } : {}),
      },
      waitSeconds(parsed),
    );
    if (parsed.values.json === true) {
      await writeJsonAndExit({ ok: true, summary: reply.summary, ...(reply.data && typeof reply.data === "object" ? reply.data : {}) });
    }
    console.log(`factory: ${reply.summary}`);
    process.exit(0);
  }

  if (sub === "remove-member") {
    const parsed = parseCommandOptions({
      product: { type: "string" },
      project: { type: "string" },
      json: { type: "boolean", default: false },
      "wait-secs": { type: "string" },
    });
    const product = (parsed.values.product ?? parsed.positionals[1] ?? "").trim();
    const project = (parsed.values.project ?? parsed.positionals[2] ?? "").trim();
    if (product === "" || project === "") {
      fail("product remove-member: requires <product> and --project <project>");
    }
    const reply = await roundTrip(
      {
        id: randomId(),
        kind: "product_remove_member",
        product,
        project,
      },
      waitSeconds(parsed),
    );
    if (parsed.values.json === true) {
      await writeJsonAndExit({ ok: true, summary: reply.summary, ...(reply.data && typeof reply.data === "object" ? reply.data : {}) });
    }
    console.log(`factory: ${reply.summary}`);
    process.exit(0);
  }

  if (sub === "set-contract") {
    const parsed = parseCommandOptions({
      product: { type: "string" },
      project: { type: "string" },
      role: { type: "string" },
      "depends-on": { type: "string" },
      contract: { type: "string" },
      paths: { type: "string" },
      json: { type: "boolean", default: false },
      "wait-secs": { type: "string" },
    });
    const product = (parsed.values.product ?? parsed.positionals[1] ?? "").trim();
    const project = (parsed.values.project ?? parsed.positionals[2] ?? "").trim();
    if (product === "" || project === "") {
      fail("product set-contract: requires <product> and --project <project>");
    }
    const role = typeof parsed.values.role === "string" ? parsed.values.role.trim() : undefined;
    const dependsOn = typeof parsed.values["depends-on"] === "string" ? parseCsvFlag(parsed.values["depends-on"]) : undefined;
    const contractRaw = parsed.values.contract ?? parsed.values.paths;
    const contractPaths = typeof contractRaw === "string" ? parseCsvFlag(contractRaw) : undefined;
    const reply = await roundTrip(
      {
        id: randomId(),
        kind: "product_set_contract",
        product,
        project,
        ...(role !== undefined ? { role } : {}),
        ...(dependsOn !== undefined ? { dependsOn } : {}),
        ...(contractPaths !== undefined ? { contractPaths } : {}),
      },
      waitSeconds(parsed),
    );
    if (parsed.values.json === true) {
      await writeJsonAndExit({ ok: true, summary: reply.summary, ...(reply.data && typeof reply.data === "object" ? reply.data : {}) });
    }
    console.log(`factory: ${reply.summary}`);
    process.exit(0);
  }

  if (sub === "set-primary") {
    const parsed = parseCommandOptions({
      product: { type: "string" },
      project: { type: "string" },
      json: { type: "boolean", default: false },
      "wait-secs": { type: "string" },
    });
    const product = (parsed.values.product ?? parsed.positionals[1] ?? "").trim();
    const project = (parsed.values.project ?? parsed.positionals[2] ?? "").trim();
    if (product === "" || project === "") {
      fail("product set-primary: requires <product> and --project <project>");
    }
    const reply = await roundTrip(
      {
        id: randomId(),
        kind: "product_set_primary",
        product,
        project,
      },
      waitSeconds(parsed),
    );
    if (parsed.values.json === true) {
      await writeJsonAndExit({ ok: true, summary: reply.summary, ...(reply.data && typeof reply.data === "object" ? reply.data : {}) });
    }
    console.log(`factory: ${reply.summary}`);
    process.exit(0);
  }

  if (sub === "delete") {
    const parsed = parseCommandOptions({
      product: { type: "string" },
      json: { type: "boolean", default: false },
      "wait-secs": { type: "string" },
    });
    const product = (parsed.values.product ?? parsed.positionals[1] ?? "").trim();
    if (product === "") fail("product delete: requires <product>");
    const reply = await roundTrip(
      {
        id: randomId(),
        kind: "product_delete",
        product,
      },
      waitSeconds(parsed),
    );
    if (parsed.values.json === true) {
      await writeJsonAndExit({ ok: true, summary: reply.summary, ...(reply.data && typeof reply.data === "object" ? reply.data : {}) });
    }
    console.log(`factory: ${reply.summary}`);
    process.exit(0);
  }

  if (sub === "cancel-dispatch") {
    const parsed = parseCommandOptions({
      product: { type: "string" },
      dispatch: { type: "string" },
      target: { type: "string" },
      reason: { type: "string" },
      json: { type: "boolean", default: false },
      "wait-secs": { type: "string" },
    });
    const product = (parsed.values.product ?? parsed.positionals[1] ?? "").trim();
    const dispatchId = (parsed.values.dispatch ?? parsed.values.target ?? parsed.positionals[2] ?? "").trim();
    const reason = typeof parsed.values.reason === "string" && parsed.values.reason.trim() !== "" ? parsed.values.reason.trim() : undefined;
    if (product === "" || dispatchId === "") {
      fail("product cancel-dispatch: requires <product> and <dispatchId>");
    }
    const reply = await roundTrip(
      {
        id: randomId(),
        kind: "product_cancel_dispatch",
        product,
        dispatchId,
        ...(reason !== undefined ? { reason } : {}),
      },
      waitSeconds(parsed),
    );
    if (parsed.values.json === true) {
      await writeJsonAndExit({ ok: true, summary: reply.summary, ...(reply.data && typeof reply.data === "object" ? reply.data : {}) });
    }
    console.log(`factory: ${reply.summary}`);
    process.exit(0);
  }
}

if (command === "reset" || command === "delete" || command === "project") {
  const parsed = parseCommandOptions({
    workspace: { type: "string" },
    project: { type: "string" },
    "keep-seats": { type: "boolean", default: false },
    "wait-secs": { type: "string" },
  });
  let act = command;
  if (command === "project") {
    const sub = parsed.positionals[0];
    if (sub !== "delete" && sub !== "reset") {
      fail(`project: unknown subcommand "${sub ?? "(none)"}" — use "project list [--json]", "project register [--workspace <dir>]", "project rotate [--workspace <dir> | --project <slug>]", "project delete [--workspace <dir>] [--project <slug>]" or "project reset [--workspace <dir>] [--project <slug>]"`);
    }
    if (parsed.positionals.length > 1) {
      fail(`project ${sub}: unexpected positional "${parsed.positionals[1]}"`);
    }
    act = sub;
  } else if (parsed.positionals.length > 0) {
    fail(`${command}: unexpected positional "${parsed.positionals[0]}"`);
  }

  if (act === "delete") {
    if (stampedSeat !== undefined) {
      console.error(
        `factory: seat-cannot-delete: Seat ${stampedSeat} cannot call factory project delete; project deletion is an Owner-only action.`,
      );
      process.exit(2);
    }
    const hasWorkspace = typeof parsed.values.workspace === "string" && parsed.values.workspace.trim() !== "";
    const hasProject = typeof parsed.values.project === "string" && parsed.values.project.trim() !== "";
    const reply = await roundTrip(
      {
        id: randomId(),
        kind: "delete",
        ...(hasWorkspace ? { workspace: resolvePath(parsed.values.workspace) } : {}),
        ...(hasProject ? { project: parsed.values.project.trim() } : {}),
      },
      waitSeconds(parsed),
    );
    console.log(`factory: ${reply.summary}`);
    process.exit(0);
  }

  if (stampedSeat !== undefined) {
    console.error(
      `factory: seat-cannot-reset: Seat ${stampedSeat} cannot call factory reset; project reset is an Owner-only action.`,
    );
    process.exit(2);
  }
  const hasWorkspace = typeof parsed.values.workspace === "string" && parsed.values.workspace.trim() !== "";
  const hasProject = typeof parsed.values.project === "string" && parsed.values.project.trim() !== "";
  const reply = await roundTrip(
    {
      id: randomId(),
      kind: "reset",
      ...(hasWorkspace ? { workspace: resolvePath(parsed.values.workspace) } : {}),
      ...(hasProject ? { project: parsed.values.project.trim() } : {}),
      ...(parsed.values["keep-seats"] === true ? { keepSeats: true } : {}),
    },
    waitSeconds(parsed),
  );
  console.log(`factory: ${reply.summary}`);
  process.exit(0);
}


if (command === "run") {
  const parsed = parseCommandOptions({
    provider: { type: "string" },
    thinking: { type: "string" },
    "thinking-reason": { type: "string" },
    project: { type: "string" },
    "wait-secs": { type: "string" },
  });
  // The per-dispatch effort pair (v0.5.0 ticket 04, ADR 0054 §4): a tier is
  // exactly one of the five levels, and rides the spawn request beside its
  // one-sentence reason — the spool's own `invalid-spawn` refusal (one ledger
  // line either way) polices the missing-reason case, never a local guess.
  const thinkingFlag = typeof parsed.values.thinking === "string" && parsed.values.thinking.trim() !== "" ? parsed.values.thinking.trim() : undefined;
  const thinkingReasonFlag = typeof parsed.values["thinking-reason"] === "string" && parsed.values["thinking-reason"].trim() !== "" ? parsed.values["thinking-reason"].trim() : undefined;
  if (thinkingFlag !== undefined && !["low", "medium", "high", "xhigh", "max"].includes(thinkingFlag)) {
    fail(`run: --thinking must be one of low | medium | high | xhigh | max (got "${thinkingFlag}")`);
  }
  const tasks = parsed.positionals;
  if (tasks.length === 0) fail("run: at least one task id is required (factory run <task> [<task>…] [--provider <provider[/model]>])");
  // v0.0.92 (ADR 0045 §1): `--project <slug>` names the target Project's
  // isolated ledger explicitly; without it the Driver resolves by cwd or the
  // unique Task lookup, falling back to the legacy root ledger only on a
  // machine no per-Project ledger exists on.
  const projectFlag = typeof parsed.values.project === "string" && parsed.values.project.trim() !== "" ? parsed.values.project.trim() : undefined;
  const driverLedgerOptions = { ...(projectFlag === undefined ? {} : { project: projectFlag }), workspace: process.cwd(), tasks };
  if (stampedSeat === "supervisor") {
    console.error(
      "factory: supervisor-cannot-contract-or-run: Supervisor cannot call factory run; dispatch the directive to Lead via 'factory lead dispatch --workspace <dir> --message <directive>' and end your turn.",
    );
    process.exit(2);
  }
  if (stampedSeat === "agent") {
    console.error(
      "factory: agent-cannot-orchestrate: Working Agent cannot call factory run; working Agents may only submit claims via 'factory-claim --task <task> --sha <sha>'.",
    );
    process.exit(2);
  }
  // v0.0.13 precedence (ADR 0009 §3): explicit --provider wins; omitted
  // resolves through lanes.worker (default pi/zai/glm-5.3) — the resolver's
  // own refusal names a broken lanes.json, never a silent default. Since
  // v0.0.38 (ADR 0026 §3) the omitted path is Project-scoped: the FIRST
  // task's Contract.workspace (or the current working directory, when no
  // contract names one) resolves to its Project slug, and that Project's
  // <projectStateDir>/lanes.json worker override is honored — a directory
  // git cannot answer for falls back to the machine table, never a guess.
  const provider = typeof parsed.values.provider === "string" && parsed.values.provider.trim() !== "" ? parsed.values.provider.trim() : undefined;
  let runProjectSlug;
  if (provider === undefined) {
    const { readDriverLedger, contractFromLedger } = await import("./driver.mjs");
    let anchor;
    try {
      const events = readDriverLedger(stateDir, driverLedgerOptions);
      anchor = contractFromLedger(events, tasks[0])?.workspace;
    } catch {
      anchor = undefined; // the driver's own ledger read names the failure
    }
    const project = resolveProject(anchor ?? process.cwd());
    if (project.ok) runProjectSlug = project.slug;
  }
  const resolved = resolveRunProvider(stateDir, provider, runProjectSlug);
  if (!resolved.ok) fail(`run: ${resolved.reason}`);
  const seen = new Set();
  for (const task of tasks) {
    if (seen.has(task)) fail(`run: task ${task} appears twice — one spawn per task per invocation`);
    seen.add(task);
  }

  const { runDriver } = await import("./driver.mjs");
  const code = await runDriver({
    home,
    stateDir,
    spoolRoot,
    tasks,
    provider: resolved.provider,
    ...(provider !== undefined ? { explicitProvider: true } : {}),
    ...(thinkingFlag === undefined ? {} : { thinking: thinkingFlag }),
    ...(thinkingReasonFlag === undefined ? {} : { thinkingReason: thinkingReasonFlag }),
    ...(projectFlag === undefined ? {} : { project: projectFlag }),
    waitSecs: waitSeconds(parsed),
  });
  process.exit(code);
}

if (command === "status") {
  const parsed = parseCommandOptions({ project: { type: "string" } });
  if (parsed.positionals.length > 0) fail(`status: unexpected positional "${parsed.positionals[0]}"`);

  // The Owner's own data, read back directly — no spool round trip, no plugin
  // needed (ADR 0004 makes the plugin the only writer, not the only reader).
  // v0.0.89 (ADR 0045 §1): every registered Project's ledger lives under
  // `<stateDir>/projects/<slug>/ledger.jsonl` — `--project <slug>` reads that
  // one Project; unscoped, every registered Project's tasks render, each row
  // prefixed with its Project slug, and a machine with no registered Project
  // falls back to the legacy root ledger (the pre-0.0.89 layout).
  const registered = registeredProjectSlugs(stateDir);
  const readOne = (ledgerPath) => {
    const read = readLedgerEvents(ledgerPath);
    if (read.failed !== undefined) {
      die(`cannot read ${ledgerPath}: ${read.failed instanceof Error ? read.failed.message : String(read.failed)}`);
    }
    if (read.corrupt !== undefined) corruptLedger(ledgerPath, read.corrupt);
    return read.missing ? [] : read.events;
  };
  if (typeof parsed.values.project === "string" && parsed.values.project.trim() !== "") {
    const slug = parsed.values.project.trim();
    if (!registered.includes(slug)) fail(`status: project "${slug}" is not registered — the registered Projects are ${registered.join(", ") || "(none)"}`);
    const events = readOne(join(stateDir, "projects", slug, "ledger.jsonl"));
    if (events.length === 0) {
      console.log(`factory: no tasks yet (ledger: ${join(stateDir, "projects", slug, "ledger.jsonl")})`);
    } else {
      for (const line of taskStatusLines(events)) console.log(line);
    }
  } else {
    const streams = registered
      .map((slug) => ({ slug, events: readOne(join(stateDir, "projects", slug, "ledger.jsonl")) }))
      .filter((stream) => stream.events.length > 0);
    if (streams.length === 0) {
      const ledgerPath = join(stateDir, "ledger.jsonl");
      const events = readOne(ledgerPath);
      if (events.length === 0) {
        console.log(`factory: no tasks yet (ledger: ${ledgerPath})`);
      } else {
        for (const line of taskStatusLines(events)) console.log(line);
      }
    } else {
      // The "All projects" aggregate: each row attributed with its Project's
      // slug — two Projects may share a Task id (`T-01` in each).
      const withTasks = streams.filter((stream) => stream.events.some((event) => event.event === "contract_set"));
      for (const stream of withTasks) {
        for (const line of taskStatusLines(stream.events)) console.log(`[${stream.slug}] ${line}`);
      }
    }
  }
  // The Token Usage section (v0.0.87, ADR 0043 §5): one block per Project
  // with recorded sessions, read straight off the usage rollups — the same
  // local-read lineage as the task lines above, no spool round trip.
  const { statusUsageLines } = await import("./usage-status.mjs");
  const usageLines = statusUsageLines(stateDir);
  if (usageLines.length > 0) {
    console.log("");
    console.log("Token Usage");
    for (const line of usageLines) console.log(line);
  }
  // Machine-wide Gate queue summary (ADR 0068): read directly from
  // `<stateDir>/gate-queue.json` without a spool round trip.
  const { statusGateQueueLines } = await import("./gate-queue-status.mjs");
  const gateQueueLines = statusGateQueueLines(stateDir);
  if (gateQueueLines.length > 0) {
    console.log("");
    for (const line of gateQueueLines) console.log(line);
  }
  process.exit(0);
}

if (command === "gate-queue") {
  const parsed = parseCommandOptions({
    json: { type: "boolean", default: false },
    note: { type: "string" },
    confirm: { type: "boolean", default: false },
    "wait-secs": { type: "string" },
  });
  const sub = parsed.positionals[0];
  if (sub === "status") {
    if (parsed.positionals.length > 1) fail(`gate-queue status: unexpected positional "${parsed.positionals[1]}"`);
    const { GATE_QUEUE_FILENAME, readPersistedGateQueue, snapshotFromGateQueueFile, statusGateQueueLines } = await import("./gate-queue-status.mjs");
    const file = readPersistedGateQueue(join(stateDir, GATE_QUEUE_FILENAME)) ?? { version: 1, paused: false, concurrency: 1, items: [] };
    const snap = snapshotFromGateQueueFile(file);
    if (parsed.values.json === true) await writeJsonAndExit(snap);
    console.log(`Gate queue (concurrency=${snap.concurrency}, paused=${snap.paused}, running=${snap.running.length}, queued=${snap.queued.length})`);
    for (const line of statusGateQueueLines(stateDir)) console.log(line);
    process.exit(0);
  }
  if (stampedSeat !== undefined) {
    console.error(
      `factory: seat-cannot-gate-queue: Seat ${stampedSeat} cannot mutate the daemon Gate queue; Gate queue controls are Owner-only actions.`,
    );
    process.exit(2);
  }
  let request;
  if (sub === "pause" || sub === "resume") {
    if (parsed.positionals.length > 1) fail(`gate-queue ${sub}: unexpected positional "${parsed.positionals[1]}"`);
    if (sub === "pause" && parsed.values.confirm !== true) {
      const { GATE_QUEUE_FILENAME, readPersistedGateQueue, snapshotFromGateQueueFile } = await import("./gate-queue-status.mjs");
      const queuePath = join(stateDir, GATE_QUEUE_FILENAME);
      const persisted = readPersistedGateQueue(queuePath);
      const snap = snapshotFromGateQueueFile(
        persisted ?? { schemaVersion: 1, paused: false, concurrency: 1, items: [] },
      );
      const affected = [...snap.running, ...snap.queued];
      const confirmCommand = `${factoryCmd} gate-queue pause --confirm`;
      const message = `gate-queue pause requires --confirm (${snap.paused ? "currently paused" : "currently active"}, ${snap.running.length} running, ${snap.queued.length} queued).`;
      if (parsed.values.json === true) {
        await writeJsonAndExit({
          ok: false,
          code: "confirmation-required",
          action: "pause",
          paused: snap.paused,
          runningCount: snap.running.length,
          queuedCount: snap.queued.length,
          affected: affected.map((item) => ({
            id: item.id,
            projectSlug: item.projectSlug,
            task: item.task,
            attempt: item.attempt,
            status: item.status,
            ref: `${item.projectSlug}/${item.task}#${item.attempt}`,
          })),
          confirmCommand,
          message,
        }, 2);
      }
      const lines = [
        `factory: confirmation-required: gate-queue pause affects the entire daemon (${snap.paused ? "currently paused" : "currently active"}, ${snap.running.length} running, ${snap.queued.length} queued).`,
        ...(affected.length > 0
          ? affected.map((item) => `  - [${item.status}] ${item.projectSlug}/${item.task}#${item.attempt} (id=${item.id})`)
          : [`  (no running or queued Gate items in ${queuePath})`]),
        "Running Gate items will finish; queued items and new shell Gates will hold until `gate-queue resume`.",
        `Re-run with --confirm to execute:\n  ${confirmCommand}`,
      ];
      console.error(lines.join("\n"));
      process.exit(2);
    }
    request = { id: randomId(), kind: "gate_queue", action: sub };
  } else if (sub === "concurrency") {
    const raw = parsed.positionals[1];
    if (raw === undefined || parsed.positionals.length > 2) fail(`gate-queue concurrency: expected integer >= 1 ("gate-queue concurrency <n>")`);
    if (!/^[1-9]\d*$/.test(raw)) fail(`gate-queue concurrency: invalid concurrency "${raw}" (must be an integer >= 1)`);
    request = { id: randomId(), kind: "gate_queue", action: "concurrency", concurrency: Number(raw) };
  } else if (sub === "cancel") {
    const queueId = parsed.positionals[1];
    if (queueId === undefined || queueId.trim() === "" || parsed.positionals.length > 2) fail(`gate-queue cancel: expected <queueId>`);
    const targetQueueId = queueId.trim();
    const note = typeof parsed.values.note === "string" && parsed.values.note.trim() !== "" ? parsed.values.note.trim() : undefined;
    if (parsed.values.confirm !== true) {
      const { GATE_QUEUE_FILENAME, readPersistedGateQueue, snapshotFromGateQueueFile } = await import("./gate-queue-status.mjs");
      const queuePath = join(stateDir, GATE_QUEUE_FILENAME);
      const persisted = readPersistedGateQueue(queuePath);
      const snap = snapshotFromGateQueueFile(
        persisted ?? { schemaVersion: 1, paused: false, concurrency: 1, items: [] },
      );
      const target = [...snap.running, ...snap.queued].find((item) => item.id === targetQueueId);
      const confirmCommand = `${factoryCmd} gate-queue cancel ${targetQueueId}${note === undefined ? "" : ` --note ${JSON.stringify(note)}`} --confirm`;
      const message = target !== undefined
        ? `gate-queue cancel requires --confirm: will abort ${target.projectSlug}/${target.task}#${target.attempt} (status=${target.status}, id=${target.id}).`
        : `gate-queue cancel requires --confirm: "${targetQueueId}" was not found in local ${queuePath} (${snap.running.length} running, ${snap.queued.length} queued); nothing was sent to the daemon.`;
      if (parsed.values.json === true) {
        await writeJsonAndExit({
          ok: false,
          code: "confirmation-required",
          action: "cancel",
          queueId: targetQueueId,
          found: target !== undefined,
          affected: target === undefined
            ? []
            : [{
                id: target.id,
                projectSlug: target.projectSlug,
                task: target.task,
                attempt: target.attempt,
                status: target.status,
                ref: `${target.projectSlug}/${target.task}#${target.attempt}`,
              }],
          confirmCommand,
          message,
        }, 2);
      }
      const lines = [
        target !== undefined
          ? `factory: confirmation-required: gate-queue cancel will abort ${target.projectSlug}/${target.task}#${target.attempt} (status=${target.status}, id=${target.id}) and settle that Attempt red (cancelled-by-owner).`
          : `factory: confirmation-required: gate-queue cancel "${targetQueueId}" was not found in local ${queuePath} (${snap.running.length} running, ${snap.queued.length} queued); nothing was sent to the daemon.`,
        `Re-run with --confirm to submit:\n  ${confirmCommand}`,
      ];
      console.error(lines.join("\n"));
      process.exit(2);
    }
    request = { id: randomId(), kind: "gate_queue", action: "cancel", queueId: targetQueueId, ...(note === undefined ? {} : { note }) };
  } else {
    fail(`gate-queue: unknown subcommand "${sub ?? "(none)"}" — use "gate-queue status | pause | resume | concurrency <n> | cancel <queueId>"`);
  }
  const reply = await roundTrip(request, waitSeconds(parsed));
  if (parsed.values.json === true) await writeJsonAndExit({ ok: true, summary: reply.summary, gateQueue: reply.gateQueue });
  console.log(`factory: ${reply.summary}`);
  process.exit(0);
}

if (command === "cost") {
  const parsed = parseCommandOptions({ project: { type: "string" } });
  if (parsed.positionals.length > 0) fail(`cost: unexpected positional "${parsed.positionals[0]}" — scope with --project <slug>, never positionals`);

  // The Cost read (v0.0.8, ticket 03 item 4): the same local read as status,
  // shaped for the ladder's cost row. Every duration is ts-derived; every
  // dollar is metered or absent — zero price constants live here (the law).
  // v0.0.92 (ADR 0045 §1): `--project <slug>` reads that Project's isolated
  // `<stateDir>/projects/<slug>/ledger.jsonl`; unscoped, every registered
  // Project's costs render (each row prefixed with its Project slug, matching
  // `factory status`), falling back to the legacy root ledger only when no
  // per-Project ledger holds events.
  const registered = registeredProjectSlugs(stateDir);
  const readOne = (ledgerPath) => {
    const read = readLedgerEvents(ledgerPath);
    if (read.failed !== undefined) {
      die(`cannot read ${ledgerPath}: ${read.failed instanceof Error ? read.failed.message : String(read.failed)}`);
    }
    if (read.corrupt !== undefined) corruptLedger(ledgerPath, read.corrupt);
    return read.missing ? [] : read.events;
  };
  if (typeof parsed.values.project === "string" && parsed.values.project.trim() !== "") {
    const slug = parsed.values.project.trim();
    if (!registered.includes(slug)) fail(`cost: project "${slug}" is not registered — the registered Projects are ${registered.join(", ") || "(none)"}`);
    const events = readOne(join(stateDir, "projects", slug, "ledger.jsonl"));
    if (events.length === 0) {
      console.log(`factory: no tasks yet (ledger: ${join(stateDir, "projects", slug, "ledger.jsonl")})`);
      process.exit(0);
    }
    for (const line of costLines(events)) console.log(line);
  } else {
    const streams = registered
      .map((slug) => ({ slug, events: readOne(join(stateDir, "projects", slug, "ledger.jsonl")) }))
      .filter((stream) => stream.events.length > 0);
    if (streams.length === 0) {
      const ledgerPath = join(stateDir, "ledger.jsonl");
      const events = readOne(ledgerPath);
      if (events.length === 0) {
        console.log(`factory: no tasks yet (ledger: ${ledgerPath})`);
        process.exit(0);
      }
      for (const line of costLines(events)) console.log(line);
    } else {
      for (const stream of streams) {
        for (const line of costLines(stream.events)) console.log(`[${stream.slug}] ${line}`);
      }
    }
  }
  process.exit(0);
}

function isLiveDaemonOwner(targetStateDir) {
  const marker = join(targetStateDir, "ledger-owner.json");
  if (!existsSync(marker)) return false;
  try {
    const parsed = JSON.parse(readFileSync(marker, "utf8"));
    const pid = parsed?.pid;
    if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return Boolean(err && typeof err === "object" && err.code === "EPERM");
    }
  } catch {
    return false;
  }
}

async function submitVaultSpoolRequest(payload, waitSecs = DEFAULT_WAIT_SECS) {
  submit(spoolRoot, payload);
  const reply = await awaitReply(spoolRoot, payload.id, waitSecs * 1000);
  if (reply === null) {
    withdrawUnansweredRequest(spoolRoot, payload.id, {
      home,
      waitSecs,
      mayHave: "changed Private vault state",
      then: "Re-run `factory vault status` to check Vault readiness.",
    });
  }
  if (!reply.ok) {
    die(`vault: ${reply.code ?? "vault-spool-failed"}: ${reply.message ?? "Spool vault operation failed"}`);
  }
  await writeJsonAndExit(reply);
}

if (command === "vault") {
  // v0.0.21–v0.0.22 (ADR 0014): the Private vault's seven verbs, one JSON
  // object on stdout each (spec §User Story 11). The engine is the CLI's
  // behavioral mirror (plugin/bin/vault.mjs) — the CLIs import no src/ code
  // (ADR 0004); test/vault-cli.test.ts pins the mirror to the core engine.
  // Usage failures go through fail() (usage + exit 2); engine refusals carry
  // the stable vault-* codes on stderr, exit 2, never a partial JSON on stdout.
  const parsed = parseCommandOptions({
    repo: { type: "string" },
    ref: { type: "string" },
    branch: { type: "string" },
    to: { type: "string" },
    passphrase: { type: "string" },
    "include-ledger": { type: "boolean" },
    "merge-ledgers": { type: "boolean" },
    "overwrite-configs": { type: "boolean" },
    "runtime-only": { type: "boolean" },
    "asc-key": { type: "string" },
    "asc-key-id": { type: "string" },
    "asc-issuer": { type: "string" },
    "team-id": { type: "string" },
    "gplay-key": { type: "string" },
    "eye-config": { type: "string" },
    app: { type: "string" },
    keystore: { type: "string" },
    "keystore-properties": { type: "string" },
    project: { type: "string" },
    "store-pass": { type: "string" },
    "key-pass": { type: "string" },
    "key-alias": { type: "string" },
    "firebase-project-id": { type: "string" },
    "google-services-json": { type: "string" },
    "google-service-info-plist": { type: "string" },
    "env-local": { type: "string" },
    "store-defaults": { type: "string" },
    file: { type: "string" },
    "no-sync": { type: "boolean" },
    "wait-secs": { type: "string" },
  });
  const sub = parsed.positionals[0];
  const values = parsed.values;
  const refuseOptions = (verb, allowed) => {
    for (const key of Object.keys(values)) {
      if (!allowed.includes(key)) fail(`vault ${verb}: --${key} is not a ${verb} option`);
    }
  };

  if (sub === undefined) fail("vault: a subcommand is required — status | hydrate | pull | push | seal | sync | import");
  const vault = await import("./vault.mjs");

  try {
    if (sub === "status") {
      if (parsed.positionals.length > 1) fail(`vault status: unexpected positional "${parsed.positionals[1]}"`);
      refuseOptions("status", []);
      // The pure local read (the status/cost lineage): the config file and the
      // runtime probes, no spool round trip, no plugin needed.
      await writeJsonAndExit(vault.readVaultStatus(home));
    }

    if (sub === "hydrate") {
      if (parsed.positionals.length > 1) fail(`vault hydrate: unexpected positional "${parsed.positionals[1]}"`);
      refuseOptions("hydrate", ["repo", "ref", "merge-ledgers", "overwrite-configs", "runtime-only", "project", "app"]);
      const runtimeOnly = values["runtime-only"] === true;
      const mergeLedgers = values["merge-ledgers"] === true;
      const overwriteConfigs = values["overwrite-configs"] === true;
      const hasProject = values.project !== undefined;
      const projectRaw = typeof values.project === "string" ? values.project.trim() : "";
      const hasApp = values.app !== undefined;
      const appRaw = typeof values.app === "string" ? values.app.trim() : "";

      if (runtimeOnly && mergeLedgers) {
        fail("vault hydrate: --runtime-only cannot be combined with --merge-ledgers");
      }
      if (runtimeOnly && overwriteConfigs) {
        fail("vault hydrate: --runtime-only cannot be combined with --overwrite-configs");
      }
      if (hasProject && projectRaw === "") {
        fail("vault hydrate: --project <dir> must not be empty");
      }
      if (hasApp && !hasProject) {
        fail("vault hydrate: --app <key> requires --project <dir>");
      }
      if (hasApp && appRaw === "") {
        fail("vault hydrate: vault-invalid-path: --app <key> must not be empty");
      }

      const result = await vault.hydrateVaultDirect(home, {
        ...(typeof values.repo === "string" && values.repo.trim() !== "" ? { repo: values.repo.trim() } : {}),
        ...(typeof values.ref === "string" && values.ref.trim() !== "" ? { ref: values.ref.trim() } : {}),
        ...(mergeLedgers ? { mergeLedgers: true } : {}),
        ...(overwriteConfigs ? { overwriteConfigs: true } : {}),
        ...(runtimeOnly ? { runtimeOnly: true } : {}),
        ...(hasProject ? { projectDir: resolvePath(projectRaw) } : {}),
        ...(hasApp ? { appKey: appRaw } : {}),
      });
      await writeJsonAndExit({
        ok: true,
        mode: "direct",
        repo: result.repo,
        ref: result.ref,
        hydratedFiles: result.hydratedFiles,
        materializedProjectFiles: result.materializedProjectFiles ?? [],
        ...(result.historyImports === undefined ? {} : { historyImports: result.historyImports }),
        ...(result.materialization === undefined ? {} : { materialization: result.materialization }),
        vault: vault.readVaultStatus(home),
      });
    }

    if (sub === "pull") {
      if (parsed.positionals.length > 1) fail(`vault pull: unexpected positional "${parsed.positionals[1]}"`);
      refuseOptions("pull", ["merge-ledgers", "overwrite-configs"]);
      const result = await vault.pullVault(home, {
        ...(values["merge-ledgers"] ? { mergeLedgers: true } : {}),
        ...(values["overwrite-configs"] ? { overwriteConfigs: true } : {}),
      });
      await writeJsonAndExit({ ok: true, mode: "sync", hydratedFiles: result.hydratedFiles, historyImports: result.historyImports, materialization: result.materialization, vault: vault.readVaultStatus(home) });
    }

    if (sub === "push") {
      if (parsed.positionals.length > 1) fail(`vault push: unexpected positional "${parsed.positionals[1]}"`);
      refuseOptions("push", ["include-ledger"]);
      const result = await vault.pushVault(home, ...(values["include-ledger"] ? [{ includeLedger: true }] : []));
      await writeJsonAndExit({ ok: true, pushed: result.pushed, pushedFiles: result.pushedFiles, vault: vault.readVaultStatus(home) });
    }

    if (sub === "sync") {
      if (parsed.positionals.length > 1) fail(`vault sync: unexpected positional "${parsed.positionals[1]}"`);
      refuseOptions("sync", ["repo", "branch", "passphrase", "overwrite-configs"]);
      const result = await vault.syncVault(home, {
        ...(typeof values.repo === "string" && values.repo.trim() !== "" ? { repo: values.repo.trim() } : {}),
        ...(typeof values.branch === "string" && values.branch.trim() !== "" ? { branch: values.branch.trim() } : {}),
        ...(typeof values.passphrase === "string" && values.passphrase !== "" ? { passphrase: values.passphrase } : {}),
        ...(values["overwrite-configs"] ? { overwriteConfigs: true } : {}),
      });
      await writeJsonAndExit({ ok: true, ...result, vault: vault.readVaultStatus(home) });
    }

    if (sub === "import") {
      if (parsed.positionals.length > 1) fail(`vault import: unexpected positional "${parsed.positionals[1]}"`);
      refuseOptions("import", [
        "asc-key",
        "asc-key-id",
        "asc-issuer",
        "team-id",
        "gplay-key",
        "eye-config",
        "app",
        "keystore",
        "store-pass",
        "key-alias",
        "firebase-project-id",
        "google-services-json",
        "google-service-info-plist",
        "env-local",
        "store-defaults",
        "no-sync",
        "wait-secs",
      ]);
      const importInput = {
        ...(typeof values["asc-key"] === "string" && values["asc-key"].trim() !== "" ? { ascKeyPath: resolvePath(values["asc-key"].trim()) } : {}),
        ...(typeof values["asc-key-id"] === "string" && values["asc-key-id"].trim() !== "" ? { ascKeyId: values["asc-key-id"].trim() } : {}),
        ...(typeof values["asc-issuer"] === "string" && values["asc-issuer"].trim() !== "" ? { ascIssuer: values["asc-issuer"].trim() } : {}),
        ...(typeof values["team-id"] === "string" && values["team-id"].trim() !== "" ? { teamId: values["team-id"].trim() } : {}),
        ...(typeof values["gplay-key"] === "string" && values["gplay-key"].trim() !== "" ? { gplayKeyPath: resolvePath(values["gplay-key"].trim()) } : {}),
        ...(typeof values["eye-config"] === "string" && values["eye-config"].trim() !== "" ? { eyeConfigPath: resolvePath(values["eye-config"].trim()) } : {}),
        ...(typeof values.app === "string" ? { appKey: values.app.trim() !== "" ? values.app.trim() : values.app } : {}),
        ...(typeof values.keystore === "string" && values.keystore.trim() !== "" ? { keystorePath: resolvePath(values.keystore.trim()) } : {}),
        ...(typeof values["store-pass"] === "string" && values["store-pass"] !== "" ? { storePass: values["store-pass"] } : {}),
        ...(typeof values["key-alias"] === "string" && values["key-alias"].trim() !== "" ? { keyAlias: values["key-alias"].trim() } : {}),
        ...(typeof values["firebase-project-id"] === "string" && values["firebase-project-id"].trim() !== ""
          ? { firebaseProjectId: values["firebase-project-id"].trim() }
          : {}),
        ...(typeof values["google-services-json"] === "string" && values["google-services-json"].trim() !== ""
          ? { googleServicesJsonPath: resolvePath(values["google-services-json"].trim()) }
          : {}),
        ...(typeof values["google-service-info-plist"] === "string" && values["google-service-info-plist"].trim() !== ""
          ? { googleServiceInfoPlistPath: resolvePath(values["google-service-info-plist"].trim()) }
          : {}),
        ...(typeof values["store-defaults"] === "string" && values["store-defaults"].trim() !== ""
          ? { storeDefaultsPath: resolvePath(values["store-defaults"].trim()) }
          : {}),
        ...(typeof values["env-local"] === "string" && values["env-local"].trim() !== ""
          ? { envLocalPath: resolvePath(values["env-local"].trim()) }
          : {}),
        ...(values["no-sync"] ? { syncAfterImport: false } : {}),
      };
      if (isLiveDaemonOwner(stateDir)) {
        const hasExplicitFlags =
          importInput.ascKeyPath !== undefined ||
          importInput.ascKeyId !== undefined ||
          importInput.ascIssuer !== undefined ||
          importInput.teamId !== undefined ||
          importInput.gplayKeyPath !== undefined ||
          importInput.eyeConfigPath !== undefined ||
          importInput.appKey !== undefined ||
          importInput.keystorePath !== undefined ||
          importInput.storePass !== undefined ||
          importInput.keyAlias !== undefined ||
          importInput.firebaseProjectId !== undefined ||
          importInput.googleServicesJsonPath !== undefined ||
          importInput.googleServiceInfoPlistPath !== undefined ||
          importInput.envLocalPath !== undefined ||
          importInput.storeDefaultsPath !== undefined;
        const spoolImportInput = hasExplicitFlags
          ? importInput
          : {
              ...importInput,
              ...(process.env.ASC_KEY_PATH?.trim() ? { ascKeyPath: resolvePath(process.env.ASC_KEY_PATH.trim()) } : {}),
              ...(process.env.ASC_KEY_ID?.trim() ? { ascKeyId: process.env.ASC_KEY_ID.trim() } : {}),
              ...(process.env.ASC_ISSUER?.trim() ? { ascIssuer: process.env.ASC_ISSUER.trim() } : {}),
              ...(process.env.APPLE_TEAM_ID?.trim() ? { teamId: process.env.APPLE_TEAM_ID.trim() } : {}),
              ...(process.env.GPLAY_KEY_PATH?.trim() ? { gplayKeyPath: resolvePath(process.env.GPLAY_KEY_PATH.trim()) } : {}),
            };
        await submitVaultSpoolRequest(
          { id: randomId(), kind: "vault-import", submitter, ...spoolImportInput },
          waitSeconds(parsed),
        );
      }
      const result = await vault.importVaultSecrets(home, importInput);
      await writeJsonAndExit({ ok: true, ...result, materialization: result.synced?.materialization, pushed: result.synced?.pushed ?? false, vault: vault.readVaultStatus(home) });
    }

    if (sub === "seal") {
      refuseOptions("seal", ["to", "passphrase"]);
      const source = parsed.positionals[1];
      if (source === undefined) fail("vault seal: a file is required (factory vault seal <file> --to <vaultPath> [--passphrase <pass>])");
      if (parsed.positionals.length > 2) fail(`vault seal: unexpected positional "${parsed.positionals[2]}"`);
      const vaultPath = typeof values.to === "string" ? values.to.trim() : "";
      if (vaultPath === "") fail("vault seal: --to <vaultPath> is required — the vault-relative path the envelope stages under");
      const segments = vaultPath.split("/");
      if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
        fail(`vault seal: refusing unsafe vault path "${vaultPath}"`);
      }
      const sourceAbs = resolvePath(source);
      if (!existsSync(sourceAbs)) fail(`vault seal: ${source} does not exist`);
      const result = vault.sealVaultFile(
        home,
        sourceAbs,
        vaultPath,
        ...(typeof values.passphrase === "string" && values.passphrase !== "" ? [values.passphrase] : []),
      );
      await writeJsonAndExit({ ok: true, ...result });
    }

    if (sub === "keystore-writeback") {
      if (parsed.positionals.length > 1) fail(`vault keystore-writeback: unexpected positional "${parsed.positionals[1]}"`);
      refuseOptions("keystore-writeback", [
        "project",
        "keystore",
        "keystore-properties",
        "app",
        "store-pass",
        "key-pass",
        "key-alias",
        "no-sync",
        "wait-secs",
      ]);
      const projectRoot = typeof values.project === "string" ? values.project.trim() : "";
      const keystorePath = typeof values.keystore === "string" ? values.keystore.trim() : "";
      if (projectRoot === "") fail("vault keystore-writeback: --project <dir> is required");
      if (keystorePath === "") fail("vault keystore-writeback: --keystore <path> is required");
      const wbInput = {
        projectRoot: resolvePath(projectRoot),
        keystorePath: resolvePath(keystorePath),
        ...(typeof values["keystore-properties"] === "string" && values["keystore-properties"].trim() !== ""
          ? { keystorePropertiesPath: resolvePath(values["keystore-properties"].trim()) }
          : {}),
        ...(typeof values.app === "string" ? { appKey: values.app.trim() !== "" ? values.app.trim() : values.app } : {}),
        ...(typeof values["store-pass"] === "string" && values["store-pass"] !== "" ? { storePass: values["store-pass"] } : {}),
        ...(typeof values["key-pass"] === "string" && values["key-pass"] !== "" ? { keyPass: values["key-pass"] } : {}),
        ...(typeof values["key-alias"] === "string" && values["key-alias"].trim() !== "" ? { keyAlias: values["key-alias"].trim() } : {}),
        ...(values["no-sync"] ? { syncAfterWriteBack: false } : {}),
      };
      if (isLiveDaemonOwner(stateDir)) {
        await submitVaultSpoolRequest(
          { id: randomId(), kind: "vault-keystore-writeback", submitter, ...wbInput },
          waitSeconds(parsed),
        );
      }
      const result = await vault.writeBackAndroidKeystore(home, wbInput);
      await writeJsonAndExit({ ok: true, ...result, vault: vault.readVaultStatus(home) });
    }

    if (sub === "store-note") {
      if (parsed.positionals.length > 1) fail(`vault store-note: unexpected positional "${parsed.positionals[1]}"`);
      refuseOptions("store-note", ["app", "file", "no-sync"]);
      const file = typeof values.file === "string" ? values.file.trim() : "";
      if (file === "") fail("vault store-note: --file <path> is required");
      const sourceAbs = resolvePath(file);
      if (!existsSync(sourceAbs)) fail(`vault store-note: ${file} does not exist`);
      const content = readFileSync(sourceAbs, "utf8");
      const appKey = typeof values.app === "string" ? values.app.trim() : "";
      const path = appKey !== "" ? vault.writeStoreAppNotebook(home, appKey, content) : vault.writeStoreLessons(home, content);
      let pushed = false;
      if (!values["no-sync"] && (vault.loadVaultConfig(home)?.repo?.trim() ?? "") !== "") {
        const pushRes = await vault.pushVault(home);
        pushed = pushRes.pushed;
      }
      await writeJsonAndExit({ ok: true, path, scope: appKey !== "" ? `apps/${appKey}` : "lessons", pushed });
    }

    fail(`vault: unknown subcommand "${sub}" — use "vault status | hydrate | pull | push | seal | sync | import | keystore-writeback | store-note"`);
  } catch (err) {
    const code = err !== null && typeof err === "object" && typeof err.code === "string" ? err.code : "vault-cli-failed";
    die(`vault: ${code}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

fail(`unknown command "${command}"`);

function die(message) {
  console.error(`factory: ${message}`);
  process.exit(2);
}

// ---- the Cost read (v0.0.8, ticket 03 items 4–5) ------------------------------------------------

/** The lane half of a provider string: `claude/claude-sonnet-5` → `claude`. */
function laneOf(provider) {
  const at = provider.indexOf("/");
  return at === -1 ? provider : provider.slice(0, at);
}

/** One duration, human-shaped: one decimal under 10s, whole seconds under a minute, then m/s, then h/m. */
function fmtDur(ms) {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) {
    const minutes = Math.floor(ms / 60_000);
    return `${minutes}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")}s`;
  }
  const hours = Math.floor(ms / 3_600_000);
  return `${hours}h${String(Math.round((ms % 3_600_000) / 60_000)).padStart(2, "0")}m`;
}

/** The median of a list of numbers; undefined when the list is empty (nothing derivable, never a zero). */
function medianOf(values) {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * One task's Cost-read row, folded from the task's whole ledger slice
 * (grouped once by the caller): attempts, lane (the latest meter's
 * provider, else the latest spawn's — a task the driver never ran has no
 * lane), wall (first spawn → last verdict, both ts-derived; "-" when either
 * end never landed), gate time (the sum over paired
 * gate_started→gate_finished), and the cost cell's three honest states —
 * plus the fourth, no meter line at all, which renders no cost key: a
 * duration-only row (pre-0.0.8 tasks), never a fabricated zero.
 */
function costRow(task, events) {
  let attempts = 0;
  let lane;
  let meter;
  let firstSpawn;
  let lastVerdict;
  let gateMs = 0;
  let gatePairs = 0;
  const gateStartByAttempt = new Map();
  for (const evt of events) {
    if (Number.isInteger(evt.attempt) && evt.attempt > attempts) attempts = evt.attempt;
    if (evt.event === "spawn_dispatched") {
      if (firstSpawn === undefined) firstSpawn = Date.parse(evt.ts);
      lane = evt.provider;
    } else if (evt.event === "meter_written") {
      meter = evt; // the latest meter line wins — a re-run task re-meters
      lane = evt.provider;
    } else if (evt.event === "gate_started") {
      gateStartByAttempt.set(evt.attempt, Date.parse(evt.ts));
    } else if (evt.event === "gate_finished") {
      lastVerdict = Date.parse(evt.ts);
      const started = gateStartByAttempt.get(evt.attempt);
      if (started !== undefined) {
        gateMs += lastVerdict - started;
        gatePairs += 1;
      }
    }
  }
  const wall = firstSpawn !== undefined && lastVerdict !== undefined ? lastVerdict - firstSpawn : undefined;
  const dollars = typeof meter?.usage?.totalCostUsd === "number" && Number.isFinite(meter.usage.totalCostUsd) ? meter.usage.totalCostUsd : undefined;
  let costState = "none"; // no meter line ever — the duration-only row
  if (meter !== undefined) {
    if (dollars !== undefined) costState = "metered";
    else if (laneOf(meter.provider) === "copilot") costState = "subscription"; // $0 marginal is the lane's fact, not a measurement
    else costState = "absent"; // capture ran, the lane reported no dollars
  }
  return {
    task,
    lane,
    attempts,
    wall,
    gate: gatePairs > 0 ? gateMs : undefined,
    dollars,
    costState,
  };
}

/**
 * The Cost read's whole output: one row per contracted task in
 * first-appearance order, then per-lane totals (task count, median + total
 * wall over derivable walls, metered-dollars total with "-" when the lane
 * metered nothing), then the corpus counts. Every duration is a ts pair;
 * every dollar is metered or absent — the price-sheet law holds with zero
 * constants on this side of the ledger.
 */
function costLines(events) {
  // Group once by task (a tasked event can only belong to one row), then
  // fold each row from its own slice — no task ever rescans the whole file.
  const taskOrder = [];
  const byTask = new Map();
  for (const evt of events) {
    if (typeof evt.task !== "string") continue; // taskless lines and unbound git blocks belong to no row
    if (!byTask.has(evt.task)) {
      if (evt.event !== "contract_set") continue; // rows register on the Contract — a ghost's refusal invents nothing
      byTask.set(evt.task, []);
      taskOrder.push(evt.task);
    }
    byTask.get(evt.task).push(evt);
  }
  const rows = taskOrder.map((task) => costRow(task, byTask.get(task)));

  const lines = rows.map((row) => {
    const cost =
      row.costState === "none"
        ? ""
        : row.costState === "metered"
          ? ` cost=$${row.dollars.toFixed(2)}`
          : row.costState === "subscription"
            ? " cost=$0 marginal (subscription lane)"
            : " cost=—";
    return (
      `${row.task} lane=${row.lane ?? "-"} attempts=${row.attempts}` +
      ` wall=${row.wall === undefined ? "-" : fmtDur(row.wall)}` +
      ` gate=${row.gate === undefined ? "-" : fmtDur(row.gate)}` +
      cost
    );
  });

  const laneOrder = [];
  const byLane = new Map();
  for (const row of rows) {
    if (row.lane === undefined) continue; // never driver-run: no lane, still counted in the corpus line
    const family = laneOf(row.lane);
    if (!byLane.has(family)) {
      byLane.set(family, []);
      laneOrder.push(family);
    }
    byLane.get(family).push(row);
  }
  if (lines.length > 0) lines.push("");
  for (const family of laneOrder) {
    const laneRows = byLane.get(family);
    const walls = laneRows.map((row) => row.wall).filter((wall) => wall !== undefined);
    const meteredRows = laneRows.filter((row) => row.costState === "metered");
    const meteredTotal = meteredRows.reduce((sum, row) => sum + row.dollars, 0);
    lines.push(
      `lane=${family} tasks=${laneRows.length}` +
        ` wall-median=${walls.length === 0 ? "-" : fmtDur(medianOf(walls))}` +
        ` wall-total=${walls.length === 0 ? "-" : fmtDur(walls.reduce((sum, wall) => sum + wall, 0))}` +
        ` metered=${meteredRows.length === 0 ? "-" : `$${meteredTotal.toFixed(2)}`}` +
        ` unmetered-rows=${laneRows.length - meteredRows.length}`,
    );
  }
  const meteredCount = rows.filter((row) => row.costState === "metered").length;
  lines.push(`corpus rows=${rows.length} metered-rows=${meteredCount} unmetered-rows=${rows.length - meteredCount}`);
  return lines;
}

function corruptLedger(path, reason) {
  die(`${path} is not a readable ledger: ${reason}`);
}
