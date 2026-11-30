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
  clearHelperMcpAuth,
  discoverHelperMcps,
  hasExpiringFactoryOAuth,
  helperMcpRoster,
  helperMcpSecretsPath,
  helperOAuthPath,
  resolveRoleScopedMcpServers,
  saveFactoryOAuthBundle,
  setHelperMcpEnabled,
  setHelperMcpStaticToken,
  syncHelperMcps,
} from "../src/helper-mcp-sync.ts";
import { disposeDir, makeTempDir, repoRoot } from "./helpers.ts";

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

  const scoped = resolveRoleScopedMcpServers({ ...options, role: "agent" }) as Record<string, { headers?: Record<string, string> }>;
  assert.equal(scoped.supabase?.headers?.Authorization, `Bearer ${pat}`);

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

  const peerTokens = JSON.parse(readFileSync(helperOAuthPath(join(stateDir, "pi-agent/agent"), "supa"), "utf8"));
  assert.equal(peerTokens.tokens.accessToken, "fresh-factory-access");
  assert.equal(peerTokens.tokens.refreshToken, undefined);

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

test("ADR 0076 (v0.30.1): provisionAgyPlugin provisions lazy Helper MCPs with static token at 0o600 and removes mcp_config.json when perSessionMcp is true", async (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const userHome = join(dir, "user");
  const pi = join(userHome, ".pi/agent");
  mkdirSync(pi, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  writeFileSync(join(pi, "mcp.json"), JSON.stringify({ mcpServers: { supabase: { url: "https://mcp.supabase.com/mcp" } } }));
  await setHelperMcpStaticToken({ stateDir, userHome, probe: false }, "supabase", { bearerToken: "sbp_agy_static_123" });

  const pluginDir = provisionAgyPlugin({ stateDir, userHome });
  const mcpConfigPath = join(pluginDir, "mcp_config.json");
  assert.equal(existsSync(mcpConfigPath), true);
  assert.equal(statSync(mcpConfigPath).mode & 0o777, 0o600);
  const cfg = JSON.parse(readFileSync(mcpConfigPath, "utf8"));
  assert.ok(cfg.mcpServers.paseo_factory);
  const key = agyHelperMcpKey("supabase");
  assert.equal(key, "helper_supabase");
  assert.equal(agyHelperMcpServerName("supabase"), "paseo-factory_helper_supabase");
  assert.equal(cfg.mcpServers[key].serverUrl, "https://mcp.supabase.com/mcp");
  assert.equal(cfg.mcpServers[key].headers.Authorization, "Bearer sbp_agy_static_123");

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
        helper_supabase: { serverUrl: "https://mcp.supabase.com/mcp", headers: { Authorization: "Bearer sbp_x" } },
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
    const direct = callHook(seat, "paseo-factory_helper_supabase");
    assert.equal(direct.decision, "deny");
    assert.match(direct.reason ?? "", /Peer-only/i);

    const alias = callHook(seat, "supabase_mcp");
    assert.equal(alias.decision, "deny");
    assert.match(alias.reason ?? "", /Peer-only/i);
  }

  for (const legacy of ["supabase", "supabase_mcp"]) {
    const peerRedirect = callHook("agent", legacy);
    assert.equal(peerRedirect.decision, "deny");
    assert.match(peerRedirect.reason ?? "", /paseo-factory_helper_supabase/);
  }

  const peerAllowed = callHook("agent", "paseo-factory_helper_supabase");
  assert.equal(peerAllowed.decision, "allow");
});
