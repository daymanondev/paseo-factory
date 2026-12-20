# ADR 0097: 1-Second Glance Visual Critique Law & Bridge `storeRelease` `assets` Action

- **Status:** Accepted
- **Date:** 2026-12-20
- **Companion Release:** `factory-release-lab v0.9.0` (ADR 0021)
- **Context:** During the `print-connect-ios` `v0.52.0` Store Asset Studio run:
  1. `lead_store_release({ action: "assets" })` was advertised by `src/mcp/shared.ts` and `plugin/server/surface-rpc.ts`, and supported by `spool.ts` / `store-release.ts`, yet `plugin/bin/bridge.mjs` still rejected `"assets"` in both `supervisor_dispatch_lead` (`storeRelease.target`) and `lead_store_release` (`action`).
  2. Even with bespoke `*.icon.html` artboards and a custom theme, Slides 1–2 remained over-wordy (23–45+ marketing words, `~3.4pt` subheadlines at Search 3-up scale, 4-line callouts) and Slides 3–4 framed `09-settings.png` and `10-guide.png` text walls.

## Decision

1. **Allow `"assets"` in `plugin/bin/bridge.mjs` & `src/roles-contract.ts`:**
   - Accept `target: "assets" | "staging" | "production"` in `supervisor_dispatch_lead`.
   - Accept `action: "probe" | "assets" | "stage" | "submit" | "resume"` in `lead_store_release`.
   - Update `renderSeatCommandBlock("supervisor")` to advertise `<assets|staging|production>` while staying within `ROLE_PROMPT_BYTE_BUDGETS.supervisor`.
2. **Embed 1-Second Glance Visual Critique Law (`src/disposition-prompt.ts`, `plugin/server/surface-rpc.ts`):**
   - Tighten `PEER_DISPOSITION_CONTRACTS.designer.constraints` and `PEER_DISPOSITION_CONTRACTS.reviewer.workflow` within `ROLE_PROMPT_BYTE_BUDGETS.agent` and strict topology-blind rules.
   - Expand `storeReleaseAssetsPrep` to mandate 3–6 word headlines (`>= 0.070 * --canvas-width`), zero subheadlines alongside cards, 2-tier glance chips, Pure Visual Bento (`devicePose: "frameless"`, no phone frame), all-slide Settings/Guide/FAQ bans, zero self-attributed quotes, and `reviewer` rejection of wordy "slideuments".

## Consequences

- `supervisor_dispatch_lead({ storeRelease: { target: "assets" } })` and `lead_store_release({ action: "assets" })` work end-to-end through `bridge.mjs` over Spool without manual fallbacks.
- `designer` and `reviewer` waves align directly with `factory-release-lab v0.9.0`'s deterministic `studio-preview --strict` Glance checks.
