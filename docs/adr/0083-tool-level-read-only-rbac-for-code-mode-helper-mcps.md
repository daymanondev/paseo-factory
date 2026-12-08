# ADR 0083 — Tool-Level Read-Only RBAC for Code Mode Helper MCPs

- **Status:** Accepted — 2026-12-08 (ratified by the Owner).
- **Grounded in:** `CONTEXT.md` · `src/helper-mcp-sync.ts` · `src/helper-codemode.ts` · `src/agy-capability-policy.ts` · `src/roles-contract.ts` · `plugin/shared/view.ts` · `plugin/server/view.ts` · `plugin/server/factory-setup-runner.ts` · `plugin/client/factory/project-panel.tsx`.
- **Amends:**
  - [ADR 0080](./0080-project-scoped-helper-mcps-repo-discovery-and-provider-isolation.md) §5 (replaces coarse server-level `READ_ONLY_HELPER_MCPS`-only gating with a 3-tier read-only model — `full`, `curated`, `none` — so read-only `Peer` dispositions can inspect read-only tools on audited mixed Code Mode servers while mutating/arbitrary-execution tools remain blocked).
  - [ADR 0082](./0082-peer-helper-code-mode-gateway.md) §2 (implements the deferred tool-level read-only RBAC inside `Helper Code Mode gateway` with dual filtering on both `helper_search` and `helper_execute`).

## Context

Under ADR 0080 §5 and ADR 0082 §2, read-only `Peer` dispositions (`scout`, `architect`, `reviewer`) were fenced strictly at the server level (`READ_ONLY_HELPER_MCPS = {"exa", "context7", "zai-vision", "sequential-thinking", "open-design"}`). That blocked `scout`, `architect`, and `reviewer` from inspecting Project state on mixed read/write Helper MCPs such as `supabase` (schema/tables/migrations/logs/advisors), `notion-mcp-server` (search/page/database reads), `atlassian-mcp-server` (Jira/Confluence reads), `StitchMCP` (screen/design-system reads), and `framelink-figma` (`get_figma_data`).

Because ADR 0082 routed all non-passthrough data/API Helper MCPs through the single host-side `Helper Code Mode gateway` (`paseo_helper_codemode`) across all providers (`Pi`, `Claude Code`, `Codex`, `OpenCode`, and `Antigravity`), `Gateway RPC policy` now controls both tool discovery (`helper_search`) and sub-call execution (`helper_execute`) in one place.

Relying solely on regex write-verb prefixes (`WRITE_VERB_RE`) on mixed servers is unsafe because high-risk mutating or arbitrary-execution tools such as `supabase.execute_sql`, `supabase.confirm_cost`, `supabase.merge_branch`, `supabase.rebase_branch`, `supabase.restore_project`, `supabase.run_notebook`, `supabase.submit_feedback`, `atlassian-mcp-server.addCommentToJiraIssue`, `atlassian-mcp-server.editJiraIssue`, and `StitchMCP.edit_screens`/`upload_design_md` do not start with standard write verbs, and arbitrary third-party servers do not reliably populate MCP `annotations.readOnlyHint`.

## Decision

1. **Three-Tier Fail-Closed Read-Only Access Model:**
   - Classify each Helper/Repo MCP server via `getHelperMcpReadOnlyAccess(serverName, origin)` (`"full" | "curated" | "none"`):
     - **`full` (`READ_ONLY_HELPER_MCPS`):** `exa`, `context7`, `zai-vision`, `sequential-thinking`, `open-design` (plus `WRITE_VERB_RE` guard inside Code Mode for wrapped `full` servers).
     - **`curated` (`READ_ONLY_TOOL_ALLOWLISTS`):** Audited mixed **Code Mode** Helper MCP servers only. Unknown/custom servers, `NATIVE_PASSTHROUGH_MCPS` (e.g., `chrome-devtools-mcp`, `expo-mcp` until audited), and Repo `.mcp.json`/`.pi/mcp.json` servers (`origin === "repo"`) remain strictly `none` (`engineer`-only), failing closed.
     - **`none`:** Excluded for `scout`, `architect`, and `reviewer`.
   - `resolveProjectHelperMcps`, `resolvePeerHelperMcpPartitions`, `filterHelperMcpRosterForProject`, and `evaluateAgyCallMcpTool` include both `full` and `curated` machine-enabled, Project-selected Helper MCPs for read-only dispositions while still excluding `none` and `repo` servers.

2. **Curated Per-Server Tool Allowlists (`READ_ONLY_TOOL_ALLOWLISTS`):**
   - Compare requested and resolved upstream tool names via `canonicalToolKey` (`name.trim().toLowerCase().replace(/[^a-z0-9_$]/g, "_")`), mapping safe aliases (`supabase_mcp`/`supabase-mcp` → `supabase`, case-insensitive `StitchMCP`).
   - **`supabase` (20 tools):** `list_tables`, `list_extensions`, `list_migrations`, `list_projects`, `get_project`, `list_organizations`, `get_organization`, `get_advisors`, `get_issues`, `get_cost`, `get_project_url`, `get_publishable_keys`, `generate_typescript_types`, `list_edge_functions`, `get_edge_function`, `list_branches`, `query_logs`, `search_docs`, `list_notebooks`, `get_notebook`. Explicitly excludes `execute_sql`, `apply_migration`, `deploy_edge_function`, `create_*`, `delete_*`, `pause_*`, `restore_*`, `merge_*`, `reset_*`, `rebase_*`, `confirm_cost`, `run_notebook`, `submit_feedback`.
   - **`notion-mcp-server` (14 tools):** `API-get-block-children`, `API-get-self`, `API-get-user`, `API-get-users`, `API-list-data-source-templates`, `API-post-search`, `API-query-data-source`, `API-retrieve-a-block`, `API-retrieve-a-comment`, `API-retrieve-a-data-source`, `API-retrieve-a-database`, `API-retrieve-a-page`, `API-retrieve-a-page-property`, `API-retrieve-page-markdown`.
   - **`atlassian-mcp-server` (21 tools):** `atlassianUserInfo`, `fetch`, `getAccessibleAtlassianResources`, `getConfluenceCommentChildren`, `getConfluencePage`, `getConfluencePageDescendants`, `getConfluencePageFooterComments`, `getConfluencePageInlineComments`, `getConfluenceSpaces`, `getIssueLinkTypes`, `getJiraIssue`, `getJiraIssueRemoteIssueLinks`, `getJiraIssueTypeMetaWithFields`, `getJiraProjectIssueTypesMetadata`, `getPagesInConfluenceSpace`, `getTransitionsForJiraIssue`, `getVisibleJiraProjects`, `lookupJiraAccountId`, `search`, `searchConfluenceUsingCql`, `searchJiraIssuesUsingJql`.
   - **`StitchMCP` (6 tools):** `list_projects`, `get_project`, `list_screens`, `get_screen`, `list_design_systems`, `download_file`.
   - **`framelink-figma` (1 tool):** `get_figma_data`.

3. **Dual Filtering in `helper_search` & `helper_execute` (`Gateway RPC policy`):**
   - Route both `handleHelperSearch` and `handleHelperExecute` through a single host-side `evaluateToolPolicy(server, cfg, candidateTool)` check enforcing:
     1. Passthrough block (`NATIVE_PASSTHROUGH_MCPS`).
     2. Denylist precedence (`DEFAULT_DENY_TOOLS` / `--deny-tools` always win over all dispositions and allowlists).
     3. Read-only disposition rules (`repo` denied; `READ_ONLY_HELPER_MCPS` blocks `WRITE_VERB_RE`; `curated` allows strictly `isCuratedReadOnlyToolAllowed`; everything else denied).
   - `helper_search` omits denied/disallowed tools from returned `.d.ts` signatures and counts (including hiding `DEFAULT_DENY_TOOLS` from `engineer`), omitting any namespace whose filtered tool count is `0`.
   - `helper_execute` enforces the same policy both before connecting and after upstream `resolveUpstreamToolName` / `-32601` refresh, failing closed with `blocked: true` in `_trace` and zero upstream RPC calls.

4. **UI, Roster, & Inspect Visibility:**
   - Extend `ProjectHelperMcpViewSchema` and `FactoryInspectSnapshot` additively with `readOnlyAccess` (`"full" | "curated" | "none"`) while keeping `readOnlySafe: boolean` (`READ_ONLY_HELPER_MCPS.has(name)`) backward-compatible.
   - `ProjectHelperMcps` (`plugin/client/factory/project-panel.tsx`) renders `Read-only` for `full`, `Read-only tools` for `curated`, and no read-only badge for `none` across Desktop and read-only Mobile.
   - `renderHelperMcpRoster` marks `curated` servers with `· read-only tools` when rendering for a read-only `Peer` disposition.

## Considered Options

- **Fallback to MCP `annotations.readOnlyHint` for unknown/custom servers:** Rejected for v1 — third-party servers frequently omit or mislabel annotations; static curated allowlists guarantee fail-closed auditability.
- **Keep mutating tools visible in `helper_search` and fail only in `helper_execute`:** Rejected — hiding disallowed tools in `helper_search` eliminates wasted `helper_execute` retries and reduces `.d.ts` token footprint while `helper_execute` still enforces the hard host boundary.
- **Filter at server level only or allow `chrome-devtools-mcp` for `scout`:** Rejected — passthrough tools bypass `Helper Code Mode gateway`, so tool-level RBAC cannot be audited or blocked per tool.

## Consequences

- `scout`, `architect`, and `reviewer` `Peer`s can inspect live Project metadata/schemas/logs/docs via curated read-only Code Mode subsets (e.g., `supabase.list_tables`, `query_logs`, `notion-mcp-server.API_post_search`) without gaining SQL/schema mutation or write privileges.
- `engineer`, `Supervisor`, `Lead`, passthrough servers, and untrusted/trusted Repo MCP boundaries remain intact.
- `CONTEXT.md` documents ADR 0083 under `Helper MCP catalog` and `Helper Code Mode gateway` / `Gateway RPC policy`.
