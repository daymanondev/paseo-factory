# paseo-factory

Research and build repo for `paseo-factory` — a thin verification core delivered as a Paseo plugin.

## Local verification only — GitHub Actions prohibited

- **Never use GitHub Actions for this repository (`daymanondev/paseo-factory`).** Keep Actions disabled in the repository settings. Never add, restore, generate or commit files under `.github/workflows/`, including during merges, setup, upgrades and releases. Never enable, trigger or rerun a workflow.
- **Run all tests, builds and verification locally.** Run `npm run check` locally for releases. Peer shells follow the local verification slice below. Never require a hosted CI result for this repository.
- Before pushing any branch or tag, verify that the outgoing tree contains no workflow files and that `gh api repos/daymanondev/paseo-factory/actions/permissions --jq .enabled` returns `false`. If either check fails, stop the push and resolve it locally or in repository settings.

## Runtime & release

- **Desktop-first runtime**: Live projects run on Paseo Desktop (`~/.paseo` locally, or `ssh andrews-mac-mini` at `~/.paseo-factory` for remote Mac Mini runs) so the Owner has UI visibility into models, errors, and stuck seats. Do not run or test tasks on the local headless trial daemon (`~/.paseo-factory`) unless explicitly asked (`docs/runbooks/live-run.md`).
- **Release before loading — never hot-patch**: Releases run through Lead-owned `lead_release` (`on-request` via `supervisor_dispatch_lead` `release` intent, or `auto` via the Project panel's **GitHub & Release** card) or an operator ship via `npm run version:bump -- <x.y.z>`, `npm run check`, commit + tag + push, fast-forwarding `main` to the release tag (`git push origin "vX.Y.Z^{commit}:refs/heads/main"` — Paseo's plugin update follows the default branch, so a stale `main` makes "Update" install an old build), and `gh release create` before loading into Paseo. Never copy/rsync files into `~/.paseo/plugins/` or reload a live daemon mid-run, which disrupts active sessions.
- **Shell PATH**: `paseo` sits at `~/.local/bin/paseo`; node comes from nvm (`~/.nvm/versions/node/`, default v24) — non-interactive shells export PATH first.
- **Client UI (`plugin/client/`)**: Built with React Native primitives (`@getpaseo/plugin`), not HTML/CSS DOM — skip `modern-web-guidance` for `plugin/client/` edits.
- **Peer verification slice**: Peers never run bare `npm test`, `npm run check`, or `node --test "test/*.test.ts"` inside the Peer shell (inherited `PASEO_FACTORY_*` self-hosting env and live daemon load cause false failures and 600s spool hangs); iterate with targeted fast slice checks (`npm run sync:plugin-core:check && npm run generate:policies:check && npm run typecheck && node --test "test/client-*.test.ts" "test/surface-rpc-retired-doors.test.ts"`) and let `agent_claim` run the cumulative Gate.
- **Wave sizing**: Cap UI waves at one screen per wave with read and write split into separate waves and E2E test hooks named up front.

## Agent skills

### Issue tracker

Issues live as local markdown files under `.scratch/<feature-slug>/` (not GitHub Issues). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`), recorded as `Status:` lines in issue files. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `CONTEXT.md` and `docs/adr/` at the repo root, created lazily by `/domain-modeling`. See `docs/agents/domain.md`.
