# ADR 0098: UI-Anchored Glance Visual Critique Law (Apple 2.3.3 & Google Play Compliance)

- **Status:** Accepted (amends ADR 0097)
- **Date:** 2026-12-20
- **Companion Release:** `factory-release-lab v0.10.0` (ADR 0022)
- **Context:** While ADR 0097 fixed word bloat and banned Settings/Guide text walls, a 0%-UI Bento poster (Slide 4) and a `220%` raw crop stripping app chrome (Slide 3) introduced Apple Guideline 2.3.3 (*> 50% app in use*) and Google Play Metadata Policy (*actual in-app experience* per phone screenshot) rejection risks.

## Decision

Align `designer`, `reviewer`, and `storeReleaseAssetsPrep` with `factory-release-lab v0.10.0`:
- Require **100% of slide templates** (including `slides/bento-grid.html`) to embed `{{DEVICE_FRAME_HTML}}` occupying `>= 60–75%` of the canvas with recognizable app chrome/controls.
- Ban 0%-UI graphic posters and `>135%` chrome-stripping raw crops as **BLOCKING** defects on both `designer` and `reviewer` waves.
- Replace frameless Bento with a single sleek horizontal row of `2–3` compact 2-tier metric pills (zero `subtitle`) above a dominant `bottom-bleed` / `upright` device frame showing a distinct real feature screen.
