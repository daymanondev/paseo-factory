# ADR 0082 — Peer Helper Code Mode Gateway, Gateway RPC Policy, and Always-On 4-Provider Delivery

- **Status:** Accepted — 2026-12-08 (ratified by the Owner over `/grill-with-docs` rounds 1–3, Q1–Q13).
- **Grounded in:** `CONTEXT.md` · `.scratch/codemode-prototype/{codemode-mcp,sandbox-runner,mock-heavy-mcp,demo}.mjs` · `src/helper-mcp-sync.ts` · `src/pi-home.ts` · `src/agy-home.ts` · `src/factory-setup.ts` · `src/roles-contract.ts` · `src/watch.ts` · `plugin/server/roles.ts` · `plugin/bin/agy-pre-tool-hook.mjs` · `plugin/client/factory/project-panel.tsx` · `scripts/generate-policies.mjs` · `package.json`.
- **Amends:**
  - [ADR 0039](./0039-unified-peer-helper-mcp-catalog-oauth-sync-and-connectivity-verification.md) & [ADR 0080](./0080-project-scoped-helper-mcps-repo-discovery-and-provider-isolation.md) (routes `Peer` data/API Helper MCPs and SHA-256-trusted repo `.mcp.json`/`.pi/mcp.json` servers exclusively through a fixed `Helper Code Mode gateway` rather than exposing raw per-server tool schemas, with no user `Native | Code Mode` toggle; amends ADR 0080 Clarification by unlocking approved Repo `.mcp.json` servers on `Antigravity` `Peer`s through the single lazy `helper_codemode` entry while retiring per-server `paseo-factory_helper_<data-api>` entries from global `mcp_config.json`).
  - [ADR 0073](./0073-supervisor-factory-operator-tiered-setup-and-quick-start-onboarding.md) (surfaces `Code Mode` vs `Passthrough` transport classification and host OS network-isolation readiness in `supervisor_inspect_factory` without adding a mode-toggle setup action).
  - [ADR 0076](./0076-helper-mcp-credential-ownership-static-token-overrides-isolated-oauth-and-keepalive.md) (keeps wrapped Helper MCP credentials strictly host-side inside the `Helper Code Mode gateway` rather than copying OAuth token files into `Peer` harness homes for wrapped servers).

## Context

Host measurements and the `.scratch/codemode-prototype/` benchmark established two asymmetric MCP planes in `paseo-factory`:

1. **`Role-scoped MCP bridge` (`paseo_factory`) is already minimal:** `Peer` (`agent`) exposes 2 tools (2,990 B / ~787 tokens), `Supervisor` 7 tools (7,175 B / ~1,888 tokens), `Lead` 13 tools (12,926 B / ~3,402 tokens), and `unbound` 2 tools (1,170 B / ~308 tokens). Wrapping control-plane tools in Code Mode would add a discovery turn and obscure atomic `Choke policy` / `PreToolUse` checks for zero token savings.
2. **`Helper MCP catalog` servers bloat both Turn-0 schemas and mid-conversation payloads:** Host Antigravity MCP schema caches span 310 tools / ~390 KB (~102.6k tokens), with individual servers such as `notion-mcp-server` (24 tools, ~19.6k tokens), `atlassian-mcp-server` (31 tools, ~13.6k tokens), `StitchMCP` (16 tools, ~11.5k tokens), `chrome-devtools-mcp` (33 tools, ~8.2k tokens), and `supabase` (31 tools, ~5.7k tokens). In addition, `supabase` and `exa` queries inject large intermediate JSON payloads between `Peer` turns, accelerating `200k` `Handoff mark` exhaustion.
3. **Throwaway prototype verification (`.scratch/codemode-prototype/demo.mjs`):** A Pure-Node stdio `Helper Code Mode gateway` backed by `node --permission --disable-proto=delete` (`env: {}`) and macOS `sandbox-exec` (`deny network*`) reduced a 40-tool schema from 47,236 B (~12,431 tokens) to 1,210 B (~318 tokens, **-97.4%**), reduced 4 chained upstream payloads from 133,181 B (~35,048 tokens) to 270 B (**-99.8%**) in 36 ms, and enforced FS, network, env-secret, destructive-RPC, and `SIGKILL` timeout boundaries with **zero runtime dependencies**.

## Decision

1. **Always-On `Helper Code Mode gateway` & Surface Boundary (Q1, Q2, Q12):**
   - `Helper Code Mode gateway` (`paseo_helper_codemode`, exposing strictly `helper_search` and `helper_execute`) is the **fixed, sole delivery path** for `Peer` data/API Helper MCPs and trusted repo `.mcp.json`/`.pi/mcp.json` servers. There is **no** per-Project `helperMcpMode` (`Native | Code Mode`) setting, UI toggle, `Private vault` flag, or `supervisor_setup_factory` mode action.
   - `paseo_factory` control-plane tools remain Native MCP across all seats (`Supervisor`, `Lead`, `Peer`, `unbound`).
   - Multimodal and turn-by-turn interactive Helper MCPs (`NATIVE_PASSTHROUGH_MCPS = new Set(["zai-vision", "open-design", "chrome-devtools-mcp", "sequential-thinking"])`) remain Native passthrough so image blocks and visual inspection loops stay intact.
   - Omit `paseo_helper_codemode` from `Peer` `config.mcpServers` / `mcp.json` (and deny `paseo-factory_helper_codemode` in `agy-pre-tool-hook.mjs`) whenever the resolved wrapped server set for `(Project, disposition)` is empty (0-token overhead).

2. **`Peer` Disposition Least-Privilege & `Gateway RPC policy` (Q3):**
   - Preserve [ADR 0080](./0080-project-scoped-helper-mcps-repo-discovery-and-provider-isolation.md) §5 server-level `READ_ONLY_HELPER_MCPS` scoping for read-only dispositions (`scout`, `architect`, `reviewer`) in v1.
   - Enforce a host-side `Gateway RPC policy` inside `helper-codemode.mjs` on every sub-call from `Code Mode runner`: verify server membership in the resolved `(Project, disposition)` set, verify SHA-256 `repoMcpTrust` before connecting repo MCPs, and block destructive infrastructure tools (`delete_project`, `pause_project`, `reset_branch`, `delete_branch`, extensible via policy) even for `engineer` `Peer`s.
   - Keep `Supervisor` and `Lead` strictly isolated to `paseo_factory` (no `Helper Code Mode gateway` access).

3. **Pure-Node `Code Mode runner` & Fail-Closed OS Sandbox Contract (Q4, Q11):**
   - Bundle `helper-codemode.mjs` (`Helper Code Mode gateway`) and `helper-codemode-runner.mjs` (`Code Mode runner`) via `scripts/generate-policies.mjs` into `plugin/bin/` and stage both into `<stateDir>/runtime-bin/` ([ADR 0075](./0075-factory-command-relay-watch-slicing-handoff-validation-and-peer-prompt-unification.md)), preserving `package.json` zero runtime dependencies.
   - Execute each `helper_execute` invocation in an ephemeral child process running `node --permission --disable-proto=delete` with **`env: {}`** (zero host secrets, zero FS, zero `child_process`, zero worker threads, zero native addons) wrapped in OS network isolation: `/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)'` on macOS, or `bwrap --unshare-net` / `unshare -rn` on Linux when present.
   - **Fail closed on hosts lacking OS network isolation** (e.g., Windows or Linux without `bwrap`/`unshare`): `helper_execute` refuses execution with an explicit OS-isolation diagnostic rather than maintaining a parallel Native fallback or running unsandboxed network-capable JS. Keep `Code Mode runner` behind a thin single-file boundary so a QuickJS WASM runner can be plugged in later if cross-OS support is required.

4. **Resilience to Stale / Outdated MCPs (Q7):**
   - **Stale tool schemas:** Connect upstream MCPs lazily per `Peer` session without persisting tool schemas to disk; expose `helper_search({ refresh: true })` (returning compact `declare namespace mcp.<server>` `.d.ts` signatures) and automatically invalidate the server cache + re-fetch `tools/list` once when an upstream `tools/call` returns JSON-RPC `-32601` (`Unknown tool`).
   - **Stale credentials / OAuth:** Keep Static Tokens and OAuth tokens strictly on the Host side (never copied into wrapped Peer harness files). Re-read `<stateDir>/helper-mcp-secrets.json` and `<stateDir>/helper-mcp-oauth.json` on upstream connect and re-read + retry once on HTTP `401`, returning a structured `auth_expired` error so `Peer`s escalate cleanly via `agent_ask`.
   - **Repo `.mcp.json` drift:** Re-verify canonical SHA-256 against `project-settings.json -> repoMcpTrust` before opening any repo MCP connection; fail closed (`approval_required`) on digest drift.
   - **Partial-failure isolation:** Connection or schema errors on one upstream MCP populate `connectionErrors` in `helper_search` without failing healthy servers.

5. **4-Provider Delivery & `Antigravity` Consolidation (Q8):**
   - **`Pi`, `Claude Code`, `Codex`, `OpenCode`:** `resolveRoleScopedMcpServers` replaces all wrapped data/API Helper MCPs and trusted repo MCPs with the single `paseo_helper_codemode` entry (passing Project root, slug, state dir, and disposition context), alongside any enabled `NATIVE_PASSTHROUGH_MCPS`.
   - **`Antigravity` (`usePerSessionAgyMcp = false`):** `<agyPluginsDir>/paseo-factory/mcp_config.json` is consolidated to `paseo_factory` + `helper_codemode` (`paseo-factory_helper_codemode`) + enabled `NATIVE_PASSTHROUGH_MCPS`, retiring per-server `paseo-factory_helper_<data-api>` entries. `plugin/bin/agy-pre-tool-hook.mjs` allows `paseo-factory_helper_codemode` strictly for `Peer` sessions whose `(Project, disposition)` resolves >= 1 wrapped server, denies it for `Supervisor`, `Lead`, and empty-set `Peer`s, and denies raw/legacy aliases for wrapped servers. **Amending ADR 0080's Clarification:** approved Repo `.mcp.json` / `.pi/mcp.json` servers now execute on `Antigravity` `Peer`s via `paseo-factory_helper_codemode`.

6. **Observability (`Watch` / `Report`), Resource Caps, & UI/Operator Surface (Q9, Q13):**
   - Every `helper_execute` result includes a structured `_trace` array (`server`, `tool`, `ok`, `blocked`, `ms`, `resultBytes`, `argsPreview <= 200` chars) inside the `Peer` transcript so `Watch` (`src/watch.ts`) and `Report` audit every upstream sub-call without adding `ledger.jsonl` spam.
   - Resource bounds: `code <= 32 KB`, `timeoutMs` default `15s` (clamped `200ms..60s`, hard `SIGKILL`), response payload `<= 16 KB` (oversized outputs fail with guidance to filter inside the script).
   - `Project Helper MCPs` (`plugin/client/factory/project-panel.tsx`) keeps its existing layout (no mode toggle), adding compact `Code Mode` / `Passthrough` transport badges per server (Desktop and read-only Mobile) plus an OS-sandbox warning banner when unsupported. `supervisor_inspect_factory` and `Available Peer Helper MCPs` rosters report the same classification and sandbox readiness.

## Considered Options

- **Wrap `paseo_factory` control-plane tools (`Supervisor` / `Lead` / `Peer`) in Code Mode:** Rejected — `paseo_factory` already exposes only 2–13 tightly scoped tools; wrapping it adds discovery latency and hides explicit JSON arguments from `Choke policy`, `agy-pre-tool-hook.mjs`, and `notifications/tools/list_changed`.
- **Keep a per-Project `Native | Code Mode` toggle (`helperMcpMode`) or silent internal Native fallback:** Rejected — doubles config, `Private vault`, `supervisor_setup_factory`, UI, and 4-provider test surfaces for wrapped servers; always-on Code Mode with fail-closed OS sandbox checks keeps one deterministic transport path.
- **Bundle QuickJS WASM or require external `deno` on Day 1:** Rejected — breaks `paseo-factory`'s zero-dependency Pure-Node packaging (`dependencies: undefined`) or introduces external CLI installation friction; isolating `Code Mode runner` behind a single file preserves a clean swap path to QuickJS WASM if Windows support is needed later.
- **Tool-level read-only RBAC on mutating servers (`supabase`, `notion`) for `scout`/`reviewer` in v1:** Deferred — keeps [ADR 0080](./0080-project-scoped-helper-mcps-repo-discovery-and-provider-isolation.md) §5 server-level `READ_ONLY_HELPER_MCPS` intact until curated per-server read-only tool allowlists are defined.
- **Wrap multimodal/interactive servers (`zai-vision`, `chrome-devtools-mcp`, `open-design`, `sequential-thinking`):** Rejected — image-returning and turn-by-turn inspection tools require native MCP content blocks inside the model loop.

## Consequences

- **Drastic context and token reduction:** All data/API Helper MCPs and trusted repo MCPs collapse to a fixed ~318–900 token footprint at Turn 0 regardless of server count, while intermediate JSON filtering happens inside `Code Mode runner`.
- **Unified RBAC and Antigravity repo-MCP parity:** Host-side `Gateway RPC policy` enforces Project scope, disposition boundaries, SHA-256 repo trust, credential isolation, and destructive-tool denylists in one place across all 4 providers, including approved Repo `.mcp.json` on `Antigravity`.
- **Platform constraint:** `helper_execute` requires macOS `sandbox-exec` or Linux network-namespace isolation (`bwrap`/`unshare`) until a cross-platform QuickJS WASM runner is added.
- **Documentation updates:** `CONTEXT.md` adds `Helper Code Mode gateway`, `Gateway RPC policy`, and `Code Mode runner` and updates `Helper MCP catalog`.
