# ADR 0086 — Paseo 0.20.2 Adaptation: Raw Popover Canvas, Workspace Layout Routing, CLI Bridge Retirement, and Companion Sync

- **Status:** Accepted — 2026-12-09 (ratified by the Owner via `/grill-with-docs` rounds 1–2, Q1–Q9; implemented and verified across `paseo-factory` and `factory-release-lab`).
- **Grounded in:** `@getpaseo/{plugin,protocol,client,cli}@0.20.2` · Paseo releases `v0.18.2`–`v0.20.2` (`#11155`, `#11328`, `#11717`, `#11862`, `#11911`, `#11943`, `#11951`, `#12083`, `#12084`, `#12088`, `#12399`, `#12446`) · Paseo `packages/app/src/file-panels/html-preview-csp.ts` & `packages/app/src/file-panels/document-frame/index.web.tsx` · `package.json` · `plugin/paseo-plugin.json` · `plugin/index.client.tsx` · `plugin/client/factory/{directory,studio-relay,entries,overview-screen,onboarding-screen}.tsx` · `plugin/server/daemon-cli.ts` · `plugin/server/core/open-design/{design-studio,preview-bundle}.ts` · `test/surface-rpc.test.ts` · Companion plugin `factory-release-lab` `v0.0.27` (`package.json`, `plugin/{paseo-plugin.json,index.server.ts,index.client.tsx}`, `plugin/client/release-lab/hole-guide.tsx`).
- **Amends:**
  - [ADR 0009](./0009-factory-surface-and-lane-config.md) & [ADR 0012](./0012-companion-plugin-catalog.md): retires the `cliUtils()` / `bridgeCall()` CLI-internals fallback in `plugin/server/daemon-cli.ts`.
  - [ADR 0027](./0027-paseo-0-13-open-ended-plugin-requirements-and-sdk-adoption.md) & [ADR 0067](./0067-paseo-017-antigravity-acp-per-session-mcp-and-live-role-contracts.md): advances SDK devDependencies to `0.20.2` (with exact `zod@4.4.3` devDependency alignment) while preserving `requirements.paseo: ">=0.13.0"` across mixed-version hosts.
  - [ADR 0057](./0057-every-seat-replacement-is-a-handoff-supervisor-handoff-and-wide-colourful-factory-tab.md): adapts `SeatDirectoryPopover` for Paseo `0.20.0`'s raw bounded popover canvas and sets `minWidth: 420` on the `Factory` workspace panel.

## Context

Auditing Paseo's changes from `0.17.1`/`0.18.1` through `v0.20.2` against `paseo-factory` and its remaining companion plugin (`factory-release-lab` `v0.0.27`) confirmed zero runtime breaking blockers on core daemon workflows, alongside five concrete SDK, UI, and bridge adaptations needed to align cleanly with `v0.20.2`:

1. **Core protocol, hooks, permissions, and labels remain compatible:** All 40+ daemon WebSocket message types used by `plugin/server/daemon-cli.ts` and `plugin/bin/driver.mjs`, the `localCredential` handshake, `server.addHook` / legacy `server.on` / `server.before` hooks in `plugin/index.server.ts`, `ProviderOverridesSchema` (`config.json` healing in `plugin/server/core/role-providers.ts`), HTTP(S) `openExternalUrl` calls, and non-`paseo.*` labels (`seat`, `project`) remain valid in `@getpaseo/protocol@0.20.2` and `@getpaseo/plugin@0.20.2`. Permission responses in `plugin/server/choke.ts` use `paseo.agents.ref(agent.id).respondToPermission(...)` rather than agent MCP tools, so `#11862` / `#12446` caller-lineage rules do not disrupt Factory seats.
2. **Broken `cliUtils()` / `bridgeCall()` fallback (`@getpaseo/cli >= 0.18.2`):** Starting in `v0.18.2` (`#11155` / `#11193`), `@getpaseo/cli` bundled its output into `dist/chunks/*` and removed `dist/utils/client.js` and `dist/utils/daemon-target.js`. Consequently, `cliUtils()` and `bridgeCall()` in `plugin/server/daemon-cli.ts` (the fallback path for `setAgentModelViaCli` and `setAgentThinkingViaCli` when `paseo.pid` / `local-credential` is absent) no longer resolve.
3. **Raw bounded popover canvas (`v0.20.0`, `#12088`):** Paseo `v0.20.0` removed the host `ScrollView` wrapper and forced 12px outer padding from plugin popovers (`scrollable={false}`), leaving `SeatDirectoryPopover` in `plugin/client/factory/directory.tsx` without overflow scrolling on short windows and leaving the non-web fallback `<View>` at `directory.tsx:232` unpadded.
4. **SDK `0.20.2` `zod` peer pin, `workspaceLayout`, `minWidth`, and `<HtmlFrame>` CSP constraints:**
   - `@getpaseo/plugin@0.20.2` pins `peerDependencies.zod: "4.4.3"` (`#12399`), which conflicts with `zod: "4.6.5"` in `package.json` `devDependencies`.
   - `client.openPanel` is now `@deprecated` in favor of `client.workspaceLayout(workspaceId).open(...)` (`#11328`), which arranges tabs inside a workspace without switching away from global screens (`Factory overview`, `Onboarding screen`).
   - Workspace panels now accept `minWidth` (`#12084`) in desktop Explorer.
   - `<HtmlFrame>` (`#11943`) injects `html-preview-csp.ts`, enforcing `frame-src 'none'` and `connect-src 'none'` (disallowing `data:` URLs). That blocks `designStudioHtml()` (`plugin/server/core/open-design/design-studio.ts`) and `preview-bundle.ts`, which rely on `fetch('data:application/json,...')` and nested `<iframe src="data:text/html;base64,...">`.
5. **Companion plugin `factory-release-lab` (`v0.0.27`) audit:** `factory-release-lab` carries no popovers, `cliUtils`, `DocumentFrame`, or `openPanel` calls, so it runs on `v0.20.2` without runtime breakage, but still pins `@getpaseo/plugin@0.13.0` (with `zod: "4.6.5"`), uses deprecated `server.before("agent.session_open", ...)` in `plugin/index.server.ts`, and routes URLs through raw `Linking.openURL` / `window.open` in `plugin/client/release-lab/hole-guide.tsx` instead of Paseo's unified `openExternalUrl` (`#11951`, `#12083`).

## Decision

1. **Preserve `requirements.paseo: ">=0.13.0"` & align SDK `0.20.2` + `zod@4.4.3` devDependencies:**
   - Keep `"requirements": { "paseo": ">=0.13.0" }` in `plugin/paseo-plugin.json` (with no `requirements.app`) so local Desktop and remote hosts (e.g. `andrews-mac-mini`) can upgrade asynchronously without bricking the plugin.
   - Bump `@getpaseo/plugin` and `@getpaseo/protocol` in `package.json` from `0.17.1` to `0.20.2`, and align `devDependencies.zod` from `4.6.5` to `4.4.3` to satisfy `@getpaseo/plugin@0.20.2`'s exact peer pin (`zod` remains externalized/host-injected in bundles).
   - Guard all `0.19`–`0.20` client and server APIs behind runtime capability checks.

2. **Retire `cliUtils()` / `bridgeCall()` in `plugin/server/daemon-cli.ts`:**
   - Remove `cliUtils()` and `bridgeCall()` rather than coupling to hashed `@getpaseo/cli` `dist/chunks/*` internals.
   - `setAgentModelViaCli` and `setAgentThinkingViaCli` execute solely through `daemonWsRequest` (`paseo.pid` + `local-credential`) and return a named failure reason (`DaemonReply` `{ ok: false, reason }`) when the daemon socket credentials are unavailable.
   - Update `test/surface-rpc.test.ts` to drop `cliUtils` coverage and assert the WebSocket-only failure path.

3. **Adapt `SeatDirectoryPopover` to Paseo `0.20.0`'s raw bounded popover canvas (`plugin/client/factory/directory.tsx`):**
   - Wrap `SeatDirectoryPopover` content in `@getpaseo/plugin/client/ui`'s `ScrollView` while retaining plugin-owned `padding: SPACING[3]`, `gap: SPACING[2]`, `minWidth: 260`, and `maxWidth: 340`.
   - Add padding around the non-web fallback `<View>` at `plugin/client/factory/directory.tsx:232` so it is not flush against the raw popover canvas edge.

4. **Set `minWidth: 420` & add dual-path `openFactoryPanel` (`workspaceLayout` + `openPanel` fallback):**
   - Add `minWidth: 420` to the `Factory` workspace panel registration in `plugin/index.client.tsx`, keeping the compact single-column layout readable in desktop Explorer without crowding the main pane (`>= 360px`).
   - Introduce a capability-gated `openFactoryPanel` helper across `plugin/index.client.tsx` and `plugin/client/factory/{directory,entries,overview-screen,onboarding-screen}.tsx`:
     - **In-workspace callers** (`directory.tsx` header button / same-workspace composer pill): use `client.workspaceLayout(workspaceId).open({ panelId: PANEL_ID }, { placement: { type: "focused" } })`, falling back to `client.openPanel` when `workspaceLayout` is unavailable or throws `PluginWorkspaceUnavailableError`; cross-workspace Peer worktree composer pills (`seat.workspaceId !== project.workspaceId`) route through `client.openPanel` so Paseo switches to the Project root workspace.
     - **Cross-screen global callers** (`Factory overview`, `Onboarding screen`): pair `client.workspaceLayout(workspaceId).open({ panelId: PANEL_ID }, { placement: { type: "focused" } })` with `navigation.openWorkspace({ workspaceId, ...(navigation.supportsFocusHost ? { focusHost: true } : {}) })` (falling back to `client.openPanel` unless both `workspaceLayout` and `navigation?.openWorkspace` are present, or when `PluginWorkspaceUnavailableError` is thrown).

5. **Keep `StudioRelay` (`plugin/client/factory/studio-relay.tsx`) unchanged & defer `<HtmlFrame>`:**
   - Do not migrate `StudioRelay` to `<HtmlFrame>` until Open Design preview rendering is redesigned away from `fetch('data:...')` and nested `<iframe src="data:...">` (blocked by `<HtmlFrame>`'s `connect-src 'none'` and `frame-src 'none'` CSP); on Desktop, `Open Studio` continues opening the local HTTP preview server in the system browser.

6. **Synchronize companion plugin `factory-release-lab`:**
   - Keep `requirements.paseo: ">=0.13.0"` in `factory-release-lab/plugin/paseo-plugin.json`.
   - Bump `devDependencies["@getpaseo/plugin"]` from `0.13.0` to `0.20.2` and `devDependencies.zod` from `4.6.5` to `4.4.3` in `factory-release-lab/package.json`.
   - Migrate `server.before("agent.session_open", ...)` in `factory-release-lab/plugin/index.server.ts` to capability-gated `server.addHook("agent.open.before", ...)` with `server.before` fallback.
   - Update `openExternalUrlSafe` in `factory-release-lab/plugin/client/release-lab/hole-guide.tsx` to prefer `@getpaseo/plugin/client`'s `openExternalUrl` (avoiding bare Electron popups per `#11951` / `#12083`) with `Linking.openURL` / `window.open` fallback, and add `minWidth: 420` to `addWorkspacePanel` in `factory-release-lab/plugin/index.client.tsx`.

7. **Explicitly deferred `0.19`–`0.20` SDK additions (future wave):**
   - `server.notifications.send` + `client.onNotificationOpen` for `Needs you` / `Setup Proposal` / `Store release` `Hole` alerts.
   - Migrating `addComposerPill` to `addComposerPillItem` + `<ComposerPill>` (`#12019`).
   - Adopting `<ProviderIcon>` (`#4664`), plugin keyboard shortcuts (`addAction` / `addKeybinding`, `#12122`), and embedded `<AgentChat>` (`#9602`).

8. **Keep `CONTEXT.md` unchanged:**
   - This adaptation introduces no new domain vocabulary or behavioral invariants; implementation mechanics stay in this ADR and code.

## Considered Options

- **Raise `requirements.paseo` to `>=0.20.0` and delete legacy fallbacks:** Rejected — forces simultaneous upgrades across local Desktop and remote daemons (`andrews-mac-mini`), violating ADR 0027 and ADR 0067's mixed-host tolerance.
- **Adapt `cliUtils()` to import `@getpaseo/cli` `dist/chunks/*`:** Rejected — chunk filenames carry content hashes (`agent-XIIT6BTS.js`, etc.) that break on every CLI build, and `daemonWsRequest` already handles live daemon model/thinking updates directly.
- **Swap `StudioRelay` (`DocumentFrame`) directly to `<HtmlFrame>`:** Rejected — `<HtmlFrame>` enforces `frame-src 'none'` and `connect-src 'none'`, which would break `designStudioHtml()`'s `data:` fetch and nested artboard `<iframe>` elements.
- **Leave `factory-release-lab` on `@getpaseo/plugin@0.13.0`:** Rejected — leaves deprecated `agent.session_open` hook usage and raw `Linking.openURL`/`window.open` behavior unaligned with `v0.20.2`.

## Consequences

- `paseo-factory` and `factory-release-lab` compile against `@getpaseo/{plugin,protocol}@0.20.2` and `zod@4.4.3` cleanly while remaining backward-compatible with Paseo `>=0.13.0` hosts.
- **Operational prerequisites on `v0.20.2`:**
  - Claude Code MCP sessions require Claude Code `>= 2.1.326` (`#11911`; local host verified at `2.1.331`; remote hosts such as `andrews-mac-mini` must be checked before upgrading Paseo).
  - First launch on `0.19.0+` / `0.20.2` displays Paseo's one-time per-host client plugin approval prompt (`#11717`), where the Owner clicks **Allow**.
