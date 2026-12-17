# ADR 0094 — Closed-Loop Store Asset Studio Auto-Commit, Studio Event Spool, and Supervisor Wakeups

- **Status:** Accepted — 2026-12-17 (ratified by the Owner over `/grill-with-docs` Q1–Q10; companion to `factory-release-lab` ADR 0017; amends ADR 0078 and ADR 0088).
- **Grounded in:** `CONTEXT.md` · `src/workspace.ts` · `plugin/server/release.ts` · `plugin/server/store-release.ts` · `plugin/server/surface-rpc.ts` · `plugin/index.server.ts` · `plugin/client/factory/store-release-card.tsx` · `factory-release-lab` ADR 0017.
- **Amends:**
  - [ADR 0078](./0078-store-release-remote-branch-sync.md) — extends `checkRepoReleaseIntegrity` to recognize trusted `Store asset auto-commit` subjects (`chore(store-assets): approve Store Asset Studio assets` and `chore(store-assets): save Store Asset Studio draft`) when touching only `.gitignore`, `.store-release/**`, Expo icon PNGs (including custom `app.json` icon targets), iOS `AppIcon.appiconset`, and Android `res/` icon assets, without loosening `isSeatMemoryRelativePathAllowed`.
  - [ADR 0088](./0088-store-asset-studio-bridge-and-brand-candidate-authoring.md) — replaces manual commit/push and manual chat handback after Store Asset Studio approval with a closed-loop **Studio event spool**, fail-closed **Store asset auto-commit**, **Studio change request** feedback, and 100%-locale **Store assets prep** directives.

## Context

Live mobile store runs (`pos-tax-android` and `goal-partner`) exposed four coupled breakpoints in the Store Asset Studio handoff between `factory-release-lab` and `paseo-factory`:

1. **Silent approvals:** `paseo-factory`'s `storeReleaseStudioOpen` spawned `release-lab studio --no-open --json` and read only the startup URL line, while `plugin/index.server.ts` only watched `<paseoHome>/release-lab/runs/`. Approving in Studio never woke `Supervisor` to resume paused `github-actions` runs or confirm completion.
2. **`pending-conflict` deadlock on `<project-root>`:** Studio exported `.gitignore`, `.store-release/asset-studio.json`, `.store-release/day0-kit/graphics/*/icon.png`, and native icons directly onto `<project-root>` uncommitted. `commitSeatMemoryOnRoot()` refused non-seat-doc files, `landCleanly()` rejected subsequent `Peer` merges with `project root not clean (pending-conflict)`, and the Seat git fence prevented `Supervisor`/`Lead` from cleaning `<project-root>`.
3. **Android `res/` & `unwiredTargets` friction + placeholder copy:** Pure `native-android` projects using `app/src/main/res` collided or fell back to `.store-release/brand/export/`, while unedited placeholder strings across secondary locales shipped without pre-approve lint warnings.
4. **Missing draft / change-request loop:** The Studio header overloaded a single `Approve & Export` button with no way to save drafts (`Save Draft`) or send targeted revision feedback (`Request Changes`) back to `Supervisor`.

## Decision

### 1. Fail-Closed `Store asset auto-commit` & `checkRepoReleaseIntegrity` Continuity
- Add `commitApprovedStoreAssetsOnRoot(projectRoot, allowedRelPaths?, opts?)` in `src/workspace.ts` (synced into `plugin/server/core/workspace.ts`).
- It inspects tracked and untracked files on `<project-root>` (excluding `isUntrackedInstallArtifact`) and commits **only** when 100% of dirty/untracked files belong to `.gitignore`, `.store-release/**`, or sanitized repo-relative `allowedRelPaths`. Any unrelated dirty file or `.scratch/**` path causes a fail-closed refusal (`reason: "unrelated-dirty-files"`, `blockedPaths`) without running `git add` or `git commit`.
- Update `checkRepoReleaseIntegrity` in `plugin/server/release.ts` to accept commits on `landingCommit..headCommit` whose subject is `"chore(store-assets): approve Store Asset Studio assets"` or `"chore(store-assets): save Store Asset Studio draft"` **iff** every touched file satisfies `isTrustedStoreAssetCommitPath(file, customExpoIconPaths)` (preserving strict `isSeatMemoryRelativePathAllowed` in `src/choke.ts`).
- Add a pre-`checkRepoReleaseIntegrity` safety net in `validateStoreReleasePreconditions` (`isRemoteStoreAssetsResume` in `plugin/server/store-release.ts`) that collects `allowedRelPaths` from matching Studio events plus deterministic native icon paths (including `<projectRoot>/app.json` `expo.icon` / `expo.ios.icon` / `expo.android.adaptiveIcon.foregroundImage`) and runs `commitApprovedStoreAssetsOnRoot` before verifying integrity and pushing via `Store release remote sync`.

### 2. Idempotent `Studio event spool` Watcher & Consumer
- `plugin/server/store-release.ts` exports `parseStudioEventRecord` and `consumeStudioEventsSweep(deps)`, serialized per `paseoHome` and guarded by an in-memory claim `Set`.
- Each pending `*.json` file in `<paseoHome>/release-lab/studio-events/` is atomically claimed via `renameSync` into `studio-events/processed/` **before** any side effects, and matched to a registered Project by canonical `realpathSync(event.projectRoot)` (falling back to `event.projectSlug` only when roots do not conflict).
- **Boot readiness gate (`plugin/index.server.ts`):** `ensureStudioEventsWatcher()` watches `<home>/release-lab/studio-events` (or parent `<home>/release-lab` lazily), and `sweepStudioEvents()` strictly gates on `booted && paseoApi !== undefined && pendingUpgradeFor(stateDir) === undefined` so events emitted during startup are never dropped before `Supervisor` can be woken.
- On `kind === "approved"`:
  1. Run `commitApprovedStoreAssetsOnRoot(project.root, event.writtenFiles)`.
  2. Inspect `<paseoHome>/release-lab/runs/<event.runId>.json` for `status === "paused-hole"` on `store-assets-approval`.
  3. Ensure `Supervisor` via `surface.ensureSupervisorForStoreReleaseWakeup({ projectSlug, projectRoot })` (using `resolveSupervisorAnchorProject` + `serializeSeat` + `ensureSeatUnlocked(..., { roleProvider: true })`) and deliver via `leadMail.enqueueLeadMail(project.slug, { requestId: \`studio-event:\${event.id}\`, to: "supervisor", from: "system", kind: "report", storeRelease: true, text })` + `leadMail.pumpProjectSupervisor(project.slug)` (preserving `fromProject: project.slug` on multi-repo `Product`s):
     - **Blocked** (`!commitRes.ok` or `event.unwiredTargets.length > 0`): report exact `blockedPaths` / `unwiredTargets` and ask the Owner (never auto-resume).
     - **Clean & paused** (`isPausedOnStoreAssets && event.resumedLocally !== true`): instruct `Supervisor` to dispatch `Lead` for `lead_store_release({ action: "resume", runId, resolution: { approved: true } })` and post a 1-line confirmation (noting any `copyWarnings` approved anyway).
     - **Already resumed locally / no longer paused / standalone**: post concise commit confirmation without double-resuming.
- On `kind === "changes-requested"`:
  1. Auto-commit any saved draft files with `"chore(store-assets): save Store Asset Studio draft"` so `<project-root>` stays clean for subsequent `Peer` `landCleanly` waves.
  2. Wake `Supervisor` with the Owner's `note`, active `context` (`tab`, `locale`, `slideId`), `copyWarnings`, and any `blockedPaths`, instructing `Supervisor` to dispatch `Lead -> Peer` to revise assets and refresh Studio.

### 3. Studio Launch Metadata, `Store assets prep` Copy Rule, & UI Copy
- `storeReleaseStudioOpen` passes `--slug <slug>` and `--managed-by paseo-factory` to `release-lab studio` (and forwards `projectSlug` / `managedBy` to `deps.storeReleaseStudioLauncher`).
- `storeReleaseAssetsPrep` explicitly instructs `Supervisor` / `Lead` / `Peer` to author localized copy for **100% of `manifest.locales`** (Feature Graphic + all slides) with zero placeholder boilerplate before running `studio-preview`.
- `StoreReleaseCard` (`plugin/client/factory/store-release-card.tsx`), `validateStoreReleasePreconditions`, and `settleStoreReleaseRun` replace stale manual `git commit`/`git push` instructions with the closed-loop auto-commit + `Supervisor` wakeup behavior.

## Considered Options

- **Let `Peer` / `Lead` commit Studio exports manually after approval:** Rejected — requires an extra Seat turn just to commit Owner-approved files and still deadlocks parallel waves on `pending-conflict`.
- **Keep `storeReleaseStudioOpen` parsing approval events over child stdout:** Rejected — breaks whenever Studio is opened from `factory-release-lab` UI, standalone CLI, or survives a plugin restart.
- **Loosen `isSeatMemoryRelativePathAllowed` in `src/choke.ts` to allow native icons:** Rejected — would allow `Peer` seat-memory commits to bypass normal `Gate` landing rules for icons; scoping integrity acceptance to server-authored `Store asset auto-commit` subjects keeps `Choke policy` intact.

## Consequences

- Approving or requesting changes in Store Asset Studio across standalone, `local`, and `github-actions` runs automatically keeps `<project-root>` clean, preserves `checkRepoReleaseIntegrity`, avoids double-resumes, and wakes `Supervisor` (including `Product Supervisor` with `fromProject` preserved).
- `CONTEXT.md` documents **Studio event spool**, **Store asset auto-commit**, **Studio readiness bar & Locale completeness lint**, and **Studio change request** under `Store release`.
