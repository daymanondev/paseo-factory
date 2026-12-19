# ADR 0095 — Store Asset Studio v4: Art Direction, Story Deck Archetypes, 2D Tactile Artboards, and Read-Only Vision Review Loop

- **Status:** Accepted — 2026-12-18 (ratified by the Owner over `/grill-with-docs` Rounds 1–3, Q1–Q15; companion to `factory-release-lab` ADR 0019).
- **Grounded in:** `CONTEXT.md` · `research/store-asset-design-and-conversion-playbook.md` · `plugin/server/surface-rpc.ts` · `plugin/server/store-release.ts` · `plugin/server/release.ts` · `src/store-release-probe.ts` · `src/workspace.ts` · `src/roles-contract.ts` · `factory-release-lab` ADR 0019.
- **Amends:**
  - [ADR 0088](./0088-store-asset-studio-bridge-and-brand-candidate-authoring.md) (upgrades `Store assets prep` from single-template static SVG/slide generation to a `Store art direction` + `2D tactile artboard` + `Story deck` creative wave paired with an independent read-only `reviewer` multimodal vision audit on `store-simulation-sheet.png`, plus `art-direction.json` and `*.icon.html` draft probing).
  - [ADR 0094](./0094-closed-loop-store-asset-studio-auto-commit-and-supervisor-events.md) (propagates `archetype` through `Studio event spool` `changes-requested` wakeups and verifies `Store asset auto-commit` + `checkRepoReleaseIntegrity` coverage across all v4 tracked `.store-release/**` artifacts while keeping `store-simulation-sheet.png` gitignored).

## Context

Store Asset Studio v2–v3 (`ADR 0088`, `ADR 0094`) eliminated AI-raster logo slop, preserved live-on-store icons, added repo-owned custom themes, and closed the Studio approval/auto-commit loop. However, real storefront outputs still exhibited three systemic visual gaps:

1. **Template uniformity across apps and within decks:** Without an explicit pre-design creative brief or slide-level composition primitives (`archetype`, `devicePose`, `paletteOverride`, `UI callout`s, Billboard Feature Graphics), every app still tended toward repetitive upright-phone frames with tiny, unreadable UI text at `~110 pt` App Store Search thumbnail scale.
2. **Lack of a zero-cost, expressive 2D icon medium and eye-scale verification loop:** Restricting icon authoring to raw `<svg>` snippets made Apple-HIG tactile lighting (specular bevels, paper grain, clay/enamel depth) cumbersome, while external paid image APIs ($0 budget) and GPL-3.0 / heavy 3D CAD engines (`wrong-nebula/sculta`, Three.js, Blender) were both cost- and architecture-incompatible. Meanwhile, `Store assets prep` lacked a dedicated read-only `reviewer` vision pass inspecting rendered Store Search thumbnails before Owner review.
3. **Strict prompt-budget constraint on `paseo-factory` seats:** `ROLE_PROMPT_BYTE_BUDGETS` in `src/roles-contract.ts` (`supervisor: 4096`, `lead: 8192`, `agent: 3584` with 95% headroom enforced by `test/role-budgets-and-disposition.test.ts`) forbids stuffing procedural creative checklists into standing role prompts.

## Decision

### 1. Pure 2D $0 Graphic Stack (Zero Paid APIs, Zero 3D/CAD Engines)
- **No paid AI image APIs, no Three.js, no Blender, and no `sculta` (GPL-3.0):** All brand icons, Feature Graphics, `UI callout`s, and `Story deck` slides are authored in pure 2D offline HTML/CSS/SVG (`2D tactile artboard`s) and rendered deterministically via Chrome CDP inside `factory-release-lab` (ADR 0019).
- **Deterministic runner vs. agent-owned creativity:** `factory-release-lab` remains 100% deterministic and zero-LLM at runtime (`studio-kit.ts`, Chrome CDP camera, strict/soft linter, Web Studio), while `paseo-factory`'s `Supervisor` -> `Lead` -> `Peer` (`engineer` + read-only `reviewer`) loop owns creative direction, asset authoring, and multimodal vision critique.

### 2. Two-Step Creative + Vision Loop in `storeReleaseAssetsPrep` (`plugin/server/surface-rpc.ts`)
- Keep `src/roles-contract.ts` **untouched** so `ROLE_PROMPT_BYTE_BUDGETS` (`supervisor <= 3891 B`, `lead <= 7782 B`, `agent <= 3404 B`) and non-mobile seat thinness (ADR 0071) remain 100% intact.
- Upgrade `storeReleaseAssetsPrep` (`factory.store_release.assets_prep`) to dispatch a structured bounded workflow referencing `mobile-store-release/SKILL.md`:
  1. **Creative `engineer` wave:**
     - Discover existing icons/banners first (`preserveExistingIcon: true` when `live-on-store`).
     - Author `.store-release/art-direction.json` (`StoreArtDirectionSchema`) defining product essence, visual metaphor, material finish, palette system, typography pairing, icon direction, anti-uniformity plan, Feature Graphic direction, and per-slide archetype plan.
     - Seed culturally authentic story-driven demo data and capture clean raw screenshots into `.store-release/screenshots/raw/` (clean `9:41` status bars; zero `splash`/`login`/`auth`/`permission` screens on Slides 1–2; layered `<locale>/<rawFile>` captures or localized `html-card` `UI callout`s).
     - Author 4–6 bespoke 2D `*.icon.html` tactile artboard or `.svg` candidates in `.store-release/brand/candidates/`, 2–3 distinct `Custom studio theme`s in `.store-release/studio/templates/<theme-id>/` (`slides/<archetype>.html` or `slide.html`, varied `Story deck` `Slide archetype`s & `devicePose`s, `UI callout` pop-outs, plus bespoke `feature-graphic.html` when Android is enabled), and `.store-release/asset-studio.json` (`schemaVersion: 1`) with native benefit-hook copy for **100% of `manifest.locales`** (including `calloutCards` / `bentoItems` / `proofCard`) with zero placeholder boilerplate.
  2. **Deterministic strict gate:** Run `node <release-lab>/bin/release-lab.mjs studio-preview --strict --project <root>` to enforce Tier 1 lint rules and emit `.store-release/screenshots/preview/store-simulation-sheet.png`.
  3. **Independent read-only `reviewer` vision audit:** Dispatch a read-only `reviewer` Peer to inspect `store-simulation-sheet.png` via multimodal vision (`zai-vision` / image inspection) against `.store-release/art-direction.json` (60pt icon silhouette clarity, ~110pt Search thumbnail headline & `UI callout` legibility, anti-uniformity across slides, and Google Play `240×240` center play-button clearance). When running inside a clean read-only `reviewer` worktree where gitignored `.store-release/screenshots/preview/` is absent, `reviewer` runs `node <release-lab>/bin/release-lab.mjs studio-preview --strict --project . --out /tmp/preview-<task>` (triggering `renderStudioPreview`'s read-only `--out` guard so zero files are written inside the worktree) before inspecting `/tmp/preview-<task>/store-simulation-sheet.png`.
  4. **Bounded polish (`<= 1` wave):** If visual defects are found, `Lead` runs at most **1** bounded `engineer` polish pass + `studio-preview --strict` re-check before calling `lead_store_release({ action: "assets" })` (or reporting ready for direct Desktop `Asset Studio` launch when `Store release mode === "off"`).

### 3. Studio Event `archetype` Relay, Probe Recognition, & Auto-Commit Allowlist
- **`plugin/server/store-release.ts`:** Extend `StudioEventContext`, `parseStudioEventContext`, and `buildStudioEventWakeupText` to parse and surface optional `archetype` (`- Slide archetype: <archetype>`) on `changes-requested` wakeups so `Lead` -> `Peer` know the exact slide archetype the Owner was inspecting.
- **`src/store-release-probe.ts`:** Update `inspectStoreAssetsStatus(projectRoot)` to return `"draft"` whenever `.store-release/art-direction.json` exists or `.store-release/brand/candidates/` contains `*.icon.html` (in addition to `*.svg`, custom themes, or raw PNGs).
- **Fail-closed `Store asset auto-commit` & `checkRepoReleaseIntegrity` (`src/workspace.ts`, `plugin/server/release.ts`, `plugin/server/store-release.ts`):**
  - Keep permitting tracked v4 creative files under `.store-release/**` (`art-direction.json`, `asset-studio.json`, `brand/candidates/*.icon.html`, `brand/candidates/candidates.json`, `studio/templates/**`, `screenshots/raw/<locale>/**`, `screenshots/callouts/**`), `.gitignore`, Studio `writtenFiles[]`, and `toolchain.screenshotOutputDir/**/*.png`.
  - Keep ephemeral `.store-release/{build,screenshots/framed,screenshots/staged,screenshots/preview}/` (including `store-simulation-sheet.png`) gitignored via `ensureStudioGitignore` and rejected by `isDisallowedStoreAssetPath` / `isTrustedStoreAssetCommitPath`, while failing closed on any unrelated dirty file or `.scratch/**` path.

## Considered Options

- **Use paid AI image generation APIs or `wrong-nebula/sculta` / Three.js for icons and covers:** Rejected — violates the $0 API key requirement, introduces GPL-3.0 / heavy bundler dependencies, and breaks crisp Android Adaptive foreground/background layering compared to pure 2D HTML/CSS/SVG artboards.
- **Embed the detailed creative and vision-audit guide directly into `src/roles-contract.ts`:** Rejected — breaches `ROLE_PROMPT_BYTE_BUDGETS` and violates ADR 0071's clean non-mobile prompt boundary; keeping it in `storeReleaseAssetsPrep`, `research/store-asset-design-and-conversion-playbook.md`, and `mobile-store-release/SKILL.md` keeps role contracts lean.
- **Allow `reviewer` Peers to write preview artifacts inside the repo worktree:** Rejected — `reviewer` is strictly read-only (`CONTEXT.md`); supporting `--out /tmp/preview-<task>` outside `<projectRoot>/.store-release/` keeps `reviewer` worktrees untouched.

## Consequences

- Mobile projects coordinated by `paseo-factory` ship category-authentic, art-directed icons, Billboard Feature Graphics, and diverse `Story deck`s verified at real Search thumbnail scale—at $0 external API cost.
- `test/role-budgets-and-disposition.test.ts` remains green with zero prompt-budget inflation on standing seats.
- `CONTEXT.md` records the 6 new domain terms (`Story deck`, `Slide archetype`, `UI callout`, `Store art direction`, `Store simulation sheet`, `2D tactile artboard`) and links ADR 0095 cleanly.
