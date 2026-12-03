# ADR 0080 — Project-Scoped Helper MCPs, Read-Only Repo Discovery, Disposition Least-Privilege, and 4-Provider Isolation

- **Status:** Accepted — 2026-12-02 (ratified by the Owner over `/grill-me` rounds 1–3, Q1–Q10).
- **Grounded in:** `CONTEXT.md` · `research/project-scoped-mcp-and-provider-isolation.md` · `src/project-settings.ts` · `src/helper-mcp-sync.ts` · `src/skill-hub.ts` · `src/companion-tools.ts` · `src/pi-home.ts` · `src/agy-home.ts` · `src/factory-setup.ts` · `src/vault-materialization.ts` · `src/usage-extractor.ts` · `src/roles-contract.ts` · `plugin/index.server.ts` · `plugin/server/roles.ts` · `plugin/server/factory-setup-runner.ts` · `plugin/server/surface-rpc.ts` · `plugin/bin/agy-pre-tool-hook.mjs` · `plugin/client/factory/{project-panel,helper-mcps,skill-hub}.tsx`.
- **Amends:**
  - [ADR 0039](./0039-unified-peer-helper-mcp-catalog-oauth-sync-and-connectivity-verification.md) (scopes `Peer` Helper MCP delivery by Project settings + auto-detection and by `Peer` disposition, rather than delivering all machine-enabled servers to every Project and disposition).
  - [ADR 0042](./0042-unified-skill-hub-host-ecosystem-discovery-and-project-skill-packs.md) (adds read-only repository skill discovery `.claude/skills/`, `.agents/skills/`, `.codex/skills/`, `.agents/skills.json` with `Repo` provenance badge and repo-wins precedence).
  - [ADR 0067](./0067-paseo-017-antigravity-acp-per-session-mcp-and-live-role-contracts.md) (keeps `usePerSessionAgyMcp = false` lazy mode while enforcing per-project/disposition MCP and per-project/role `SKILL.md` read fences in `agy-pre-tool-hook.mjs`).
  - [ADR 0073](./0073-supervisor-factory-operator-tiered-setup-and-quick-start-onboarding.md) (adds Tier 1 `set_project_helper_mcp` for toggling already-enabled/authenticated machine Helper MCPs on the active Project, while keeping machine `set_helper_mcp`, host-only sync, and `approve_repo_mcp` in Tier 2 `Needs you`).
  - [ADR 0076](./0076-helper-mcp-credential-ownership-static-token-overrides-isolated-oauth-and-keepalive.md) (keeps credential ownership and OAuth refresh machine-wide in `<stateDir>` while binding runtime exposure to Project overrides and SHA-256-verified repo `.mcp.json` trust).

## Context

`paseo-factory` previously stored and resolved `Helper MCP catalog` entries strictly machine-wide (`<stateDir>/helper-mcps.json`) and exposed skills to `Claude`, `Codex`, and `Antigravity` via global symlinks (`~/.claude/skills/`, `~/.codex/skills/`, `~/.gemini/config/skills/`). In multi-project SLP workflows this caused four problems:

1. **Cross-project Helper MCP bleed & tool bloat:** Enabling a stack-specific server (e.g., `supabase`, `expo-mcp`, `firebase`, `chrome-devtools-mcp`) exposed it to every `Peer` across every unrelated Project.
2. **Lack of least-privilege by `Peer` disposition:** Read-only `scout`, `architect`, and `reviewer` Peers received mutating infrastructure MCPs alongside `engineer` Peers.
3. **Uncontrolled global skill visibility & missing repo discovery:** Repository-native `.claude/skills/`, `.agents/skills/`, `.codex/skills/`, `.mcp.json`, and `.pi/mcp.json` files were invisible to `Skill Hub`, `Lead`'s roster, and cross-provider `Peer` provisioning, while non-Pi providers still received ambient global skill metadata.
4. **Hard provider constraints (`Meter` & `agy` eager budget):** Overriding `CODEX_HOME` or `CLAUDE_CONFIG_DIR` breaks `src/usage-extractor.ts` (`~/.codex/state_5.sqlite` and `~/.claude/projects/<sanitized-cwd>/*.jsonl`) and user OAuth, while enabling per-session ACP MCP on `agy` (`1.5.19`) triggers `status=3` eager tool eviction.

## Decision

1. **Two-Tier Helper MCP Architecture (Machine Catalog + Project Overrides, Q1–Q2).**
   - Keep server definitions, credentials (`static_token` > `factory_oauth` > `host_readonly`), `targetProviders`, `vaultSync`, and machine-wide enablement in `<stateDir>/helper-mcps.json` (`helper-mcp-secrets.json`, `helper-mcp-oauth.json`).
   - Extend `ProjectSettings` (`<stateDir>/projects/<slug>/project-settings.json`, `src/project-settings.ts`) with `helperMcps?: string[]` (absent = auto-detect; explicit array including `[]` = Owner override; Reset clears override) and `repoMcpTrust?: Record<string, { sha256: string; approvedAt: string; sourceFile: string }>`.

2. **Two-Group Project Helper MCP Auto-Detection (Q5).**
   - When `project-settings.json` has `helperMcps === undefined`, filter machine-enabled servers to:
     - **Universal:** `exa`, `context7`, `zai-vision`, `sequential-thinking`, plus `open-design` when the Project has an active `openDesignLink`.
     - **Stack-specific:** `expo-mcp` (Expo/RN signals), `supabase` (`@supabase/*` or `supabase/`), `firebase` (`firebase.json`/`.firebaserc`/`firestore.rules`/deps), `chrome-devtools-mcp` (web/browser signals).
   - All other Helper MCPs (e.g., Notion, Figma, custom host servers) default to **off** at Project level until explicitly enabled.

3. **Read-Only Repo Discovery & SHA-256 Trust Gate (Q3, Q6).**
   - Introduce a pure `src/repo-capabilities.ts` scanner that **never writes to `<project-root>`**:
     - **Repo Skills (auto-loaded, `Repo` badge):** Discover `<project-root>/.claude/skills/*/SKILL.md`, `.agents/skills/*/SKILL.md`, `.codex/skills/*/SKILL.md`, and `.agents/skills.json` after realpath containment validation inside `<project-root>`. Repo skills override colliding global `~/.agents/skills/` names.
     - **Repo MCPs (Trust-Gated):** Discover `<project-root>/.mcp.json` and `<project-root>/.pi/mcp.json`. Compute a canonical SHA-256 digest over each server entry (`command`, `args`, `env`, `url`, `serverUrl`, `headers`). Servers remain blocked (`approval_required`) until Owner approval persists matching `repoMcpTrust[name].sha256`; any subsequent diff automatically invalidates trust.

4. **Balanced 4-Provider Isolation Preserving `Meter` and OAuth (Q4).**
   - **Pi (`1.5.2`):** Keep per-Project/per-Task `PI_CODING_AGENT_DIR` (`<stateDir>/projects/<slug>/pi-agent/agent/tasks/<task>/`). Write project + disposition + trusted-repo-filtered `mcp.json` (`lifecycle: "lazy"`), include validated repo skill dirs in `settings.skills`, and guard untrusted `.pi/mcp.json` with `defaultProjectTrust: "never"`.
   - **Claude Code (`2.1.331`):** Preserve `CLAUDE_CONFIG_DIR` (`~/.claude`) so `Meter` (`~/.claude/projects/`) and OAuth remain intact. Materialize a scoped plugin directory under `<stateDir>/projects/<slug>/claude-plugins/<role-or-task>/` symlinked to allowed skills only, and pass `--setting-sources project,local`, `--plugin-dir <scopedDir>`, and `--strict-mcp-config` via `providerOptions.extraArgs` (failing open cleanly to `renderPeerSkillScope` when unsupported).
   - **Codex (`0.166.0`):** Preserve `CODEX_HOME` (`~/.codex`) so `state_5.sqlite` `Meter` and `app-server-daemon` remain intact. Deliver project + disposition + trusted-repo Helper MCPs via `config.mcpServers`, emit `[[skills.config]]` denylist overrides when supported, and keep `renderPeerSkillScope` + native repo `.codex/skills/`.
   - **Antigravity / `agy` (`1.5.19`):** Keep `usePerSessionAgyMcp = false` (`mcp_config.json` Lazy mode) to avoid `status=3` eager tool eviction. Filter `buildRoleKickoffPrompt` rosters by Project/Disposition and enforce both (a) **per-project + disposition `call_mcp_tool` allowlist** and (b) **per-project + role `SKILL.md` read allowlist** inside `plugin/bin/agy-pre-tool-hook.mjs`.

5. **Least-Privilege by `Peer` Disposition — No `Contract.mcps` (Q8).**
   - Do not add `Contract.mcps`; keep MCP scoping Project-level.
   - `engineer` receives the full resolved Project Helper MCP set (including trusted repo MCPs).
   - Read-only dispositions (`scout`, `architect`, `reviewer`) receive ONLY `READ_ONLY_HELPER_MCPS` (`exa`, `context7`, `zai-vision`, `sequential-thinking`, `open-design`), blocking mutating/infrastructure and repo MCPs.
   - `Supervisor` and `Lead` receive ONLY `paseo_factory` (`Lead`'s `Available Peer Helper MCPs` roster is filtered to the active Project).

6. **UI Separation & Two-Tier `supervisor_setup_factory` Authority (Q7).**
   - Keep machine-wide catalog & auth in **Settings → Plugins** (`HelperMcpsCard`).
   - Add a **Project Helper MCPs** section beside `SkillPacks` in `plugin/client/factory/project-panel.tsx` (Desktop read/write + Mobile strict read-only with zero `<button>` elements).
   - Add `set_project_helper_mcp` (`Tier 1` when toggling an already-enabled/authenticated machine MCP on the active Project) and `approve_repo_mcp` (`Tier 2` `Needs you` Setup Proposal, alongside machine `set_helper_mcp`).

7. **Live Peer Semantics & Private Vault Sync Boundaries (Q9).**
   - Project `helperMcps` / `skillPacks` edits apply to the **next `Peer` spawn / handoff** without killing active `Peer`s (`agy-pre-tool-hook.mjs` takes effect immediately on the next tool call).
   - Replicate per-Project `skillPacks` and `helperMcps` via `Private vault` (`src/vault-materialization.ts`), **explicitly excluding `repoMcpTrust`** so each host independently approves local `.mcp.json` commands.

## Considered Options

- **Isolate `CODEX_HOME` and `CLAUDE_CONFIG_DIR` per Task via directory symlinks:** Rejected — risks SQLite lock contention on `~/.codex/state_5.sqlite`, breaks `src/usage-extractor.ts` transcript discovery, and conflicts with `app-server-daemon`, whereas Claude's `--setting-sources` + `--plugin-dir` + `--strict-mcp-config` achieves strict isolation natively.
- **Enable per-session ACP `config.mcpServers` on `agy` (`usePerSessionAgyMcp = true`):** Rejected — `agy 1.5.19` still puts per-session ACP servers into eager mode (`status=3`) and evicts `supervisor_dispatch_lead` / `lead_set_contract` / `agent_claim`.
- **Add per-task `Contract.mcps?: string[]`:** Rejected — forces `Lead` to curate MCPs per wave and bloats `Contract` schemas; Project-level scoping + read-only disposition filtering handles least-privilege cleanly.
- **Sync `repoMcpTrust` across machines via `Private vault`:** Rejected — a repo checkout on Mac Mini may differ or carry unreviewed local `.mcp.json` edits; SHA-256 trust must be approved per host.

## Consequences

- Each Project's `Peer` receives strictly the Helper MCPs and skills belonging to that Project and its assigned disposition, while `Supervisor` and `Lead` retain `paseo_factory`-only isolation.
- Standard Claude/Codex/Pi repository configurations (`.claude/skills/`, `.codex/skills/`, `.agents/skills/`, `.mcp.json`, `.pi/mcp.json`) work uniformly across all 4 providers without `paseo-factory` ever writing into `<project-root>`, protected by a SHA-256 Trust Gate.
- `FACTORY_VIEW_VERSION` remains backward-compatible (additive optional fields only). Implementation will update `CONTEXT.md` entries for `Helper MCP catalog`, `Project skill pack`, and `Role-scoped MCP bridge`.

## Clarifications (v0.34.1)

- **Antigravity Lazy Mode & Repo MCPs:** Because `usePerSessionAgyMcp = false` delivers Helper MCPs through the machine-wide `mcp_config.json`, `Antigravity` lazy mode mounts machine-catalog Helper MCPs only and does **not** inject per-repo `.mcp.json` / `.pi/mcp.json` servers into global `mcp_config.json` (avoiding cross-project tool bleed, `cwd` mismatches, and global session startup overhead). Approved Repo MCPs mount on `Pi`, `Claude Code`, `Codex`, and `OpenCode` Peers, and both `Project helper MCPs` UI and `Available Peer Helper MCPs` rosters state this boundary explicitly.
- **Global Symlinked Skills & Antigravity Plugin Skills (`agy-pre-tool-hook.mjs`):** Owner-installed global skill symlinks under `~/.agents/skills/` (such as `mobile-store-release -> factory-release-lab/skill/mobile-store-release`) remain readable by `Lead` and `Peer` when the skill name is in the seat's allowlist and the resolved target remains contained inside that skill's resolved root. Reads into `~/.gemini/config/plugins/*/skills/` remain denied for `Lead`/`Peer` with an explicit hint to import the skill into `Skill hub` (`~/.agents/skills/`) and enable its pack.
- **Claude Code `Supervisor` Parity & `Lead` Repo-Skill Fence:** `Supervisor` on `Claude Code` receives `--strict-mcp-config` only (omitting `--setting-sources project,local` and `--plugin-dir`) so the Owner's personal `~/.claude/` settings, commands, and skills remain intact; `Lead` retains `--setting-sources project,local` + `--plugin-dir` (preserving `<project-root>/CLAUDE.md` and pinned core Lead skills) and blocks repo `.claude/skills/` entries via `disallowedTools` (`Skill(<name>)`).
- **Mixed-Provider Kickoff Hints:** `renderHelperMcpRoster` emits the `Antigravity seats: ... paseo-factory_helper_<name>` hint only for `Lead` and `Antigravity` `Peer`s, omitting it for `Pi`/`Claude`/`Codex`/`OpenCode` `Peer`s in mixed-provider Projects.
- **Private Vault Reset Pruning:** When a locally checked-out Project resets both `skillPacks` and `helperMcps` to auto (`undefined`), `collectLocalStateIntoRuntime` and `pushVault` delete its stale `config/apps/<canonicalAppKey>/project-settings.json` from `vault-runtime/` and `vault/` so reset Overrides do not resurrect on other hosts, leaving unmatched remote apps untouched.
