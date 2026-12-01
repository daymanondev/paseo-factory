# ADR 0079 — Project Activity & Live Store Release Progress

- **Status:** Accepted — 2026-12-01 (ratified by the Owner over `/grill-with-docs` rounds 1–3, Q1–Q11).
- **Grounded in:** `CONTEXT.md` · [ADR 0056](./0056-slim-factory-panel-slp-only-and-guided-onboarding.md) · [ADR 0066](./0066-store-release-bridge-vault-store-notebook-and-release-lab-handoff.md) · [ADR 0068](./0068-daemon-gate-queue-async-claim-and-factory-overview.md) · `src/store-release-probe.ts` · `plugin/server/panel.ts` · `plugin/server/surface-rpc.ts` · `plugin/index.server.ts` · `plugin/client/factory/{project-panel,store-release-card,store-release-progress,overview-screen,shell}.tsx` · `plugin/client/kit/directory.ts`.
- **Amends:** [ADR 0056](./0056-slim-factory-panel-slp-only-and-guided-onboarding.md) (adds a single-focus **Project activity** / `Now running` summary at the top of the `Team` tab while preserving the slim-panel invariant: no Task backlog, Kanban, or full Timeline) · [ADR 0066](./0066-store-release-bridge-vault-store-notebook-and-release-lab-handoff.md) (enriches `StoreReleaseRunSummary` with read-only `phases[]`, `executionTarget`, `remoteDispatch`, version/build metadata, and reconciled stale/interrupted status; promotes active `paused-hole` into `Needs you`; auto-expands the `Store Release` card while `running`) · [ADR 0068](./0068-daemon-gate-queue-async-claim-and-factory-overview.md) (adds conditional `Store releases` strip below `Gate queue` on `Factory overview`, 1-line `Project activity` per Project row, and `Store release` visibility in sidebar badges).

## Context

`Store release` runs asynchronously inside the plugin server (`lead_store_release` → `factory-release-lab`, often 15–75 minutes locally or via GitHub Actions `remoteDispatch`) while `Lead` returns to `idle`. Across the UI:
1. Sidebar workspace badges and the global `Factory` badge tracked only `Needs you`, `Handoff`, `Gate queue`, and working seats — showing nothing during an active `Store release`.
2. `Factory overview` displayed `Gate queue` and seat pills (`idle`), giving zero visibility into active `Store release` runs or what each Project was working on.
3. The Project panel's default `Team` tab showed `"Lead idle · nothing needs you"` and `Peer · <Task>`, hiding both active `Store release` phase progress and the current `directive` / `Serial Wave` goal.
4. `Store Release` lived on the third tab (`Project`), collapsed during `running`, and discarded `phases[]`, `executionTarget`, `versionName`/`buildNumber`/`versionCode`, and `remoteDispatch.ghRunUrl`. Meanwhile `StateHub` did not watch `<paseoHome>/release-lab/runs/`, leaving the UI up to 60s stale between polls.

## Decision

1. **Unified deterministic `Project activity` (Q1, Q5).**
   - Introduce **`Project activity`**: a strictly server-computed, single-focus projection folded from existing `<paseoHome>/release-lab/runs/*.json`, `Ledger`, and `mailbox.jsonl` — zero extra LLM tokens and no new `lead_set_status` MCP tool.
   - Priority order: (1) active `Store release` (`running` / `paused-hole`), (2) active `Serial Wave` (`Peer` / `Gate queue`, extracting `1. Bounded Outcome` headline), (3) active `directive` while `Lead` is `working`/`starting` or holding queued mail, (4) quiet 1-line last-milestone `idle` summary (latest completed/failed/interrupted `Store release`, `release_published`, `accepted` Task, or resolved `directive`).

2. **Three-tier glance hierarchy (Q2, Q7, Q8).**
   - **Ambient badges (`plugin/client/kit/directory.ts`):** Workspace row priority becomes `Needs you · N` > `Handing off` > `Releasing · Ph X/Y` (or `Releasing · Ph X–Y`) > `Gate running` / `Gate #N` > `N active` > `N background`. Global `Factory` sidebar badge includes active `Store release` counts.
   - **`Factory overview` (`overview-screen.tsx`):** Conditionally renders a `Store releases` card directly under `Gate queue` whenever `>= 1` Project has an active or `paused-hole` run, and adds a 1-line `Project activity` subtitle to each Project row.
   - **Project panel (`project-panel.tsx`):** Header `panel.summary` reflects active `Store release` progress instead of `"Lead idle"`. The default `Team` tab renders an adaptive `Now running` block above seats (full phase stepper during active `Store release`, compact 2-line focus during active `Serial Wave`/`directive`, quiet 1-line `Last activity` when `idle`).

3. **Honest GitHub Actions phase stepper & `Release Lab` boundary (Q3, Q6).**
   - `paseo-factory` renders a read-only phase stepper (`Discovery → Signing → E2E → Metadata → Build → Upload`, hiding `skipped` phases) with live client-side elapsed time, `updated Xm ago`, and 1-click **`GitHub Actions ↗`** and **`Release Lab`** jumps. Full build logs, artifacts, and Hole resolution forms remain in `factory-release-lab`.
   - When `executionTarget === "github-actions"` and a phase is `waiting-async` with `remoteDispatch` spanning `fromPhase..toPhase`, the stepper highlights that remote range honestly (`Running on GitHub Actions (Phases 3–6)`) rather than implying a single phase is stalled.

4. **Desktop & Mobile read-only parity + single-owner `paused-hole` alerting (Q4, Q6).**
   - `Project activity` and `StoreReleaseStepper` render read-only on both Desktop and Paseo Mobile (`StoreReleaseCard` preserves zero `<button>` elements on Mobile; mutating/desktop-only actions remain gated). `Factory overview` remains Desktop-only per ADR 0068.
   - Active `paused-hole` promotes into `Needs you` (`store-release-hole`), while the `Team` tab `Now running` card displays the phase stepper without duplicating the `Hole` alert banner. Failed runs stay visible in `Project activity` and `Store Release` without spamming `Needs you` (so `Lead` repair waves or Owner abandonment never leave a stuck alert).

5. **Run reconciliation & live `StateHub` watcher (Q9, Q10).**
   - `reconcileStoreReleaseRunStatus` cross-checks `rel-*.json` against `Ledger` (`store_release_failed` / `store_release_completed` overrides stale `"running"` files), in-process `activeStoreReleases` tracking (`hasActiveStoreReleaseForProject`), and a `90m` stale threshold (`> 90m` without in-process handle becomes `"interrupted"` with `stale: true`). `paused-hole` never expires by clock.
   - `plugin/index.server.ts` watches `<paseoHome>/release-lab/runs/` (lazily attached once created) and emits scoped `store-release.fs` invalidations through `StateHub`, paired with `BUSY_MS` fallback polling on unsubscribed hosts.

## Considered Options

- **Add `lead_set_status` MCP tool for `Lead` to narrate progress:** Rejected — spends extra tokens, drifts when `Lead` crashes/rotates, and cannot reflect server-side `Store release` phase transitions while `Lead` is `idle`.
- **Restore Task backlog / Timeline tab inside Project panel:** Rejected — violates ADR 0056's slim-panel discipline; a single-focus `Project activity` projection answers "what is running now?" without backlog noise.
- **Embed full `factory-release-lab` build logs inside `paseo-factory`:** Rejected — duplicates `Release Lab` UI and couples `paseo-factory` to internal log formats.
- **Keep `StoreReleaseRunSummary` as 1 status string and rely only on `Store Release` card:** Rejected — fails the `Team` tab, sidebar badges, and `Factory overview` visibility requirements.

## Consequences

- Owners immediately see active `Store release` phase progress, remote GitHub Actions links, and current `Serial Wave` / `directive` focus across sidebar badges, `Factory overview`, and the Project panel's default `Team` tab on both Desktop and Mobile.
- Crashed, Ctrl-C'd, or timed-out `Store release` runs reconcile truthfully to `failed` or `interrupted` instead of showing phantom `"running"` durations.
- `FACTORY_VIEW_VERSION` remains `5`; all new schema fields are additive and optional.
