# 0088 — Store Asset Studio Bridge, Geometric Brand Icon Candidate Authoring, and Day-0 Approval Hole Relay

- **Date:** 2026-12-14
- **Status:** Accepted — ratified by the Owner over `/grill-with-docs` rounds 1–3 (Q1–Q14); companion to `factory-release-lab` ADR 0012.
- **Grounded in:** `CONTEXT.md` · `docs/adr/0066-store-release-bridge-vault-store-notebook-and-release-lab-handoff.md` · `docs/adr/0071-capability-gated-store-release-role-contracts-and-mcp-tools.md` · `plugin/server/store-release.ts` · `plugin/client/factory/store-release-card.tsx` · `factory-release-lab` ADR 0012.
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

2. **Mobile `Peer` authoring contract for geometric SVG icon candidates and slide copy drafts (Q2, Q6, Q12, Q13):**
   - Guided through `mobile-store-release` (and mobile-active `Store release` capability context, leaving non-mobile and `mode: "off"` seats untouched per ADR 0071):
     - Instead of committing a single unreviewed app icon, a mobile `Peer` authors **4–6 distinct geometric SVG concepts** into `.store-release/brand/candidates/`, using transparent foreground glyphs centered inside Android's 66% Adaptive Icon safe zone paired with background color/gradient metadata (no raster AI image APIs).
     - For store listings, `Peer`s may seed localized slide headline/subheadline drafts into `.store-release/day0-kit/listing-copy.json` (or `.store-release/asset-studio.json` drafts) for Owner editing inside `Store asset studio`.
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
