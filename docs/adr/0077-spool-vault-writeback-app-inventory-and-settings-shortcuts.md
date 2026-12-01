# ADR 0077 — Spool-Routed Private Vault Write-Back, Per-App Inventory & Settings Shortcuts

- **Status:** Accepted — 2026-12-01 (companion to `factory-release-lab` ADR 0008).
- **Grounded in:** `CONTEXT.md` · `src/vault-materialization.ts` · `src/vault-config.ts` · `src/vault-secrets.ts` · `plugin/server/spool.ts` · `plugin/bin/factory.mjs` · `plugin/server/store-release.ts` · `plugin/server/surface-rpc.ts` · `plugin/client/factory/`.
- **Amends:** [ADR 0014](./0014-private-vault-hydration-and-release-lab-companion.md) (adds Spool routing for live-daemon `vault import` / `vault keystore-writeback` CLI calls and per-app Vault inventory / Project auto-detect UI) · [ADR 0066](./0066-store-release-bridge-vault-store-notebook-and-release-lab-handoff.md) (deduplicates Day-0 keystore write-back and surfaces per-app Android Keystore readiness on the **Store Release** card).

## Context

1. **Daemon lock conflict on CLI write-back (`vault-owner-required`):** `factory vault import` and `factory vault keystore-writeback` wrap materialization in `LedgerAdmission.withStateMaintenance()`, which refuses offline CLI processes whenever a live Paseo daemon holds `<stateDir>/ledger-owner.json`. When `factory-release-lab` invoked `factory vault keystore-writeback` or `factory vault import` while Paseo Desktop was open, write-back failed instead of routing through the running single-writer daemon.
2. **Duplicate Vault push on `lead_store_release`:** When `factory-release-lab` already synced a newly created Day-0 Android keystore via `factory vault keystore-writeback` (`vaultSync.keystoreWriteback === true`), `plugin/server/store-release.ts` unconditionally ran `writeBackAndroidKeystore()` a second time after runner completion.
3. **Opaque multi-app Vault UI and buried Settings access:** Navigating to **Settings** required opening the `⋯` overflow menu in `ProjectPanel` and was absent from `Factory overview`, `Store Release` only surfaced a Vault button when shared credentials were missing, and the **Vault** section showed only `Apps: N` with manual file-path inputs rather than per-app secret status or 1-click Project secret detection.

## Decision

1. **Spool-routed `vault-import` and `vault-keystore-writeback` when a daemon owns the Ledger.**
   - `plugin/bin/factory.mjs` inspects `<stateDir>/ledger-owner.json` (`isLiveDaemonOwner`) and submits `kind: "vault-import"` / `kind: "vault-keystore-writeback"` through the Spool when a live daemon holds ownership, preserving direct offline execution when no daemon is running.
   - `plugin/server/spool.ts` executes both request kinds outside `runOperation(...)` (alongside `upgrade`) so `importVaultSecrets()` / `writeBackAndroidKeystore()` acquire `LedgerAdmission.withStateMaintenance()` inside the daemon without hitting `history-maintenance-reentrant`, refuses Peer (`agent`) seats with `agent-cannot-mutate-vault`, and emits `onStateChange` so open Paseo clients refresh immediately.
   - `plugin/server/store-release.ts` skips `maybeWriteBackAndroidKeystore()` whenever `factory-release-lab` already reported `vaultSync.keystoreWriteback === true`.

2. **Per-app Vault inventory, Project secret scanner & contextual Settings/Vault shortcuts (desktop-only).**
   - `src/vault-materialization.ts` adds `readVaultAppSummaries()` (appended as optional `VaultStatusView.apps` when non-empty) and `inspectProjectVaultSecrets()` (detecting local `release.keystore`, `keystore.properties` password presence without exposing password strings, `google-services.json`, `GoogleService-Info.plist`, and `.env.local`, and classifying `androidKeystoreState` as `"vault" | "local_only" | "day0_auto"`).
   - `importVaultSecrets()` automatically reads sibling/parent `keystore.properties` when `keystorePath` is passed without `storePass`.
   - `plugin/shared/rpc.ts` & `plugin/server/surface-rpc.ts` expose `factory.vault.inspect_projects` (`vaultInspectProjects`) and project `androidKeystore` + `appKey` onto `StoreReleaseView.vault` for Android/Expo projects.
   - On desktop (`!mobile`), `FactoryOverviewView` and `ProjectPanel` mount direct **`Settings`** header buttons, `StoreReleaseCard` shows the per-app Android `Keystore` status badge (`Ready` / `Local only` / `Auto on Day-0`, never raising missing-key warnings for `day0_auto`) plus an always-visible **`Vault`** shortcut that opens **Settings** with the **Vault** section expanded and the active Project pre-selected in **`Import from Registered Project (auto-detect)`** alongside **`Apps in Vault`**. Paseo mobile remains strictly read-only.

## Considered Options

- **Bypass `LedgerAdmission` in `factory vault import` / `keystore-writeback`:** Rejected — violates the Single-Writer invariant and risks concurrent `vault-runtime/` and `projects.json` races with the running daemon.
- **Return raw `keystore.properties` passwords to the client over `vaultInspectProjects`:** Rejected — exposes signing secrets into the UI renderer; instead, `inspectProjectVaultSecrets` exposes only `hasKeystorePassword: boolean` and `importVaultSecrets` reads `keystore.properties` server-side.
- **Require manual per-file path typing for every new app:** Rejected — error-prone across multiple mobile repositories; `Import from Registered Project` + automatic `factory-release-lab` write-back eliminates manual path hunting while keeping manual inputs as a fallback.

## Consequences

- `factory vault import` and `factory vault keystore-writeback` succeed whether Paseo Desktop is running (via Spool) or stopped (offline), while Peer seats remain blocked from mutating `Private vault`.
- `Store release` never double-pushes a Day-0 keystore when `factory-release-lab` already synced it.
- Owners have 1-click access to **Settings** from both `Factory overview` and `ProjectPanel`, 1-click access to **Vault** from `Store Release`, per-app secret visibility, and 1-click Project secret import without passwords crossing the RPC boundary.
