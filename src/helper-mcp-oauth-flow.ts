/** Independent Factory-owned OAuth 2.1 DCR + PKCE loopback flow (ADR 0076). */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import {
  discoverHelperMcps,
  discoverOAuthMetadata,
  readHelperOAuth,
  saveFactoryOAuthBundle,
  type HelperMcpOptions,
  type HelperMcpServerEntry,
} from "./helper-mcp-sync.ts";

export type HelperOAuthFlowState = "pending" | "completed" | "failed" | "cancelled";

export interface HelperOAuthFlowHandle {
  sessionId: string;
  serverName: string;
  authUrl: string;
  redirectUri: string;
  waitForCompletion(): Promise<{ ok: true; servers: HelperMcpServerEntry[] } | { ok: false; error: string }>;
  cancel(): void;
}

export interface HelperOAuthSessionSnapshot {
  sessionId: string;
  serverName: string;
  state: HelperOAuthFlowState;
  error?: string;
  servers?: HelperMcpServerEntry[];
}

interface SessionRecord {
  sessionId: string;
  key: string;
  serverName: string;
  state: HelperOAuthFlowState;
  error?: string;
  servers?: HelperMcpServerEntry[];
  server: Server;
  timer: ReturnType<typeof setTimeout>;
  resolveWait: (result: { ok: true; servers: HelperMcpServerEntry[] } | { ok: false; error: string }) => void;
  waitPromise: Promise<{ ok: true; servers: HelperMcpServerEntry[] } | { ok: false; error: string }>;
}

const activeSessions = new Map<string, SessionRecord>();

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function htmlPage(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:520px;margin:64px auto;padding:0 20px;color:#111;line-height:1.5}h1{font-size:20px}p{color:#444}</style></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></body></html>`;
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function registerClient(
  registrationEndpoint: string,
  redirectUri: string,
): Promise<{ clientId: string; clientSecret?: string }> {
  for (const authMethod of ["none", "client_secret_post"] as const) {
    const res = await fetch(registrationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_name: "paseo-factory",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: authMethod,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const doc = (await res.json()) as Record<string, unknown>;
      if (typeof doc.client_id === "string" && doc.client_id.trim()) {
        return {
          clientId: doc.client_id.trim(),
          ...(typeof doc.client_secret === "string" && doc.client_secret.trim() ? { clientSecret: doc.client_secret.trim() } : {}),
        };
      }
    }
    if (res.status < 400 || res.status >= 500) {
      throw new Error(`OAuth dynamic client registration failed (HTTP ${res.status})`);
    }
  }
  throw new Error("OAuth dynamic client registration was rejected — use Set Token instead");
}

function finishSession(
  record: SessionRecord,
  nextState: Exclude<HelperOAuthFlowState, "pending">,
  payload: { servers?: HelperMcpServerEntry[]; error?: string },
): void {
  if (record.state !== "pending") return;
  record.state = nextState;
  record.servers = payload.servers;
  record.error = payload.error;
  clearTimeout(record.timer);
  try { record.server.close(); } catch { /* Already closed. */ }
  if (nextState === "completed" && payload.servers) {
    record.resolveWait({ ok: true, servers: payload.servers });
  } else {
    record.resolveWait({ ok: false, error: payload.error ?? "OAuth sign-in did not complete" });
  }
}

export async function startFactoryOAuthFlow(
  options: HelperMcpOptions & { serverName: string; timeoutMs?: number },
): Promise<HelperOAuthFlowHandle> {
  const { serverName } = options;
  const target = discoverHelperMcps(options).servers.find(s => s.name === serverName);
  if (!target) throw new Error(`Unknown Helper MCP server: ${serverName}`);
  if (target.transport !== "http" || !target.url) {
    throw new Error("OAuth sign-in is only supported for HTTP Helper MCP servers");
  }

  const metadata = await discoverOAuthMetadata(target.url);
  if (!metadata.authorizationEndpoint || !metadata.tokenEndpoint) {
    throw new Error(`Server "${serverName}" does not advertise OAuth endpoints — use Set Token instead`);
  }

  const sessionKey = `${options.stateDir}::${serverName}`;
  for (const existing of activeSessions.values()) {
    if (existing.key === sessionKey && existing.state === "pending") {
      finishSession(existing, "cancelled", { error: "Superseded by a new OAuth sign-in attempt" });
    }
  }

  let resolveWait!: (result: { ok: true; servers: HelperMcpServerEntry[] } | { ok: false; error: string }) => void;
  const waitPromise = new Promise<{ ok: true; servers: HelperMcpServerEntry[] } | { ok: false; error: string }>(resolve => {
    resolveWait = resolve;
  });

  const expectedState = randomBytes(16).toString("hex");
  const { verifier, challenge } = pkcePair();
  const sessionId = randomUUID();
  let clientId = "";
  let clientSecret: string | undefined;
  let redirectUri = "";

  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    const record = activeSessions.get(sessionId);
    if (!record || record.state !== "pending") {
      res.writeHead(410, { "Content-Type": "text/html; charset=utf-8" });
      res.end(htmlPage("Session Closed", "This authentication session is no longer active."));
      return;
    }

    const oauthError = reqUrl.searchParams.get("error");
    const oauthErrorDesc = reqUrl.searchParams.get("error_description");
    if (oauthError) {
      const detail = oauthErrorDesc ? `${oauthError}: ${oauthErrorDesc}` : oauthError;
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(htmlPage("Sign-in Failed", detail));
      finishSession(record, "failed", { error: `OAuth authorization failed (${detail})` });
      return;
    }

    const returnedState = reqUrl.searchParams.get("state");
    const code = reqUrl.searchParams.get("code");
    if (returnedState !== expectedState || !code) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(htmlPage("Invalid Callback", "Missing authorization code or state mismatch."));
      finishSession(record, "failed", { error: "OAuth callback state mismatch or missing authorization code" });
      return;
    }

    try {
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      });
      if (clientSecret) body.set("client_secret", clientSecret);
      const tokenRes = await fetch(metadata.tokenEndpoint!, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body,
        signal: AbortSignal.timeout(8000),
      });
      if (!tokenRes.ok) {
        let detail = `HTTP ${tokenRes.status}`;
        try {
          const errDoc = (await tokenRes.json()) as Record<string, unknown>;
          if (typeof errDoc.error === "string" && errDoc.error.trim()) {
            detail = typeof errDoc.error_description === "string" && errDoc.error_description.trim()
              ? `${errDoc.error}: ${errDoc.error_description}`
              : errDoc.error;
          }
        } catch { /* Ignore non-JSON error bodies. */ }
        throw new Error(`OAuth token exchange failed (${detail})`);
      }
      const tokenDoc = (await tokenRes.json()) as Record<string, unknown>;
      if (typeof tokenDoc.access_token !== "string" || !tokenDoc.access_token) {
        throw new Error("OAuth token response did not include an access_token");
      }
      const saved = await saveFactoryOAuthBundle({ ...options, probe: true }, serverName, {
        serverUrl: target.url!,
        tokenUrl: metadata.tokenEndpoint,
        clientInfo: {
          clientId,
          ...(clientSecret ? { clientSecret } : {}),
          redirectUris: [redirectUri],
        },
        tokens: {
          accessToken: tokenDoc.access_token,
          ...(typeof tokenDoc.refresh_token === "string" && tokenDoc.refresh_token ? { refreshToken: tokenDoc.refresh_token } : {}),
          ...(typeof tokenDoc.expires_in === "number" ? { expiresAt: Math.floor(Date.now() / 1000) + tokenDoc.expires_in } : {}),
        },
      });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(htmlPage("Authentication Complete", `Connected "${serverName}" to Paseo Factory. You can close this tab.`));
      finishSession(record, "completed", { servers: saved.servers });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
      res.end(htmlPage("Authentication Failed", message));
      finishSession(record, "failed", { error: message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    try { server.close(); } catch { /* Ignore close failure. */ }
    throw new Error("Could not bind localhost OAuth callback server");
  }
  redirectUri = `http://127.0.0.1:${addr.port}/callback`;

  try {
    if (metadata.registrationEndpoint) {
      const reg = await registerClient(metadata.registrationEndpoint, redirectUri);
      clientId = reg.clientId;
      clientSecret = reg.clientSecret;
    } else {
      const existing = readHelperOAuth(options, [target])[serverName];
      if (existing?.origin === "factory" && existing.clientInfo?.clientId) {
        clientId = existing.clientInfo.clientId;
        clientSecret = existing.clientInfo.clientSecret;
      } else {
        throw new Error(`Server "${serverName}" does not advertise OAuth dynamic registration — use Set Token instead`);
      }
    }
  } catch (error) {
    try { server.close(); } catch { /* Ignore close failure. */ }
    throw error;
  }

  const authUrlObj = new URL(metadata.authorizationEndpoint);
  authUrlObj.searchParams.set("response_type", "code");
  authUrlObj.searchParams.set("client_id", clientId);
  authUrlObj.searchParams.set("redirect_uri", redirectUri);
  authUrlObj.searchParams.set("code_challenge", challenge);
  authUrlObj.searchParams.set("code_challenge_method", "S256");
  authUrlObj.searchParams.set("state", expectedState);

  const timeoutMs = options.timeoutMs ?? 300_000;
  const timer = setTimeout(() => {
    const record = activeSessions.get(sessionId);
    if (record) finishSession(record, "failed", { error: "OAuth sign-in timed out before browser callback completed" });
  }, timeoutMs);
  timer.unref?.();

  const record: SessionRecord = {
    sessionId,
    key: sessionKey,
    serverName,
    state: "pending",
    server,
    timer,
    resolveWait,
    waitPromise,
  };
  activeSessions.set(sessionId, record);

  return {
    sessionId,
    serverName,
    authUrl: authUrlObj.toString(),
    redirectUri,
    waitForCompletion: () => waitPromise,
    cancel: () => finishSession(record, "cancelled", { error: "OAuth sign-in cancelled" }),
  };
}

export function getFactoryOAuthSession(sessionId: string): HelperOAuthSessionSnapshot | undefined {
  const record = activeSessions.get(sessionId);
  if (!record) return undefined;
  return {
    sessionId: record.sessionId,
    serverName: record.serverName,
    state: record.state,
    ...(record.error ? { error: record.error } : {}),
    ...(record.servers ? { servers: record.servers } : {}),
  };
}

export function cancelAllFactoryOAuthFlows(): void {
  for (const record of activeSessions.values()) {
    if (record.state === "pending") {
      finishSession(record, "cancelled", { error: "OAuth sign-in cancelled on shutdown" });
    }
  }
}
