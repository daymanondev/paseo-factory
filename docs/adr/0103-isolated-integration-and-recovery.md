# 0103 — Isolated integration and recovery of approved work

Accepted 2026-12-28. Extends ADRs 0010, 0019 and 0068.

## Decision

A writable approval records the review. Completion requires the commit in the integration history. An approval with `landing: pending-conflict` remains open as `merge-blocked`. The Lead must report the conflict to the Supervisor and stop writable waves in that Project. Read-only work and unrelated Projects continue. The Project panel groups the blocked tasks. Archive follows successful integration only.

Registered Projects with an unclean checkout or a configured active release branch use a linked worktree in `projects/<slug>/integration/<repository>` on `factory-integration/<slug>/<branch>`. The Owner can also initialize one with `integration prepare`. Existing clean local projects retain direct landing until isolation is activated. The registered root stays the Project identity. The managed branch supplies the next base and the checkout for a GitHub release. The Owner checkout stays on its own branch and can be behind after integration. Work in the integration checkout belongs to the Project and must be preserved on conflict.

## Recovery runbook

Run these commands through the installed Owner CLI with the Desktop daemon active.

1. Inspect `factory status --project <slug>`. Resolve any in-flight Gate first.
2. Run `factory integration prepare --project <slug>`. It checks each pending approval, verifies its clean task checkout and branch tip, reads the target branch on origin, and merges the maximal tips of the chain. A fast-forward keeps the existing proof. Conflicts stop in the managed checkout. Review both sides there, follow the repository's regeneration instructions, stage the resolved paths and commit the merge. Run prepare again to confirm the full SHA.
3. For a new merge commit, run `factory integration verify --project <slug> --sha <full-sha> --gate-file <file>`. The file is a trusted local shell script. Its text is recorded in the ledger, so reference secrets through the environment. Include the Project's complete checkpoint. The daemon runs it in the Gate queue. A moving tree, RED result or interrupted attempt cannot authorize cleanup.
4. After GREEN, run `factory integration retry --project <slug>` or select **Retry integration** in the Project panel. Recovery rechecks the upstream and every tip, settles the pending approvals and archives the corresponding workspaces. An advanced upstream needs a fresh checkpoint. Retry after interruption skips already settled approvals.
5. Inspect the integrated history and Project requirements. Recovery creates no push, release tag, store action or deployment. GitHub release from a managed checkout requires a green checkpoint for its exact revision, no pending approvals, the configured branch, and the existing release grant.

## Operating limits

Factory holds new Gate starts during its own update actions and refuses to update while a Gate runs. Paseo's native plugin manager, external CLI updates, forced process termination and lid sleep are outside the plugin's control. Pause the queue and wait for running checks to finish before using external update tools.

Gate output may include lines such as `[factory-stage] build` or `[factory-stage] tests:api`. The UI projects fixed phase labels only. Unknown output does not become UI text. Peers should iterate on changed slices and leave the full suite to the checkpoint.
