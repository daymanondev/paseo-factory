# 0088 — Store Asset Studio Bridge, Geometric Brand Icon Candidate Authoring, and Day-0 Approval Hole Relay

- **Date:** 2026-12-14
- **Status:** Accepted — ratified by the Owner over `/grill-with-docs` rounds 1–3 (Q1–Q14) and amended for Store Asset Studio v2 (Q1–Q9) & v3 (`@frontend-design` custom themes + `studio-preview`, Q1–Q4); companion to `factory-release-lab` ADR 0012, ADR 0013, and ADR 0014.
- **Grounded in:** `CONTEXT.md` · `docs/adr/0066-store-release-bridge-vault-store-notebook-and-release-lab-handoff.md` · `docs/adr/0071-capability-gated-store-release-role-contracts-and-mcp-tools.md` · `plugin/server/store-release.ts` · `plugin/client/factory/store-release-card.tsx` · `factory-release-lab` ADR 0012 · `factory-release-lab` ADR 0013 · `factory-release-lab` ADR 0014.
- **Amends:**
  - [ADR 0066](0066-store-release-bridge-vault-store-notebook-and-release-lab-handoff.md) (extends `Hole` relay to surface the 4th `store-assets-approval` `Hole` with a clickable `Store asset studio` launch URL in `Needs you` and `Supervisor` chat).
  - [ADR 0071](0071-capability-gated-store-release-role-contracts-and-mcp-tools.md) (keeps non-mobile seats completely untouched while scoping geometric icon candidate and draft headline authoring strictly to mobile projects and the `mobile-store-release` skill).

## Context

In mobile app waves coordinated by `paseo-factory`, `Peer`s previously wrote a single ad-hoc App Icon or `featureGraphic` directly into the app repository and handed raw screenshots to `factory-release-lab`, giving the Owner zero visual selection before binary builds or store submissions. At the same time, `paseo-factory` must preserve three architectural boundaries established in ADR 0066 and ADR 0071:

1. **Deterministic runner ownership:** Web visual studio serving, Chrome CDP HTML/CSS rendering, native icon rasterization/fan-out, and Store API uploads belong inside `factory-release-lab` (`Release lab`), never duplicated in `paseo-factory` core or `open-design`.
2. **Thin non-mobile seats:** Non-mobile `Lead` and `Supervisor` seats must remain free of mobile store asset rules (`ADR 0071`).
3. **No hidden agent loops in `Release lab`:** Creative authoring (writing 4–6 geometric SVG app icon concepts and localized headline drafts) belongs to `paseo-factory` `Lead` → `Peer` waves (or the Owner), while `Release lab` remains 100% deterministic and agent-free (`factory-release-lab` ADR 0012).

## Decision

1. **Keep `Store asset studio` ownership inside `factory-release-lab`; keep `paseo-factory` thin (Q1, Q11):**
   - `paseo-factory` does **not** run a second icon/screenshot studio server in `src/open-design/` and adds zero AI image-generation MCPs or dependencies.
   - All studio hosting (`release-lab studio`, two tabs: `Brand & Icon` pre-build and `Screenshots & Banner` post-capture), Chrome CDP PNG rendering, and native icon fan-out live strictly inside `factory-release-lab` (ADR 0012).

2. **Mobile `Peer` authoring contract for existing-first preservation, `@frontend-design` bespoke icons/themes, and `studio-preview` PNG self-critique (Q2, Q6, Q12, Q13; v2 Q1–Q9; v3 Q1–Q4):**
   - Guided through `mobile-store-release` (and mobile-active `Store release` capability context, leaving non-mobile and `mode: "off"` seats untouched per ADR 0071):
     - **Existing-first & live-on-store icon preservation:** Discover existing repo icons (SVG under `store-assets/` or `assets/`, Expo `app.json` `expo.icon` / `expo.ios.icon` / `expo.android.adaptiveIcon.foregroundImage`, native iOS `AppIcon.appiconset`, native Android `mipmap-*/drawable*`) and existing Feature Graphics before synthesizing defaults. When `storePresence === "live-on-store"` (default locked via `preserveExistingIcon: true`) or pre-launch Candidate #1 (`"Current App Icon"`) is kept unmodified, Approve & Export must **never** overwrite source app icon files (`assets/icon.png`, `assets/adaptive-icon.png`, `ios/**/AppIcon.appiconset/*`, `android/**/res/**`) or `.store-release/brand/icon.svg`, only ensuring opaque-RGB Play `512×512` icons exist if missing.
     - **Bespoke `@frontend-design` SVGs into `.store-release/brand/candidates/` (no generic wireframe clipart):** When authoring greenfield or alternative concepts, a mobile `Peer` authors **4–6 bespoke geometric SVG concepts** (grounded in the `@frontend-design` skill's aesthetic principles) into `.store-release/brand/candidates/` inside Android's 66% Adaptive Icon safe zone plus solid or subtle monochromatic tonal backgrounds (8–12% luminance shift) and optional `surfaceFinish: "studio-depth" | "flat"` — or a clean Swiss typographic lettermark fallback — while owners may also upload custom `.svg` or `.png` (`>= 256×256`) icons in Studio Tab 1. Legacy 24×24 wireframe clipart packs, nested boxes, squircle crests, split prisms, polygons, orbit rings, orbital dots, and raster AI image APIs are forbidden.
     - **Repo-owned `@frontend-design` Custom Studio Themes + mandatory `release-lab studio-preview` self-critique:** Rather than forcing every app through static templates, a mobile `Peer` creates **2–3 genuinely distinct visual themes** per app under `.store-release/studio/templates/<theme-id>/` (`theme.json`, `slide.html`, optional `feature-graphic.html`, and optional repo-local `.store-release/studio/fonts/`) using `@frontend-design` (distinct palette, typography across the 7 bundled offline Vietnamese WOFF2 fonts `Be Vietnam Pro`, `Inter`, `Plus Jakarta Sans`, `Lora`, `Space Grotesk`, `Nunito`, `JetBrains Mono`, and editorial/spatial framing), paired with shared concentric metallic `{{DEVICE_FRAME_HTML}}` (`object-fit: contain` 1:1 `inspectPng()` aspect lock, zero bottom clipping). Before handing over to Studio, the `Peer` **must** run `node bin/release-lab.mjs studio-preview --project <repo>` and inspect the rendered PNGs in `.store-release/screenshots/preview/` via Chrome CDP to catch visual flaws before Owner review. Built-in 5 presets (`editorial-light`, `brand-solid`, `studio-dark`, `editorial-left`, `soft-canvas`) serve as deterministic fallbacks when no custom theme is selected.
     - If `factory-release-lab` outputs custom-layout icons to `.store-release/brand/export/` because a project uses a non-standard directory layout, `Lead` dispatches a bounded `Peer` wave to wire them into the native project.

3. **Relay `store-assets-approval` `Hole` and coordinate `github-actions` commit/push before `resume` (Q4, Q8, Q14):**
   - Extend `plugin/server/store-release.ts` and Paseo Desktop `Needs you` / `Supervisor` relay to surface `factory-release-lab`'s 4th `Hole` (`store-assets-approval`) cleanly with a clickable `Store asset studio` URL (over local loopback, LAN, or Tailscale) so the Owner can visually review and approve Day-0 assets without touching CLI commands.
   - Under `Execution target = local`, Owner approval inside Studio resolves the `Hole` and resumes the `Release run` directly.
   - Under `Execution target = github-actions`, once the Owner approves in local Web Studio (writing git-tracked `.store-release/asset-studio.json` and any native icon files locally), `Supervisor` / `Lead` ensures those reviewed changes are committed and pushed (or triggers `Store release remote sync` where applicable per ADR 0078) before calling `lead_store_release({ action: "resume" })`, preserving ADR 0006's pull-only runner boundary.

## Considered Options

- **Build the App Icon Picker inside `paseo-factory`'s `src/open-design/` and leave Screenshots in `factory-release-lab`:** Rejected — splits one visual brand workflow across two servers, two repos, and duplicate Chrome/preview plumbing.
- **Integrate external AI Image Generation APIs/MCPs for App Icons:** Rejected — produces inconsistent raster "AI slop", requires external credentials in `Private vault`, and breaks crisp Adaptive Icon foreground/background layering.
- **Inject Store asset authoring instructions into global `Lead` / `Pi` `APPEND_SYSTEM.md`:** Rejected — violates ADR 0071 by bloating non-mobile and `off` seats.

## Consequences

- Mobile projects coordinated through `paseo-factory` stop shipping unreviewed single-shot AI or ad-hoc logos and automatically present 4–6 clean geometric SVG choices plus a live Store visual studio to the Owner.
- `paseo-factory` stays clean and public-repo-safe with zero duplicate studio servers, zero new dependencies, and zero prompt bloat on non-mobile projects.
- `CONTEXT.md` documents the thin `Store asset studio` bridge alongside existing `Store release` and `Hole` contracts.

## Amendment (2026-12-15 — `Store assets prep`, Always-Visible Studio Launch & Per-App Identity, `/grill-with-docs` Q1–Q10)

1. **Per-Project `StoreAssetsStatus` & always-visible Desktop controls (`Q1`, `Q2`, `Q7`):**
   - `src/store-release-probe.ts` exports pure `inspectStoreAssetsStatus(projectRoot)` (`"not-set" | "draft" | "approved"`), projected into `StoreReleaseView.assetsStatus` and rendered as an `Assets · Not set / Draft / Approved` badge on `StoreReleaseCard`.
   - Desktop `StoreReleaseCard` always shows **`Prepare Store Assets`** (or **`Refresh Store Assets`** when `approved`) and **`Asset Studio`** on mobile Projects (including `mode: "off"` when the `factory-release-lab` runner is ready), while Paseo Mobile stays strictly read-only.
   - `factory-release-lab` renders per-row `Studio` buttons on `Apps`, hides the ambiguous global header button on `Apps`/`Issues` (showing `Asset Studio · <appName>` on `Runs`), and displays `appName`, `bundleId`/`packageName`, and `projectRoot` in the Web Studio `<title>` and topbar.
2. **`Store assets prep` trigger & `lead_store_release({ action: "assets" })` (`Q3`, `Q4`, `Q5`, `Q6`, `Q8`, `Q9`):**
   - Dedicated RPC `factory.store_release.assets_prep` (`storeReleaseAssetsPrep` in `plugin/shared/rpc.ts` + `plugin/server/surface-rpc.ts`) ensures Supervisor (creating via `roleProvider: true` if vacant or reusing the live Supervisor) and sends a canonical **Store assets prep** directive without weakening `supervisorStart` or importing `supervisorEnsure` in `shell.tsx`.
   - `STORE_RELEASE_ACTIONS` adds `"assets"` (`screenshot-studio` playbook, zero Vault credentials required) and `STORE_RELEASE_REQUEST_TARGETS` adds `"assets"`, while `mode === "off"` preserves ADR 0071 by keeping `lead_store_release` disabled on `Lead` and routing Owner review straight to the `StoreReleaseCard` `Asset Studio` button.
   - `factory-release-lab` supports Brand-first `screenshot-studio` (`recommendedTab: "brand"`, `note`) when 0 raw screenshots exist alongside existing/candidate brand icons.
