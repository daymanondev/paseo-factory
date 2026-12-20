# ADR 0099 — Canonical Host-Side Brand Export Bundle & Automatic Launcher Icon Wiring Wave

- **Status:** Accepted — 2026-12-20 (ratified by the Owner over `/grill-with-docs` Q1–Q10; companion to `factory-release-lab` ADR 0023).
- **Grounded in:** `CONTEXT.md` · `plugin/server/store-release.ts` · `docs/adr/0088-store-asset-studio-bridge-and-brand-candidate-authoring.md` · `docs/adr/0094-closed-loop-store-asset-studio-auto-commit-and-supervisor-events.md` · `factory-release-lab` ADR 0023.
- **Amends:**
  - [ADR 0088](./0088-store-asset-studio-bridge-and-brand-candidate-authoring.md) (replaces Studio direct native icon fan-out with a universal non-destructive host-side **Brand export bundle** wired by a bounded `Peer` wave).
  - [ADR 0094](./0094-closed-loop-store-asset-studio-auto-commit-and-supervisor-events.md) (routes `StudioEvent.iconWiring.required === true` into an automatic **Launcher icon wiring wave** before resuming, keeping legacy `unwiredTargets` blocked fallback only for older `factory-release-lab` events).

## Context

Pure `native-ios` (`print-connect-ios` with `PrintConnect/Assets.xcassets/AppIcon.appiconset/`), bare RN/Expo (`truth-or-dare` with `app.json` omitting `expo.icon` alongside committed `ios/` and `android/`), Android flavors, and monorepos broke deterministic native icon auto-wiring in `factory-release-lab`. Previously, Studio committed ~1.25 MB of fallback PNGs into `.store-release/brand/export/` and emitted `unwiredTargets: ["ios"]`, causing `paseo-factory` to halt and ask the Owner instead of completing the approved change through a Gate-verified `Peer` wave.

## Decision

1. **Extend `StudioEvent` parsing with optional `iconWiring` (`plugin/server/store-release.ts`):**
   - Parse `iconWiring: { required, bundleHash, platforms, exportDir?, manifestPath? }` strictly (`bundleHash` 16–64 lowercase hex, non-empty deduplicated `platforms` of `"ios" | "android"`, no NUL bytes in host paths).
2. **Automatic closed-loop **Launcher icon wiring wave** (`buildStudioEventWakeupText`):**
   - `!commitRes.ok`: remain fail-closed (`[Store Asset Studio approved — blocked]`, report `blockedPaths`, ask Owner).
   - `commitRes.ok && event.iconWiring?.required === true`: emit `[Store Asset Studio approved — icon wiring required]` instructing `Supervisor` to immediately dispatch `Lead` (`supervisor_dispatch_lead`) for **one** bounded `engineer` wave (`skills: ["mobile-store-release"]`):
     - Strict scope: wire **App Launcher Icon ONLY** for `platforms` from `exportDir` into the repo's real layout (Expo `app.json`/`app.config.*` + committed `ios/`/`android/`; pure or nested Native iOS `AppIcon.appiconset` + `Contents.json` removing orphaned renamed icon files; Native Android `res/drawable-nodpi` + `mipmap-anydpi-v26` + legacy `mipmap-*` / flavors; Flutter/other) — never alter splash screens, notification icons, extension icons, or in-app UI logos.
     - Record `brand.launcherIconWiring` (`{ bundleHash, platforms, wiredPaths, wiredAt }`) in `.store-release/asset-studio.json`, verify with the project's build/test `Gate`, and land cleanly on `<project-root>`.
     - When paused on `store-assets-approval` with `resumedLocally !== true` (both `local` and `github-actions` targets), attach `storeRelease` resume intent so `Lead` calls `lead_store_release({ action: "resume", runId, resolution: { approved: true } })` immediately after landing.
     - Escalate to the Owner only if `Peer` or `Gate` fails or hits an unsafe conflict.
   - Legacy `event.unwiredTargets.length > 0` without `iconWiring.required`: preserve the previous blocked wakeup for safe rolling upgrades.
   - `iconWiring.required === false` (or absent with `unwiredTargets: []`): preserve the immediate resume / confirmation fast-path (0 `Peer` waves).
3. **Keep standing role contracts untouched:**
   - Do **not** modify `src/roles-contract.ts`, preserving `ROLE_PROMPT_BYTE_BUDGETS` and ADR 0071's clean non-mobile prompt boundary.

## Consequences

- `paseo-factory` adapts automatically to every mobile repo layout without hardcoded `ios/` or `android/` path heuristics or Owner micro-prompts after approving a new launcher icon.
- Every native icon edit passes the project's real build/test `Gate` and leaves git free of duplicate staging PNGs.
- Screenshot/copy-only re-approvals skip the wiring wave completely via `brand.launcherIconWiring`.
