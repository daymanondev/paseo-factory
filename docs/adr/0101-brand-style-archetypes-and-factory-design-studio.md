# 0101 — Brand Style Archetypes & Built-in Factory Design Studio

- **Date:** 2026-12-20
- **Status:** Accepted (ratified via `/grill-with-docs` Q1–Q10)
- **Companion:** `factory-release-lab` ADR 0024
- **Amends:** ADR 0040 (`open-design` UX engine), ADR 0041 (GUI `Open Design` link & Studio relay)

## Context

Previously, in-app UI design (`src/open-design/`) and Store Asset Studio (`factory-release-lab`) operated with disconnected visual vocabularies and no structured Design Personality catalog:
1. `OPEN_DESIGN_DIRECTIONS` only covered 5 minimalist directions, while `open-design-lint.ts` banned vibrant gradients globally for all apps — causing playful/gamified apps (Duolingo-style) and expressive/creative apps to drift toward uniform editorial-light layouts.
2. `preview-bundle.ts` required `design/open-design-link.json`, and `preview-server.ts` was read-only (`GET`/`HEAD`) with no interactive Approve, Request Changes, coordinate Pin comments, Play Prototype mode, or Draft-vs-Approved diffing.
3. Owners lacked a single built-in flow to cover all 3 real-world lifecycles: (1) greenfield 0→1 product design, (2) adopting/migrating legacy apps (with or without `Open Design`), and (3) previewing feature updates as a playable prototype before `engineer` implementation waves.

## Decision

1. **Method A — Modular Built-in `src/design-studio/` inside `paseo-factory`:**
   - Keep `Factory Design Studio` decoupled inside `src/design-studio/` rather than spawning a 3rd plugin repo/bridge, preserving zero external runtime dependencies and communicating with `factory-release-lab` strictly via Git-tracked `design/brand-style.json`.
2. **Unified 7+1 Design Style Archetype Catalog & `design/brand-style.json`:**
   - Ship 7 concrete archetypes (`playful-gamified`, `enterprise-precision`, `expressive-creative`, `tactile-utility`, `editorial-calm`, `bold-social`, `minimal-modern`) plus `custom`.
   - Support auto-inference (`source: "inferred"`) by default with Owner override and lock (`locked: true`).
   - Make `runOpenDesignLint` archetype-aware (`lintProfile.allowVibrantGradients` on playful/expressive/social/custom archetypes while keeping token discipline, offline, syntax, copy, and mobile craft checks strict everywhere).
3. **Single `design/` Folder + `design/design-state.json` & Git-Backed Compare/Discard:**
   - Track `status: "draft" | "approved"`, `revision`, `approvedCommit`, `adoptionMode` (`new` | `incremental-adopt` | `full-adopt` | `open-design-adopt`), `changedScreens`, and coordinate `pins`.
   - Store the latest committed approval SHA in `project-settings.json` (`designStudioApprovedCommit`) so `POST /api/approve` stays single-commit clean while enabling `GET /api/approved-snapshot` (`Compare vs Approved`) and `POST /api/discard-draft` (`git checkout <approvedCommit> -- design`).
4. **Interactive Factory Design Studio & Closed-Loop Supervisor Wakeup:**
   - Upgrade `design-studio.ts` into a 5-tab Figma-style Studio: **Flow Board**, **Artboard Canvas** (`All` vs `Changed / New Only`, `NEW`/`MODIFIED` badges, `Compare`), **▶ Play Prototype** (iPhone/Android/Tablet/Desktop, Restart, State switcher, Hotspot hints), **Inspect & Pin** (`(xPct, yPct)` pin markers + feedback sidebar), and **Brand & Design Kit** (Archetype picker + lock).
   - Enable `POST /api/brand-style`, `POST /api/pins`, `POST /api/approve`, `POST /api/request-changes`, and `POST /api/discard-draft` gated by token + host allowlist + fail-closed `commitDesignStudioFilesOnRoot` (`design/**` only), waking `Supervisor` on approval and change requests.
   - Keep `src/roles-contract.ts` untouched so `ROLE_PROMPT_BYTE_BUDGETS` remain preserved.
5. **Upgraded Desktop `Design Studio` Card & Migration Compatibility:**
   - Upgrade `factory-panel-od` card to **Design Studio** (Brand Style Archetype, `Draft · Review` / `Approved`, `Open Design Studio`, `Brand Style…`, `Prepare / Update Design…`), while keeping `Adopt into Factory Design` and `Import from Open Design…` as secondary actions for legacy linked repos and keeping Paseo Mobile strictly read-only.

## Consequences

- Every app declares and enforces one cohesive design personality from in-app UI to App Store / Google Play assets.
- Owners preview, play through, pin feedback on, compare, discard, and approve designs before coding waves begin — offline and with zero external paid APIs.
- Legacy `Open Design` linked projects keep working unchanged and can migrate cleanly with one click.
