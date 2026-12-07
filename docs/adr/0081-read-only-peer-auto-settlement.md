# ADR 0081 — Read-Only Peer Auto-Settlement, Post-Reply Teardown, and Empty Branch Cleanup

- **Status:** Accepted — 2026-12-07 (ratified by the Owner over `/grill-with-docs` rounds 1–2, Q1–Q7).
- **Grounded in:** `CONTEXT.md` · `src/factory.ts` · `src/roles-contract.ts` · `plugin/server/commands.ts` · `plugin/server/spool.ts` · `plugin/server/surface-rpc.ts`.
- **Amends:**
  - [ADR 0053](./0053-canonical-slp-core-provisional-briefs-peer-dispositions-live-reconciliation-and-six-field-handoff.md) (keeps merge-free acceptance for read-only dispositions `scout`, `architect`, and `reviewer`, while automating settlement on green `complete` Claims and deleting empty `factory/<task>` branches).
  - [ADR 0054](./0054-canonical-slp-contract-gate-effort-and-task-retirement.md) (retires read-only `Task worktree`s and empty `factory/<task>` branches immediately post-reply on green completion rather than requiring manual `lead_merge` or `lead_close_task`).

## Context

Under ADR 0053 and ADR 0054, read-only `Peer`s (`scout`, `architect`, `reviewer`) run in isolated `Task worktree`s on `factory/<task>` branches, produce no commits, and deliver findings through a 6-Field Handoff on `agent_claim`. Because worktree teardown, `Peer` session archiving, and Paseo workspace archiving only ran inside `accept()` (`lead_merge`) or `close()` (`lead_close_task`), read-only Tasks relied on `Lead` remembering to call `lead_merge` after every scout/architect/reviewer turn.

An audit across all 6 supervised Projects (`goal-partner`, `pos-tax-android`, `gym-master`, `print-connect`, `print-connect-ios`, `research-slp`) revealed two facts:
1. **Unsettled read-only leakage:** On `print-connect-ios` (2026-12-04), `Lead` skipped calling `lead_merge` on all 5 `scout` Tasks (`T-20`, `T-21`, `T-23`, `T-29`, `T-31`), then reported completion to `Supervisor` and closed — leaving 5 orphaned `Peer` tabs, worktrees, `taskWorkspaces`, and unarchived Paseo workspaces in the sidebar. Even on Projects that appeared clean (e.g., `pos-tax-android`), `Lead` routinely left 6 `scout`/`architect` Tasks hanging `ready-to-accept` for 17–65 minutes before batch-accepting them prior to the next wave. `sweepSettledTaskArtifacts` also ignored them because it only scanned `closed` and `accepted` Tasks.
2. **Negligible post-GREEN follow-up need:** Across **214** historical green read-only Tasks, **0 of 142** Tasks since 2026-11-19 required `lead_reply_peer` (`repoke_dispatched`) or re-contracting after reaching `GREEN` (the 12 earlier repokes prior to 2026-11-19 predated strict 6-Field Handoff validation; live technical questions and premise challenges occur via `agent_ask` *before* `GREEN`).

## Decision

1. **Auto-Settle Read-Only Green Claims Immediately (`accepted_by: "system"`):**
   - In `settleClaimOutcome` (`plugin/server/spool.ts`), whenever a Claim for a read-only disposition (`scout`, `architect`, or `reviewer`) finishes with `verdict: "green"`, `mechanical !== "lead_verify"`, and `outcome === "complete"` (or omitted handoff on mechanical claims), the plugin server calls `factory.accept({ task, attempt, accepted_by: "system", authority: "lead", ... })` automatically before sending the Lead Verdict wakeup mail.
   - `engineer` Tasks, `red` Verdicts, `handback` (`reopen`/`blocked`/`partial`) Claims, `peer_asked`, `needs_human`, and **Watch soft-blocked** attempts (`secret-leak >= 0.5` or `test-weakened >= 0.5`) are **never** auto-settled and continue to require explicit `Lead` / `Owner` review.
   - Reuse the existing `attempt_accepted` Ledger event with `accepted_by: "system"` and no `landing` / `landingNote` fields (preserving full backward compatibility across `projectTask`, `FactoryView`, `Rotate`, and `history-import`).

2. **Post-Reply Teardown Invariant:**
   - Synchronous empty-gate (`gate: ""`) read-only Claims complete inside the Spool request turn (`handleAdmittedRequestFile`). `factory.accept` runs with `skipWorktreeCleanup: true` so `attempt_accepted` is recorded before `replyPath` is written, while `archiveAcceptedTaskWorkspace` + `cleanupReadOnlyTaskWorktree` execute immediately **after** `writeJsonAtomic(replyPath, reply)` and `renameSync(requestPath, processedPath)` — ensuring the `Peer`'s `agent_claim` tool call never has its session archived or `cwd` deleted mid-reply.
   - Asynchronous queued `GateQueue` Claims (`gate !== ""`) run full teardown directly inside `createGateQueueSettler` after the Gate settles.

3. **Delete Empty `factory/<task>` Branches for Read-Only Tasks:**
   - Because read-only Tasks never commit, `factory.accept` and `cleanupReadOnlyTaskWorktree` delete the empty `factory/<task>` branch via `deleteTaskWorktreeBranch` alongside `removeTaskWorktree`, preventing stale branch accumulation in `<project-root>`. `engineer` acceptances continue to preserve `factory/<task>`.

4. **Idempotent `lead_merge` / `accept` & Prompt Guidance:**
   - `resolveAcceptanceCheck` (`src/factory.ts`) treats a subsequent `accept` on an already auto-settled read-only Task (`accepted_by === "system"`, matching `attempt`, caller authority `!== "agent"`) as idempotent: it returns the existing `AttemptAccepted` record without appending a duplicate Ledger line (while still sweeping any lingering worktree/workspace). `spool.ts` replies `ok: true` with an idempotent summary.
   - Lead Verdict mail appends `"Read-only handoff auto-settled (worktree & session retired — no \`lead_merge\` needed)."` and `LEAD_WAVE_LAWS` notes the same.

5. **Historical Sweep (`sweepSettledTaskArtifacts`):**
   - Extend `sweepSettledTaskArtifacts` (`plugin/server/commands.ts`, passed live `factory` from `surface-rpc.ts`) to also pick up unblocked `ready-to-accept` read-only Tasks whose bound `Peer` is not running (`!peerIsRunning`), auto-settle them with `accepted_by: "system"`, and clean up their Peers, `taskWorkspaces`, worktrees, and empty `factory/<task>` branches.

## Consequences & Trade-offs

- **No post-GREEN `lead_reply_peer` on read-only sessions:** Once a read-only `Peer` reaches `GREEN`, its session is archived. In the rare event a Lead still needs follow-up clarification after a green handoff, it dispatches a fresh narrow `scout`/`architect` Task. Pre-GREEN `agent_ask` (`peer_asked`) and `RED` direct peer wakeups remain completely unchanged.
- **Zero orphaned read-only sessions & token savings:** Eliminates leaked `Peer` tabs/worktrees/branches across partial runs and saves one `lead_merge` tool call per read-only Task.
