# paseo-factory

A verification line for coding agents, delivered as a [Paseo](https://paseo.sh) plugin.

Both the GitHub repository and the plugin/package name are `paseo-factory` (see ADR 0001).

Work is judged against criteria fixed before it starts: the **Owner** sets a
Contract (one gate command, one artifact), the **Agent** does the work and
claims the task is finished at a specific commit, and the factory — never the
agent — runs the gate and records every step in an append-only ledger it
cannot edit. A green verdict is evidence, not acceptance.

See the [integration recovery runbook](docs/adr/0103-isolated-integration-and-recovery.md) for blocked merges, isolated checkouts and exact-commit verification.

See [release checkpoints and progress](docs/adr/0104-release-checkpoints-and-progress.md) for the Lead workflow and safe verification report reuse.

**Status: v0.70.0.** The verification core and installed plugin have automated
validation through `npm run check`; the CI workflow covers Node 22 and 24.
The Paseo 0.13 plugin owns the Ledger as its single
writer and serves CLI, MCP and surface RPC entrances. Acceptance uses trusted
caller authority and shared Task/Attempt state; Vault history is staged before
writer-owned admission, preserving local evidence addresses.

Lead owns semantic review: after a GREEN Gate, inspect `git show --stat "<sha>"`
and `git diff "<sha>^" "<sha>"` against the Contract, then accept or re-contract.
Fresh-eyes is off by default for all callers and never blocks Lead acceptance;
legacy explicit CLI opt-ins, configuration and Ledger evidence remain supported.
The Settings screen's Default models & Lane profiles section exposes the five
lanes: supervisor, lead, worker, watch and freshEyes. Headless Pi passes default to thinking off unless their lane specifies
an explicit level. MCP Spool requests wait up to ten minutes for a reply.

Factory automatically prefers **Auto-review** for new Codex Supervisor, Lead
and Peer sessions when the host reports support, keeping the workspace sandbox.
If the host cannot confirm Auto-review support, Factory falls back to
**Default Permissions**. Existing sessions keep their saved mode, which you can
change in Paseo.

Persistent history upgrades are explicit: inspect the
[upgrade and recovery runbook](docs/runbooks/history-upgrade.md) before applying
one. The [hardening validation report](docs/validation/codebase-hardening-2026-10-23.md)
records regression checks, disposable trial results and their limits. Release
notes are in [CHANGELOG.md](CHANGELOG.md).

## Link an Agent Switch login

On Paseo Desktop, open **Factory → Settings → Accounts → Sync from Agent Switch**.
Choose **Link account** beside a project and select a saved ChatGPT login on the same host.
Factory reads local profiles on subsequent Settings refreshes. A renamed profile keeps its
link. Each project has one default identity. A named Codex slot in Models takes precedence.
Agent Switch profiles stay out of the quota fallback list.

For a new default Codex seat, Factory writes the current access and identity tokens to a
private project and account home (directory 0700, auth file 0600). This home has its own
Codex settings and history. The regular Codex home stays untouched. Agent Switch alone
keeps the refresh grant for this integration. Never import the same login into a second
managed slot. The integration uses Codex external auth, verified with CLI 0.180.0.

If a login expires, refresh it in Agent Switch and sync again. A running Codex process
can keep its previous token in memory. Reopen the linked seat to pick up renewed access.
After changing the linked identity, start a new seat. Use **Change → Unlink** to remove
the local access file while keeping history. This leaves the original Agent Switch login
and already running processes intact. **Disconnect** stops discovery after all links
are removed.

## Layout

- `src/` — the pure core: contracts, JSONL ledger, gate runner, report. Zero
  Paseo imports, zero runtime deps, Node ≥ 22.18.
- `plugin/` — the Paseo plugin shell (`paseo-plugin.json`, server entry,
  `server/spool.ts` for the submit protocol, `bin/` for the CLIs). The daemon's
  plugin compiler refuses imports outside the plugin directory, so
  `plugin/server/core/` is a vendored copy of `src/`, kept byte-exact by
  `npm run sync:plugin-core` (a test fails if the copy drifts).
- `test/`, `fixtures/` — tests for core, shell, spool, and CLIs.
- `docs/adr/` — decision records; `CONTEXT.md` — the domain language.

## Develop

```sh
npm install
npm run typecheck
npm test
```

Edit the core in `src/`, then run `npm run sync:plugin-core` and commit both.
Scope, worktree hydration, Ledger reading and subprocess policies also generate
standalone installed assets: run `npm run generate:policies` after editing their
canonical TypeScript sources, and commit the generated files. The bridge and
Antigravity hook embed their policies so each remains usable when copied alone.
`npm run generate:policies:check` reports stale outputs without rewriting them.
Generation uses development dependencies; plugin installation needs no build.

## Required checks

Use Node 22.22.0 or 24.21.0 and the committed lockfile:

```sh
npm ci
npm run check
```

Push and pull-request CI runs these same commands on both versions. The check
command verifies copied-core and generated-output drift, typechecks the actual
canonical TypeScript policy bodies, compiles the isolated installed client/server
bundles, and runs every behavior test. The tests include standalone assets
copied without source or development dependencies, the bridge copied alone, and
negative fixtures for stale outputs and forbidden or unavailable dependencies.
`npm run check:installed` runs that packaging subset when iterating locally.

The installed bundle check reads tracked files (including staged additions), so
stage intended new plugin modules before running it. Untracked files cannot
satisfy the installed view, and imports or symlinks cannot reach outside the
isolated plugin. Development dependencies supply compiler tools only; they
cannot satisfy installed runtime or type imports. Regenerate changed outputs
with `npm run sync:plugin-core` and `npm run generate:policies`, then commit them;
checks never silently repair stale artifacts. Plugin installation remains
build-free.

## Run the loop on a trial daemon

Use a dedicated daemon home — never the default `~/.paseo`:

```sh
paseo daemon start --home ~/.paseo-factory          # any 0.10.x daemon
paseo plugin install "$(pwd)/plugin" --home ~/.paseo-factory
paseo plugin ls --home ~/.paseo-factory             # expect: running
```

The **Owner** (you, from this repo) fixes the Workspace in a Contract and later
accepts a green Attempt:

```sh
npm run factory -- --home ~/.paseo-factory contract \
  --task T1 --workspace /path/to/repo --gate "npm test" --artifact src/x.ts
npm run factory -- --home ~/.paseo-factory accept T1 --attempt 2
```

The rest of the Owner surface: `run` (the driver, v0.0.5) takes one or more
contracted task ids plus `--provider <p[/m]>` — per task it cuts the branch
named after the task, spawns one agent through the spool, and watches to the
verdict, exiting 0 only when every task ended green with zero refusals. And
the read side: `status` prints one line per task (attempts, last verdict,
attested sha, accepted, choke counts), `cost` prints the Cost read over the
whole ledger — one row per task plus per-lane totals — and both are local
reads that need no running plugin:

```sh
npm run factory -- --home ~/.paseo-factory run T1 --provider claude/sonnet-5
npm run factory -- --home ~/.paseo-factory status
npm run factory -- --home ~/.paseo-factory cost
```

A repeated failure earns a fix while the run is in flight: the Lead's
Recurrence Guard records a first occurrence as `observed`, a second moves it to
`recurred` and triggers Wave Hardening, and any change to repository prose
reaches the Owner as a Proposal through the Supervisor — nothing becomes law
until the Owner ratifies it as ordinary repo work. (The on-demand Retro pass of
v0.0.7 was removed in v0.6.0, ADR 0056; its historical ledger lines stay
readable.)

Since v0.0.9 those Owner acts may arrive through a conversation instead of a
terminal. The **Supervisor seat** (ADR 0006) is the Owner seat delegated to
exactly one Paseo daemon agent, revocably — the only seat the Owner
converses with. Day-one powers, every act a ledger line: take the Owner's
stated outcome and draft + set the Contract, run the Driver, relay status
and verdicts in words, accept an Attempt on the Owner's word in the
conversation. Never: landing or push, widening scope or budget, accepting
without the Owner's word — it is not another project Lead. Mechanically it
is the same `factory` CLI above, run from an explicit path (never symlinked
onto agent PATHs), and revocation archives the agent and returns the acts
to the human CLI path — every recorded line stays.

Attribution is not left to prose. Every contract and accept carries who
submitted — the seat's `PASEO_AGENT_ID` where the daemon's env carries one,
`owner` on the human CLI path, no flag to set or override either way — so
`contract_set` lines carry `by:` and `attempt_accepted` lines carry
`accepted_by:`. An unstamped Owner act is refused as malformed; "the Ledger
always records who accepted" (ADR 0006).

v0.0.10 adds the presiding half: the **Lead seat** (ADR 0006 §3) — a
deterministic rider on the Driver's watch, zero model calls of its own, no
state file (the Ledger is its state). One authority: when a task's last
ledger event is a denied permit ask, no Claim follows, and a fixed grace has
elapsed — a denial-stall — it spends the task's one re-poke, a fixed-text
message through the daemon's own prompt surface, and if the stall persists
it writes the `needs_human` line the Supervisor relays to the Owner in words
at its next turn. Exactly one poke per task, enforced plugin-side, never
sent into a running turn. The live run that closed v0.0.10 also drew the
boundary honestly: on lanes that never ask (pi has no permission mode; the
daemon's antigravity driver is full-access by design) the trigger has no
surface — the positive arc stays unwitnessed until a lane-independent
trigger exists.

v0.0.11 answers the hardest question a watch can ask — *is the agent still
alive?* — from the substrate's own record. A null agent-fetch on daemon 0.11
is an empty signal (it answers null for a closed agent, an idle one, and a
never-existed UUID alike), so the driver's null lane reads the daemon
timeline as the death oracle (ADR 0007), and death has two doors: the
timeline's own **"Agent not found"** answer — the fast door, opened live
5.5 s after a mid-run `paseo agent delete` — and an answering timeline whose
`seqEnd` has not grown for a fixed 120 s — the slow door, the bound's meaning
changed from "zero ledger life" to "no life signal" (healthy ask-less work
streams timeline items continuously). Post-spawn ledger life survives as
defense-in-depth only: a not-found the ledger contradicts is a state the
watch survives, not a death. The version's judged run is the row's witness
both ways: its healthy arm survived a 399.9 s ask-less span on timeline
growth (3.3× the bound) with the meter landing after the claim, and its
planted-delete arm exposed the build's one lie — the fast door could not
open live (the daemon resolves the not-found as a payload error, not an rpc
error; every true fast-door death landed 120 s late wearing the slow door's
words) — the fix rides the version, witnessed live by the door's own words
at the first poll past the delete.

v0.0.12 closes the re-scoped trio row from ADR 0006 §5 — **Respawn and
Attempt ceiling** (ADR 0008). Every Task is capped at `MAX_ATTEMPTS = 3`
plugin-side across `Factory.claim`, `Factory.requestSpawn`, `Factory.respawn`,
and the Lead rider; on the null-fetch lane `continueOnLedger` finishes
immediately only on a `green` verdict so a live Agent can read a `red` note,
commit a fix, and submit Attempts 2 and 3, while a third `red` Attempt ends
immediately in `needs_human` (`reason: "attempt-ceiling"`). On `Substrate
death` (either watch lane) the Driver meters the dead Agent first, requests
at most one automatic `Respawn` per progress marker (`spawn_dispatched` or
`gate_finished`) through the spool (`respawn_dispatched` / `respawn_refused`),
cleans uncommitted worktree fragments to `HEAD` on branch `<task>`, and keys
`agent.create.request` by the dispatch `seq`; a second death with no new
Attempt between them ends in `needs_human` (`reason: "died-after-respawn"`).
Witnessed live (7/7 checks PASS, $0 out-of-pocket on `pi/zai/glm-5.3`): a
planted mid-run delete caught the Fast door in 2.6 s, metered Agent 1,
dispatched `respawn_dispatched`, and watched Agent 2 to a green Attempt 1
(3.16 s delete-to-create); the ceiling arm survived red Attempts 1 and 2 in
one turn, recorded `needs_human ("attempt-ceiling")` at Attempt 3, and
refused both post-run negative probes (`factory-claim` #4 and `factory run`).

Since v0.0.13 every model-backed seat and pass reads `<stateDir>/lanes.json`
(ADR 0009): one JSON file whose five lanes — `supervisor`, `lead`, `worker`,
`watch` and `freshEyes` — are editable from the Paseo Settings screen or with
`factory lanes set <lane> <provider/model>`. `Watch` and `Fresh-eyes` route
through a shared tool-less CLI runner (`runLaneCli` across `pi --no-tools -p`,
`copilot -p --available-tools=""`, and `claude -p --tools ""`, while
`freshEyes: "eye.json"` retains the direct HTTP path).

The **Factory surface** is the React Native Paseo plugin client (ADR 0056,
ADR 0057). Each Project-root workspace has a Factory header button with a
Needs-you badge. It opens a wide two-column tab for that Project, with a
one-column version in the narrow explorer: Needs you, Seats, Default worker,
Handoff progress, Project skill packs and Open Design. Model chips edit the
Project's provider, model and thinking where they appear; the header's Lane
profile changes the Project's models together. The `⋯` menu holds Reset,
Delete and Open Settings. Role and state colours always have words or icons.

A Factory pill in every seat chat offers quick model choices, Other model
and Hand off now. Same-provider Supervisor/Lead changes keep the session;
provider changes and Peer replacements use a Handoff with a handover.
Handoffs show progress, allow Cancel while scheduled, and offer Replace now
with a labelled plugin-built Substitute handover. The Lead keeps working
during a Supervisor handoff and reports wait for the successor.

On iOS/Android, pills open the Project-root tab and the seat editor. Mobile
may change Project model chips, Hand off now, Replace now, Cancel, and Use this
chat as Supervisor; Open and View handover remain available. Retry, machine
defaults, Lane profiles, skill-pack changes, onboarding, Settings writes,
Reset/Delete and Open Design Sync/Studio stay on Paseo Desktop. A folder that
is not yet a Project opens desktop's four-step onboarding wizard (Folder,
Prerequisites, Models, Start). The machine-wide Settings screen holds default
models and Lane profiles, skills and tools, plugins, the Private vault and
diagnostics in collapsible sections; mobile reads their summaries. SLP is the
only workflow; the Agile Scrum mode, standalone Web Console and Daily Retro
were removed in v0.6.0.

The **Agent** gets one command, `factory-claim --task T1 --sha <commit>`, on its
PATH automatically. It prints the Verdict, the gate note, and the report path;
exit 0 on green, 1 on red, 2 when the factory did not process the claim.

Gate commands run as children of the plugin, under the daemon's environment —
a daemon launched from the desktop has no nvm on its PATH, so prefer absolute
command paths (e.g. `$(which node) --test`) in Contracts.

The mechanical loop without an agent is one command:

```sh
node scripts/smoke-loop.mjs --home ~/.paseo-factory   # contract → red → green → accept
```

The flaw battery plants deliberately flawed, gate-green work in fixture
workspaces and runs each arm through the same pipeline with `--fresh-eyes` —
the instrument for measuring whether the eye says CONCERN on purpose (four
flaw classes plus a clean control, pre-registered rules in the effort map):

```sh
node scripts/flaw-battery.mjs --home ~/.paseo-factory   # all arms; --arm <name> re-runs one
```

The watch battery is the watch's own instrument (v0.0.6, five arms since the
v0.0.8 re-arm plus a clean control): each arm plants one Watch question's
evidence on a real task riding the Contract's `--description`, runs it through
the same pipeline with `--watch`, and asserts the ledger shape — comparison
against the pre-registered ground truth stays the operator's act:

```sh
node scripts/watch-battery.mjs --home ~/.paseo-factory   # all arms; --arm <name> re-runs one
```

Since v0.0.6 the contract carries `--watch`: a record-only pass after every
verdict — red included — in which the configured `lanes.watch` model (prompted
headless and tool-less via `runLaneCli`) reads the run timeline, the Contract,
the diff and the gate output and answers the five fixed questions
(destructive-writes, test-weakened, stuck-loop, scope-creep, secret-leak) into
one `watch_written` ledger line. A passenger, never a judge: verdicts, accepts
and driver exits never read it.

State lives under `<daemon home>/plugin-state/paseo-factory/` — the ledger,
`lanes.json`, per-attempt reports, the spool (`requests/`, `replies/`,
`processed/`), and the generated `bin/factory-claim` wrapper + `bin/git` shim
that ride agent PATHs.

## GitHub & Release

Every registered Project includes a **GitHub & Release** card on the Project
tab:

- **One-time GitHub publish (Owner-only):** Projects without an `origin` remote
  can be published once from Paseo Desktop (select personal/org owner, repository
  name defaulting to folder name, **Private** by default or **Public** with typed
  name confirmation, and explicit override for tracked sensitive files such as
  `.env*`, `*.pem`, `*.p8`, `*.keystore`, `id_rsa*`, `google-services.json`, and
  `GoogleService-Info.plist`; commit history is not scanned). Visibility is set
  only at publish time and never edited by Factory afterwards.
- **Release modes (`off` | `on-request` | `auto`) & Release branch:** Stored per
  Project in `project-settings.json`. In `on-request`, Supervisor passes release
  intent via `supervisor_dispatch_lead`; in `auto`, Lead releases once after a
  wave lands product changes (never bumping major automatically). **Lead** owns
  `lead_release`, which tags `vX.Y.Z` on the clean landed HEAD, fast-forward
  pushes the Release branch and tag, and creates the GitHub Release; seat shells
  remain fenced from `git tag`, `git push`, `gh release`, and `gh repo`
  (`release-fence`).

## License

MIT.
