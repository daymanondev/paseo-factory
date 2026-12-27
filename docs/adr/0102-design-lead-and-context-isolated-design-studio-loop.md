# 0102 — Persistent `Design lead` & Context-Isolated Design Studio Loop

- **Date:** 2026-12-27
- **Status:** Accepted
- **Amends:** [ADR 0101](./0101-brand-style-archetypes-and-factory-design-studio.md) (replaces the Supervisor-routed Design Studio loop with a dedicated, persistent `Design lead` and ephemeral `Design peer`s)
- **Grounded in:** [ADR 0100](./0100-project-docs-alignment-repo-manifest-and-multi-provider-hygiene.md) (`factoryInternal` scoped worker precedent), [ADR 0096](./0096-designer-peer-disposition-and-full-res-visual-critique.md) (`designer` disposition)

## Context

Under ADR 0101, every **Prepare Design**, **Request Changes**, and pin-feedback click in Factory Design Studio woke `Supervisor`, which dispatched `Engineering Lead`, which contracted a `designer` Peer (and `reviewer` Peer) and logged task rows inside `ledger.jsonl`. High-frequency UI iteration (5–15 rounds of layout, icon, copy, and pin adjustments) caused:
1. Heavy context pollution in `Supervisor` (`200k` cap) and `Engineering Lead` (`120k` cap), triggering premature handoffs and displacing product-engineering context.
2. A 4-hop latency and token tax (`Studio -> Supervisor -> Lead -> Peer`) for small visual revisions.
3. Noisy `T-*` design tasks mixed into `ledger.jsonl` alongside engineering waves.
4. `checkRepoReleaseIntegrity` did not whitelist `chore(design): ...` commits touching only `design/**`, risking `head-not-accepted` release blocks.

## Decision

1. **Dedicated Persistent `Design lead` (outside `SeatName` & `ledger.jsonl`):**
   - Preserve `SeatName` (`"supervisor" | "lead"`), `SEAT_TITLES`, and `ROLE_PROMPT_BYTE_BUDGETS` unchanged.
   - Run a persistent `Design lead` session inside the Project's own Paseo workspace (`title: "Design Lead"`, `labels: { factoryInternal: "design-lead", project: slug }`, lane `lanes.lead`), managed by `plugin/server/design-lead-runner.ts` and backed by `<projectStateDir>/design-lead.json`, `<projectStateDir>/design-notebook.md`, and `<projectStateDir>/design-lead-handoff.md`.
   - `Design lead` retains aesthetic memory across drafts and approvals without reading bulky HTML/CSS diffs itself, and rotates cleanly via a 1-turn handoff extraction at `handoffMarkTokens("lead", maxTokens)` (`120k` tokens / `65%` window).
2. **Ephemeral `Design peer`s & Mechanical Design Gate:**
   - `Design lead` cannot write repository files directly; it delegates via `paseo_factory` MCP tool `design_lead_dispatch_peer` (`disposition: "designer" | "scout" | "reviewer"`), ends its turn immediately, and receives an asynchronous verified completion packet.
   - `Design peer`s run in the Project's own Paseo workspace (`labels: { factoryInternal: "design-peer", designDisposition, project: slug, task }`) on `dispositionLanes[disposition] ?? lanes.worker` and are archived automatically once settled.
   - Writable `designer` waves require zero dirty non-`design/` paths, snapshot `<projectRoot>/design/` into `<projectStateDir>/design-backup/` for byte-exact rollback on failure/timeout/cancel, and run `runMechanicalDesignGate` (up to 3 attempts on the same Peer): zero dirty non-`design/` files, 0 `runOpenDesignLint` errors (including `screen-routing`), and valid `designStudioModel` parsing without `screenRouting === "unrouted"` on multi-screen prototypes.
   - On GREEN, the server updates `design/design-state.json` (`status: "draft"`, `revision + 1`, computed `changedScreens`), commits strictly `design/**` via `commitDesignStudioFilesOnRoot` (`chore(design): <task> design revision`), archives the Peer, invalidates `snapshotCache`, and wakes `Design lead`.
3. **Provider-Complete Fences via Existing `paseo_factory` Bridge:**
   - Register `"design_lead"` and `"design_peer"` in `CorrelationRegistry`, `src/mcp/shared.ts`, `src/agy-mcp-schema-heal.ts`, `src/agy-capability-policy.ts`, `plugin/bin/bridge.mjs`, `plugin/bin/agy-pre-tool-hook.mjs`, `plugin/server/choke.ts`, and `plugin/server/roles.ts` so Antigravity lazy MCP mode (`usePerSessionAgyMcp = false`) and all other providers enforce exact role toolsets and write fences.
   - Exclude `design-lead` / `design-peer` from `supervisorSessionOpened` auto-binding in `agent.open.before`.
4. **Explicit Quiet `Approve` vs `Approve & Implement` & Release Integrity:**
   - Route `Prepare Design`, `Request Changes`, and direct sidebar chat straight to `Design lead` (0 bytes into `Supervisor`, `Engineering Lead`, or `ledger.jsonl`).
   - Split approval into **`Approve`** (`notifySupervisor: false` — commits `status: "approved"` quietly) and **`Approve & Implement`** (`notifySupervisor: true` — approves and sends one compact commit/screen summary to `Supervisor`).
   - Whitelist `chore(design): ...` commits touching strictly `design/**` in `checkRepoReleaseIntegrity` (`plugin/server/release.ts`).

## Consequences

- `Supervisor`, `Engineering Lead`, and `ledger.jsonl` remain 100% isolated from design iterations.
- Owners can chat directly with `Design lead` from either Design Studio's right sidebar or the `Design Lead` tab in Paseo Desktop (via `Open Design Lead`).
- `Design lead` right-sizes effort: targeted 1–3 screen tweaks run a single `designer` Peer without unnecessary `scout`/`reviewer` overhead; 0→1 or major redesigns run `scout` → bounded `designer` waves → `reviewer`.
- Project reset archives active `Design lead`/`Design peer` sessions and removes `design-lead.json`, `design-notebook.md`, `design-lead-handoff.md`, and `design-backup/`.
