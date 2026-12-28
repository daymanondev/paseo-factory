# 0104 — Release checkpoints, verification reports and progress

Accepted 2026-12-28. Extends ADRs 0061, 0068, 0079 and 0103.

## Lead workflow

For a managed integration checkout, use `lead_release({action: "checkpoint", sha: "<full integration HEAD>"})` with the existing Project release grant. The action refuses pending approvals, dirty trees, an in-flight Project Gate, unauthorized seats and stale revisions. A clean upstream merge can change HEAD. Inspect the resulting commit and submit its full SHA on `base-moved`. Conflicts stay in the isolated checkout for Owner recovery.

An already verified and accepted checkpoint at that SHA returns immediately. Otherwise the server replays the latest eligible accepted checkpoint command from this line of history through the ordinary Gate queue. It records a mechanical check with no Peer, extra product commit or task worktree. The Lead ends its turn when queued. The verdict wakes the Lead. On RED, inspect the evidence, fix the underlying issue and verify again. A missing recipe or a checkpoint with task-specific artifacts, Watch or fresh-eyes review requires the Owner verification path in ADR 0103.

Publishing still requires a separate `lead_release({version: "X.Y.Z"})` after review. Only publishing can consume the request, create a tag or push. The release runner checks integration cleanliness, the exact verified revision, the upstream, release mode and any pinned version again.

## Opting in to verification report reuse

When a checkpoint depends only on tracked inputs outside the report directory and stable host configuration, use the following declaration on the first line of the original command and the identical command for the subsequent evidence commit.

```sh
# factory:reuse-verification-docs
npm ci && npm run build && npm test
```

The declaration is an assertion by the Gate author. Leave it out for tests of the reports themselves, documentation builds, mutable external services, local configuration files, unpinned toolchains or any other input the Gate cannot reproduce. Run report-specific validation separately. Legacy commands continue to execute normally.

Within one hour and the same Factory process, the latest actual accepted green checkpoint may cover one direct child. Only additions and edits to regular non-executable Markdown files under `docs/verification/` qualify. A merge, mode change, deletion, dependency change, source edit, registry update, different workspace binding, command, timeout or environment, missing evidence, or a subsequent failed Gate requires execution. The check uses the commit diff and the usual pre/post cleanliness, SHA, scope and memory fences. The report cites the original task, attempt and SHA. Reused results cannot seed more reuse. Environment values and their fingerprints stay out of the ledger.

## Progress and timing

The Project panel and overview show a pending request, verification, active Gate stage, merge, push and GitHub publication. Queue position, pauses, failed Gates and merge blockers take precedence over estimates. Remaining Gate time uses the median of up to five recent successful executions of the same command in this Project. With no match, a checkpoint may use earlier Project checkpoint durations and labels the estimate accordingly. Reused proofs do not contribute samples.

For one hour after publication, active views can probe GitHub Actions in the background at most once every 30 seconds per Project. Only push workflows with Deploy or Deployment in the name matching the exact branch and SHA count. Estimates use up to five earlier successful runs of that workflow. Missing permissions, custom names and absent runs leave deployment unconfirmed. A successful Actions workflow does not establish application health.
