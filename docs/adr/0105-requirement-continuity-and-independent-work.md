# 0105. Requirement continuity and independent work

## Acceptance checklist

- R1. Rebuild a scoped index from authorized directives at delivery. Preserve the literal source, provenance, revisions, exclusions and stop conditions through rotation and restart. Test fresh, stale, truncated and progress-interrupted handoffs. Respect explicit Owner rotation and reset.
- R2. Require current, accepted evidence for terminal reports and dependent work. Check prerequisites before publication and Store effects. Separate receipts from preconditions. Preserve progress, escalation and existing grants.
- R3. Reproduce a lost middle outcome in a long multilingual directive. Reject incomplete coverage, stale proof, incorrect routing and missing source. Verify the positive path with local fixtures.
- R4. Evaluate Lead-proposed pairs in shadow mode. Log reasons and uncertainty. Keep ordinary serial Contracts unchanged.
- R5. Keep the one-writer rule unless isolated worktrees, durable exclusive ownership, recovery, machine-wide heavy command limits and combined verification can all be enforced.
- R6. Compare equivalent repeated local workloads through verified integration. Report failures, overhead and limits.

The Owner controls goals and external authority. The Supervisor relays scope. The Lead owns decomposition, review and acceptance. Peers retain their implementation choices, provisional briefs, handoffs and right to challenge. The plugin remains the single writer.

## P0 checkpoint

Base `1e48ac49508d51bf8d7e3c1f622b98062a90400c`. Before the fix the normal, oversized, stale-heading and interim-report rotation tests all lost the middle outcome. An unclassified Product report marked the upstream satisfied. After the change all ten selected continuity, dependency and staging cases passed locally, including a second rotation, a failed extraction with restart and both Product bridge fixtures. TypeScript and both tracked-file bundles passed before starting shadow work.

The mailbox retains delivery history. A private source record is written before each new authorized directive, with its immutable mail ID as the revision. Reads compare both copies, flag orphaned or missing records and refuse completion on disagreement. An isolated torn write can leave a gap requiring reconciliation. Review records are immutable snapshots per decision in plugin-owned Project state. Explicit Owner Rotate seats clears these files with the mailbox. Ordinary handoff and restart never clear them. Legacy directives without a trustworthy terminal decision remain visible for reconciliation. Full-text pages use Unicode code point offsets. The index is a navigation aid.

Use one line per independently verified criterion. Use `@code ID description` for implementation, `@review ID description` for a non-code review, `@constraint ID description` for a condition, `@stop production reason` to prohibit production and `@receipt ID stage description` for a post-staging receipt. Other stop keys are `publish`, `store` and `all`. Unclassified lines default to code. An authorized relay may send `@replace REVISION reason` followed by the complete revised scope, or a standalone `@cancel REVISION reason` or `@defer REVISION reason`. A Supervisor cannot supersede an Owner-authored source. Product amendments use a fresh dispatch ID. Old dependencies never transfer implicitly.

Use `lead_read_ledger` or `supervisor_read_ledger` with `requirements: {}` then `requirements: {revision, offset, criterionOffset}`. Follow both cursors. For Lead acceptance send `dispatchId`, `revision`, and `proofs` via `lead_report_to_supervisor`. Each proof names the criterion and specific verification. Code additionally names the Task, Contract sequence, Attempt and SHA. An accepted complete handoff and integrated green candidate are required. Terminal code review and release require a current green checkpoint on the exact integration head. A later change to a file from the accepted candidate requires renewed review. Supersede a closed revision explicitly to reopen it. A receipt names the recorded run or published tag. Progress can record acceptance before staging. Only explicit complete may settle that dispatch. Existing release grants and preconditions still apply independently.

The plugin can verify recorded facts, routing, scope and ancestry. The Lead still has to verify the meaning of a claim against the literal request, split variants and recognize omissions. Free prose cannot reliably express machine-enforced prohibitions. Preserve the original text and use explicit stop lines. Pausing delivery, missing storage, or restoring an older binary requires reconciliation before resuming sensitive actions.

## R4. Lead-proposed pairs

The Lead may ask `lead_read_ledger` to evaluate a `shadowPair` with a common full base SHA and exactly two candidates. Each names a waiting engineer Contract and its sequence. The Lead declares readiness, independence and completeness. Each input names an accepted Task and SHA. Specify typed reads, writes, exclusive resources and effects. Empty arrays are explicit declarations. Missing declarations, cycles, unverified bases, stale inputs, ambiguous ownership, migrations, shared APIs, side effects and overlapping resources keep the pair serial.

The plugin stores the decision, task names, base, reasons, potential overlap and timestamp under `pair-decisions/` in the Project state. A decision confers no authority. There is no scheduler, backlog, additional role or change to ordinary Contract scope. A Peer can still use `agent_ask` to surface a missing dependency. The shadow evaluator trusts the declared dependency model. It does not discover all semantic dependencies from source or prove that managed worktrees have already been allocated.

## R5. Proposed narrow amendment to ADR 0068, blocked

Keep ADR 0068 in force. The initial review found that the Peer command judge permitted `npm run build`, `npm run typecheck` and `node verify.mjs` independently of the daemon Gate queue. [ADR 0106](0106-host-execution.md) adds host admission to managed commands. Unrestricted execution paths and unverified isolation still block the second writer.

A future exception could admit exactly two independent engineers only with explicit Project opt-in, verified distinct runtime-managed worktrees, enforceable machine-wide capacity and durable atomic ownership epochs. It must prove recovery after simultaneous requests, lost replies, crashes, restart and Lead change. Pauses, unanswered challenges, stale capabilities and pending Gates must preserve ownership until the prior writer is demonstrably stopped. Reconcile actual changes before serial integration. Preserve both candidates on overlap or conflict under ADR 0103. Require fresh combined verification on the resulting SHA. Disabling the pilot must stop new admissions and drain existing ownership safely. No such execution path is enabled.

## R6. Local measurements

Run `node scripts/benchmark-shadow-pair.mjs 5` with Node 24. The benchmark creates disposable Git repositories and worktrees. No agent, live Project, external device, remote or model is used. Each branch has 180 ms of simulated authoring and a real Node verification with a 30 ms simulated hold. Only one verification runs at once. The harness merges serially and verifies the integrated HEAD. Independent fixtures and controls share starting content and checks. A serial second edit can see the first edit. Paired branches start at the common base. The guarded arm consults the real shadow evaluator with synthetic Ledger records, then simulates concurrent authoring only in this harness. Forced controls deliberately ignore the decision.

Five trials per row, alternating serial and guarded order. All times are milliseconds. Total covers authoring through the combined check or first integration failure. Gate is the sum of branch check durations. Wait is time queued behind the first check. Check is incremental combined verification. Decision includes recording the shadow decision. Residual is total less nominal authoring, branch checks and combined verification. It includes Git overhead and the decision. Component medians are independent.

| Fixture | Arm | Paired | Failures | Total median (range) | Gate | Wait | Check | Decision | Residual |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| independent | serial | 0 | 0 | 657 (637–709) | 115 | 0 | 38 | 0 | 141 |
| independent | guarded | 5 | 0 | 477 (447–493) | 116 | 14 | 39 | 37 | 142 |
| shared-file | serial | 0 | 0 | 653 (645–667) | 116 | 0 | 37 | 0 | 138 |
| shared-file | guarded | 0 | 0 | 698 (673–717) | 116 | 0 | 38 | 36 | 182 |
| shared-file | unsafe-control | 5 | 5 | 389 (382–395) | 116 | 14 | 0 | 0 | 93 |
| signature | serial | 0 | 0 | 653 (647–660) | 115 | 0 | 37 | 0 | 139 |
| signature | guarded | 0 | 0 | 695 (686–747) | 115 | 0 | 38 | 38 | 182 |
| signature | unsafe-control | 5 | 5 | 424 (421–442) | 114 | 14 | 36 | 0 | 96 |
| device | serial | 0 | 0 | 651 (645–657) | 115 | 0 | 37 | 0 | 139 |
| device | guarded | 0 | 0 | 695 (675–708) | 115 | 0 | 37 | 39 | 186 |
| device | unsafe-control | 5 | 5 | 432 (419–437) | 115 | 14 | 37 | 0 | 98 |
| failed-integration | serial | 0 | 5 | 644 (637–656) | 115 | 0 | 36 | 0 | 134 |
| failed-integration | guarded | 5 | 5 | 465 (449–471) | 114 | 15 | 37 | 38 | 135 |

Independent median elapsed time fell by 180 ms, or 27.4%. The three serial fallbacks cost 42–45 ms more than plain serial execution. All 15 known conflicts stayed serial. Forcing them into pairs caused five merge conflicts, five clean merges with a broken function signature and five collisions on a simulated device. Five additional guarded admissions failed the combined check despite both branch checks passing. The serial controls failed those same five cases. The classifier therefore cannot guarantee successful integration. No failed result counted as verified. No repair loop ran, so rework duration and model usage are unmeasured. These numbers describe this fixture only.

## Operations and limits

Keep live execution serial. For rollback, pause sensitive operations and retain the mailbox, requirement sources and reviews together. A previous plugin cannot enforce the new decisions. Reconcile open scope and pending requests before resuming. Ordinary handoff preserves state. Owner Rotate seats intentionally discards seat context under ADR 0060. Avoid it for routine succession.

Report delivery, review recording, Product settlement and external actions span separate durable operations. A crash between them can require manual reconciliation. Review the Project history and actual receipts before retrying a sensitive action. No exactly-once guarantee is claimed across those systems. The implementation preserves authorized Lead directives. If the Supervisor received an earlier Owner message, the relay may still omit meaning. The plugin cannot reconstruct an unavailable original or infer that a specific UI was genuinely tested from a green command.

## Local verification

The cumulative local check reported 2,805 passing tests, zero failures, zero skips and zero cancellations. Five additional recovery and evidence tests were added while that run was in progress and passed separately. Core synchronization, generated policy validation, TypeScript and both tracked-file bundles passed again with those tests present. The single-writer race and read-only concurrency regression tests passed. The code and test patch against the base above has SHA-256 `dd1ae588ea6c7e81f761cf9ebbfd03083fc50fc8477653f5a581351dea5a519f` using `git diff --binary HEAD -- plugin src scripts test`. No release, live installation or pilot activation was performed.
