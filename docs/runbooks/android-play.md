# Recovering an Android release

Use an enabled Store Release project with Android credentials in Private vault and a Release Lab build that supports Play operations. The Lead uses `lead_store_release` with `platforms: ["android"]`. These operations return synchronously. Check the report's `outcome`, `reason`, `committed`, and `verified` before reporting progress.

1. Use `inspect-store` to list Internal and Production releases. Without a run the result is unscoped. Pass the run ID with the green phase 6 upload to `reconcile-store` before retrying a failed submission or after manual work. It saves a separate local observation. The original phase history remains available. For Android-only runs the activity panel shows the observation with its timestamp.
2. Stop on a matching published build or a pending review. Resolve any rejection or conflicting release first. `watch-review` performs one fresh lookup. A published lifecycle state alone does not establish the rollout percentage.
3. Use `audit-listing` to check the default language and manifest locales. Review the proposed text, conflicts, contact coverage and graphics. Inaccessible graphics counts appear as null. Use `sync-listing` for approved missing text. Existing text stays intact.
4. Use `prepare-production` on the staged run, then `validate-release`. Validation discards its temporary draft. `create-draft` saves a draft only. Refresh the plan after any change. Only `submit-review` requests review in this flow.
5. If Play blocks the first rollout, report the exact hold and requested Console step. If the guarded draft commit fails, do not retry with weaker commit options. After a timeout or unverified write, inspect the store before taking any further action.

## Owner approval

The Supervisor records a fresh request via `supervisor_dispatch_lead` after Owner approval. For example, the following request authorizes saving a draft.

```json
{
  "message": "Save the approved Android draft and report the read-back.",
  "storeRelease": {
    "target": "staging",
    "platforms": ["android"],
    "resumeRunId": "<upload-run-id>",
    "resolution": { "playAction": "create-draft", "plan": "<plan from prepare-production>", "approved": true }
  }
}
```

Use `staging` for `sync-listing` with the audit plan and `create-draft` with the production plan. Use `production` for `submit-review` with a fresh production plan. Match the run used to generate the plan. Listing actions can omit the run on both calls.

The Lead passes the action and matching run ID. A resolution supplied by the Lead cannot authorize a write. Factory consumes the request before launching a write, including in auto-staging mode. A failed or timed-out attempt requires a fresh approval. Avoid opening concurrent edits from other clients for the same app.

## Screenshot scope for a Store run

For apps with `.store-release/screenshot-scenes.json`, Supervisor chooses
`storeRelease.screenshots` on a new assets or Android staging request. A
missing decision returns the available locales, scenes, missing approved
files and a bounded sample of changed paths. No Lead mail or request is
created until the decision is valid. Check the actual UI change before
choosing. Describe the reason in the dispatch message.

| Change | screenshots |
| --- | --- |
| Logic fix, store copy or framing only | `{"mode":"reuse"}` |
| Only the French photo UI changed | `{"mode":"partial","slots":["fr-FR/photo.png"]}` |
| First batch or broad redesign | `{"mode":"full"}` |

Include each affected locale and scene pair. Release Lab verifies all remaining
sources against the approved snapshot. A refresh pauses for Studio approval.
Omit the plan when resuming. Play operations, TestFlight and ordinary GitHub
releases do not request a capture plan.
