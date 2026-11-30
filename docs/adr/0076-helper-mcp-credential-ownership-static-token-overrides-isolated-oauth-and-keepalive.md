# 0076 — Helper MCP Credential Ownership: Static Token Overrides, Never-Refresh Host Law, Isolated OAuth Loopback, Daemon Keepalive, and Static-Only Vault Sync

- **Date:** 2026-11-30
- **Status:** Accepted — ratified by the Owner (Q1–Q8)
- **Grounded in:** `CONTEXT.md` · `src/helper-mcp-sync.ts` · `src/helper-mcp-oauth-flow.ts` · `src/helper-mcp-vault.ts` · `src/helper-mcp-cli.ts` · `plugin/index.server.ts` · `plugin/server/factory-setup-runner.ts` · `plugin/server/surface-rpc.ts` · `plugin/client/factory/helper-mcps.tsx` · `plugin/bin/factory.mjs`
- **Amends:**
  - [ADR 0039](0039-unified-peer-helper-mcp-catalog-oauth-sync-and-connectivity-verification.md) (ends remote `refresh_token` rotation on borrowed host OAuth tokens, establishes `Static credential override` precedence, introduces `Factory-owned OAuth grant` via independent loopback registration + PKCE, enforces the `Single-Refresher Law` by stripping `refreshToken` from Peer copies, and limits `Private vault` Helper MCP sync to static credentials only).
  - [ADR 0073](0073-supervisor-factory-operator-tiered-setup-and-quick-start-onboarding.md) (makes Tier 0 `inspectFactoryForProject` / `supervisor_inspect_factory` run debounced Helper MCP sync/refresh and expose secret-free `authMode` and `statusDetail`).

## Context

Production runs of `paseo-factory` surfaced recurring `auth_expired` failures on HTTP Helper MCPs such as `supabase` (`https://mcp.supabase.com/mcp`) even when the underlying credential should have remained usable or recoverable. Investigation across `~/.paseo/plugin-state/paseo-factory/` and `~/.gemini/antigravity/mcp_oauth_tokens.json` revealed five compounding architectural defects:

1. **Single-use rotating `refresh_token` collision across Antigravity IDE, Factory, and Pi:** ADR 0039 borrowed OAuth bundles read-only from `~/.gemini/antigravity/mcp_oauth_tokens.json` and `~/.pi/agent/mcp-oauth/` and called `POST grant_type=refresh_token` on them without writing back to the host. OAuth 2.1 authorization servers such as Supabase issue short-lived (~1h) access tokens and single-use rotating refresh tokens. Any side refreshing first immediately invalidates the other side's `refresh_token` remotely, causing cascading `invalid_grant` failures across Antigravity IDE, Paseo Factory, Pi `builtin:mcp`, and remote `Private vault` nodes.
2. **Stale Tier 0 inspection (`supervisor_inspect_factory`):** `inspectFactoryForProject` (`plugin/server/factory-setup-runner.ts`) called disk-only `discoverHelperMcps()` without attempting a debounced sync/refresh, causing `Supervisor` to report `auth_expired` whenever a token had aged past expiry since the last manual **Check Connectivity** click or `Peer` spawn.
3. **Silent refresh error swallowing and incomplete OAuth discovery:** `refresh()` (`src/helper-mcp-sync.ts`) returned the stale bundle silently on `!response.ok` or network exceptions (`statusDetail: null`), and only probed `/.well-known/oauth-authorization-server` on the MCP resource host rather than RFC 9728 `/.well-known/oauth-protected-resource` (`authorization_servers[0]`).
4. **Static `Authorization: Bearer` tokens blocked by stale OAuth bundles:** In `classify()` (`src/helper-mcp-sync.ts:194`), `(bundle && !valid(bundle))` ran *before* checking static `Authorization` headers, so any leftover expired host OAuth bundle forced `status = "auth_expired"` even when a valid Personal Access Token (`sbp_...`) was present.
5. **No Factory-owned credential surface:** Owners had no Paseo Desktop UI or CLI mechanism to attach a static token override or complete an independent OAuth login isolated from host IDE token stores.

## Decision

### 1. Hybrid Credential Ownership & Precedence (Q1, Q5)

Each HTTP Helper MCP resolves authentication in strict precedence order (`authMode`), stored machine-wide in `<stateDir>` with `0o600` permissions:

1. **`Static credential override` (`authMode: "static_token"`):** Machine-wide per-server bearer token / custom headers stored in `<stateDir>/helper-mcp-secrets.json` (`{ servers: { [name]: { bearerToken?, headers?, updatedAt } } }`, `0o600`). Always wins over any OAuth bundle (including expired host OAuth tokens), removes any stale Peer `mcp-oauth/sha256-<hash>` directory for that server, and injects `Authorization: Bearer <token>` into `Peer` configs (`resolveRoleScopedMcpServers`).
2. **`Factory-owned OAuth grant` (`authMode: "factory_oauth"`):** Independent OAuth 2.1 grant (`origin: "factory"`) registered and persisted solely inside `<stateDir>/helper-mcp-oauth.json` (`0o600`). Always takes precedence over borrowed host tokens.
3. **`Borrowed host token` (`authMode: "host_readonly"`):** Read-only token candidate discovered from `~/.gemini/antigravity/mcp_oauth_tokens.json` or `~/.pi/agent/mcp-oauth/` (`origin: "host"`).
4. **Discovered static header / unauthenticated (`authMode: "static_token"` or `"none"`).**

### 2. Never-Refresh-Borrowed-Host-Token Law (Q2)

- `refresh()` (`src/helper-mcp-sync.ts`) **never** executes `POST grant_type=refresh_token` against any bundle with `origin !== "factory"`.
- Borrowed host tokens are used strictly while their `accessToken` remains unexpired (`expiresAt > now`). Once expired, `classify()` reports `auth_expired` with an actionable `statusDetail` explaining that Factory does not refresh host IDE tokens and directing the Owner to set a Static Token or sign in via Factory OAuth.
- `materializeHelperOAuth()` persists only `origin === "factory"` grants into `<stateDir>/helper-mcp-oauth.json` and never copies host `refreshToken`s into Factory's persistent OAuth store.

### 3. Single-Refresher Law for Factory-Owned OAuth (Q7)

- Only the Factory daemon's serialized `syncOperations` lock holds and rotates `refreshToken`s inside `<stateDir>/helper-mcp-oauth.json`.
- When materializing `<roleHome>/mcp-oauth/sha256-<hash>/tokens.json` for `Peer` Pi sessions, Factory **strips `refreshToken`** so Pi `builtin:mcp` can never race with the daemon to rotate a single-use refresh token.
- For servers with an active `Static credential override`, Factory removes `<roleHome>/mcp-oauth/sha256-<hash>` so Pi always uses the static `Authorization` header cleanly.

### 4. Independent Factory OAuth 2.1 Loopback Flow & RFC 9728 Discovery (Q1, Q6)

- `src/helper-mcp-oauth-flow.ts` implements `startFactoryOAuthFlow` using Node `http` on `127.0.0.1:0` (`/callback`), RFC 9728 `/.well-known/oauth-protected-resource` → `authorization_servers[0]` → `/.well-known/oauth-authorization-server` discovery (also shared by `refresh()`), RFC 7591 Dynamic Client Registration (`client_name: "paseo-factory"`), PKCE (`S256`), and `state` verification.
- On completion, `saveFactoryOAuthBundle` stores the resulting bundle with `origin: "factory"`, strips any shadowed static override for that server, materializes the Peer access token, probes connectivity, and reprovisions Peer homes.

### 5. Refresh-on-Inspect, Honest Diagnostics, & Daemon Keepalive (Q3)

- **Refresh-on-Inspect:** `inspectFactoryForProject` (`plugin/server/factory-setup-runner.ts`) invokes `syncHelperMcpsIfNeeded({ stateDir, userHome, minIntervalMs: 30_000 })` (falling back to `discoverHelperMcps` on error) and returns secret-free `authMode` and `statusDetail` per server.
- **Preserved refresh diagnostics:** Failed `refresh()` attempts attach sanitized OAuth error details (`error` / `error_description` / HTTP status — never tokens) to `lastRefreshError` and surface them in `statusDetail`.
- **Daemon Keepalive:** `plugin/index.server.ts` runs a lightweight 5-minute `helperMcpKeepaliveTimer` (`.unref?.()`) that calls `hasExpiringFactoryOAuth({ stateDir, userHome }, 600)` synchronously and, only when an enabled `origin === "factory"` grant is within 10 minutes of expiry, refreshes via `syncHelperMcps` (`refreshWindowSeconds: 600`) and updates Peer homes. Pending OAuth loopback servers and the keepalive timer are torn down on plugin shutdown.

### 6. `Private vault` Static-Only Rule (Q4)

- `collectHelperMcpVault()` and `hydrateHelperMcpVault()` (`src/helper-mcp-vault.ts`) replicate `staticSecrets` (`helper-mcp-secrets.json`, `0o600`) and sanitized `fields` across machines, while **never collecting or hydrating any OAuth bundle carrying a `refreshToken` or `origin === "host"`**.
- Servers with `vaultSync: true` and an OAuth `authMode` (`factory_oauth` or `host_readonly`) surface a secret-free `vaultWarning` in UI/CLI recommending a Static Token for multi-machine sync.

### 7. Paseo Desktop UI & `factory helper-mcp` CLI Surfaces (Q6)

- **UI (`plugin/client/factory/helper-mcps.tsx`, `shell.tsx`, `plugins.tsx`):** Four new RPCs (`factory.helper_mcps.set_token`, `factory.helper_mcps.clear_auth`, `factory.helper_mcps.start_oauth`, `factory.helper_mcps.oauth_status`) expose `authMode` badges, inline masked `Set Token` (`TextInput` with `secureTextEntry`), `Sign in (OAuth)` (via `openExternalUrl`), `Clear Auth`, and `vaultWarning` inside the `HelperMcpsCard` `⋯ Manage` drawer. Raw tokens are never returned in `HelperMcpViewSchema` or snapshots.
- **CLI (`src/helper-mcp-cli.ts` → `plugin/bin/helper-mcp.mjs`, wired in `plugin/bin/factory.mjs`):** Adds `factory helper-mcp list | set-token <name> [--token-env <VAR> | --stdin] | login <name> [--no-open] | clear-auth <name> | check`.

### 8. Antigravity Lazy Plugin Provisioning & `call_mcp_tool` Role Fence / Redirect (`v0.30.1`)

- When `usePerSessionAgyMcp` is `false` (`plugin/index.server.ts`), `provisionAgyPlugin` (`src/agy-home.ts`) writes enabled Antigravity-targeted Helper MCPs into `<agyPluginsDir>/paseo-factory/mcp_config.json` (`0o600`) under `helper_<name>` (exposed in Antigravity lazy mode as `paseo-factory_helper_<name>`, translating HTTP `url` → `serverUrl`).
- `plugin/bin/agy-pre-tool-hook.mjs` enforces ADR 0031 at `PreToolUse` (`call_mcp_tool`): denies `paseo-factory_helper_*` and legacy aliases (`<name>`, `<name>_mcp`) on `Supervisor`/`Lead` seats, and redirects `Peer`s (`agent`) off unauthenticated legacy aliases onto `paseo-factory_helper_<name>`.
- `surface-rpc.ts`, `plugin/index.server.ts` keepalive, and `helper-mcp-cli.ts` re-provision `provisionAgyPlugin` whenever Helper MCP credentials or toggles change.

## Considered Options

- **Continue refreshing borrowed host `refresh_token`s and write back to `~/.gemini/antigravity/mcp_oauth_tokens.json`:** Rejected — violates ADR 0039's Strict Read-Only Host Law, risks corrupting Antigravity IDE's live token store without locking, and still breaks when Pi or a remote Vault machine rotates the same token.
- **Drop host token discovery completely (`origin: "host"` removed):** Rejected — breaks zero-config continuity for users whose host IDE holds a valid short-lived token; treating host tokens as read-only (`host_readonly`) with zero refresh eliminates the remote invalidation bug safely.
- **Keep `refreshToken` inside Peer `tokens.json` so long-lived Pi sessions self-refresh:** Rejected — creates a dual-refresher race between Pi `builtin:mcp` and the daemon keepalive timer; stripping `refreshToken` from Peer copies preserves a single serialized refresher.
- **Replicate Factory-owned OAuth `refreshToken`s through `Private vault`:** Rejected — running MacBook and Mac Mini concurrently against the same rotating refresh token guarantees mutual `invalid_grant` revocation; static tokens/PATs are the safe multi-machine credential.

## Consequences

- **Zero cross-harness token revocation:** Antigravity IDE, Paseo Factory, and Peer Pi sessions never invalidate each other's rotating OAuth tokens.
- **Permanent stability for PAT-capable services (e.g., Supabase):** Setting a Supabase Personal Access Token (`sbp_...`) once via UI or `factory helper-mcp set-token supabase` overrides stale OAuth caches permanently and syncs cleanly across machines via `Private vault`.
- **Actionable `Supervisor` readiness checks:** `supervisor_inspect_factory` auto-refreshes expiring Factory OAuth grants before reporting readiness and surfaces exact `authMode` + `statusDetail` when Owner action is genuinely required.
