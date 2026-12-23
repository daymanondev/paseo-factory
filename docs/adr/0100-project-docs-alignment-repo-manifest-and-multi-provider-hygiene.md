# ADR 0100 — Project Docs Alignment, Repo Manifest, and Multi-Provider Hygiene

- **Status:** Accepted — 2026-12-20 (ratified by the Owner over `/grill-with-docs` Q1–Q10; implementation spec at [spec.md](../../.scratch/docs-alignment/spec.md)).
- **Grounded in:** `CONTEXT.md` · `src/project-memory.ts` · `src/preflight.ts` · `src/choke.ts` · `src/workspace.ts` · `src/factory-setup.ts` · `src/project-settings.ts` · `src/roles-contract.ts` · `plugin/server/release.ts` · `plugin/client/factory/project-panel.tsx`.
- **Amends:**
  - [ADR 0015](./0015-enforced-slp-boundaries-bidirectional-mailbox-and-workspace-bound-spawns.md) (adds `ARCHITECTURE.md` to project memory awareness and fences `.paseo-factory/manifest.json` from `Peer`s).
  - [ADR 0048](./0048-in-flight-wave-hardening-recurrence-guard-and-project-notebook.md) (uses `Repo manifest` verification commands as Turn-1 fallback when `Project notebook` has no recipe yet, with `Project notebook` always taking precedence).
  - [ADR 0061](./0061-lead-owned-release-per-project-release-mode-and-one-time-github-publish.md) (recognizes `Docs alignment` commits touching `ARCHITECTURE.md` and `.paseo-factory/manifest.json` in `checkRepoReleaseIntegrity`).
  - [ADR 0073](./0073-supervisor-factory-operator-tiered-setup-and-quick-start-onboarding.md) (adds Tier 1 `align_project_docs` and 1-line `docsAlignment` status in `supervisor_inspect_factory` without bloating `Supervisor`'s 4,096-byte prompt budget or long-lived context).

## Context

Projects managed by `paseo-factory` currently have no Factory-native repository docs contract or in-repo setup marker. `GLOSSARY.md`, `docs/agents/*`, and `.scratch/**` in `SEAT_MEMORY_WHITELIST` originated from external Matt Pocock engineering skills rather than `paseo-factory` itself. This causes three recurring failure modes in real multi-provider projects:

1. **Multi-provider instruction divergence:** `claude` loads `CLAUDE.md` and ignores `AGENTS.md` whenever `CLAUDE.md` exists; `codex` loads only `AGENTS.md`; `pi`, `omp`, and `opencode` prefer `AGENTS.md` over `CLAUDE.md`; `antigravity` loads `AGENTS.md` / `GEMINI.md` / `.agents/rules/*.md` (ignoring `CLAUDE.md`); `copilot` prioritizes `.github/copilot-instructions.md`. When `Supervisor`, `Lead`, and `Peer` run on different providers, seats follow divergent or missing repository instructions.
2. **Conflicts and bloat in pre-existing docs:** Human-authored `CLAUDE.md` / `AGENTS.md` files often instruct agents to run full test suites after every edit (colliding with fast-slice TDD vs. asynchronous `Gate`), commit or push directly to `main`, or edit `AGENTS.md` directly (tripping `MEMORY_FILES` write fences), or grow past 200 lines of discoverable boilerplate that wastes context and degrades task success.
3. **No portable setup marker:** All Factory project configuration currently lives outside `<project-root>` in `<stateDir>/projects/<slug>/` (`project.json`, `project-settings.json`, `lanes.json`, `notebook.md`). Cloning a repository to another machine (e.g., MacBook ↔ Mac Mini) or inspecting an existing repo gives Factory no deterministic signal of whether docs are aligned, stale, or drifted.

*(Note: `paseo-factory` itself is developed directly with coding agents rather than self-hosted through Factory; this ADR governs projects managed by Factory.)*

## Decision

1. **Multi-Provider Single Source of Truth & File Set (Q1, Q3, Q6):**
   - **`AGENTS.md`** is the sole canonical root instruction file (`<= 100` lines / `<= 6 KB`), containing only high-signal non-discoverable facts: brief project identity, fast-slice vs. full-gate verification matrix (including sequential flags and runtime quirks), hard landmines/invariants, and a short docs pointer map.
   - **`CLAUDE.md`** is a strict 1-line shim (`@AGENTS.md`) so Claude Code reads the exact same source of truth as Codex, Pi, OMP, OpenCode, and Antigravity without duplicate content or cross-platform symlink issues.
   - **`ARCHITECTURE.md`** (`<= 160` lines / `<= 12 KB`) is the default architecture, module-boundary, dependency-rule, and minimal domain-glossary file for new projects. If a repository already uses `CONTEXT.md`, `Docs alignment` preserves `CONTEXT.md` without renaming.
   - **`docs/product-spec.md`** is optional — created or aligned only when the repository already has product specs/feature docs or the Owner requests it. `docs/adr/` remains lazy and on-demand.

2. **Repo Manifest — `.paseo-factory/manifest.json` (Q3):**
   - Committed, strictly repo-portable JSON metadata located at `.paseo-factory/manifest.json` (matching `.store-release/manifest.json` and avoiding collision with Factory.ai's `.factory/`).
   - Fields: `schemaVersion: 1`, `docsProfile: "paseo-factory-v1"`, `mode: "bootstrap" | "aligned"`, `alignedAt`, `docs: { entry, claudeShim, architecture, productSpec? }`, `verification: { fastSlice?, fullGate?, sequentialFlag? }`, `defaults: { recommendedSkillPacks?, worktreeInclude? }`, and `docsDigest` (SHA-256 of the aligned doc set).
   - **Strict exclusions:** Never stores Owner authority (`release.mode`, `storeRelease.mode`, `repoMcpTrust`, `helperMcps`), machine-local `lanes`, absolute paths, or secrets. All authority stays exclusively in `<stateDir>/projects/<slug>/project-settings.json` per ADR 0073.
   - **Protection & release compatibility:** `.paseo-factory/manifest.json` is fenced from contracted `Peer` writes (`MEMORY_FILES` / write fence) and recognized as valid non-product metadata in `checkRepoReleaseIntegrity` (`plugin/server/release.ts`) alongside `ARCHITECTURE.md` so `Docs alignment` commits never fail releases with `head-not-accepted`.

3. **Scoped In-Workspace Worker & Mechanical Docs Gate (Q1, Q2, Q4, Q6):**
   - *(Amended 2026-12-23)* Previously spawned on a dedicated temporary git worktree (which caused Paseo to create an extra sidebar workspace on every run/retry). Now triggered directly by the Factory server **inside the Project's own Paseo workspace (`projectRoot`)** using the **`lead` lane** — keeping `Supervisor` at zero extra prompt bytes (`ROLE_PROMPT_BYTE_BUDGETS.supervisor = 4,096`) and zero extra conversation context, without requiring a live `Lead` seat or mixing setup into product `Serial Wave`s. Safety is enforced via the clean-root precondition, `choke.ts` write-fence restricted to allowed doc paths, pre-run doc/status snapshot with deterministic rollback on failure/timeout/cancel, and an inactivity-aware turn timeout (`300s` stall window, `1,200s` hard ceiling per attempt). The worker tab is archived automatically when the run settles.
   - **Preserve-first & fail-closed (Q2):** Existing domain facts, custom build/test commands, and landmines are preserved (deep detail moves to `ARCHITECTURE.md` / `CONTEXT.md`; bloat and worktree/gate/fence conflicts are trimmed or rewritten, with merged/removed items summarized in the commit message). Alignment refuses to run when `<project-root>` has dirty product files or an active writable `Peer`.
   - **Mechanical Docs Gate (pure Node, `<100ms`, Q6):** Runs on the worktree before auto-landing and enforces five checks:
     1. **Scope lock:** Diff contains only allowed docs paths (`AGENTS.md`, `CLAUDE.md`, `ARCHITECTURE.md` or existing `CONTEXT.md`, `.paseo-factory/manifest.json`, optional `docs/product-spec.md`) — zero product source/config edits.
     2. **Anti-bloat caps:** `AGENTS.md <= 100` lines (`<= 6 KB`); `ARCHITECTURE.md` / `CONTEXT.md <= 160` lines (`<= 12 KB`).
     3. **Multi-provider parity:** `CLAUDE.md` is strictly `@AGENTS.md` (single line).
     4. **Topology-blind hygiene:** Markdown files read by `Peer`s contain no Factory-internal topology or tool terms (`supervisor_dispatch_lead`, `lead_set_contract`, `factory-claim`, `GateQueue`, `ledger.jsonl`, `paseo-factory_`, `agent_claim`, `agent_ask`).
     5. **Manifest schema validity:** Valid JSON schema, referenced doc files exist, and no forbidden authority/secret/absolute-path fields appear.
   - **Direct auto-commit on GREEN:** Because clicking Setup / requesting alignment is explicit Owner authorization and the Mechanical Docs Gate enforces strict scope, the server stamps `alignedAt` and `docsDigest` (SHA-256) itself and lands one clean commit (`chore(factory): align repo docs and manifest`) with no intermediate Approval card. Fully reversible with `git revert`.

4. **Greenfield Bootstrap & Legacy Vendor Docs (Q5, Q7):**
   - Empty greenfield repositories (no source code or build manifest) run a deterministic 0-LLM-token **bootstrap scaffold** (`AGENTS.md` minimal skeleton, `CLAUDE.md` `@AGENTS.md`, `.paseo-factory/manifest.json` with `mode: "bootstrap"`) and show a hint to re-align once code and tests exist.
   - Legacy vendor instruction files (`.github/copilot-instructions.md`, `GEMINI.md`, `.cursorrules`) are read-only inputs for absorbing domain facts and emitting conflict warnings — never auto-deleted or overwritten.

5. **Persistence, Failure Handling, Runtime Consumption & Entry Points (Q4, Q8, Q9, Q10):**
   - **State outside `ledger.jsonl`:** Run status, attempts, notes, and last outcome live at `<projectStateDir>/docs-alignment.json` (preserved on `Rotate seats`, cleared on `Project reset`). Max 3 Gate attempts; on exhaustion, the temporary worktree is removed, `<project-root>` remains untouched, and UI shows `Failed` with `Retry`. Minor ambiguities (e.g., multiple test scripts) are recorded in `notes` and displayed as 1 line beneath the card without blocking `Needs you`.
   - **Runtime consumption (`preflight.ts`, `project-memory.ts`):** Reads `docs.{entry,architecture,productSpec}` from `Repo manifest`, skips reading shim `CLAUDE.md` to avoid duplicate context reads, injects `verification.fastSlice` / `fullGate` into Turn-1 `Lead` kickoff only when `Project notebook` (`notebook.md`) has no recipe yet (`notebook.md` always wins), auto-enables catalog-valid `defaults.recommendedSkillPacks` only when the Project has no configured `skillPacks`, and treats `defaults.worktreeInclude` as advisory only.
   - **Two entry points (non-blocking `Quick Start`):**
     1. A compact card in the **Project** tab displaying `Not aligned` · `Bootstrap` · `Aligned (v1)` · `Drifted` (plus `Running` / `Failed`) with `Setup Docs` / `Re-align Docs` / `Retry`. `Quick Start` remains single-screen and unblocked.
     2. Tier 1 `align_project_docs` action in `supervisor_setup_factory`, paired with a 1-line `docsAlignment` status in `supervisor_inspect_factory`. Both routes execute on the same Dedicated Worktree Worker so `Supervisor` stays context-light.

## Considered Options

- **Running alignment inside `Supervisor` chat:** Rejected — violates `ROLE_PROMPT_BYTE_BUDGETS.supervisor` (4,096 B) and pollutes the long-lived Owner conversation with repo scanning and doc drafting.
- **Dispatching alignment through `Lead` as a `Serial Wave`:** Rejected — requires starting a `Lead` seat even on freshly added projects, burns `Lead` context, and mixes setup metadata into product waves.
- **Intermediate `Setup Proposal` approval card after clicking `Setup Docs`:** Rejected — redundant friction because triggering the action is explicit Owner intent, while strict scope lock + Mechanical Docs Gate + single clean commit (`git revert`) provides mechanical safety.
- **Storing Owner authority (`release.mode`, `storeRelease.mode`, `repoMcpTrust`, `helperMcps`) or `lanes` inside `.paseo-factory/manifest.json`:** Rejected — breaks ADR 0073's security boundary by allowing PRs or prompt injection to grant external authority or leak machine-local config.
- **Overwriting `.github/copilot-instructions.md`, `GEMINI.md`, or `.cursorrules`:** Rejected — risks breaking non-Factory developer workflows sharing the same repo.
- **Recording alignment runs inside `ledger.jsonl`:** Rejected — keeps `ledger.jsonl` strictly scoped to Task verification, acceptance, and release execution (consistent with ADR 0061 and ADR 0073).

## Consequences

- Every provider lane (`claude`, `codex`, `pi`, `omp`, `opencode`, `antigravity`, `copilot`) reads a single consistent, compact, topology-blind instruction set without conflicting rules.
- Cloning a configured repo across machines immediately tells `paseo-factory` whether docs are aligned, provides Turn-1 verification defaults, and surfaces drift deterministically.
- `Supervisor` and `Lead` contexts remain lean, `Quick Start` stays single-screen and fast, and `Peer`s stay strictly topology-blind and fenced from `.paseo-factory/manifest.json`.
- Releases never trip `head-not-accepted` after `Docs alignment`, and Owner-only authority remains isolated in `<projectStateDir>/project-settings.json`.
