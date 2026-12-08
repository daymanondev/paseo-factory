# ADR 0084 — Code Mode Lifecycle Hardening, Fail-Closed Disposition RBAC, Pi De-duplication, BM25 Discovery, and Session Store

- **Status:** Accepted — 2026-12-08 (Wave 1 + Wave 2 architectural specification).
- **Grounded in:** `CONTEXT.md` · `src/helper-codemode.ts` · `src/helper-codemode-runner.ts` · `src/os-sandbox.ts` · `src/codemode-discovery.ts` · `src/codemode-declarations.ts` · `src/helper-mcp-sync.ts` · `src/pi-home.ts` · `src/agy-capability-policy.ts` · `plugin/server/roles.ts` · `plugin/bin/agy-pre-tool-hook.mjs` · `scripts/generate-policies.mjs` · `scripts/sync-plugin-core.mjs` · `package.json`.
- **Amends:**
  - [ADR 0082](./0082-peer-helper-code-mode-gateway.md) (adds execution-scoped sub-call abort/drain lifecycle; adopts `node:vm` realm isolation as defense-in-depth with fail-closed cross-realm `structuredClone`, `stdout`/`stderr`/`process.exit` lockdown, `192 MB` V8 heap cap, and FIFO concurrency admission semaphore; adds lazy context resolution + `2s` config cache TTL; fixes upstream stdio server-request/notification/process-group teardown, SSE multi-line framing, and full-set `<ident>_<hash4>` collision disambiguation; replaces substring search and `depth >= 2` `.d.ts` truncation with zero-dependency Okapi BM25 + `api()`, `$ref`/`allOf`/`outputSchema`/char-budget `.d.ts`, decoupled `5 KB` `_trace` + `resultPreview`/`logs` partial output preservation within `16 KB`, and ephemeral per-gateway `store`/`load`).
  - [ADR 0083](./0083-tool-level-read-only-rbac-for-code-mode-helper-mcps.md) (aligns `canonicalToolKey` implementation in `src/helper-mcp-sync.ts` to ADR 0083 §2 `name.trim().toLowerCase().replace(/[^a-z0-9_$]/g, "_")`, enforces fail-closed disposition when an active `Task` lacks a resolvable disposition, stamps `PASEO_FACTORY_DISPOSITION` for contracted `agent` seats, and unifies resilient `loadLooseTaskContract` ledger scanning).
  - [ADR 0011](./0011-clean-room-pi-harness-isolation.md) (disables Pi's `-builtin:codemode` and `-builtin:tool-search` extensions across `supervisor`, `lead`, and `agent` clean-room `settings.json` while retaining `builtin:mcp`, eliminating double-codemode conflicts with `paseo_helper_codemode`).

## Context

Production audits and hardening reviews of `Helper Code Mode gateway` ([ADR 0082](./0082-peer-helper-code-mode-gateway.md)) and tool-level RBAC ([ADR 0083](./0083-tool-level-read-only-rbac-for-code-mode-helper-mcps.md)) surfaced two classes of gaps:

1. **Lifecycle, Sandbox, RBAC, and Harness Fragility (Wave 1):**
   - **Dangling sub-calls on script exit or timeout:** An unawaited `mcp.server.tool()` call could still hit upstream RPC after `done` or `SIGKILL`, or escape `_trace` auditing in `Watch` (`src/watch.ts`).
   - **Shared-realm IPC & unbounded memory/concurrency:** Running user scripts directly via outer `new AsyncFunction` allowed VM-visible prototype mutations (`Object.prototype.toJSON`) or `process.stdout.write` / `process.exit` calls to interfere with line-delimited JSON IPC; missing V8 heap caps and unbounded concurrent runners risked host OOM under parallel `helper_execute` calls.
   - **Pi double-codemode conflict:** [ADR 0011](./0011-clean-room-pi-harness-isolation.md) left Pi's `builtin:codemode` and `builtin:tool-search` enabled for interactive roles alongside `paseo_helper_codemode`.
   - **Fail-open task disposition fallback & stale ledger/config lookup:** Task-bound `Peer` invocations without a ledger contract defaulted to `"engineer"` instead of failing closed when `PASEO_FACTORY_DISPOSITION` was absent; `loadLooseTaskContract` skipped fallback ledger streams when `projectSlug` was set and failed whole-file parsing on a single corrupt trailing line; stdio gateway startup eagerly ran `resolveGatewayContext()` (`ps eww` + ledger reads) during `initialize`/`tools/list`; and `getUpstreamConfigs()` cached configs indefinitely.
   - **Protocol & identifier edge cases:** `canonicalToolKey` in `src/helper-mcp-sync.ts` normalized only `-` instead of `[^a-z0-9_$]`; colliding server/tool identifiers overwrote each other; `StdioUpstreamClient` did not handle server-initiated requests/notifications (`notifications/tools/list_changed`, `ping`, `roots/list`) or kill spawned process groups cleanly; and `HttpUpstreamClient` parsed SSE `data:` line-by-line instead of per blank-line event block.

2. **Discovery, Typing, Payload Truncation, and Multi-Step State Ergonomics (Wave 2):**
   - **Substring-only search:** `helper_search` missed camelCase/snake_case/pluralized terms and schema properties, returned biased server slices on empty queries, and required a full tool turn for in-script follow-up discovery.
   - **Rigid `depth >= 2` `.d.ts` cutoff:** Nested JSON Schemas, local JSON Pointer `$ref` (`#/$defs/...`, `#/definitions/...`), `allOf`, `const`, `nullable`, and MCP `outputSchema` were collapsed prematurely to `Record<string, unknown>` / `Promise<unknown>`.
   - **`_trace` vs `result` budget coupling:** High-sub-call scripts (e.g., 150 calls returning a tiny summary) failed the `16,384`-byte output cap due to `_trace` size, while oversized `result` payloads wiped `logs` and mutation IDs instead of preserving bounded previews.
   - **Ephemeral cross-call state:** Multi-turn `helper_execute` workflows lacked an in-memory session key/value scratchpad for filtered intermediate handles without bloating `Peer` context.

## Decision

### 1. Strict Sub-Call Cancellation & Drain (Wave 1.1)
- `handleHelperExecute` (`src/helper-codemode.ts`) creates an execution-scoped `execAbort = new AbortController()` and tracks every `rpc_call` / `rpc_discover` handler promise in `pendingRpcHandlers`.
- `UpstreamClient.listTools` and `UpstreamClient.callTool` accept `opts?: { signal?: AbortSignal }`:
  - `HttpUpstreamClient` combines `AbortSignal.any([signal, AbortSignal.timeout(...)])` in `fetch()` and races `ensureConnected()` against `signal` without poisoning shared `initPromise`.
  - `StdioUpstreamClient` removes aborted entries from `this.pending`, emits MCP `notifications/cancelled` (`{ requestId: id, reason }`), and rejects with `UpstreamRpcError("Cancelled", { errorCode: "cancelled" })`.
- Before every `client.callTool(...)` (including `-32601` schema retry), `handleHelperExecute` checks `settled || closing || execAbort.signal.aborted`; if aborted, it records `{ ok: false, blocked: false, cancelled: true, ... }` in `_trace` without dispatching upstream.
- On `done`, timeout (`SIGKILL`), or unexpected child `exit`/`error`, `handleHelperExecute` aborts `execAbort`, awaits `Promise.allSettled([...pendingRpcHandlers])` up to a `200ms` safety cap, and only then finalizes output and releases the runner slot. `Code Mode runner` reports unawaited `rpc_call` counts via `unawaitedCalls` without rejecting dangling promises at exit.

### 2. Defense-in-Depth `node:vm` Realm Isolation, `stdout` Lockdown, `192 MB` Cap & Concurrency Semaphore (Wave 1.2)
- Amending [ADR 0082](./0082-peer-helper-code-mode-gateway.md) §3 ("Considered Options"): `Code Mode runner` (`src/helper-codemode-runner.ts`) adopts `node:vm` (`vm.createContext(vmSandbox, { codeGeneration: { strings: false, wasm: false } })` + `vm.runInContext`) **strictly as defense-in-depth** alongside `node --permission --disable-proto=delete`, `--max-old-space-size=192`, `env: {}`, `rawWrite`, and OS network isolation (`sandbox-exec` / `bwrap` / `unshare`), never as a standalone boundary.
- Inside `vmSandbox`, only `{ mcp, api, store, load, console: sandboxConsole, Buffer, URL, URLSearchParams, TextEncoder, TextDecoder, structuredClone, crypto }` are exposed (`typeof process === "undefined"`, `typeof fetch === "undefined"`, dynamic `import()` fails).
- `runCodeModeRunner` captures `rawWrite = output.write.bind(output)` at entry, redirects `process.stdout.write` / `process.stderr.write` to `sandboxConsole`, disables `process.exit` during execution, and applies **fail-closed `structuredClone` crossing** on `args` and `result` before outer `JSON.stringify` IPC serialization so VM `Object.prototype.toJSON` mutations cannot hijack IPC frames.
- `src/os-sandbox.ts` exports `MAX_RUNNER_OLD_SPACE_MB = 192` and includes `--max-old-space-size=192` in both runner `nodeArgs` and macOS/Linux OS-sandbox probes.
- `createCodeModeGateway` enforces a FIFO concurrency admission semaphore (`DEFAULT_MAX_CONCURRENT_RUNNERS = 2`, configurable via `maxConcurrentRunners`), charging queue wait time against the call's `timeoutMs` deadline.

### 3. `Pi` Harness De-duplication (Wave 1.3)
- Amending [ADR 0011](./0011-clean-room-pi-harness-isolation.md) Decision 2: `writeSettingsJson` (`src/pi-home.ts`) sets `extensions: ["-builtin:llama.cpp", "-builtin:codemode", "-builtin:tool-search"]` for `supervisor`, `lead`, and `agent` (keeping `builtin:mcp` enabled; `headless` keeps `["-builtin:llama.cpp", "-builtin:mcp", "-builtin:codemode", "-builtin:tool-search"]`), eliminating double-codemode tool conflicts while keeping `paseo_helper_codemode` as the single Code Mode surface.

### 4. Fail-Closed Task Disposition, `PASEO_FACTORY_DISPOSITION` & Lazy/TTL Gateway Context (Wave 1.4)
- Amending [ADR 0083](./0083-tool-level-read-only-rbac-for-code-mode-helper-mcps.md):
  - `plugin/server/roles.ts` stamps `PASEO_FACTORY_DISPOSITION` on `agent` seat creation, reopen, and bridge env whenever `effectiveDisposition` resolves, and deletes stale `PASEO_FACTORY_DISPOSITION` on uncontracted task reopens.
  - `loadLooseTaskContract` in `src/helper-codemode.ts` and `src/agy-capability-policy.ts` (plus `loadContractForTask` in `plugin/bin/agy-pre-tool-hook.mjs`) always scans `projectLedgerStreams(stateDir)` as fallback even when `projectSlug` is non-empty and ignores malformed individual JSONL lines via inner `try/catch`.
  - When `task` is present (`Boolean(context.task)` / `Boolean(scope.task)`) and disposition cannot be resolved from contract, CLI flags, or `PASEO_FACTORY_DISPOSITION`, both `checkSeatPermission()` (`helper-codemode.ts`) and `evaluateAgyCallMcpTool()` (`agy-capability-policy.ts`) **fail closed** (deny) rather than defaulting to `"engineer"`. Taskless invocations retain the `"engineer"` fallback for standalone/unit fixtures.
  - `isMainModule()` enables `lazyContext: true` so `initialize`, `ping`, and `tools/list` never read ledgers or `ps eww` until first `tools/call`; `getUpstreamConfigs()` caches configs for `CONFIG_CACHE_TTL_MS = 2_000` and closes clients removed from `partitions.wrapped`.

### 5. `canonicalToolKey` Alignment, Collision Disambiguation & Upstream MCP Fixes (Wave 1.5)
- `canonicalToolKey` (`src/helper-mcp-sync.ts`) uses `name.trim().toLowerCase().replace(/[^a-z0-9_$]/g, "_")` matching [ADR 0083](./0083-tool-level-read-only-rbac-for-code-mode-helper-mcps.md) §2.
- Server and per-server tool identifier collisions are computed across the **full allowed set** (not only post-search slices) and disambiguated deterministically as `<ident>_<sha256_4hex>`, while `resolveUpstreamToolName` and `buildServerLookup` always honor exact raw names (`mcp.server["raw-name"](args)`) first and never guess on ambiguous bare identifiers.
- `StdioUpstreamClient` inspects `typeof record.method === "string"` before pending ID lookup, invalidates `toolsCache` on `notifications/tools/list_changed`, answers server-initiated `ping`, `roots/list`, and unknown methods (`-32601`), spawns detached process groups on POSIX, closes `stdin`, sends `-pgid` `SIGTERM`, and escalates to `SIGKILL` after `500ms` (`.unref()`ed).
- `HttpUpstreamClient` splits SSE bodies on blank lines (`/\r?\n\r?\n/`) and joins multi-line `data:` payloads per event with `\n` before `JSON.parse`.

### 6. Zero-Dependency BM25 Discovery, `api()`, & `$ref`/Char-Budget `.d.ts` (Wave 2.1–2.2)
- `src/codemode-discovery.ts` (Pure TS, zero runtime deps, zero `import.meta`) provides:
  - `tokenizeText` (camelCase/PascalCase/snake_case/kebab-case splitting, stop-word removal, safe plural stemming), `$ref`-aware `extractSchemaSearchText`, fielded Okapi BM25 (`k1 = 1.2`, `b = 0.75`, `NAME_WEIGHT = 3.0` + full local-name bonus, `NAMESPACE_WEIGHT = 0.5`), `searchToolsMultiQuery` (`queries?: string[]` support on `helper_search`), fair `selectRoundRobinTools` for unfiltered empty queries, and a 1-line `// Servers: ...` inventory header computed strictly from policy-allowed tools.
  - Read-only in-sandbox `await api(...items)` backed by `rpc_discover` IPC (excluded from `_trace`, `stats.subCalls`, and `unawaitedCalls`).
- `src/codemode-declarations.ts` (Pure TS, zero runtime deps, zero `import.meta`, re-exported from `src/helper-codemode.ts`) resolves local JSON Pointer `$ref` (`seen` cycle guard, `MAX_REF_EXPANSIONS = 32`), `allOf`, `const`, `nullable: true`, `UpstreamToolDef.outputSchema` (`Promise<OutputType>`), and replaces hard `depth >= 2` truncation with `MAX_SCHEMA_DEPTH = 5` and per-tool `MAX_SCHEMA_TYPE_CHARS = 1_200` budget (dropping `<= 80`-char property comments before falling back nested subtrees to `Record<string, unknown>`).

### 7. Decoupled `_trace` Cap, Partial Output Preservation, & Session Store (Wave 2.3–2.4)
- `helper_execute` preserves the hard `MAX_RETURN_BYTES = 16_384` UTF-8 ceiling on `content[0].text` via a two-stage `finalizeExecuteOutput`:
  - **Stage 1:** Slices `_trace` to `MAX_TRACE_BYTES = 5_120` (`sliceTraceToBudget`, preserving `blocked`/`!ok` entries first plus chronological head/tail `ok: true` entries, setting `_traceTruncated: true`, and retaining exact `stats.subCalls`). Scripts with many sub-calls and compact results now succeed (`ok: true`) within `16 KB`.
  - **Stage 2:** When `result` + `logs` itself overflows remaining budget, returns `ok: false`, `truncated: true`, bounded original error + truncation notice, bounded `logs` (`<= 1_536` B), head+tail UTF-8 `resultPreview` (`<= 6_144` B), and bounded `_trace`, converging `stats.returnedBytes <= 16_384` so mutation IDs and logs remain inspectable.
- `createCodeModeGateway()` maintains an ephemeral in-memory `sessionStore = new Map<string, string>()` (`MAX_STORE_KEYS = 64`, `MAX_STORE_VALUE_BYTES = 128 * 1024`, `MAX_STORE_TOTAL_BYTES = 512 * 1024`, unified `key + serializedJson` UTF-8 accounting, rejecting forbidden prototype/empty keys). `load(key)` parses inside `vmCtx` synchronously; `store(key, value)` stages writes (`undefined` deletes, `RangeError` on overflow) and commits atomically in the gateway **only** when `msg.ok === true`.
- `GATEWAY_TOOLS` documents `queries`, `api(...)`, `store`/`load` within `< 1,740` bytes (`< 1.7 KB`), and `renderHelperMcpRoster` updates invocation hints concisely.

## Considered Options

- **Add `minisearch` or `json-schema-to-typescript` npm dependencies:** Rejected — violates `paseo-factory`'s zero-runtime-dependency Pure-Node rule (`package.json` has no `dependencies`) and `scripts/check-bundle.mjs` CJS VM constraints.
- **Rely on `node:vm` without OS network sandbox or `structuredClone` IPC boundary:** Rejected — `node:vm` is not a standalone security sandbox because host-provided bindings carry `.constructor.constructor`; keeping `--permission --disable-proto=delete --max-old-space-size=192`, `sandbox-exec`/`bwrap`/`unshare`, `rawWrite`, and fail-closed `structuredClone` preserves defense-in-depth.
- **Persist `sessionStore` to disk across daemon restarts:** Rejected — ephemeral per-gateway memory avoids stale cross-Task data leaks and disk cleanup hazards while supporting multi-turn `Peer` workflows within a session.

## Consequences

- `Peer` Code Mode execution prevents post-exit/timeout upstream mutations, isolates VM realm prototypes and `stdout` IPC, caps V8 heap at `192 MB`, bounds runner concurrency, and removes `Pi` double-codemode extension overlap.
- Active `Task`s without a resolvable disposition fail closed across both `helper-codemode` and `agy-pre-tool-hook`.
- `helper_search` and `await api(...)` provide zero-dependency BM25 + `$ref`-aware `.d.ts` discovery, high-sub-call scripts succeed with prioritized `_trace`, oversized outputs preserve `resultPreview` + `logs` within `16 KB`, and multi-step scripts share bounded ephemeral `store`/`load` state.
- `CONTEXT.md` updates `Pi harness home` and `Helper Code Mode gateway` / `Gateway RPC policy` / `Code Mode runner` to cite ADR 0084.
