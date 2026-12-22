# TestFlight through Factory

Use this path when the Owner wants a build in TestFlight. App Review, external tester invitations and public release require separate decisions.

## Request and result

1. The Supervisor records a staging request for `platforms: ["ios"]` using `supervisor_dispatch_lead` after the Owner requests staging.
2. The Lead checks for an existing build or running upload and calls `lead_store_release({ action: "stage", platforms: ["ios"] })` when an upload is needed. The server sends `run --playbook testflight --platforms ios` to Release Lab using the existing project execution target and vault. An older companion may reject the playbook. Update the companion first. Never fall back to a full release to work around a mismatch.
3. The runner performs discovery and signing preparation on the host. Build and upload happen locally or on the configured GitHub Actions worker. Apple processing must reach `VALID` for the app, platform, marketing version and build number. Report the run ID and build number. If delivery timed out, check the existing upload before starting a new build.
4. If an app record is missing, relay the Console handoff guide to the Owner. Include the direct link, menu path, values and the confirmation needed to resume. Check the record via the API after confirmation.

This path skips store screenshots, metadata sync, App Store build attachment, What's New and review submission. A combined Android and iOS stage remains a metadata-capable operation. Keep TestFlight-only requests scoped to iOS.

## Who operates the store

Store operations go through Release Lab using official APIs and supported build tools. Lead and Supervisor must never operate App Store Connect or Play Console through an authenticated browser or desktop automation. A missing adapter feature is a runner issue. A genuinely manual store requirement goes to the Owner.

Factory filters desktop-control tools on mobile projects. For Codex it also supplies launch overrides on interactive opens and resumes, including full-access seats. The overrides disable computer control, browser integrations and the desktop-capable REPLs for that seat. They leave user configuration, personal sessions and Peer test environments unchanged. An already running provider process needs a fresh session open after the plugin update. Keep active releases undisturbed.
