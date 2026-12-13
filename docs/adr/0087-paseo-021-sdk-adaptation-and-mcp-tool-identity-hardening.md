# ADR 0087 — Paseo 0.21.2 SDK Adaptation and MCP Tool Identity Hardening (#12492)

- **Status:** Accepted — 2026-12-13 (ratified by the Owner via `/grill-with-docs` round 1, Q1–Q4; implemented and verified across `paseo-factory` and `factory-release-lab`).
- **Grounded in:** `@getpaseo/{plugin,protocol}@0.21.2` · Paseo releases `v0.20.3`–`v0.21.2` (`#9260`, `#12224`, `#12252`, `#12336`, `#12492`, `#12531`, `#12585`, `#12586`, `#12587`, `#12599`, `#12701`, `#12823`, `#12827`, `#12874`, `#12882`, `#12883`, `#12990`, `#13076`) · `package.json` · `plugin/paseo-plugin.json` · `src/{choke,watch}.ts` · `plugin/server/{choke,roles,core/choke,core/watch}.ts` · `plugin/bin/agy-pre-tool-hook.mjs` · `test/{choke,watch,shell,roles}.test.ts` · Companion plugin `factory-release-lab` `v0.0.28` (`package.json`, `plugin/paseo-plugin.json`, `bin/release-lab.mjs`).
- **Amends:**
  - [ADR 0027](./0027-paseo-0-13-open-ended-plugin-requirements-and-sdk-adoption.md), [ADR 0067](./0067-paseo-017-antigravity-acp-per-session-mcp-and-live-role-contracts.md), and [ADR 0086](./0086-paseo-020-sdk-adaptation-raw-popover-layout-and-cli-bridge-retirement.md): advances SDK devDependencies to `0.21.2` and `zod` devDependencies to `4.6.7` across `paseo-factory` and `factory-release-lab` while preserving `requirements.paseo: ">=0.13.0"` across mixed-version hosts.

## Context

Auditing Paseo releases from `v0.20.3` through `v0.21.2` (diffing both `@getpaseo/plugin` and `@getpaseo/protocol` tarballs and reviewing upstream PRs) against `paseo-factory` (`v0.41.1`) and `factory-release-lab` (`v0.0.28`) established:

1. **Daemon & plugin runtime compatibility holds — with one skipped release (`v0.21.0`) and one Desktop modal fix (`v0.21.2`):**
   - Daemon WebSocket RPCs (`daemon-cli.ts`, `driver.mjs`), `local-credential` auth (restored for non-loopback `daemon.listen` in `v0.21.1` `#12990`, reverting `v0.21.0`'s `#12823` restriction), lifecycle hooks (`addHook` / `before` / `on`), `server.handle` subscriptions (`#12585`), `ProviderOverridesSchema`, and `AgentLifecycleStatus` (`["initializing", "idle", "running", "error", "closed"]`, with `"waiting"` `#12252` added only to `WorkspaceIndicator` / `WorkspaceStateBucket`) remain backward-compatible.
   - Paseo `v0.21.2` (`#13076`) fixes a Desktop/Web infinite focus-trap freeze when a plugin `<Modal>` opens over an active Paseo sheet, menu, or Command Center (`paseo-factory` renders `<Modal>` in five surfaces and `factory-release-lab` in `shell.tsx`), and `#9260` moves `@getpaseo/plugin`'s exact `peerDependencies.zod` from `4.4.3` to `4.6.7` (saving ~70 MB RSS and ~85 ms load time per worker/plugin host) with zero SDK API changes relative to `v0.21.1`.
2. **MCP tool naming & structured `mcp` identity regressions (`#12492`, `>= v0.20.3`):**
   - Paseo `>= 0.20.3` attaches optional `mcp?: { server: string; tool: string }` to `ProviderToolCall` / `AgentPermissionRequest` and formats `name` per provider: `server.tool` (Codex, Pi, Antigravity), `server / tool` (OMP), `server_tool` (OpenCode v1), and `mcp__server__tool` (Claude).
   - `src/choke.ts`'s `isForbiddenPaseoToolName` previously matched only `mcp__paseo__`, `paseo:`, and five `paseo_*` names — allowing `paseo.create_agent`, `paseo / list_agents`, and OpenCode `paseo_<tool>` (`mcp.server === "paseo"`) to slip past `seat-paseo-tool-fence` into default-allow. Similarly, `isPaseoFactoryToolName` missed `paseo_factory.*` and `paseo_factory / *`, risking false `seat-write-fence` denials when `extractWriteFilePaths` scanned `paseo_factory` arguments.
   - `plugin/bin/agy-pre-tool-hook.mjs` checked only `FORBIDDEN_PASEO_TOOLS` and `mcp__paseo__` (ignoring `paseo:`, `paseo.`, `paseo / `, and `call_mcp_tool`'s `ServerName === "paseo"`).
   - `src/watch.ts`'s `extractHelperExecutePayload` matched `/(?:^|[_/])helper_execute$/i` only, missing `paseo_helper_codemode.helper_execute`, `paseo_helper_codemode / helper_execute`, and `item.mcp?.tool`.
3. **Required `PluginSessionOpenRequest.capabilities` (`#12587`) & widened `ToolPolicy` (`#12531`):**
   - `@getpaseo/plugin@0.21.x` adds `readonly capabilities: PluginSessionOpenCapabilities` to `PluginSessionOpenRequest` (optional only on hook return objects), and `#12531` widens `ToolPolicy.preapproved` from `{ server, tool }[]` to `ToolRef[]` (`McpToolRef | NativeToolRef`) plus `unmatched?` and `denyMessage?`. Test fixtures in `test/shell.test.ts` and `test/choke.test.ts` need `capabilities`, and `AgentCreateRequest.config.toolPolicy` in `plugin/server/roles.ts` must accept the widened `ToolRef` / `unmatched` / `denyMessage` shape.

## Decision

1. **Target `@getpaseo/{plugin,protocol}@0.21.2` + `zod@4.6.7` while keeping `requirements.paseo: ">=0.13.0"`:**
   - Bump `devDependencies["@getpaseo/plugin"]` and `devDependencies["@getpaseo/protocol"]` to `0.21.2` and `devDependencies.zod` to `4.6.7` in `package.json`, and synchronize `devDependencies["@getpaseo/plugin"]` (`0.21.2`) and `devDependencies.zod` (`4.6.7`) in `factory-release-lab/package.json`.
   - Keep `"requirements": { "paseo": ">=0.13.0" }` in both `plugin/paseo-plugin.json` manifests so mixed-version hosts can upgrade independently.
   - Add `capabilities` to `PluginSessionOpenRequest` test fixtures in `test/shell.test.ts` and `test/choke.test.ts`, widen `AgentCreateRequest.config.toolPolicy` in `plugin/server/roles.ts` for `#12531` (`ToolRef`, `unmatched`, `denyMessage`), and rebuild `factory-release-lab/bin/release-lab.mjs` with bundled `zod@4.6.7`.
2. **Harden `#12492` MCP identity checks across `choke`, `agy-pre-tool-hook`, and `watch`:**
   - Extend `isForbiddenPaseoToolName(toolName, mcp?)` and `isPaseoFactoryToolName(toolName, mcp?)` in `src/choke.ts` (keeping zero `@getpaseo/*` imports via structural `McpToolIdentityLike`) to check `mcp?.server` / `mcp?.tool` first and match `paseo:` / `paseo.` / `paseo / ` (and `paseo_factory.` / `paseo_factory:` / `paseo_factory / `) without matching bare `paseo_` (which would collide with `paseo_factory_*` and `paseo_helper_codemode_*`). Pass `request.mcp` from `decide` and `decideSeat` in `plugin/server/choke.ts`.
   - Update `plugin/bin/agy-pre-tool-hook.mjs` to enforce `seat-paseo-tool-fence` across `paseo:`, `paseo.`, `paseo / `, and `call_mcp_tool` `ServerName === "paseo"`.
   - Update `extractHelperExecutePayload` / `renderToolDetail` in `src/watch.ts` to inspect `item.mcp?.tool` and match `/(?:^|[_/.:\s])helper_execute$/i`.
3. **Defer optional `0.21` SDK additions to a separate feature wave:**
   - Defer `client.addChatFooterItem` (`#12336`), `client.sidebarView` (`#12882`), `theme.fontSize` / `<ProjectIcon>` (`#12883`), `agent.open.before` `request.capabilities` diagnostics (`#12587`), and `AgentToolContext.notifications` (`#12587`).
4. **Keep `CONTEXT.md` unchanged:**
   - No new domain vocabulary or behavioral invariants are introduced.

## Considered Options

- **Pin `0.21.1` (`zod@4.4.3`) instead of `0.21.2` (`zod@4.6.7`):** Rejected — `0.21.2` has identical plugin/protocol APIs, resolves `#13076` Desktop `<Modal>` freezes, and saves ~70 MB RSS / ~85 ms load per process via `zod@4.6.7` (`#9260`).
- **Match `toolName.startsWith("paseo_")` in `isForbiddenPaseoToolName`:** Rejected — would falsely block `paseo_factory_*` and `paseo_helper_codemode_*`. OpenCode v1 `paseo_<tool>` is caught via `mcp.server === "paseo"` (`>=0.20.3`) and `FORBIDDEN_PASEO_TOOL_SET` (`<0.20.3`).
- **Raise `requirements.paseo` to `>=0.21.2`:** Rejected — violates mixed-host upgrade tolerance (ADR 0027 / ADR 0067 / ADR 0086).

## Consequences

- `paseo-factory` and `factory-release-lab` compile and pass tests against `@getpaseo/{plugin,protocol}@0.21.2` and `zod@4.6.7`, and `seat-paseo-tool-fence` / `isPaseoFactoryToolName` / `watch` `helper_execute` decoding stay intact across all provider MCP naming conventions in Paseo `>= 0.20.3`.
- **Operational notes:**
  - Skip `v0.21.0` on all hosts (`#12823` breaks `local-credential` on non-loopback `daemon.listen`); upgrade Desktop and daemons to `v0.21.2` (`>= v0.21.1`).
  - Operators wanting fail-closed daemon enforcement when `paseo-factory` exits can optionally configure `required: true` on the plugin entry in Paseo's `config.json` (`#12701`).
