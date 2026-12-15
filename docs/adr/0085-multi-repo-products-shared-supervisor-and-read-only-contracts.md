# ADR 0085 — Multi-Repo Products: Shared Product Supervisor, Read-Only Sibling Contracts, and Dependency-Triggered Waves

- **Status:** Proposed — 2026-12-09 (ratified via `/grill-with-docs`; pre-implementation architectural specification).
- **Grounded in:** `CONTEXT.md` · `src/project.ts` · `src/project-settings.ts` · `src/mailbox.ts` · `src/choke.ts` · `src/lanes.ts` · `src/mcp/shared.ts` · `src/factory-setup.ts` · `src/vault-materialization.ts` · `plugin/server/lead-mailbox.ts` · `plugin/server/projects.ts` · `plugin/server/surface-rpc.ts` · `plugin/shared/view.ts` · `plugin/shared/rpc.ts`.
- **Amends:**
  - [ADR 0015](./0015-enforced-slp-boundaries-bidirectional-mailbox-and-workspace-bound-spawns.md) (lifts `Supervisor` from `1:1 Project` to `1:N Product` anchored at `Primary Project`, keeping `Lead`, `Ledger`, and `Task worktree`s strictly `1:1`).
  - [ADR 0045](./0045-per-project-ledger-isolation-compact-migration-and-scoped-retro.md) (introduces `<stateDir>/products/<product-slug>/` for shared Product topology, `Supervisor mailbox`, `Supervisor handoff`, and `waitFor` dependency state while preserving per-Project `ledger.jsonl` isolation).
  - [ADR 0071](./0071-capability-gated-store-release-role-contracts-and-mcp-tools.md) & [ADR 0073](./0073-supervisor-factory-operator-tiered-setup-and-quick-start-onboarding.md) (aggregates `Product Supervisor` capability gating such as `Store release` across `Member Project`s via live `notifications/tools/list_changed`, extends `supervisor_inspect_factory` to whole-Product summaries when `workspace` is omitted, places Product membership and `Primary Project` changes in Tier 3 Owner-only, and places `role`/`dependsOn`/`contractPaths` edits in Tier 2 `Setup Proposal`).

## Context

Real-world products built with `paseo-factory` routinely span multiple Git repositories (e.g., `pos-tax` separating backend, web, and mobile repos; `goal-partner` separating mobile app and web admin sharing Supabase plus an independent landing page repo). Today, `paseo-factory` binds `1 Project = 1 Git repo = 1 Supervisor + 1 Lead + 1 Ledger`, causing three structural friction points across multi-repo products ("The Three Walls"):

1. **Read Wall:** A `Lead` or `Peer` working in a frontend or mobile repository cannot reliably inspect committed backend schemas, OpenAPI specs, or migrations in sibling repositories across all four provider sandboxes (`Pi`, `Claude Code`, `Codex`, `Antigravity`).
2. **Sequencing / Write Wall:** Cross-repo features require upstream backend/schema commits to land before downstream web and mobile waves execute; manually bouncing between three separate `Supervisor` chats forces the Owner to act as human glue.
3. **Why Monorepo or Extra Orchestrator Layers Fail Here:**
   - **Monorepo** conflicts with core `paseo-factory` invariants: at most one active writable `engineer` `Peer` per `Project` (blocking parallel backend/web/mobile work), root-only `detectMobilePlatforms` for `Store release`, one `Open Design project link`, an `80`-line `Project notebook`, and one `vX.Y.Z` `Release` stream.
   - **Meta-repo / Git Submodules / parent wrapper folders** break `git worktree add`, atomic `landTaskWorktree`, and clean-tree `Gate` checks.
   - **Adding a 4th-layer Product Owner / Orchestrator above per-repo `Supervisor`s** either bypasses repo `Supervisor`s (creating split-brain authority over `Factory Operator`, `Store release` `Hole`s, and `4-Line Ratification Card`s) or adds a slow 4th LLM hop (`Owner → PO → Repo Supervisor → Lead → Peer`).

## Decision

### 1. Topology: `1 Product Supervisor → N Repo Leads` (`N = 1` Standalone Compatible)
- Introduce **`Product`** as an Owner-curated group of `1..N` **`Member Project`**s registered on the **same Paseo daemon**. A standalone `Project` is the `N = 1` degenerate case, preserving 100% backward compatibility. Each `Project` belongs to at most one `Product`; genuinely decoupled repos (such as marketing landing pages) remain standalone `N = 1` Projects unless explicitly grouped.
- Lift `Supervisor` from `1:1 Project` to **`1:N Product`** (**`Product Supervisor`**), keeping the 3-tier SLP architecture intact (`Owner ↔ Product Supervisor ↔ N Repo Leads ↔ N Parallel Peer Streams`).
- **`Primary Project` anchor:** The Owner selects one `Member Project` as the `Primary Project` (`cwd` anchor for `Product Supervisor` — no synthetic wrapper directory on disk). Product-scoped state lives under `<stateDir>/products/<product-slug>/` (`product.json`, `supervisor-mailbox.jsonl`, `supervisor-handoff.md`, `dispatch-deps.json`).
- **Per-Project isolation preserved:** Each `Member Project` retains its own `Lead`, `Ledger`, `Task worktrees`, `Project notebook`, `Release`, `Store release`, `Project skill pack`s, `Helper MCP catalog` overrides, `Repo MCP trust`, `Open Design project link`, and `lead`/`worker`/`watch` lanes — enabling parallel `engineer` Peers across member repos without cross-stack pollution.
- **Paseo Workspace isolation (`ADR 0017 §5` boundary):** `ADR 0017 §5` Lead-in-Supervisor Paseo Workspace co-location applies strictly to standalone `Project`s and a `Product`'s `Primary Project`; every non-Primary `Member Project` opens its `Lead` strictly inside its own `<member-project-root>` Paseo Workspace and never inherits, persists, or archives a foreign or `Primary Project` `workspaceId`.

### 2. 90/10 Cross-Repo Coordination: Read-Only Sibling Contracts + Plugin-Owned `waitFor`
- **90% Read-Only Sibling Access (zero inter-seat messages for DTO/param/schema lookup):**
  - Each `Member Project` may declare `role`, `dependsOn`, and **`Contract paths`** (relative globs/paths such as `openapi.yaml`, `supabase/migrations/`, `src/contracts/`).
  - Kickoff packets inject a compact **Linked Projects Manifest** (`slug`, `role`, `<sibling-root>`, clean landed `HEAD` sha, `Contract paths`) without dumping file contents.
  - `paseo_factory` exposes two read-only MCP tools (`linked_list_files`, `linked_read_file`) scoped strictly to `Member Project` roots at clean landed `HEAD` (with realpath containment, path-traversal blocking, and `.env*`/private-key filtering), allowing `Lead` and `Peer` across all 4 providers (`Pi`, `Claude Code`, `Codex`, `Antigravity`) to read sibling contracts uniformly while `Choke policy` (S2) keeps writes strictly inside the active workspace.
  - **Wave Gate truth:** Committed contract files at `<upstream-root>` `HEAD` are the deterministic source of truth for downstream `Wave Gate`s (no mandatory remote Supabase or staging deploy before downstream verification).
- **10% Plugin-Owned Dependency Sequencing (`waitFor`) & Bottom-Up Gaps:**
  - `supervisor_dispatch_lead` accepts an optional `waitFor` reference (`dispatchId` of an upstream dispatch). Waiting downstream dispatches stay queued in `dispatch-deps.json` at zero LLM polling cost.
  - When the upstream `Lead` lands its wave and settles cleanly, the plugin server constructs a **`Contract Handoff Digest`** (`<upstream>@<sha>`, changed `Contract paths`, upstream `Lead` summary) and enqueues downstream `Lead mailbox` deliveries so `web` and `mobile` run in parallel. If upstream hits `needs_human`, resets, or cancels, waiting downstream entries fail closed (`blocked` / `canceled`) and notify `Product Supervisor`.
  - Bottom-up contract gaps discovered by a downstream `Lead` report up to `Product Supervisor`: within the Owner's active cross-repo directive, `Product Supervisor` dispatches the upstream `Lead` (+ `waitFor` back to downstream); out-of-scope discoveries pause and ask the Owner (`ADR 0006`).

### 3. Live Migration & Zero-Restart Awareness
- **Joining a running `Project` with a live `Supervisor`:**
  - Promoting the `Primary Project` keeps its `Supervisor` session in place as `Product Supervisor`.
  - On a joining `Member Project`, `Lead`, active `Peer`s, `Ledger`, and `Task worktree`s remain completely untouched (since `ADR 0057` already decoupled `Lead` parentage from `Supervisor`).
  - If the joining `Project` has an active `Supervisor`, joining refuses if it is mid-turn; otherwise the plugin runs bounded **Extract & Absorb** (`<= 4 KB`, `Substitute handover` fallback per `ADR 0070`), delivers `[Member Project Joined]` to `Product Supervisor`, and archives the old `Supervisor` cleanly.
- **Zero-restart live awareness:**
  - `Product Supervisor` immediately receives a `[Product Updated]` system mail in `Supervisor mailbox` plus dynamic `notifications/tools/list_changed` (unlocking `Store release` tools if a mobile member joined, retaining `supervisorNeedsHandoff` fallback on static-schema clients per `ADR 0071`). `Live role contract` and `Supervisor handoff` read `product.json` dynamically across compactions.
  - Living `Lead`s gain immediate access via `linked_list_files`/`linked_read_file` and receive a compact **Product Topology Delta** lazily on their next `Lead mailbox` delivery (zero idle token burn). Newly spawned `Peer`s always receive the current Linked Projects Manifest.

### 4. Per-Project vs. Product Ownership, Governance & Vault Sync
- **Governance tiers (`ADR 0073`):**
  - **Tier 3 (Owner-only via `Factory overview` Desktop & `factory product` CLI):** create/delete `Product`, add/remove `Member Project`, change `Primary Project`.
  - **Tier 2 (`Setup Proposal` in `Needs you`):** `Product Supervisor` proposing changes to `role`, `dependsOn`, or `Contract paths`.
  - `supervisor_inspect_factory()` with no `workspace` returns a bounded whole-Product readiness view; `supervisor_setup_factory({ workspace, ... })` and `supervisor_dispatch_lead({ workspace, release?, storeRelease? })` target the named `Member Project`.
- **Strict ownership split:** `GitHub & Release`, `Store release`, `Project skill pack`s, `Helper MCP catalog` overrides, `Repo MCP trust`, `Open Design project link`, `Project notebook`, `Ledger`, `Task worktrees`, and `lead`/`worker`/`watch` lanes stay **100% Per-Project**. Only the `Product Supervisor` seat and `supervisor` lane model are shared at the `Product` level (opening Supervisor from any member's `Team` tab jumps to the single `Product Supervisor` session; leaving a `Product` restores the member cleanly as a standalone `Project`).
- **Runtime & `Private vault`:** Runtime execution stays within one Paseo daemon; `Private vault` syncs `Product` topology across hosts using canonical repository identities rather than host-local filesystem paths.

## Considered Options

- **Monorepo consolidation:** Rejected — forces `1` active writable `engineer` `Peer` across backend/web/mobile, breaks root-only `Store release` detection, collides `80`-line `Project notebook`s across stacks, and couples independent release streams.
- **Meta-repo / Git Submodules / parent wrapper folder:** Rejected — breaks `git worktree add`, clean-tree `Gate` verification, and atomic `landTaskWorktree` merges.
- **4th-layer Product Owner / Orchestrator above per-repo `Supervisor`s:** Rejected — causes split-brain authority if it talks directly to `Lead`s (sidelining `Supervisor` Factory Operator / `Store release` responsibilities) or adds a wasteful 4th LLM layer if routed through repo `Supervisor`s.
- **N Peer Supervisors with Supervisor-to-Supervisor messaging:** Rejected — requires cross-Supervisor coordination protocols, auto-starting idle destination Supervisors, and result relay loops while fragmenting product-level context across N chat threads; eliminated cleanly by lifting `Supervisor` to `1:N Product`.

## Consequences

- Cross-repo products get one conversational Owner door (`Product Supervisor`) without sacrificing per-repo parallel `engineer` execution, `Ledger` isolation, `Project notebook` budget, `Release` independence, or `Store release` capability gating.
- Routine cross-repo DTO/schema inspection completes locally in one read-only call (`linked_read_file`) instead of inter-agent dialogue, while coarse feature handoffs flow deterministically through `waitFor` and `Contract Handoff Digest`.
- `CONTEXT.md` is updated to introduce `Product`, `Product Supervisor`, `Primary Project`, `Member Project`, `Contract paths`, and `Contract Handoff Digest`, and amends `Supervisor` accordingly.
