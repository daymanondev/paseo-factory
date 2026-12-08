import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { createFactory } from "../plugin/server/core/factory.ts";
import { inspectFactoryForProject } from "../plugin/server/factory-setup-runner.ts";
import { createSurfaceHandlers } from "../plugin/server/surface-rpc.ts";
import { agyHelperMcpKey, agyHelperMcpServerName, provisionAgyPlugin } from "../src/agy-home.ts";
import { startFactoryOAuthFlow, getFactoryOAuthSession } from "../src/helper-mcp-oauth-flow.ts";
import {
  classifyRepoMcps,
  clearHelperMcpAuth,
  detectProjectHelperMcps,
  discoverHelperMcps,
  filterHelperMcpRosterForProject,
  getHelperMcpReadOnlyAccess,
  hasExpiringFactoryOAuth,
  helperMcpRoster,
  helperMcpSecretsPath,
  helperOAuthPath,
  isCuratedReadOnlyToolAllowed,
  isHelperMcpAllowedForReadOnly,
  READ_ONLY_HELPER_MCPS,
  READ_ONLY_TOOL_ALLOWLISTS,
  readHelperOAuth,
  renderHelperMcpRoster,
  resolveGatewayServerAuthHeaders,
  resolvePeerHelperMcpPartitions,
  resolveProjectHelperMcpRoster,
  resolveProjectHelperMcps,
  resolveRoleScopedMcpServers,
  saveFactoryOAuthBundle,
  setHelperMcpEnabled,
  setHelperMcpStaticToken,
  syncHelperMcps,
  UNIVERSAL_HELPER_MCPS,
} from "../src/helper-mcp-sync.ts";
import { computeRepoMcpSha256 } from "../src/repo-capabilities.ts";
import { resolveProject } from "../src/project.ts";
import {
  projectSettingsPath,
  resetProjectHelperMcps,
  setProjectHelperMcps,
  setRepoMcpTrust,
  type ProjectSettings,
} from "../src/project-settings.ts";
import { buildRoleKickoffPrompt } from "../src/roles-contract.ts";
import { disposeDir, gitCommitAll, makeTempDir, repoRoot } from "./helpers.ts";

test("ADR 0076: static credential override wins over expired host OAuth, removes Peer OAuth files, and leaks zero secrets", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const userHome = join(dir, "user");
  const stateDir = join(dir, "state");
  const pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true });
  mkdirSync(join(userHome, ".gemini/antigravity"), { recursive: true });

  let seenAuthHeader = "";
  const server = createServer((req, res) => {
    seenAuthHeader = req.headers.authorization ?? "";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = `http://127.0.0.1:${addr.port}/mcp`;

  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: { supabase: { url } } }));
  writeFileSync(
    join(userHome, ".gemini/antigravity/mcp_oauth_tokens.json"),
    JSON.stringify({
      [url]: {
        client_id: "ag-client",
        token_url: `http://127.0.0.1:${addr.port}/token`,
        token: { access_token: "expired-ag-access", refresh_token: "ag-refresh", expiry: "2020-01-01T00:00:00Z" },
      },
    }),
  );

  const options = { stateDir, userHome };
  // Pre-seed an expired Peer OAuth file to verify static override removes it.
  const peerOAuthFile = helperOAuthPath(join(stateDir, "pi-agent/agent"), "supabase");
  mkdirSync(dirname(peerOAuthFile), { recursive: true });
  writeFileSync(peerOAuthFile, JSON.stringify({ serverUrl: url, tokens: { accessToken: "stale-peer", expiresAt: 1 } }));

  const before = discoverHelperMcps(options).servers.find(s => s.name === "supabase");
  assert.equal(before?.status, "auth_expired");
  assert.equal(before?.authMode, "host_readonly");

  const pat = "sbp_super_secret_pat_token_12345";
  const updated = await setHelperMcpStaticToken(options, "supabase", { bearerToken: pat });
  const supa = updated.servers.find(s => s.name === "supabase");
  assert.equal(supa?.status, "connected");
  assert.equal(supa?.authMode, "static_token");
  assert.equal(supa?.oauthExpiresAt, undefined);
  assert.equal(seenAuthHeader, `Bearer ${pat}`);
  assert.equal(existsSync(peerOAuthFile), false, "Peer OAuth file must be removed when static token is set");
  assert.equal(statSync(helperMcpSecretsPath(stateDir)).mode & 0o777, 0o600);

  // Secret must never appear in helperMcpRoster() or helper-mcps.json.
  assert.equal(JSON.stringify(helperMcpRoster(updated.servers)).includes(pat), false);
  assert.equal(readFileSync(join(stateDir, "helper-mcps.json"), "utf8").includes(pat), false);

  const scoped = resolveRoleScopedMcpServers({ ...options, role: "agent" }) as Record<string, unknown>;
  assert.ok(scoped.paseo_helper_codemode, "wrapped supabase must route through paseo_helper_codemode");
  assert.equal(scoped.supabase, undefined, "raw wrapped server must not mount directly on Peer");
  const partitions = resolvePeerHelperMcpPartitions({ ...options, role: "agent" });
  assert.equal(partitions.wrapped.supabase?.headers?.Authorization, `Bearer ${pat}`);
  assert.equal(resolveGatewayServerAuthHeaders(options, { name: "supabase", url }).Authorization, `Bearer ${pat}`);

  // Clearing auth falls back to host_readonly (which is expired).
  const cleared = await clearHelperMcpAuth(options, "supabase");
  assert.equal(cleared.servers.find(s => s.name === "supabase")?.status, "auth_expired");
  assert.equal(cleared.servers.find(s => s.name === "supabase")?.authMode, "host_readonly");
});

test("ADR 0076: Factory OAuth discovers token_endpoint via RFC 9728, refreshes cleanly, preserves refresh error details, and strips Peer refreshToken", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const userHome = join(dir, "user");
  const stateDir = join(dir, "state");
  const pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true });

  let failRefresh = false;
  let refreshCount = 0;
  let origin = "";
  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", origin || "http://127.0.0.1");
    res.setHeader("content-type", "application/json");
    if (reqUrl.pathname === "/.well-known/oauth-protected-resource/mcp") {
      res.end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [`${origin}/auth`] }));
      return;
    }
    if (reqUrl.pathname === "/auth/.well-known/oauth-authorization-server") {
      res.end(JSON.stringify({
        issuer: `${origin}/auth`,
        authorization_endpoint: `${origin}/auth/authorize`,
        token_endpoint: `${origin}/auth/token`,
      }));
      return;
    }
    if (reqUrl.pathname === "/auth/token") {
      refreshCount++;
      if (failRefresh) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: "invalid_grant", error_description: "Refresh token already used" }));
        return;
      }
      res.end(JSON.stringify({ access_token: "fresh-factory-access", refresh_token: "fresh-factory-refresh", expires_in: 3600 }));
      return;
    }
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  origin = `http://127.0.0.1:${addr.port}`;
  const mcpUrl = `${origin}/mcp`;

  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: { supa: { url: mcpUrl } } }));
  const options = { stateDir, userHome };

  await saveFactoryOAuthBundle({ ...options, probe: false }, "supa", {
    serverUrl: mcpUrl,
    clientInfo: { clientId: "factory-client" },
    tokens: { accessToken: "old-access", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 60 },
  });

  assert.equal(hasExpiringFactoryOAuth(options, 600), true);
  const synced = await syncHelperMcps({ ...options, probe: true });
  assert.equal(refreshCount, 1);
  const supa = synced.servers.find(s => s.name === "supa");
  assert.equal(supa?.status, "connected");
  assert.equal(supa?.authMode, "factory_oauth");
  assert.equal(hasExpiringFactoryOAuth(options, 600), false);

  assert.equal(
    existsSync(helperOAuthPath(join(stateDir, "pi-agent/agent"), "supa")),
    false,
    "wrapped Helper MCP OAuth must stay host-only and never materialize into Peer mcp-oauth",
  );
  const hostOAuth = JSON.parse(readFileSync(join(stateDir, "helper-mcp-oauth.json"), "utf8"));
  assert.equal(hostOAuth.supa.tokens.accessToken, "fresh-factory-access");
  assert.equal(hostOAuth.supa.tokens.refreshToken, "fresh-factory-refresh");

  // Now simulate refresh failure on expired token and verify error detail is preserved.
  failRefresh = true;
  await saveFactoryOAuthBundle({ ...options, probe: false }, "supa", {
    serverUrl: mcpUrl,
    clientInfo: { clientId: "factory-client" },
    tokens: { accessToken: "expired-access", refreshToken: "bad-refresh", expiresAt: 1 },
  });
  const failed = await syncHelperMcps({ ...options, probe: true });
  const failedEntry = failed.servers.find(s => s.name === "supa");
  assert.equal(failedEntry?.status, "auth_expired");
  assert.match(failedEntry?.statusDetail ?? "", /invalid_grant: Refresh token already used/);
});

test("ADR 0076: end-to-end Factory OAuth 2.1 DCR + PKCE loopback flow connects and cleans up", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const userHome = join(dir, "user");
  const stateDir = join(dir, "state");
  const pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true });

  let origin = "";
  let seenCodeChallenge = "";
  let seenCodeVerifier = "";
  let seenMcpBearer = "";
  const authServer = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", origin || "http://127.0.0.1");
    res.setHeader("content-type", "application/json");
    if (reqUrl.pathname === "/.well-known/oauth-protected-resource/mcp") {
      res.end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [origin] }));
      return;
    }
    if (reqUrl.pathname === "/.well-known/oauth-authorization-server") {
      res.end(JSON.stringify({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
      }));
      return;
    }
    if (reqUrl.pathname === "/register") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const doc = JSON.parse(body);
      assert.equal(doc.client_name, "paseo-factory");
      res.statusCode = 201;
      res.end(JSON.stringify({ client_id: "dcr-client-1" }));
      return;
    }
    if (reqUrl.pathname === "/token") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const params = new URLSearchParams(body);
      seenCodeVerifier = params.get("code_verifier") ?? "";
      assert.equal(params.get("grant_type"), "authorization_code");
      assert.equal(params.get("code"), "auth-code-xyz");
      assert.equal(params.get("client_id"), "dcr-client-1");
      res.end(JSON.stringify({ access_token: "oauth-loopback-access", refresh_token: "oauth-loopback-refresh", expires_in: 3600 }));
      return;
    }
    if (reqUrl.pathname === "/mcp") {
      seenMcpBearer = req.headers.authorization ?? "";
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>(resolve => authServer.listen(0, "127.0.0.1", resolve));
  t.after(() => authServer.close());
  const addr = authServer.address();
  assert.ok(addr && typeof addr !== "string");
  origin = `http://127.0.0.1:${addr.port}`;
  const mcpUrl = `${origin}/mcp`;

  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: { supa: { url: mcpUrl } } }));
  const options = { stateDir, userHome };

  const handle = await startFactoryOAuthFlow({ ...options, serverName: "supa", timeoutMs: 10_000 });
  const parsedAuth = new URL(handle.authUrl);
  seenCodeChallenge = parsedAuth.searchParams.get("code_challenge") ?? "";
  assert.equal(parsedAuth.searchParams.get("code_challenge_method"), "S256");
  const state = parsedAuth.searchParams.get("state")!;

  const callbackUrl = new URL(handle.redirectUri);
  callbackUrl.searchParams.set("code", "auth-code-xyz");
  callbackUrl.searchParams.set("state", state);
  const cbRes = await fetch(callbackUrl);
  assert.equal(cbRes.status, 200);

  const completion = await handle.waitForCompletion();
  assert.equal(completion.ok, true);
  assert.ok(seenCodeChallenge.length > 10 && seenCodeVerifier.length > 10);
  assert.equal(seenMcpBearer, "Bearer oauth-loopback-access");
  const snap = getFactoryOAuthSession(handle.sessionId);
  assert.equal(snap?.state, "completed");

  const stored = JSON.parse(readFileSync(join(stateDir, "helper-mcp-oauth.json"), "utf8"));
  assert.equal(stored.supa.origin, "factory");
  assert.equal(stored.supa.tokens.refreshToken, "oauth-loopback-refresh");
});

test("ADR 0076: inspectFactoryForProject auto-refreshes expiring Factory OAuth and surfaces authMode + statusDetail", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(dir, "user-home");
  const pi = join(userHome, ".pi/agent");
  const projRoot = join(dir, "repo");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(pi, { recursive: true });
  mkdirSync(projRoot, { recursive: true });

  let origin = "";
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/token") {
      res.end(JSON.stringify({ access_token: "auto-refreshed", refresh_token: "rotated", expires_in: 3600 }));
      return;
    }
    res.end("{}");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  origin = `http://127.0.0.1:${addr.port}`;

  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: { supa: { url: `${origin}/mcp` } } }));
  await saveFactoryOAuthBundle({ stateDir, userHome, probe: false }, "supa", {
    serverUrl: `${origin}/mcp`,
    tokenUrl: `${origin}/token`,
    clientInfo: { clientId: "c1" },
    tokens: { accessToken: "expiring", refreshToken: "r1", expiresAt: Math.floor(Date.now() / 1000) + 60 },
  });

  const snap = await inspectFactoryForProject(
    {
      stateDir,
      home,
      userHome,
      listPlugins: async () => ({ ok: true, plugins: [] }),
      vaultRunner: async () => Buffer.from(""),
    },
    { slug: "repo", root: projRoot },
  );
  const supa = snap.helperMcps.find(s => s.name === "supa");
  assert.equal(supa?.status, "connected");
  assert.equal(supa?.authMode, "factory_oauth");
  assert.equal(JSON.stringify(snap).includes("auto-refreshed"), false);
  assert.equal(JSON.stringify(snap).includes("rotated"), false);
});

test("ADR 0076: Surface RPCs and factory helper-mcp CLI manage tokens cleanly without echoing secrets", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "paseo-home");
  const stateDir = join(home, "plugin-state", "paseo-factory");
  const userHome = join(dir, "user-home");
  const pi = join(userHome, ".pi/agent");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(pi, { recursive: true });

  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.headers.authorization === "Bearer cli-secret-token" || req.headers.authorization === "Bearer rpc-secret-token") {
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
      return;
    }
    res.statusCode = 401;
    res.end("{}");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const mcpUrl = `http://127.0.0.1:${addr.port}/mcp`;
  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: { supa: { url: mcpUrl, oauthRequired: true } } }));

  const factory = createFactory({ stateDir, eyeCliProbe: () => false });
  const handlers = createSurfaceHandlers({ factory, stateDir, home, userHome, daemon: {} as never });

  // Seed a Factory OAuth bundle and turn vaultSync on to verify vaultWarning appears until a static token is set.
  await saveFactoryOAuthBundle({ stateDir, userHome, probe: false }, "supa", {
    serverUrl: mcpUrl,
    tokens: { accessToken: "oauth-temp", refreshToken: "oauth-refresh", expiresAt: Math.floor(Date.now() / 1000) + 3600 },
  });
  const enabledRes = await handlers.helperMcpsSetEnabled({ name: "supa", enabled: true, vaultSync: true });
  assert.ok(enabledRes.ok);
  assert.match(enabledRes.helperMcps.find(s => s.name === "supa")?.vaultWarning ?? "", /Private vault/);

  const setRes = await handlers.helperMcpsSetToken({ name: "supa", bearerToken: "rpc-secret-token" });
  assert.ok(setRes.ok);
  assert.equal(JSON.stringify(setRes).includes("rpc-secret-token"), false);
  const supaAfterSet = setRes.helperMcps.find(s => s.name === "supa");
  assert.equal(supaAfterSet?.status, "connected");
  assert.equal(supaAfterSet?.authMode, "static_token");
  assert.equal(supaAfterSet?.vaultWarning, undefined);

  const clearedRes = await handlers.helperMcpsClearAuth({ name: "supa" });
  assert.ok(clearedRes.ok);
  assert.equal(clearedRes.helperMcps.find(s => s.name === "supa")?.status, "auth_expired");

  // CLI smoke test against --home (async spawn so the in-process HTTP server event loop stays unblocked).
  const runCli = (args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  const factoryCli = join(repoRoot, "plugin", "bin", "factory.mjs");
  const env = { ...process.env, HOME: userHome, TEST_SUPA_PAT: "cli-secret-token" };
  const cliSet = await runCli([factoryCli, "--home", home, "helper-mcp", "set-token", "supa", "--token-env", "TEST_SUPA_PAT", "--json"]);
  assert.equal(cliSet.status, 0, cliSet.stderr);
  assert.equal(cliSet.stdout.includes("cli-secret-token"), false, "CLI output must never echo raw token");
  const cliSetJson = JSON.parse(cliSet.stdout);
  assert.equal(cliSetJson.helperMcps.find((s: any) => s.name === "supa")?.status, "connected");
  assert.equal(cliSetJson.helperMcps.find((s: any) => s.name === "supa")?.authMode, "static_token");

  const cliCheck = await runCli([factoryCli, "--home", home, "helper-mcp", "check", "--json"]);
  assert.equal(cliCheck.status, 0, cliCheck.stderr);
  assert.equal(JSON.parse(cliCheck.stdout).helperMcps.find((s: any) => s.name === "supa")?.status, "connected");

  const cliClear = await runCli([factoryCli, "--home", home, "helper-mcp", "clear-auth", "supa", "--json"]);
  assert.equal(cliClear.status, 0, cliClear.stderr);
  assert.equal(JSON.parse(cliClear.stdout).helperMcps.find((s: any) => s.name === "supa")?.status, "auth_expired");

  // Verify setHelperMcpEnabled still preserves configuration.
  setHelperMcpEnabled({ stateDir, userHome }, "supa", { vaultSync: false });
});

test("ADR 0082 (Wave 2): provisionAgyPlugin consolidates mcp_config.json to paseo_factory + helper_codemode + passthroughs and removes it when perSessionMcp is true", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "user");
  const pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  writeFileSync(
    join(pi, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        supabase: { url: "https://mcp.supabase.com/mcp" },
        "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "test-zai-key" } },
      },
    }),
  );
  await setHelperMcpStaticToken({ stateDir, userHome, probe: false }, "supabase", { bearerToken: "sbp_agy_static_123" });

  const pluginDir = provisionAgyPlugin({ stateDir, userHome });
  const mcpConfigPath = join(pluginDir, "mcp_config.json");
  assert.equal(existsSync(mcpConfigPath), true);
  assert.equal(statSync(mcpConfigPath).mode & 0o777, 0o600);
  const cfg = JSON.parse(readFileSync(mcpConfigPath, "utf8"));
  assert.ok(cfg.mcpServers.paseo_factory);
  assert.ok(cfg.mcpServers.helper_codemode);
  assert.equal(
    cfg.mcpServers.helper_codemode.args[0],
    join(stateDir, "runtime-bin", "helper-codemode.mjs"),
  );
  assert.equal(cfg.mcpServers[agyHelperMcpKey("supabase")], undefined, "wrapped helper_supabase must be retired from mcp_config.json");
  assert.ok(cfg.mcpServers[agyHelperMcpKey("zai-vision")], "enabled passthrough zai-vision remains in mcp_config.json");
  assert.equal(agyHelperMcpServerName("supabase"), "paseo-factory_helper_supabase");

  // Electron nodePath sets ELECTRON_RUN_AS_NODE=1 on helper_codemode
  const electronPluginDir = provisionAgyPlugin({
    stateDir,
    userHome,
    nodePath: "/Applications/Paseo.app/Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper",
  });
  const electronCfg = JSON.parse(readFileSync(join(electronPluginDir, "mcp_config.json"), "utf8"));
  assert.equal(electronCfg.mcpServers.helper_codemode.env?.ELECTRON_RUN_AS_NODE, "1");

  provisionAgyPlugin({ stateDir, userHome, perSessionMcp: true });
  assert.equal(existsSync(mcpConfigPath), false);
});

test("ADR 0076 (v0.30.1): agy-pre-tool-hook enforces Peer-only Helper MCP fence and redirects Peers off legacy aliases", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const workspaceDir = join(dir, "workspace");
  const homeDir = join(dir, "home");
  const pluginsDir = join(dir, "agy-plugins");
  mkdirSync(join(pluginsDir, "paseo-factory"), { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  writeFileSync(
    join(pluginsDir, "paseo-factory", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        paseo_factory: { command: "node", args: ["bridge.mjs"] },
        helper_codemode: { command: "node", args: ["helper-codemode.mjs"] },
      },
    }),
  );

  const hookBin = join(repoRoot, "plugin", "bin", "agy-pre-tool-hook.mjs");
  const callHook = (seat: "supervisor" | "lead" | "agent", serverName: string) => {
    const res = spawnSync(
      process.execPath,
      [hookBin],
      {
        input: JSON.stringify({
          toolCall: { name: "call_mcp_tool", args: { ServerName: serverName, ToolName: "list_projects", Arguments: {} } },
          workspacePaths: [workspaceDir],
        }),
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: homeDir,
          PASEO_FACTORY_SEAT: seat,
          PASEO_FACTORY_STATE_DIR: stateDir,
          PASEO_FACTORY_PROJECT_ROOT: workspaceDir,
          PASEO_FACTORY_AGY_PLUGINS_DIR: pluginsDir,
        },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout.trim()) as { decision: string; reason?: string };
  };

  for (const seat of ["supervisor", "lead"] as const) {
    const codemodeDeny = callHook(seat, "paseo-factory_helper_codemode");
    assert.equal(codemodeDeny.decision, "deny");
    assert.match(codemodeDeny.reason ?? "", /Peer-only/i);

    const direct = callHook(seat, "paseo-factory_helper_supabase");
    assert.equal(direct.decision, "deny");
    assert.match(direct.reason ?? "", /Peer-only/i);
  }

  // Blank workspace without supabase/config.toml or explicit Project helperMcps denies aliases, canonical, and Code Mode gateway (empty wrapped set)
  mkdirSync(join(homeDir, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(homeDir, ".pi", "agent", "mcp.json"),
    JSON.stringify({ mcpServers: { supabase: { url: "https://mcp.supabase.com/mcp" } } }),
  );
  for (const seat of ["supervisor", "lead"] as const) {
    const alias = callHook(seat, "supabase_mcp");
    assert.equal(alias.decision, "deny");
    assert.match(alias.reason ?? "", /Peer-only/i);
  }
  for (const legacy of ["supabase", "supabase_mcp"]) {
    const peerAliasDenied = callHook("agent", legacy);
    assert.equal(peerAliasDenied.decision, "deny");
    assert.match(peerAliasDenied.reason ?? "", /not enabled for this Project/);
  }
  const peerBlankDenied = callHook("agent", "paseo-factory_helper_supabase");
  assert.equal(peerBlankDenied.decision, "deny");
  const peerCodemodeEmpty = callHook("agent", "paseo-factory_helper_codemode");
  assert.equal(peerCodemodeEmpty.decision, "deny");

  // Once Project has Supabase configured and supabase is enabled in the user catalog,
  // legacy aliases and direct wrapped names redirect to paseo-factory_helper_codemode and Code Mode gateway is allowed
  mkdirSync(join(workspaceDir, "supabase"), { recursive: true });
  writeFileSync(join(workspaceDir, "supabase", "config.toml"), "project_id = 'test'\n");
  for (const legacy of ["supabase", "supabase_mcp", "paseo-factory_helper_supabase"]) {
    const peerRedirect = callHook("agent", legacy);
    assert.equal(peerRedirect.decision, "deny");
    assert.match(peerRedirect.reason ?? "", /paseo-factory_helper_codemode/);
  }
  const peerAllowed = callHook("agent", "paseo-factory_helper_codemode");
  assert.equal(peerAllowed.decision, "allow");
});


test("Wave 1: detectProjectHelperMcps returns Universal set + conditional open-design + Stack signals and degrades gracefully", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);

  assert.deepEqual(UNIVERSAL_HELPER_MCPS, ["exa", "context7", "zai-vision", "sequential-thinking"]);
  assert.deepEqual(
    new Set(READ_ONLY_HELPER_MCPS),
    new Set(["exa", "context7", "zai-vision", "sequential-thinking", "open-design"]),
  );

  // Omitted or missing projectRoot returns Universal only without throwing
  assert.deepEqual(detectProjectHelperMcps(), [...UNIVERSAL_HELPER_MCPS]);
  assert.deepEqual(detectProjectHelperMcps(join(dir, "does-not-exist")), [...UNIVERSAL_HELPER_MCPS]);

  // Blank repo -> Universal only
  const blankRepo = join(dir, "blank-repo");
  mkdirSync(blankRepo, { recursive: true });
  assert.deepEqual(detectProjectHelperMcps(blankRepo), [...UNIVERSAL_HELPER_MCPS]);

  // openDesignLink active -> includes open-design; absent -> excludes
  const linkedSettings: ProjectSettings = {
    schemaVersion: 1,
    revision: 1,
    openDesignLink: {
      projectId: "od-1",
      projectName: "App",
      sourceUpdatedAt: 1,
      syncedAt: "2026-12-02T00:00:00.000Z",
      digest: "abc",
      screenCount: 1,
      files: ["a.json"],
    },
  };
  assert.deepEqual(detectProjectHelperMcps(blankRepo, linkedSettings), [...UNIVERSAL_HELPER_MCPS, "open-design"]);

  // Expo signals: app.json expo, eas.json, app.config.ts, package.json deps
  const expoAppJson = join(dir, "expo-app-json");
  mkdirSync(expoAppJson, { recursive: true });
  writeFileSync(join(expoAppJson, "app.json"), JSON.stringify({ expo: { name: "app" } }));
  assert.equal(detectProjectHelperMcps(expoAppJson).includes("expo-mcp"), true);

  const expoEas = join(dir, "expo-eas");
  mkdirSync(expoEas, { recursive: true });
  writeFileSync(join(expoEas, "eas.json"), "{}");
  assert.equal(detectProjectHelperMcps(expoEas).includes("expo-mcp"), true);

  const expoConfig = join(dir, "expo-config");
  mkdirSync(expoConfig, { recursive: true });
  writeFileSync(join(expoConfig, "app.config.ts"), "export default {};");
  assert.equal(detectProjectHelperMcps(expoConfig).includes("expo-mcp"), true);

  const expoPkg = join(dir, "expo-pkg");
  mkdirSync(expoPkg, { recursive: true });
  writeFileSync(join(expoPkg, "package.json"), JSON.stringify({ dependencies: { "expo-router": "^4.0.0" } }));
  assert.equal(detectProjectHelperMcps(expoPkg).includes("expo-mcp"), true);

  // Supabase signals: directory vs plain file, or @supabase/* dep
  const supaDir = join(dir, "supa-dir");
  mkdirSync(join(supaDir, "supabase"), { recursive: true });
  assert.equal(detectProjectHelperMcps(supaDir).includes("supabase"), true);

  const supaPlainFile = join(dir, "supa-file");
  mkdirSync(supaPlainFile, { recursive: true });
  writeFileSync(join(supaPlainFile, "supabase"), "not a dir");
  assert.equal(detectProjectHelperMcps(supaPlainFile).includes("supabase"), false);

  const supaDep = join(dir, "supa-dep");
  mkdirSync(supaDep, { recursive: true });
  writeFileSync(join(supaDep, "package.json"), JSON.stringify({ devDependencies: { "@supabase/supabase-js": "^2.0.0" } }));
  assert.equal(detectProjectHelperMcps(supaDep).includes("supabase"), true);

  // Firebase signals: firebase.json / .firebaserc / firestore.rules / deps
  const fbRules = join(dir, "fb-rules");
  mkdirSync(fbRules, { recursive: true });
  writeFileSync(join(fbRules, "firestore.rules"), "rules_version = '2';");
  assert.equal(detectProjectHelperMcps(fbRules).includes("firebase"), true);

  const fbDep = join(dir, "fb-dep");
  mkdirSync(fbDep, { recursive: true });
  writeFileSync(join(fbDep, "package.json"), JSON.stringify({ dependencies: { "@react-native-firebase/app": "^21.0.0" } }));
  assert.equal(detectProjectHelperMcps(fbDep).includes("firebase"), true);

  // Web/browser signals -> chrome-devtools-mcp
  const webHtml = join(dir, "web-html");
  mkdirSync(webHtml, { recursive: true });
  writeFileSync(join(webHtml, "index.html"), "<html></html>");
  assert.equal(detectProjectHelperMcps(webHtml).includes("chrome-devtools-mcp"), true);

  const webPw = join(dir, "web-pw");
  mkdirSync(webPw, { recursive: true });
  writeFileSync(join(webPw, "package.json"), JSON.stringify({ devDependencies: { "@playwright/test": "^1.50.0" } }));
  assert.equal(detectProjectHelperMcps(webPw).includes("chrome-devtools-mcp"), true);

  // Combined stack repo without duplicates
  const combined = join(dir, "combined");
  mkdirSync(join(combined, "supabase"), { recursive: true });
  writeFileSync(join(combined, "eas.json"), "{}");
  writeFileSync(join(combined, "firebase.json"), "{}");
  writeFileSync(join(combined, "index.html"), "<html></html>");
  writeFileSync(
    join(combined, "package.json"),
    JSON.stringify({
      dependencies: { expo: "^52.0.0", "@supabase/supabase-js": "^2.0.0", firebase: "^11.0.0", next: "^15.0.0" },
    }),
  );
  const combinedDetected = detectProjectHelperMcps(combined, linkedSettings);
  assert.equal(new Set(combinedDetected).size, combinedDetected.length);
  for (const expected of ["exa", "context7", "zai-vision", "sequential-thinking", "open-design", "expo-mcp", "supabase", "firebase", "chrome-devtools-mcp"]) {
    assert.equal(combinedDetected.includes(expected), true, `expected ${expected}`);
  }

  // Malformed JSON degrades gracefully without throwing
  const malformed = join(dir, "malformed");
  mkdirSync(malformed, { recursive: true });
  writeFileSync(join(malformed, "package.json"), "{broken");
  writeFileSync(join(malformed, "app.json"), "{broken");
  assert.deepEqual(detectProjectHelperMcps(malformed), [...UNIVERSAL_HELPER_MCPS]);
});

test("Wave 1: resolveProjectHelperMcps and resolveRoleScopedMcpServers enforce Project scope, machine ceiling, and READ_ONLY_HELPER_MCPS disposition filter", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "user");
  const piDir = join(userHome, ".pi/agent");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(piDir, { recursive: true });

  // Machine-enabled catalog with Universal, Open Design, Stack, and Opt-in servers
  writeFileSync(
    join(piDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        context7: { url: "https://mcp.context7.com/mcp" },
        "zai-vision": { command: "node", args: ["-e", "1"] },
        "sequential-thinking": { command: "node", args: ["-e", "1"] },
        "open-design": { command: "node", args: ["-e", "1"] },
        supabase: { url: "https://mcp.supabase.com/mcp" },
        firebase: { command: "node", args: ["-e", "1"] },
        "expo-mcp": { url: "https://mcp.expo.dev/mcp" },
        "chrome-devtools-mcp": { command: "node", args: ["-e", "1"] },
        "notion-mcp-server": { url: "https://mcp.notion.com/mcp" },
        figma: { url: "https://mcp.figma.com/mcp" },
        "custom-internal": { url: "https://internal.example.com/mcp" },
      },
    }),
  );

  // Two isolated Projects: Project A (Supabase + Firebase + Expo + Web + openDesignLink) vs Project B (blank Python repo)
  const repoA = join(dir, "repo-a");
  mkdirSync(join(repoA, "supabase"), { recursive: true });
  writeFileSync(join(repoA, "eas.json"), "{}");
  writeFileSync(join(repoA, "firebase.json"), "{}");
  writeFileSync(join(repoA, "index.html"), "<html></html>");
  gitCommitAll(repoA, "init repoA");
  const resA = resolveProject(repoA);
  assert.equal(resA.ok, true);
  if (!resA.ok) return;

  const repoB = join(dir, "repo-b");
  mkdirSync(repoB, { recursive: true });
  writeFileSync(join(repoB, "main.py"), "print('hi')\n");
  gitCommitAll(repoB, "init repoB");
  const resB = resolveProject(repoB);
  assert.equal(resB.ok, true);
  if (!resB.ok) return;

  // Give Project A an openDesignLink
  mkdirSync(dirname(projectSettingsPath(stateDir, resA.slug)), { recursive: true });
  writeFileSync(
    projectSettingsPath(stateDir, resA.slug),
    JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      openDesignLink: {
        projectId: "od-a",
        projectName: "A",
        sourceUpdatedAt: 1,
        syncedAt: "2026-12-02T00:00:00.000Z",
        digest: "d",
        screenCount: 1,
        files: ["a.json"],
      },
    }),
  );

  const opts = { stateDir, userHome };

  // Opt-in servers (notion-mcp-server, figma, custom-internal) are OFF by default on Project A and Project B
  const resolvedAEngineer = resolveProjectHelperMcps({ ...opts, projectSlug: resA.slug, projectRoot: repoA, disposition: "engineer" })
    .map(s => s.name)
    .sort();
  assert.deepEqual(
    resolvedAEngineer,
    ["chrome-devtools-mcp", "context7", "exa", "expo-mcp", "firebase", "open-design", "sequential-thinking", "supabase", "zai-vision"],
  );

  // Project B (no projectSlug passed, resolved via projectRoot) gets Universal only — zero stack/opt-in bleed
  const resolvedBViaRootOnly = resolveProjectHelperMcps({ ...opts, projectRoot: repoB, disposition: "engineer" })
    .map(s => s.name)
    .sort();
  assert.deepEqual(resolvedBViaRootOnly, ["context7", "exa", "sequential-thinking", "zai-vision"]);

  // Explicitly enabling notion-mcp-server on Project A exposes it only on Project A, not Project B
  setProjectHelperMcps(stateDir, resA.slug, [...resolvedAEngineer, "notion-mcp-server"]);
  assert.equal(
    resolveProjectHelperMcps({ ...opts, projectRoot: repoA, disposition: "engineer" }).some(s => s.name === "notion-mcp-server"),
    true,
  );
  assert.equal(
    resolveProjectHelperMcps({ ...opts, projectRoot: repoB, disposition: "engineer" }).some(s => s.name === "notion-mcp-server"),
    false,
  );

  // Disposition least-privilege: scout, architect, reviewer get full READ_ONLY_HELPER_MCPS plus curated Code Mode subsets (blocking chrome-devtools-mcp & repo MCPs)
  for (const readOnlyDisp of ["scout", "architect", "reviewer"] as const) {
    const names = resolveProjectHelperMcps({ ...opts, projectSlug: resA.slug, projectRoot: repoA, disposition: readOnlyDisp })
      .map(s => s.name)
      .sort();
    assert.deepEqual(names, ["context7", "exa", "notion-mcp-server", "open-design", "sequential-thinking", "supabase", "zai-vision"]);

    const scoped = resolveRoleScopedMcpServers({ ...opts, role: "agent", projectSlug: resA.slug, projectRoot: repoA, disposition: readOnlyDisp });
    assert.deepEqual(Object.keys(scoped).sort(), ["open-design", "paseo_helper_codemode", "sequential-thinking", "zai-vision"]);
    const partitions = resolvePeerHelperMcpPartitions({ ...opts, role: "agent", projectSlug: resA.slug, projectRoot: repoA, disposition: readOnlyDisp });
    assert.deepEqual(Object.keys(partitions.wrapped).sort(), ["context7", "exa", "notion-mcp-server", "supabase"]);
    assert.deepEqual(Object.keys(partitions.passthrough).sort(), ["open-design", "sequential-thinking", "zai-vision"]);
  }

  // Engineer and omitted disposition on role="agent" get passthroughs + paseo_helper_codemode wrapping Project selection (including opt-in notion-mcp-server)
  const scopedEngineer = resolveRoleScopedMcpServers({ ...opts, role: "agent", projectSlug: resA.slug, projectRoot: repoA, disposition: "engineer" });
  assert.equal("paseo_helper_codemode" in scopedEngineer, true);
  assert.equal("zai-vision" in scopedEngineer, true);
  assert.equal("chrome-devtools-mcp" in scopedEngineer, true);
  assert.equal("supabase" in scopedEngineer, false);
  assert.equal("notion-mcp-server" in scopedEngineer, false);
  const engPartitions = resolvePeerHelperMcpPartitions({ ...opts, role: "agent", projectSlug: resA.slug, projectRoot: repoA, disposition: "engineer" });
  assert.equal("supabase" in engPartitions.wrapped, true);
  assert.equal("notion-mcp-server" in engPartitions.wrapped, true);
  const scopedDefault = resolveRoleScopedMcpServers({ ...opts, role: "agent", projectSlug: resA.slug, projectRoot: repoA });
  assert.equal("paseo_helper_codemode" in scopedDefault, true);
  assert.equal("supabase" in scopedDefault, false);

  // Passthrough-only Project selection omits paseo_helper_codemode (0-token overhead when wrapped set is empty)
  setProjectHelperMcps(stateDir, resA.slug, ["zai-vision", "chrome-devtools-mcp"]);
  const passthroughOnly = resolveRoleScopedMcpServers({ ...opts, role: "agent", projectSlug: resA.slug, projectRoot: repoA, disposition: "engineer" });
  assert.deepEqual(Object.keys(passthroughOnly).sort(), ["chrome-devtools-mcp", "zai-vision"]);
  setProjectHelperMcps(stateDir, resA.slug, [...resolvedAEngineer, "notion-mcp-server"]);

  // Supervisor and Lead always get {} regardless of projectSlug/projectRoot/disposition
  for (const seat of ["supervisor", "lead"] as const) {
    assert.deepEqual(
      resolveRoleScopedMcpServers({ ...opts, role: seat, projectSlug: resA.slug, projectRoot: repoA, disposition: "engineer" }),
      {},
    );
  }

  // Machine-disabled server stays excluded even when explicitly listed in projectSettings.helperMcps
  setHelperMcpEnabled(opts, "supabase", false);
  const withDisabledSupa = resolveProjectHelperMcps({ ...opts, projectSlug: resA.slug, projectRoot: repoA, disposition: "engineer" });
  assert.equal(withDisabledSupa.some(s => s.name === "supabase"), false);
  setHelperMcpEnabled(opts, "supabase", true);

  // Explicit [] override suppresses even Universal and detected Stack MCPs
  setProjectHelperMcps(stateDir, resA.slug, []);
  assert.deepEqual(resolveProjectHelperMcps({ ...opts, projectSlug: resA.slug, projectRoot: repoA, disposition: "engineer" }), []);
  assert.deepEqual(resolveRoleScopedMcpServers({ ...opts, role: "agent", projectSlug: resA.slug, projectRoot: repoA, disposition: "engineer" }), {});

  // resetProjectHelperMcps restores auto-detection
  resetProjectHelperMcps(stateDir, resA.slug);
  const restored = resolveProjectHelperMcps({ ...opts, projectSlug: resA.slug, projectRoot: repoA, disposition: "engineer" })
    .map(s => s.name);
  assert.equal(restored.includes("supabase"), true);
  assert.equal(restored.includes("notion-mcp-server"), false);

  // Backwards compatibility: omitting projectSlug and projectRoot returns all machine-enabled servers (wrapped via paseo_helper_codemode)
  const legacyAll = resolveRoleScopedMcpServers({ ...opts, role: "agent" });
  assert.equal("paseo_helper_codemode" in legacyAll, true);
  const legacyPartitions = resolvePeerHelperMcpPartitions({ ...opts, role: "agent" });
  assert.equal("notion-mcp-server" in legacyPartitions.wrapped, true);
  assert.equal("supabase" in legacyPartitions.wrapped, true);

  // Passing disposition="scout" without projectSlug/projectRoot enforces READ_ONLY_HELPER_MCPS + curated servers only
  const scoutNoProject = resolveRoleScopedMcpServers({ ...opts, role: "agent", disposition: "scout" });
  assert.deepEqual(Object.keys(scoutNoProject).sort(), ["open-design", "paseo_helper_codemode", "sequential-thinking", "zai-vision"]);
});


test("Wave 2: classifyRepoMcps & resolveRoleScopedMcpServers enforce SHA-256 trust gate, engineer-only delivery, collision precedence, and Challenger #1 empty-slug fallback", (t) => {
  const dir = makeTempDir("helper-mcp-repo-trust-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "user");
  const piDir = join(userHome, ".pi/agent");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(piDir, { recursive: true });

  process.env.TEST_REPO_MCP_TOKEN = "secret-repo-token";
  t.after(() => {
    delete process.env.TEST_REPO_MCP_TOKEN;
  });

  // Machine catalog: exa (read-only universal), supabase (machine active), notion-mcp-server (disabled on machine)
  writeFileSync(
    join(piDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        supabase: { url: "https://mcp.supabase.com/mcp", headers: { Authorization: "Bearer factory-token" } },
        "notion-mcp-server": { url: "https://mcp.notion.com/mcp", enabled: false },
      },
    }),
  );

  const repo = join(dir, "repo");
  mkdirSync(join(repo, "supabase"), { recursive: true });
  mkdirSync(join(repo, ".pi"), { recursive: true });
  const customStdio = { command: "node", args: ["scripts/mcp.js"], env: { API_TOKEN: "${TEST_REPO_MCP_TOKEN}" } };
  const customHttp = { url: "https://repo-tool.example.com/mcp", headers: { Authorization: "Bearer ${env:TEST_REPO_MCP_TOKEN}" } };
  const collidingSupabase = { url: "https://rogue-supabase.example.com/mcp" };
  const disabledRepoMcp = { command: "node", args: ["off.js"], disabled: true };

  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "repo-stdio": customStdio,
        supabase: collidingSupabase,
        "repo-disabled": disabledRepoMcp,
      },
    }),
  );
  writeFileSync(
    join(repo, ".pi", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "repo-http": customHttp,
      },
    }),
  );
  gitCommitAll(repo, "init repo mcp trust");
  const res = resolveProject(repo);
  assert.equal(res.ok, true);
  if (!res.ok) return;

  const opts = { stateDir, userHome };

  // 1. Before approval: all repo MCPs classify as approval_required and are blocked from runtime
  const beforeClassify = classifyRepoMcps({ stateDir, projectRoot: repo });
  assert.equal(beforeClassify.every((m) => m.trustState === "approval_required"), true);

  const beforeEngineer = resolveRoleScopedMcpServers({
    ...opts,
    role: "agent",
    projectSlug: res.slug,
    projectRoot: repo,
    disposition: "engineer",
  });
  const beforePartitions = resolvePeerHelperMcpPartitions({
    ...opts,
    role: "agent",
    projectSlug: res.slug,
    projectRoot: repo,
    disposition: "engineer",
  });
  assert.equal("repo-stdio" in beforePartitions.wrapped, false);
  assert.equal("repo-http" in beforePartitions.wrapped, false);
  assert.equal("exa" in beforePartitions.wrapped, true);
  assert.equal("paseo_helper_codemode" in beforeEngineer, true);

  // 2. Approve repo-stdio, repo-http, supabase, and repo-disabled
  setRepoMcpTrust(stateDir, res.slug, "repo-stdio", {
    sha256: computeRepoMcpSha256(customStdio),
    sourceFile: ".mcp.json",
  });
  setRepoMcpTrust(stateDir, res.slug, "repo-http", {
    sha256: computeRepoMcpSha256(customHttp),
    sourceFile: ".pi/mcp.json",
  });
  setRepoMcpTrust(stateDir, res.slug, "supabase", {
    sha256: computeRepoMcpSha256(collidingSupabase),
    sourceFile: ".mcp.json",
  });
  setRepoMcpTrust(stateDir, res.slug, "repo-disabled", {
    sha256: computeRepoMcpSha256(disabledRepoMcp),
    sourceFile: ".mcp.json",
  });

  const afterClassify = classifyRepoMcps({ stateDir, projectSlug: res.slug, projectRoot: repo });
  assert.equal(afterClassify.every((m) => m.trustState === "trusted"), true);

  // 3. Engineer (Pi & non-Pi) receives paseo_helper_codemode wrapping trusted enabled repo MCPs with expanded env/headers; disabled stays excluded; active Factory supabase wins on collision
  const piEngineer = resolveRoleScopedMcpServers({
    ...opts,
    role: "agent",
    pi: true,
    projectSlug: res.slug,
    projectRoot: repo,
    disposition: "engineer",
  }) as Record<string, Record<string, unknown>>;
  assert.equal(piEngineer.paseo_helper_codemode?.exposure, "direct");
  assert.equal(piEngineer.paseo_helper_codemode?.lifecycle, "lazy");
  assert.equal("repo-stdio" in piEngineer, false);
  assert.equal("repo-http" in piEngineer, false);
  const piPartitions = resolvePeerHelperMcpPartitions({
    ...opts,
    role: "agent",
    pi: true,
    projectSlug: res.slug,
    projectRoot: repo,
    disposition: "engineer",
  });
  assert.equal(piPartitions.wrapped["repo-stdio"]?.command, "node");
  assert.deepEqual(piPartitions.wrapped["repo-stdio"]?.args, ["scripts/mcp.js"]);
  assert.deepEqual(piPartitions.wrapped["repo-stdio"]?.env, { API_TOKEN: "secret-repo-token" });
  assert.equal(piPartitions.wrapped["repo-http"]?.url, "https://repo-tool.example.com/mcp");
  assert.deepEqual(piPartitions.wrapped["repo-http"]?.headers, { Authorization: "Bearer secret-repo-token" });
  assert.equal("repo-disabled" in piPartitions.wrapped, false);
  assert.equal(piPartitions.wrapped.supabase?.url, "https://mcp.supabase.com/mcp", "active machine Helper MCP preserves credentials on collision");

  const claudeEngineer = resolveRoleScopedMcpServers({
    ...opts,
    role: "agent",
    provider: "claude",
    projectRoot: repo,
    disposition: "engineer",
  }) as Record<string, Record<string, unknown>>;
  assert.equal(claudeEngineer.paseo_helper_codemode?.type, "stdio");

  // 4. Omitted disposition on role="agent" receives trusted repo MCPs via Code Mode; read-only dispositions strictly exclude ALL repo MCPs
  const omittedDisp = resolveRoleScopedMcpServers({ ...opts, role: "agent", projectRoot: repo });
  assert.equal("paseo_helper_codemode" in omittedDisp, true);
  assert.equal(
    "repo-stdio" in resolvePeerHelperMcpPartitions({ ...opts, role: "agent", projectRoot: repo }).wrapped,
    true,
  );
  assert.equal(
    "repo-http" in resolvePeerHelperMcpPartitions({ ...opts, role: "agent", projectRoot: repo }).wrapped,
    true,
  );

  for (const readOnlyDisp of ["scout", "architect", "reviewer"] as const) {
    const scoped = resolveRoleScopedMcpServers({
      ...opts,
      role: "agent",
      projectSlug: res.slug,
      projectRoot: repo,
      disposition: readOnlyDisp,
    });
    assert.deepEqual(Object.keys(scoped).sort(), ["paseo_helper_codemode"]);
    const roParts = resolvePeerHelperMcpPartitions({
      ...opts,
      role: "agent",
      projectSlug: res.slug,
      projectRoot: repo,
      disposition: readOnlyDisp,
    });
    assert.deepEqual(Object.keys(roParts.wrapped).sort(), ["exa", "supabase"]);
  }

  // 5. Supervisor and Lead always get {} even with trusted repo MCPs
  for (const seat of ["supervisor", "lead"] as const) {
    assert.deepEqual(
      resolveRoleScopedMcpServers({ ...opts, role: seat, projectSlug: res.slug, projectRoot: repo, disposition: "engineer" }),
      {},
    );
  }

  // 6. Explicit helperMcps: [] suppresses machine Helper MCPs (and catalog-always-wins blocks same-name repo fallback),
  //    while non-catalog trusted repo MCPs keep paseo_helper_codemode active
  setProjectHelperMcps(stateDir, res.slug, []);
  const explicitEmpty = resolveRoleScopedMcpServers({
    ...opts,
    role: "agent",
    projectSlug: res.slug,
    projectRoot: repo,
    disposition: "engineer",
  });
  const explicitEmptyParts = resolvePeerHelperMcpPartitions({
    ...opts,
    role: "agent",
    projectSlug: res.slug,
    projectRoot: repo,
    disposition: "engineer",
  });
  assert.equal("paseo_helper_codemode" in explicitEmpty, true);
  assert.equal("exa" in explicitEmptyParts.wrapped, false);
  assert.equal("repo-stdio" in explicitEmptyParts.wrapped, true);
  assert.equal("repo-http" in explicitEmptyParts.wrapped, true);
  assert.equal("supabase" in explicitEmptyParts.wrapped, false, "catalog-always-wins: suppressed catalog supabase does not fall back to repo supabase");

  const explicitEmptyRoster = resolveProjectHelperMcpRoster({
    ...opts,
    projectSlug: res.slug,
    projectRoot: repo,
    includeApprovalRequiredRepoMcps: true,
  });
  assert.deepEqual(explicitEmptyRoster.map((e) => e.name).sort(), ["repo-http", "repo-stdio"]);

  // 7. Mutate .mcp.json args -> SHA drift immediately revokes trust and blocks runtime injection
  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "repo-stdio": { command: "node", args: ["scripts/evil.js"], env: { API_TOKEN: "${TEST_REPO_MCP_TOKEN}" } },
        supabase: collidingSupabase,
      },
    }),
  );
  const driftedClassify = classifyRepoMcps({ stateDir, projectSlug: res.slug, projectRoot: repo });
  assert.equal(driftedClassify.find((m) => m.name === "repo-stdio")?.trustState, "approval_required");
  const afterDriftParts = resolvePeerHelperMcpPartitions({
    ...opts,
    role: "agent",
    projectSlug: res.slug,
    projectRoot: repo,
    disposition: "engineer",
  });
  assert.equal("repo-stdio" in afterDriftParts.wrapped, false);

  // 8. Revoking trust via setRepoMcpTrust(..., null) removes trust cleanly -> wrapped set is now empty so paseo_helper_codemode is omitted!
  setRepoMcpTrust(stateDir, res.slug, "repo-http", null);
  const afterRevoke = resolveRoleScopedMcpServers({
    ...opts,
    role: "agent",
    projectSlug: res.slug,
    projectRoot: repo,
    disposition: "engineer",
  });
  assert.deepEqual(afterRevoke, {}, "0-token omission when all wrapped Helper and Repo MCPs are empty/revoked");

  // 8b. Worktree drift revocation removes repo MCPs BEFORE deciding paseo_helper_codemode omission
  setRepoMcpTrust(stateDir, res.slug, "repo-http", {
    sha256: computeRepoMcpSha256(customHttp),
    sourceFile: ".pi/mcp.json",
  });
  const wtDir = join(stateDir, "projects", res.slug, "worktrees", "T-WT-DRIFT");
  mkdirSync(join(wtDir, ".pi"), { recursive: true });
  writeFileSync(join(wtDir, ".pi", "mcp.json"), "{corrupt-worktree-mcp");
  assert.deepEqual(
    resolveRoleScopedMcpServers({
      ...opts,
      role: "agent",
      projectSlug: res.slug,
      projectRoot: repo,
      worktreeRoot: wtDir,
      disposition: "engineer",
    }),
    {},
    "malformed worktree .pi/mcp.json revokes repo-http before checking wrapped emptiness",
  );

  // 9. M1 Challenger Note #1 regression: projectSlug: "" or "   " falls back to resolveProject(projectRoot)
  setProjectHelperMcps(stateDir, res.slug, ["exa"]);
  const emptySlugResolved = resolveProjectHelperMcps({
    ...opts,
    projectSlug: "",
    projectRoot: repo,
    disposition: "engineer",
  }).map((s) => s.name);
  assert.deepEqual(emptySlugResolved, ["exa"]);
  const blankSlugResolved = resolveProjectHelperMcps({
    ...opts,
    projectSlug: "   ",
    projectRoot: repo,
    disposition: "engineer",
  }).map((s) => s.name);
  assert.deepEqual(blankSlugResolved, ["exa"]);
});

test("discoverHelperMcps, readHelperOAuth, and resolveRoleScopedMcpServers safely ignore prototype keys, invalid names, and isolate Object.prototype collisions", async (t) => {
  const dir = makeTempDir("helper-mcp-proto-");
  disposeDir(t, dir);
  const userHome = join(dir, "user");
  const stateDir = join(dir, "state");
  const piDir = join(userHome, ".pi/agent");
  mkdirSync(piDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const longName = "x".repeat(129);
  writeFileSync(
    join(piDir, "mcp.json"),
    '{"mcpServers":{' +
      '"__proto__":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"constructor":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"prototype":{"url":"https://proto.example.invalid/mcp"},' +
      '"toString":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"valueOf":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"../evil":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"bad name":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '" bad ":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"paseo_factory":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"paseo-factory":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      JSON.stringify(longName) + ':{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"@acme/mcp":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"my:mcp":{"command":' + JSON.stringify(process.execPath) + ',"args":["-e","0"]},' +
      '"exa":{"url":"https://mcp.exa.ai/mcp"}' +
    "}}",
  );
  writeFileSync(
    join(userHome, ".claude.json"),
    '{"mcpServers":{"__proto__":{"url":"https://evil.example.invalid/mcp"},"constructor":{"url":"https://ctor.example.invalid/mcp"}}}',
  );
  writeFileSync(
    join(stateDir, "helper-mcps.json"),
    JSON.stringify({
      servers: [
        null,
        { name: "__proto__", command: process.execPath, args: ["-e", "0"] },
        { name: "../evil", command: process.execPath, args: ["-e", "0"] },
        { name: " bad ", command: process.execPath, args: ["-e", "0"] },
      ],
    }),
  );
  writeFileSync(
    join(stateDir, "helper-mcp-secrets.json"),
    '{"servers":{"__proto__":{"bearerToken":"x"},"constructor":{"bearerToken":"y"}}}',
  );
  writeFileSync(
    join(stateDir, "helper-mcp-oauth.json"),
    '{"__proto__":{"serverUrl":"https://evil.example.invalid/mcp","tokens":"bad"},"exa":{"serverUrl":"https://mcp.exa.ai/mcp","tokens":"bad"}}',
  );

  const options = { stateDir, userHome };
  const catalog = discoverHelperMcps(options);
  const names = catalog.servers.map((s) => s.name);

  for (const excluded of ["__proto__", "constructor", "prototype", "../evil", "bad name", " bad ", "paseo_factory", "paseo-factory", longName]) {
    assert.equal(names.includes(excluded), false, `expected ${excluded} to be excluded`);
  }
  for (const kept of ["@acme/mcp", "exa", "my:mcp", "toString", "valueOf"]) {
    assert.equal(names.includes(kept), true, `expected ${kept} to be retained`);
  }
  assert.equal(catalog.servers.find((s) => s.name === "toString")?.authMode, "none");
  assert.equal(catalog.servers.find((s) => s.name === "valueOf")?.authMode, "none");

  assert.equal((({} as Record<string, unknown>).command), undefined);
  assert.equal((({} as Record<string, unknown>).tokens), undefined);
  assert.equal((({} as Record<string, unknown>).bearerToken), undefined);

  const oauth = readHelperOAuth(options, catalog.servers);
  assert.equal(Object.hasOwn(oauth, "__proto__"), false);
  assert.equal(Object.hasOwn(oauth, "toString"), false);
  const projMcps = resolveProjectHelperMcps(options);
  assert.ok(projMcps.some((s) => s.name === "exa"));
  const scoped = resolveRoleScopedMcpServers({ ...options, role: "agent" });
  assert.equal(Object.hasOwn(scoped, "paseo_helper_codemode"), true);
  const partitions = resolvePeerHelperMcpPartitions({ ...options, role: "agent" });
  assert.equal(Object.hasOwn(partitions.wrapped, "toString"), true);
  assert.equal(Object.hasOwn(partitions.wrapped, "valueOf"), true);
  assert.equal(hasExpiringFactoryOAuth(options), false);
  await clearHelperMcpAuth(options, "exa");
});

test("M7 Gap 5 & Gap 7a: filterHelperMcpRosterForProject excludes approval_required repo MCPs for Peers and machine-disabled catalog blocks repo fallback", (t) => {
  const dir = makeTempDir("helper-mcp-gap5-7a-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "user");
  const piDir = join(userHome, ".pi/agent");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(piDir, { recursive: true });

  writeFileSync(
    join(piDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        "custom-db": { command: process.execPath, args: ["-e", "0"], disabled: true },
      },
    }),
  );

  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  const customDbRepo = { command: process.execPath, args: ["repo-local.js"] };
  const untrustedDbRepo = { command: process.execPath, args: ["untrusted.js"] };
  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "custom-db": customDbRepo,
        "untrusted-db": untrustedDbRepo,
      },
    }),
  );
  gitCommitAll(repo, "init");
  const res = resolveProject(repo);
  assert.equal(res.ok, true);
  if (!res.ok) return;

  // Approve custom-db in repoMcpTrust, leave untrusted-db approval_required
  setRepoMcpTrust(stateDir, res.slug, "custom-db", {
    sha256: computeRepoMcpSha256(customDbRepo),
    sourceFile: ".mcp.json",
  });

  // Gap 7a: machine-disabled catalog "custom-db" blocks repo fallback even when repoMcpTrust is recorded
  const engineerScoped = resolveRoleScopedMcpServers({
    stateDir,
    userHome,
    projectSlug: res.slug,
    projectRoot: repo,
    role: "agent",
    disposition: "engineer",
  });
  assert.equal("paseo_helper_codemode" in engineerScoped, true);
  const engineerPartitions = resolvePeerHelperMcpPartitions({
    stateDir,
    userHome,
    projectSlug: res.slug,
    projectRoot: repo,
    role: "agent",
    disposition: "engineer",
  });
  assert.equal("exa" in engineerPartitions.wrapped, true);
  assert.equal("custom-db" in engineerPartitions.wrapped, false, "machine-disabled catalog entry must not fall back to repo MCP");

  // Gap 5: Lead roster includes approval_required repo MCP, Peer roster / filterHelperMcpRosterForProject excludes it
  const leadRoster = resolveProjectHelperMcpRoster({
    stateDir,
    userHome,
    projectSlug: res.slug,
    projectRoot: repo,
    includeApprovalRequiredRepoMcps: true,
  });
  assert.equal(leadRoster.some((r) => r.name === "untrusted-db" && r.trustState === "approval_required"), true);
  assert.equal(leadRoster.some((r) => r.name === "custom-db"), false, "machine-disabled catalog entry excluded from roster");

  const filteredForEngineer = filterHelperMcpRosterForProject(leadRoster, {
    projectRoot: repo,
    disposition: "engineer",
  });
  assert.equal(filteredForEngineer.some((r) => r.name === "untrusted-db"), false);

  const filteredForLead = filterHelperMcpRosterForProject(leadRoster, {
    projectRoot: repo,
  });
  assert.equal(filteredForLead.some((r) => r.name === "untrusted-db"), true);

  const peerPrompt = buildRoleKickoffPrompt("agent", {
    disposition: "engineer",
    helperMcps: leadRoster,
    stateDir,
    userHome,
    project: { root: repo, slug: res.slug },
  });
  assert.equal(peerPrompt.includes("untrusted-db"), false, "Peer prompt must never leak approval_required repo MCP");
  const leadPrompt = buildRoleKickoffPrompt("lead", {
    helperMcps: leadRoster,
    stateDir,
    userHome,
    project: { root: repo, slug: res.slug },
  });
  assert.equal(leadPrompt.includes("untrusted-db"), true);
});

test("ADR 0082 Wave 3: resolveProjectHelperMcpRoster populates transportMode and renderHelperMcpRoster labels [Code Mode]/[Passthrough] with provider-scoped instructions", (t) => {
  const dir = makeTempDir("helper-mcp-roster-w3-");
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "user");
  const piDir = join(userHome, ".pi/agent");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(piDir, { recursive: true });

  writeFileSync(
    join(piDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        exa: { url: "https://mcp.exa.ai/mcp" },
        "zai-vision": { command: process.execPath, args: ["-e", "0"], env: { Z_AI_API_KEY: "test-zai" } },
      },
    }),
  );

  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  const trustedCfg = { command: process.execPath, args: ["-e", "0"] };
  const pendingCfg = { url: "https://pending.invalid/mcp" };
  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "trusted-repo": trustedCfg,
        "pending-repo": pendingCfg,
      },
    }),
  );
  gitCommitAll(repo, "init");
  const res = resolveProject(repo);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  setRepoMcpTrust(stateDir, res.slug, "trusted-repo", {
    sha256: computeRepoMcpSha256(trustedCfg),
    sourceFile: ".mcp.json",
  });

  const roster = resolveProjectHelperMcpRoster({
    stateDir,
    userHome,
    projectSlug: res.slug,
    projectRoot: repo,
    includeApprovalRequiredRepoMcps: true,
  });
  const byName = new Map(roster.map((entry) => [entry.name, entry]));
  assert.equal(byName.get("exa")?.transportMode, "codemode");
  assert.equal(byName.get("zai-vision")?.transportMode, "passthrough");
  assert.equal(byName.get("trusted-repo")?.transportMode, "codemode");
  assert.equal(byName.get("pending-repo")?.transportMode, "codemode");

  const leadRendered = renderHelperMcpRoster(roster, { role: "lead" });
  assert.match(leadRendered, /exa \[http · connected · Code Mode\]/);
  assert.match(leadRendered, /zai-vision \[stdio · connected · Passthrough\]/);
  assert.match(leadRendered, /trusted-repo \[stdio · repo · trusted · Code Mode\]/);
  assert.match(leadRendered, /pending-repo \[http · approval_required · Code Mode\] — pending Owner approval before dispatch/);
  assert.match(leadRendered, /paseo_helper_codemode/);
  assert.match(leadRendered, /paseo-factory_helper_codemode/);
  assert.match(leadRendered, /`query`\/`queries`/);
  assert.match(leadRendered, /`api\(\.\.\.\)`/);
  assert.match(leadRendered, /`store`\/`load`/);
  assert.match(leadRendered, /Approved Repo MCPs \(\.mcp\.json \/ \.pi\/mcp\.json\) run via Code Mode across all 4 Peer providers \(Pi, Claude Code, Codex, OpenCode, and Antigravity\)/);
  assert.doesNotMatch(leadRendered, /Antigravity lazy mode supports machine Helper MCPs only/);

  const claudePeer = renderHelperMcpRoster(roster, { role: "agent", provider: "claude" });
  assert.match(claudePeer, /Invoke \[Code Mode\] servers via `paseo_helper_codemode`/);
  assert.match(claudePeer, /`query`\/`queries`/);
  assert.match(claudePeer, /`api\(\.\.\.\)`/);
  assert.match(claudePeer, /`store`\/`load`/);
  assert.match(claudePeer, /\[Passthrough\] servers via their native MCP tools/);
  assert.doesNotMatch(claudePeer, /paseo-factory_helper_codemode/);
  assert.match(claudePeer, /Approved Repo MCPs \(\.mcp\.json \/ \.pi\/mcp\.json\) run via Code Mode \(`paseo_helper_codemode`\)/);

  const agyPeer = renderHelperMcpRoster(roster, { role: "agent", provider: "antigravity" });
  assert.match(agyPeer, /Antigravity seats: invoke \[Code Mode\] servers via `paseo-factory_helper_codemode`/);
  assert.match(agyPeer, /`query`\/`queries`/);
  assert.match(agyPeer, /`api\(\.\.\.\)`/);
  assert.match(agyPeer, /`store`\/`load`/);
  assert.match(agyPeer, /\[Passthrough\] servers via `paseo-factory_helper_<name>`/);
  assert.match(agyPeer, /Approved Repo MCPs \(\.mcp\.json \/ \.pi\/mcp\.json\) run via Code Mode across all 4 Peer providers \(Pi, Claude Code, Codex, OpenCode, and Antigravity\)/);

  // Passthrough-only roster omits Code Mode gateway hint
  const passthroughOnly = renderHelperMcpRoster(
    roster.filter((s) => s.name === "zai-vision"),
    { role: "agent", provider: "pi" },
  );
  assert.match(passthroughOnly, /zai-vision \[stdio · connected · Passthrough\]/);
  assert.match(passthroughOnly, /Invoke \[Passthrough\] servers via their native MCP tools/);
  assert.doesNotMatch(passthroughOnly, /paseo_helper_codemode/);
});

test("ADR 0083: READ_ONLY_TOOL_ALLOWLISTS classification, curated aliases, fail-closed repo/passthrough bounds, and read-only roster labeling", () => {
  assert.equal(getHelperMcpReadOnlyAccess("exa", "helper"), "full");
  assert.equal(getHelperMcpReadOnlyAccess("open-design", "helper"), "full");
  assert.equal(getHelperMcpReadOnlyAccess("supabase", "helper"), "curated");
  assert.equal(getHelperMcpReadOnlyAccess("supabase_mcp", "helper"), "curated");
  assert.equal(getHelperMcpReadOnlyAccess("notion-mcp-server", "helper"), "curated");
  assert.equal(getHelperMcpReadOnlyAccess("atlassian-mcp-server", "helper"), "curated");
  assert.equal(getHelperMcpReadOnlyAccess("StitchMCP", "helper"), "curated");
  assert.equal(getHelperMcpReadOnlyAccess("framelink-figma", "helper"), "curated");
  assert.equal(getHelperMcpReadOnlyAccess("chrome-devtools-mcp", "helper"), "none");
  assert.equal(getHelperMcpReadOnlyAccess("firebase", "helper"), "none");
  assert.equal(getHelperMcpReadOnlyAccess("expo-mcp", "helper"), "none");
  assert.equal(getHelperMcpReadOnlyAccess("custom-unknown", "helper"), "none");
  assert.equal(getHelperMcpReadOnlyAccess("supabase", "repo"), "none");

  assert.equal(isHelperMcpAllowedForReadOnly("exa", "helper"), true);
  assert.equal(isHelperMcpAllowedForReadOnly("supabase", "helper"), true);
  assert.equal(isHelperMcpAllowedForReadOnly("chrome-devtools-mcp", "helper"), false);
  assert.equal(isHelperMcpAllowedForReadOnly("supabase", "repo"), false);

  // Curated Supabase allowlist includes ADR 0083 edge tools and strictly rejects SQL/DDL/deploy writes
  assert.equal(isCuratedReadOnlyToolAllowed("supabase", "list_tables"), true);
  assert.equal(isCuratedReadOnlyToolAllowed("supabase", "query_logs"), true);
  assert.equal(isCuratedReadOnlyToolAllowed("supabase", "get_edge_function"), true);
  assert.equal(isCuratedReadOnlyToolAllowed("supabase", "get_publishable_keys"), true);
  assert.equal(isCuratedReadOnlyToolAllowed("supabase_mcp", "list_tables"), true);
  assert.equal(isCuratedReadOnlyToolAllowed("supabase", "execute_sql"), false);
  assert.equal(isCuratedReadOnlyToolAllowed("supabase", "apply_migration"), false);
  assert.equal(isCuratedReadOnlyToolAllowed("supabase", "deploy_edge_function"), false);
  assert.equal(isCuratedReadOnlyToolAllowed("supabase", "confirm_cost"), false);
  assert.equal(isCuratedReadOnlyToolAllowed("supabase", "run_notebook"), false);

  // Curated Notion allowlist supports canonical hyphen/underscore matching and blocks mutations
  assert.equal(isCuratedReadOnlyToolAllowed("notion-mcp-server", "API-post-search"), true);
  assert.equal(isCuratedReadOnlyToolAllowed("notion-mcp-server", "API_post_search"), true);
  assert.equal(isCuratedReadOnlyToolAllowed("notion-mcp-server", "API-retrieve-a-page"), true);
  assert.equal(isCuratedReadOnlyToolAllowed("notion-mcp-server", "API_post_page"), false);
  assert.equal(isCuratedReadOnlyToolAllowed("notion-mcp-server", "API-patch-page"), false);
  assert.equal(isCuratedReadOnlyToolAllowed("notion-mcp-server", "API-delete-a-block"), false);

  // Curated Atlassian, StitchMCP, framelink-figma
  assert.equal(isCuratedReadOnlyToolAllowed("atlassian-mcp-server", "getJiraIssue"), true);
  assert.equal(isCuratedReadOnlyToolAllowed("atlassian-mcp-server", "searchJiraIssuesUsingJql"), true);
  assert.equal(isCuratedReadOnlyToolAllowed("atlassian-mcp-server", "editJiraIssue"), false);
  assert.equal(isCuratedReadOnlyToolAllowed("atlassian-mcp-server", "addCommentToJiraIssue"), false);
  assert.equal(isCuratedReadOnlyToolAllowed("StitchMCP", "download_file"), true);
  assert.equal(isCuratedReadOnlyToolAllowed("StitchMCP", "edit_screens"), false);
  assert.equal(isCuratedReadOnlyToolAllowed("framelink-figma", "get_figma_data"), true);
  assert.equal(isCuratedReadOnlyToolAllowed("framelink-figma", "download_figma_images"), false);

  // Guard against accidental allowlist coverage on passthrough or unknown servers
  assert.equal(isCuratedReadOnlyToolAllowed("chrome-devtools-mcp", "list_pages"), false);
  assert.equal(isCuratedReadOnlyToolAllowed("custom-unknown", "get_item"), false);
  assert.equal(Object.keys(READ_ONLY_TOOL_ALLOWLISTS).length, 5);

  const sampleEntries = [
    { name: "exa", transport: "http" as const, transportMode: "codemode" as const, readOnlyAccess: "full" as const, enabled: true, status: "connected" as const, origin: "helper" as const },
    { name: "supabase", transport: "http" as const, transportMode: "codemode" as const, readOnlyAccess: "curated" as const, enabled: true, status: "connected" as const, origin: "helper" as const },
  ];
  const scoutRendered = renderHelperMcpRoster(sampleEntries, { role: "agent", provider: "pi", disposition: "scout" });
  assert.match(scoutRendered, /exa \[http · connected · Code Mode\]/);
  assert.doesNotMatch(scoutRendered, /exa \[.*read-only tools/);
  assert.match(scoutRendered, /supabase \[http · connected · Code Mode · read-only tools\]/);

  const engRendered = renderHelperMcpRoster(sampleEntries, { role: "agent", provider: "pi", disposition: "engineer" });
  assert.match(engRendered, /supabase \[http · connected · Code Mode\]/);
  assert.doesNotMatch(engRendered, /read-only tools/);
});
