# ADR 0078 — Store Release Remote Branch Sync

- **Status:** Accepted — 2026-12-01 (ratified by the Owner over `/grill-with-docs` rounds 1–2, Q1–Q8).
- **Grounded in:** `CONTEXT.md` · [ADR 0061](./0061-lead-owned-release-per-project-release-mode-and-one-time-github-publish.md) · [ADR 0066](./0066-store-release-bridge-vault-store-notebook-and-release-lab-handoff.md) · `src/events.ts` · `src/ledger-validation.ts` · `plugin/server/store-release.ts` · `plugin/server/spool.ts` · `factory-release-lab` `src/remote-executor.ts` & `src/settings.ts`.
- **Amends:** [ADR 0061](./0061-lead-owned-release-per-project-release-mode-and-one-time-github-publish.md) §1 & §5 (adds one narrow server-side fast-forward branch sync path inside `lead_store_release` for `Execution target = github-actions` while keeping `release-fence` and `lead_release` unchanged) · [ADR 0066](./0066-store-release-bridge-vault-store-notebook-and-release-lab-handoff.md) §1 & §2 (documents **Store release remote sync**, its precondition failure codes, and optional `syncedBranch`/`syncedCommit` audit fields on `store_release_started`).

## Context

When a mobile Project configures `Execution target = github-actions` in `factory-release-lab`, remote workflows check out `HEAD` from `origin` (`remote-executor.ts` verifies `git branch -r --list "origin/*" --contains <HEAD>`, failing with `commit-not-pushed` otherwise, and never runs `git push` itself).

A deadlock arises during **Store release** repair waves:
1. `lead_release` publishes `vX.Y.Z`, pushing `origin/<branch>` and tagging `vX.Y.Z` at commit `C1`.
2. `lead_store_release({ action: "stage" })` hits an `app-repo` error (e.g., E2E script or manifest fix). Under ADR 0066, `Lead` dispatches a bounded Peer repair wave through `Gate`, merging locally onto `<branch>` at `C2` (`Accepted`, unpushed).
3. Re-running `lead_store_release({ action: "stage" })` fails `commit-not-pushed` in `factory-release-lab`:
   - Seat shells cannot run `git push` (`release-fence`, ADR 0061 §5).
   - `factory-release-lab` intentionally never runs `git push`.
   - `lead_release({ version: "X.Y.Z" })` fails `tag-conflict` because tag `vX.Y.Z` already points to `C1`, forcing either manual Owner `git push` or a spurious patch bump `vX.Y.(Z+1)` for non-app repairs.

## Decision

1. **Conditional server-side fast-forward push inside `lead_store_release` only (Q1, Q2).**
   - `release-fence` (ADR 0061 §5) and `lead_release` stay untouched: seat shells never run `git push`, no general `lead_push` MCP tool is added, and `factory-release-lab` retains its invariant of never executing `git push`.
   - `paseo-factory`'s plugin server (`plugin/server/store-release.ts`) owns **Store release remote sync** because only `paseo-factory` holds the `Ledger` and verifies `checkRepoReleaseIntegrity` (`clean`, non-detached `<project-root>`, no running `Gate`, `HEAD` descending from an `Accepted` landing).

2. **Authorized by `Store release` alone (Q5).**
   - Remote sync requires only valid `Store release` authorization (`Store release mode` + matching `Store release request` when `on-request`); it does **not** require `Release mode !== "off"` so mobile-only apps without GitHub Releases still work unattended.

3. **Strict activation gates (`stage` / `submit` + `github-actions` + unpushed `HEAD`) (Q6).**
   - Runs **only** on `action === "stage" | "submit"` immediately after `checkRepoReleaseIntegrity` passes. `probe`, `resume`, and `Execution target = local` (or missing/malformed `<paseoHome>/release-lab/settings.json`) never fetch or push.
   - Reads `<paseoHome>/release-lab/settings.json` (`projects[projectSlug].executionTarget === "github-actions"`).
   - Verifies `origin` exists (`git remote get-url origin`), runs `git fetch --no-tags --quiet origin`, and checks `git branch -r --list "origin/*" --contains <headCommit>`. If `HEAD` is already reachable on any `origin/*` branch, sync is a **no-op** (no `git push` executed).

4. **Fast-forward push to checked-out branch; immutable `v*` tags (Q3, Q4).**
   - Pushes `git push origin HEAD:refs/heads/<checkedOutBranch>` (strictly fast-forward, never `--force`).
   - Existing `vX.Y.Z` tags stay immutable on their original commits; `<checkedOutBranch>` may advance ahead of old tags during staging repair waves without forcing a patch version bump.

5. **Synchronous fail-closed precondition errors (Q7).**
   - Sync failures abort **synchronously** inside `validateStoreReleasePreconditions` — before appending `store_release_started`, preserving any pending `Store release request`, and without spawning `factory-release-lab`:
     - `store-release-origin-missing`
     - `store-release-fetch-failed`
     - `store-release-push-not-fast-forward`
     - `store-release-push-rejected`
   - Error messages explicitly direct `Lead` to halt and report to `Supervisor` / `Owner` rather than dispatching Peer repair waves.

6. **Additive Ledger & summary audit trail (Q8).**
   - `StoreReleaseStarted` (`src/events.ts`, `src/ledger-validation.ts`) adds optional `syncedBranch?: string` and `syncedCommit?: string`, recorded only when a `git push` actually ran.
   - `storeReleaseProject` and `plugin/server/spool.ts` surface `syncedBranch`/`syncedCommit` and append ` · Synced <sha7> -> origin/<branch>` to the start summary.

## Considered Options

- **General `lead_push` MCP tool:** Rejected — widens seat push authority outside Release/Store release and adds new authorization settings/ceremony beyond the repair-wave deadlock.
- **Move `git push` into `factory-release-lab`:** Rejected — `factory-release-lab` lacks `Ledger` / `Gate` visibility (`checkRepoReleaseIntegrity`) and must stay read-only toward `origin` when run standalone.
- **Push to ephemeral `refs/heads/release-lab/<runId>` branches:** Rejected — pollutes remote branches and diverges from the repository's default branch where workflow files live.
- **Force-move existing `v*` tags or require a patch bump (`vX.Y.(Z+1)`) on every repair:** Rejected — mutating published tags violates git immutability, while forced patch bumps waste waves and inflate versions for test/E2E/store-only fixes.
- **Require `Release mode !== "off"` or emit `store_release_failed` on push preconditions:** Rejected — breaks Store-only mobile apps and conflicts with `lead_store_release`'s existing synchronous precondition contract (`root-dirty`, `head-not-accepted`, `vault-credentials-missing`).

## Consequences

- Repair waves landed after `vX.Y.Z` under `Execution target = github-actions` fast-forward cleanly to `origin/<checkedOutBranch>` during `lead_store_release` without loosening `release-fence`, adding new tools, or cutting spurious patch releases.
- `probe`, `resume`, `Execution target = local`, and already-pushed commits remain zero-push no-ops.
- Remote divergence (`non-fast-forward`), missing `origin`, or push rejection fail closed synchronously before `store_release_started` and preserve the pending `Store release request`.
