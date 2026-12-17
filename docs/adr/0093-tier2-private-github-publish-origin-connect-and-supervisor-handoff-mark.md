# ADR 0093 — Tier 2 Private GitHub Publish / Origin Connect & 200k Supervisor Handoff Mark

- **Status:** Accepted — 2026-12-17 (ratified by the Owner over `/grill-with-docs` rounds 1–3, Q1–Q11; amends ADR 0057, ADR 0061, and ADR 0073).
- **Grounded in:** `CONTEXT.md` · `src/factory-setup.ts` · `src/roles-contract.ts` · `src/choke.ts` · `src/mcp/shared.ts` · `plugin/server/factory-setup-runner.ts` · `plugin/server/surface-rpc.ts` · `plugin/server/handoff-limits.ts` · `plugin/server/panel.ts` · `plugin/client/factory/project-panel.tsx`.
- **Amends:**
  - [ADR 0061](./0061-lead-owned-release-per-project-release-mode-and-one-time-github-publish.md) — keeps `release-fence` intact in seat shells and preserves `Public` publish + visibility immutability as Tier 3 panel-only, while adding a Tier 2 `Setup Proposal` Owner-approved path strictly for `Private` repo publish and `Private` origin connect.
  - [ADR 0073](./0073-supervisor-factory-operator-tiered-setup-and-quick-start-onboarding.md) — promotes `Private`-only GitHub publish (`publish_github_private`) and `Private` existing-repo origin linking (`connect_github_origin`) into Tier 2 `Setup Proposal` actions ahead of `set_release_mode`, and extends `supervisor_inspect_factory` with `ghAuth.owners` + `defaultRepoName`.
  - [ADR 0057](./0057-every-seat-replacement-is-a-handoff-supervisor-handoff-and-wide-colourful-factory-tab.md) — separates `Supervisor` handoff mark (`min(200k, 80% window)`) from `Lead` (`min(160k, 65% window)`).

## Context

Live sessions surfaced two recurring Owner friction points:

1. **Manual terminal copy-paste + `"xong rồi"` handback when `origin` is missing:** When bootstrapping release on a Project without an `origin` remote (e.g., `Member Project` `goal-partner-web` in a `Product`), `Supervisor` could bundle `set_release_mode` into a `Setup Proposal`, but `GitHub publish` was strictly Tier 3 panel-only with no `Supervisor mailbox` auto-wake. `Supervisor` therefore fell back to asking the Owner to copy-paste `gh repo create ...` in a terminal and reply `"xong rồi"` so `Supervisor` could resume `Lead`.
2. **Premature `Supervisor is near its handoff mark` alerts across Projects:** Sharing `min(160k, 65% window)` between `Supervisor` and `Lead` caused `200k`-window Supervisors to surface on `Needs you` at `130k` and `258k`-window Supervisors at `160k` across multiple Projects before the Owner was ready to rotate the chat.

## Decision

### 1. Tier 2 `Private`-Only GitHub Actions in `Setup Proposal` (Q1–Q5, Q8, Q9)
Keep `release-fence` (`git push`, `git tag`, `gh release`, `gh repo create|edit`) strictly enforced in every seat shell, and add two typed Tier 2 actions to `supervisor_setup_factory`:

- **`publish_github_private({ owner, name, description? })`:**
  - Creates a brand-new `PRIVATE` GitHub repository via the plugin server (`gh repo create <owner>/<name> --private [--description ...] --source=<root> --remote=origin --push`).
  - Requires `>= 1` local commit (`no-commits`), and fails closed if `origin` already exists (`origin-already-configured`) or if `<owner>/<name>` already exists on GitHub (`github-repo-already-exists`).
  - Runs `scanTrackedSensitiveFiles` at proposal submission and attaches a non-blocking yellow warning to the `Setup Proposal` card if sensitive tracked files (`.env*`, `*.pem`, `*.keystore`, etc.) exist.
- **`connect_github_origin({ owner, name })`:**
  - Attaches an already-existing `PRIVATE` GitHub repository via `git remote add origin https://github.com/<owner>/<name>.git` (**never pushes**; pushes remain owned by `lead_release` or `Store release remote sync`).
  - Verifies `gh repo view <owner>/<name> --json visibility` at both proposal creation and `Approve & Apply` time; fails closed if the repository is missing (`github-repo-not-found`), non-`PRIVATE` (`github-repo-not-private`), or `origin` already exists (`origin-already-configured`), and renders the verified `PRIVATE` badge on `Needs you`.
- **`Private`-only boundary & visibility immutability:** `Setup Proposal` mechanically permits `PRIVATE` only; `Public` publish stays Tier 3 in the Project panel's *Publish to GitHub…* modal (typed repo-name confirmation + tracked sensitive-file check). The Factory never alters visibility on an existing repository.
- **Canonical order & mutual exclusion:** Place `publish_github_private` and `connect_github_origin` **before** `set_release_mode` and `set_store_release_mode` in `FACTORY_SETUP_CANONICAL_ORDER` (and reject combining both in one proposal) so one `Approve & Apply` click bootstraps `origin` + release mode atomically.
- **Idempotent `Retry`:** On `Retry` after a mid-step network failure, if `origin` already points to the exact proposed `<owner>/<name>` and GitHub confirms `visibility === "PRIVATE"` (completing the branch push on `publish_github_private` if needed), treat the step as `done`; fail closed if `origin` points elsewhere or the repository is not `PRIVATE`.
- **Auto-wake boundary (Q7):** `Supervisor mailbox` auto-wake stays strictly tied to `Setup Proposal` completion/failure/decline; manual Project panel *Publish to GitHub…* actions remain quiet.

### 2. Preflight & Mechanical `owner` Allowlist (Q6)
- Extend `supervisor_inspect_factory` (`ghAuth`) with `owners: string[]` (`[user, ...orgs]` from `gh api user` + `gh api user/orgs`) and `defaultRepoName` (`basename(projectRoot)`) when `!hasOrigin && ghAuth.authenticated`.
- Enforce upfront at proposal submission and re-verify on `Approve & Apply`: `gh-auth-required`, `origin-already-configured`, valid GitHub owner/repo syntax, and `owner ∈ ghAuth.owners` (`invalid-github-owner`) so prompt-injected instructions cannot publish code to an arbitrary external owner/org.
- Update `Supervisor` role contracts (`src/roles-contract.ts`) and `choke.ts` refusal hints so `Supervisor` proposes `publish_github_private` / `connect_github_origin` via `supervisor_setup_factory` instead of instructing the Owner to run `gh repo create` in a terminal.

### 3. `200k` `Supervisor` Handoff Mark Separated from `Lead` (Q10, Q11)
- Add `SUPERVISOR_HANDOFF_MARK_TOKENS = 200_000` in `plugin/server/handoff-limits.ts` alongside `LEAD_ROTATE_TOKENS = 160_000` and `PEER_CONTEXT_MARK_TOKENS = 200_000`.
- `handoffMarkTokens("supervisor", maxTokens)` uses `min(200_000, Math.floor(maxTokens * 0.8))` (reaching `200k` on `>= 250k` windows and `160k` on `200k` windows to preserve `40k` extraction headroom). `Lead` stays `min(160_000, Math.floor(maxTokens * 0.65))`; `Peer` stays `min(200_000, Math.floor(maxTokens * 0.8))`.
- Keep existing `Needs you` rendering and `needsYouCount` behavior unchanged (no snooze/dismiss state added in this release).

## Considered Options

- **Generic shell-command proposal in `Setup Proposal`:** Rejected — breaks ADR 0073's typed-action model, prevents clean precondition/idempotency guarantees, and invites review fatigue over arbitrary bash strings.
- **Relaxing `release-fence` for `Supervisor`:** Rejected — violates ADR 0061/0073 prompt-injection protection over external side effects.
- **Keeping `GitHub publish` strictly Tier 3 + modal deep-link on `Needs you`:** Rejected — still requires two separate Owner approvals (`Publish to GitHub` + `Setup Proposal` for `set_release_mode`) and manual chat handback.
- **Remote-only create without `--push` on `publish_github_private`:** Rejected — leaves a newly published repo empty on GitHub when the Owner asks to publish without creating a release tag, whereas `lead_release` already idempotently skips `push-branch` when `HEAD` matches remote.
- **Allowing `Public` repos in `publish_github_private` or `connect_github_origin`:** Rejected — `Public` exposure is effectively irreversible and must keep Tier 3 typed-name + sensitive-file confirmation.
- **Raising `Lead` to `200k` or keeping `Supervisor` at `65%`:** Rejected — `Lead` rotates silently at quiet points without nagging `Needs you`, while `65%` still triggers `Supervisor` alerts at `130k`/`167k`.
- **Adding snooze/dismiss state for `supervisor-near-mark`:** Rejected — raising the threshold to `min(200k, 80%)` eliminates premature alerts without extra UI/persistence state.

## Consequences

- `CONTEXT.md` updates **Supervisor**, **GitHub publish**, **Setup Proposal**, and **Handoff** (`Handoff mark`) to reflect Tier 2 `Private` GitHub actions and the `200k` `Supervisor` mark.
- Standalone and `Product` projects without `origin` can bootstrap a `Private` GitHub repo (or link an existing `Private` repo) plus `set_release_mode` in one `Approve & Apply` click with automatic `Supervisor mailbox` wakeup.
- `Supervisor` conversations trigger `Needs you` handoff alerts only once reaching `min(200k, 80% window)` while `Lead` quiet-point rotation remains unchanged.
