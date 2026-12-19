# ADR 0096 — Writable `designer` Peer Disposition & Full-Resolution Visual Critique Loop

- **Status:** Accepted — 2026-12-19 (ratified by the Owner; companion to `factory-release-lab` ADR 0020).
- **Grounded in:** `CONTEXT.md` · `src/events.ts` · `src/disposition-prompt.ts` · `src/peer-prompt.ts` · `src/roles-contract.ts` · `plugin/server/surface-rpc.ts` · `print-connect-ios` live forensic run (`T-35b`/`T-36`/`T-37`).
- **Amends:**
  - [ADR 0053](./0053-canonical-slp-core-provisional-briefs-peer-dispositions-live-reconciliation-and-six-field-handoff.md) (expands the four SLP Peer dispositions to five by adding writable `"designer"` alongside `"engineer"`, keeping `"scout" | "architect" | "reviewer"` read-only).
  - [ADR 0074](./0074-front-loaded-role-contracts-disposition-scoping-contract-linter-and-watch-soft-block.md) (adds `PEER_DISPOSITION_CONTRACTS.designer`, `PEER_DISPOSITION_SKILL_INDEX`, and visual `reviewer` criteria while preserving strict UTF-8 byte budgets and disposition-neutral Pi `APPEND_SYSTEM.md`).
  - [ADR 0095](./0095-store-asset-studio-v4-art-direction-archetypes-and-vision-loop.md) (switches `storeReleaseAssetsPrep` creative wave from `engineer` to `designer`, requires full raw-PNG inspection + bespoke `customThemeId` + `*.icon.html` artboards, and upgrades `reviewer` from contact-sheet-only to full-resolution slide PNG inspection).

## Context

Live execution on `print-connect-ios` (`T-35b` -> `T-36` -> `T-37`, running on `antigravity/gemini-4-hydrogen:high`) exposed why using `engineer` for visual design produces weak, templated output:
1. **TDD prompt interference:** `engineer` primes `Contract Before Test`, `Modular Tests & Serial Runners`, `ROLE_SKILL_INDEX.agent = "tdd, diagnosing-bugs, codebase-design"`, and `Skill discipline: apply tdd`, causing Peers to skip custom themes / `*.icon.html` artboards, ship flat 16-line `<rect>` clipart, and write unit tests for JSON strings instead of inspecting pixels.
2. **`Scout-First` misfire on visual inputs:** `Lead` forbade reading all 10 raw screenshots, producing blind `raw-crop` coordinates that sliced UI text in half and mixed Vietnamese error screenshots into `en-US` slides.
3. **Thumbnail-only `reviewer`:** Inspecting only `store-simulation-sheet.png` (~280px slide thumbnails) hid clipped crop words and let wrong-locale/error screens and flat clipart pass as non-blocking.

## Decision

1. **5th `PeerDisposition`: writable `"designer"` (`src/events.ts`, `src/factory.ts`, `src/mcp/shared.ts`, `src/agy-capability-policy.ts`, `src/helper-codemode.ts`, `plugin/bin/{bridge,factory}.mjs`, `plugin/shared/view.ts`, `plugin/client/kit/theme.ts`):**
   - `PEER_DISPOSITIONS = ["engineer", "designer", "architect", "reviewer", "scout"]`.
   - `READ_ONLY_PEER_DISPOSITIONS` remains `["architect", "reviewer", "scout"]`, so `"designer"` is writable, requires a Gate & committed SHA, and shares the `<= 1` active writable Peer per Project invariant (`spool.ts`).
   - Runs on the existing `worker` lane (`LANE_NAMES` unchanged per Owner decision).
   - Scope: `Lead` dispatches `"designer"` for **all pure visual waves**: (1) Store Asset Studio (`Store assets prep`), (2) zero-to-one `open-design` / `DESIGN.md` / design tokens, and (3) pure UI/visual polish without business/backend logic edits.
2. **Disposition-Scoped Design Prompts & Skill Footer (`src/disposition-prompt.ts`, `src/peer-prompt.ts`, `src/roles-contract.ts`):**
   - `PEER_DISPOSITION_CONTRACTS.designer` teaches Design-in-Code, anti-slop discipline, mandatory inspection of all real raw visual inputs first, full-res PNG self-critique before `git commit` + `agent_claim`, and zero visual-taste unit tests.
   - `PEER_DISPOSITION_CONTRACTS.reviewer.workflow` adds explicit full-res visual defect grading on UI / Open Design / Store Asset waves.
   - `PEER_DISPOSITION_SKILL_INDEX` injects `frontend-design, web-design-guidelines, mobile-store-release` for `designer` and `code-review, frontend-design, web-design-guidelines` for `reviewer` while leaving Pi's shared `APPEND_SYSTEM.md` byte-identical and all role contracts under strict 95%-headroom UTF-8 budgets (`supervisor <= 3891 B`, `lead <= 7782 B`, `agent <= 3404 B`).
   - Fixes `buildDriverPeerPrompt`, `buildBridgePeerPrompt`, `enrichSpoolPeerPrompt`, and `formatSkillDisciplineLine` so `"designer"` never falls back to `"engineer"` guidance or `"apply tdd"`.
3. **Full-Res Store Asset Loop (`plugin/server/surface-rpc.ts` `storeReleaseAssetsPrep`):**
   - Orchestrates `Lead` -> `Peer (disposition: "designer")` (inspects ALL raw PNGs, authors `art-direction.json`, `*.icon.html` artboards, bespoke `customThemeId`, self-critiques `store-simulation-sheet.png` + every `fullResSlidePaths` PNG) -> read-only `reviewer` (inspects `store-simulation-sheet.png` + every `fullResSlidePaths` PNG + `sharedRawLocaleFallbacks`, failing flat clipart, uniform headers, clipped crops, low contrast, play-button collisions, or wrong-locale/error screens as BLOCKING) -> at most 1 bounded `designer` polish wave.

## Consequences

- Creative visual tasks no longer suffer TDD prompt interference or blind raw-PNG restrictions.
- Existing `lanes.json` and single-writable-Peer serialization stay intact with zero new standing Seats or model lanes.
- Companion `factory-release-lab` `v0.8.0` (ADR 0020) enforces `missing-custom-studio-theme`, `primitive-brand-icon`, `low-contrast-copy`, `callout-overlap-or-clip`, and emits `fullResSlidePaths` / `sharedRawLocaleFallbacks`.
