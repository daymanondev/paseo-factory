# ADR 0092 — Two-Phase `Console handoff guide` Digest & Guided Owner-Language Supervisor Handoff

- **Status:** Accepted — 2026-12-16 (companion to `factory-release-lab` ADR 0016 / `v0.4.2`; amends ADR 0066, ADR 0071, and ADR 0091).
- **Grounded in:** `CONTEXT.md` · `src/vault-config.ts` · `src/roles-contract.ts` · `plugin/server/store-release.ts` · `plugin/server/core/`.
- **Amends:**
  - [ADR 0091](./0091-vault-skill-symlink-containment-and-day0-console-handoff.md) (extends `formatConsoleHandoffGuideDigest` and role prompts from verbatim raw-markdown relays into two-phase `scope`-aware guided Owner handoffs without raw `Resolution spec:` JSON).
  - [ADR 0066](./0066-store-release-bridge-vault-store-notebook-and-release-lab-handoff.md) & [ADR 0071](./0071-capability-gated-store-release-role-contracts-and-mcp-tools.md) (adds optional `googlePlayDeveloperId` to `VaultStoreDefaults` while keeping `0` non-mobile prompt overhead).

## Context

Live `day0-store-init` runs on `pos-tax-android` (`eu.bdpos.pos`) showed two UX breakdowns in `paseo-factory` even after Day-0 guides became accurate:

1. **Raw JSON & Raw English Markdown Dumps in Supervisor Chat:** `settleStoreReleaseRun` always appended `Resolution spec: {...}` even when `Console handoff guide` already explained the pause, and `LEAD_STORE_RELEASE_LAW` / `SUPERVISOR_STORE_RELEASE_BOUNDARY` instructed seats to paste `Console handoff guide` verbatim. As a result, a Vietnamese Owner saw raw English `CONSOLE_GUIDE.md` dumps alongside raw `resolutionSpec` JSON and had to ask another assistant how to execute the steps.
2. **Missing Scope, Service Account Status, & API-Automated Context:** `parseConsoleGuide` and `formatConsoleHandoffGuideDigest` did not surface `scope` (`staging-unlock` vs `production-review`), `serviceAccountStatus` (`account-admin` vs `active-on-account` vs `unknown`), or `automatedByApi` (telling the Owner what Google Play Developer API v3 handles immediately after `.aab` unlock), and `VaultStoreDefaults` lacked `googlePlayDeveloperId` for Tier-A account-level user permission checks.

## Decision

### 1. Optional `googlePlayDeveloperId` in `VaultStoreDefaults`
- Add `googlePlayDeveloperId?: string` to `VaultStoreDefaults` (`src/vault-config.ts`, synced to `plugin/server/core/vault-config.ts`), enabling operators to configure a Google Play Developer Account ID in `<paseoHome>/vault-runtime/store-defaults.json` for `factory-release-lab`'s Tier-A `developers/{id}/users` inspection.

### 2. Scope, Service Account Status & `automatedByApi` in `Console handoff guide` Digest
- Extend `ParsedConsoleGuide` and `parseConsoleGuide` (`plugin/server/store-release.ts`) to extract `scope`, `serviceAccountStatus`, and `automatedByApi`.
- Update `formatConsoleHandoffGuideDigest` to surface `Scope: <scope>`, tailor the `serviceAccountEmail` line (`Service Account Email (Account Admin)` / `(Active on Account)` / `(Grant Admin)`), and render `### Automated by API right after unlock` before manual console steps.
- Omit `Resolution spec: ...` from `paused-hole` mailbox notifications whenever `extractedGuide !== null`, preventing raw JSON schemas from leaking into Supervisor guidance while retaining `Resolution spec:` when no structured guide exists.

### 3. Guided Owner-Language Handoff Without Non-Mobile Prompt Bloat
- Update `LEAD_STORE_RELEASE_LAW` (`<= 450 B`, remaining strictly mobile capability-gated so non-mobile Projects keep `0 B`) to instruct `Lead` to report full `Console handoff guide` facts on `Hole` / `day0` / `account-policy` via `lead_report_to_supervisor`.
- Update `SUPERVISOR_STORE_RELEASE_BOUNDARY` (`<= 350 B`, preserving Supervisor `<= 3891 B` `"full"` ceiling and mobile capability gating) to instruct `Supervisor` to guide `Console handoff guide` steps directly in Owner chat with **no raw dump**.
- Update `settleStoreReleaseRun` `nextGuidance` so `Lead` → `Supervisor` relays explicitly instruct `Supervisor` to answer the Owner in the Owner's active conversation language using 3 concise blocks (*Automated & Ready by API*, *Minimal Browser Clicks Now* with exact backticked values/URLs/`.aab` path, and *1-line resume reply*).

## Considered Options

- **Keep verbatim English `CONSOLE_GUIDE.md` dumps inside `Supervisor` chat:** Rejected — forces non-English Owners to read 9 unprioritized English console sections and raw JSON `resolutionSpec` fields.
- **Embed Google Play Console step instructions inside `SUPERVISOR_SYSTEM_PROMPT`:** Rejected — violates `AGENT_ROLE_CONTRACTS` prompt budgets and loads mobile release prose onto non-mobile Projects.

## Consequences

- `paseo-factory` preserves `0` bytes of Store Release prompt overhead on non-mobile Projects and stays within `LEAD_STORE_RELEASE_LAW <= 450 B`, `SUPERVISOR_STORE_RELEASE_BOUNDARY <= 350 B`, and Supervisor `"full" <= 3891 B`.
- `Supervisor` receives complete structured facts (`scope`, `serviceAccountStatus`, `automatedByApi`, copy fields, `.aab` path, and `appName`) while presenting Owners clean, native-language 3-block guidance without raw JSON or unedited English dumps.
