/** Private vault projection: static credentials replicate safely; rotating OAuth refresh tokens stay local (ADR 0039, ADR 0076). */
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { readHelperJson as read, writeHelperJson as write } from "./helper-mcp-store.ts";
import { isValidMcpName } from "./safe-id.ts";
import {
  assertContainedRuntimeWritableTarget,
  assertContainedStateWritableTarget,
  assertContainedSubpathEntry,
  prepareContainedRuntimeWritableFile,
} from "./vault-containment.ts";
import {
  discoverHelperMcps,
  hasStaticOverride,
  helperOAuthPath,
  materializeHelperOAuth,
  readHelperMcpSecrets,
  readHelperOAuth,
  type HelperMcpOptions,
  type HelperMcpServerEntry,
  type HelperMcpStaticSecret,
  type HelperMcpTargetProvider,
  type HelperOAuthBundle,
} from "./helper-mcp-sync.ts";

type ObjectMap = Record<string, any>;
const UNSAFE_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainRecord(value: unknown): value is ObjectMap {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ownGet<T>(record: unknown, key: string): T | undefined {
  return isPlainRecord(record) && Object.hasOwn(record, key) ? (record[key] as T) : undefined;
}

function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  if (UNSAFE_RECORD_KEYS.has(key)) return;
  Object.defineProperty(record, key, { value, enumerable: true, configurable: true, writable: true });
}

function copySafeRecord<T = unknown>(
  record: unknown,
  keyPredicate: (key: string) => boolean = (key) => !UNSAFE_RECORD_KEYS.has(key),
): Record<string, T> {
  const copy: Record<string, T> = {};
  if (!isPlainRecord(record)) return copy;
  for (const [key, value] of Object.entries(record)) {
    if (UNSAFE_RECORD_KEYS.has(key) || !keyPredicate(key)) continue;
    setOwn(copy, key, value as T);
  }
  return copy;
}

function sanitizeStaticSecret(raw: unknown): HelperMcpStaticSecret | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const cleaned: HelperMcpStaticSecret = {
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  };
  if (typeof raw.bearerToken === "string") {
    cleaned.bearerToken = raw.bearerToken;
  }
  if (isPlainRecord(raw.headers)) {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw.headers)) {
      if (UNSAFE_RECORD_KEYS.has(key) || typeof value !== "string") continue;
      setOwn(headers, key, value);
    }
    if (Object.keys(headers).length > 0) cleaned.headers = headers;
  }
  return cleaned;
}

function finiteExpiresAt(bundle: unknown): number {
  if (!isPlainRecord(bundle) || !isPlainRecord(bundle.tokens)) return 0;
  const expiresAt = bundle.tokens.expiresAt;
  return typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : 0;
}

export function collectHelperMcpVault(options: HelperMcpOptions, runtime: string): void {
  const existingConfig = assertContainedSubpathEntry(runtime, "vault-runtime", "config/helper-mcps.json", "file");
  const existingSecrets = assertContainedSubpathEntry(runtime, "vault-runtime", "secrets/shared/mcp-oauth.json", "file");
  const servers = discoverHelperMcps(options).servers.filter(
    server => isPlainRecord(server) && isValidMcpName(server.name) && server.enabled && server.vaultSync,
  );
  if (servers.length === 0 && existingConfig === null && existingSecrets === null) return;
  const fields: Record<string, Partial<HelperMcpServerEntry>> = {};
  const sanitized = servers.map(server => {
    const copy = copySafeRecord(server) as unknown as HelperMcpServerEntry;
    const secret: Partial<HelperMcpServerEntry> = {};
    for (const key of ["env", "headers", "auth"] as const) {
      if (copy[key]) {
        setOwn(secret as ObjectMap, key, copy[key]);
        delete copy[key];
      }
    }
    if (isPlainRecord(server.env)) {
      const blankEnv: Record<string, string> = {};
      for (const key of Object.keys(server.env)) {
        if (!UNSAFE_RECORD_KEYS.has(key)) setOwn(blankEnv, key, "");
      }
      copy.env = blankEnv;
    }
    if (typeof copy.url === "string" && copy.url) {
      try {
        const url = new URL(copy.url);
        if (url.search || url.username || url.password) { secret.url = copy.url; url.search = ""; url.username = ""; url.password = ""; copy.url = url.toString(); }
      } catch { /* Invalid endpoints remain visible as unreachable and never prevent vault sync. */ }
    }
    if (Array.isArray(copy.args) && copy.args.some(arg => typeof arg === "string" && /key|token|secret|password/i.test(arg))) {
      secret.args = copy.args;
      copy.args = [];
    }
    setOwn(fields, server.name, secret);
    return copy;
  });

  const localStatic = readHelperMcpSecrets(options.stateDir);
  const staticSecrets: Record<string, HelperMcpStaticSecret> = {};
  for (const server of servers) {
    const localSecret = ownGet<HelperMcpStaticSecret>(localStatic, server.name);
    const sanitizedSecret = sanitizeStaticSecret(localSecret);
    if (sanitizedSecret && hasStaticOverride(sanitizedSecret)) {
      setOwn(staticSecrets, server.name, sanitizedSecret);
    }
  }

  // ADR 0076 Static-Only Rule: never replicate rotating OAuth refresh tokens or borrowed host tokens.
  const oauth: Record<string, HelperOAuthBundle> = {};
  for (const [name, bundle] of Object.entries(readHelperOAuth(options, servers))) {
    if (!isValidMcpName(name) || !isPlainRecord(bundle) || !isPlainRecord(bundle.tokens)) continue;
    if (bundle.origin !== "factory" || bundle.tokens.refreshToken) continue;
    setOwn(oauth, name, bundle);
  }

  assertContainedRuntimeWritableTarget(runtime, "vault-runtime", "config/helper-mcps.json");
  assertContainedRuntimeWritableTarget(runtime, "vault-runtime", "secrets/shared/mcp-oauth.json");
  const configTarget = prepareContainedRuntimeWritableFile(runtime, "vault-runtime", "config/helper-mcps.json", 0o700);
  const secretsTarget = prepareContainedRuntimeWritableFile(runtime, "vault-runtime", "secrets/shared/mcp-oauth.json", 0o700);
  write(configTarget, { servers: sanitized });
  write(secretsTarget, {
    oauth,
    fields,
    ...(Object.keys(staticSecrets).length ? { staticSecrets } : {}),
  });
}

export function hydrateHelperMcpVault(options: HelperMcpOptions, runtime: string, overwrite: boolean): void {
  const configReal = assertContainedSubpathEntry(runtime, "vault-runtime", "config/helper-mcps.json", "file");
  const secretsReal = assertContainedSubpathEntry(runtime, "vault-runtime", "secrets/shared/mcp-oauth.json", "file");
  if (configReal === null) return;
  const stateConfigTarget = assertContainedStateWritableTarget(options.stateDir, "helper-mcps.json", "helper-mcps.json");
  const stateSecretsTarget = assertContainedStateWritableTarget(options.stateDir, "helper-mcp-secrets.json", "helper-mcp-secrets.json");
  assertContainedStateWritableTarget(options.stateDir, "helper-mcp-oauth.json", "helper-mcp-oauth.json");

  const config = read(configReal, true);
  const secrets = secretsReal !== null ? read(secretsReal, true) : {};
  const stored = read(stateConfigTarget, true);
  const overrides: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(copySafeRecord(stored.overrides, isValidMcpName))) {
    if (typeof v === "boolean") setOwn(overrides, k, v);
  }
  const targets: Record<string, HelperMcpTargetProvider[]> = {};
  for (const [k, v] of Object.entries(copySafeRecord(stored.targets, isValidMcpName))) {
    if (Array.isArray(v)) setOwn(targets, k, v.filter((p): p is HelperMcpTargetProvider => typeof p === "string"));
  }
  const vaultSync: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(copySafeRecord(stored.vaultSync, isValidMcpName))) {
    if (typeof v === "boolean") setOwn(vaultSync, k, v);
  }

  const local = discoverHelperMcps(options).servers;
  const byName = new Map(local.map(s => [s.name, s]));
  const remoteServers = Array.isArray(config.servers) ? config.servers : [];
  for (const server of remoteServers) {
    if (!isPlainRecord(server) || !isValidMcpName(server.name)) continue;
    if (overwrite || typeof ownGet<boolean>(overrides, server.name) !== "boolean") setOwn(overrides, server.name, true);
    if (overwrite || typeof ownGet<boolean>(vaultSync, server.name) !== "boolean") setOwn(vaultSync, server.name, true);
    if (Array.isArray(server.targetProviders) && (overwrite || !Array.isArray(ownGet(targets, server.name)))) {
      setOwn(targets, server.name, server.targetProviders.filter((p): p is HelperMcpTargetProvider => typeof p === "string"));
    }
    const rawFields = ownGet(secrets.fields, server.name);
    const safeFields = isPlainRecord(rawFields) ? copySafeRecord(rawFields) : {};
    const safeServer = copySafeRecord(server);
    const serverSources = Array.isArray(server.sources)
      ? server.sources.filter((s): s is HelperMcpServerEntry["sources"][number] => typeof s === "string")
      : [];
    const remote = {
      ...safeServer,
      ...safeFields,
      name: server.name,
      enabled: ownGet<boolean>(overrides, server.name),
      vaultSync: ownGet<boolean>(vaultSync, server.name),
      sources: [...new Set([...serverSources, "vault"])],
    } as HelperMcpServerEntry;
    for (const key of ["env", "headers"] as const) {
      const rawMap = ownGet(remote, key);
      if (isPlainRecord(rawMap)) {
        const cleanMap: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawMap)) {
          if (!UNSAFE_RECORD_KEYS.has(k) && typeof v === "string") setOwn(cleanMap, k, v);
        }
        setOwn(remote as ObjectMap, key, cleanMap);
      } else if (rawMap !== undefined) {
        delete (remote as ObjectMap)[key];
      }
    }
    if (isPlainRecord(remote.auth)) {
      setOwn(remote as ObjectMap, "auth", copySafeRecord(remote.auth));
    } else if (remote.auth !== undefined) {
      delete (remote as ObjectMap).auth;
    }

    const existing = byName.get(server.name);
    if (!overwrite && existing) {
      const existingSources = Array.isArray(existing.sources)
        ? existing.sources.filter((s): s is HelperMcpServerEntry["sources"][number] => typeof s === "string")
        : [];
      const merged = {
        ...copySafeRecord(existing),
        name: existing.name,
        sources: [...new Set([...existingSources, ...remote.sources])],
      } as HelperMcpServerEntry;
      for (const key of ["env", "headers"] as const) {
        const values = copySafeRecord<string>(existing[key], (k) => !UNSAFE_RECORD_KEYS.has(k));
        const remoteMap = ownGet<unknown>(remote, key);
        if (isPlainRecord(remoteMap)) {
          for (const [name, value] of Object.entries(remoteMap)) {
            if (UNSAFE_RECORD_KEYS.has(name) || typeof value !== "string") continue;
            const current = ownGet<string>(values, name);
            if (typeof current !== "string" || !current.trim()) setOwn(values, name, value);
          }
        }
        if (Object.keys(values).length) merged[key] = values;
      }
      byName.set(server.name, merged);
    } else {
      byName.set(server.name, remote);
    }
  }
  const nextStored = copySafeRecord(stored);
  if (isPlainRecord(nextStored.health)) {
    const cleanHealth: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(nextStored.health)) {
      if (isValidMcpName(k) && isPlainRecord(v)) setOwn(cleanHealth, k, copySafeRecord(v));
    }
    nextStored.health = cleanHealth;
  }
  write(stateConfigTarget, { ...nextStored, servers: [...byName.values()], overrides, targets, vaultSync });

  const localStatic = readHelperMcpSecrets(options.stateDir, true);
  const peerHome = options.roleHome ?? join(options.stateDir, "pi-agent/agent");
  let staticChanged = false;
  if (isPlainRecord(secrets.staticSecrets)) {
    for (const [name, remoteSecret] of Object.entries(secrets.staticSecrets)) {
      if (!isValidMcpName(name) || ownGet<boolean>(overrides, name) !== true) continue;
      const sanitizedSecret = sanitizeStaticSecret(remoteSecret);
      if (!sanitizedSecret || !hasStaticOverride(sanitizedSecret)) continue;
      const currentLocal = ownGet<HelperMcpStaticSecret>(localStatic, name);
      if (overwrite || !hasStaticOverride(currentLocal)) {
        setOwn(localStatic, name, sanitizedSecret);
        staticChanged = true;
        rmSync(dirname(helperOAuthPath(peerHome, name)), { recursive: true, force: true });
      }
    }
  }
  if (staticChanged) {
    write(stateSecretsTarget, { servers: localStatic });
  }

  const bundles = readHelperOAuth(options, discoverHelperMcps(options).servers.filter(s => s.enabled));
  if (isPlainRecord(secrets.oauth)) {
    for (const [name, remote] of Object.entries(secrets.oauth)) {
      if (!isValidMcpName(name) || !isPlainRecord(remote) || !isPlainRecord(remote.tokens)) continue;
      if (ownGet<boolean>(overrides, name) !== true) continue;
      // Never hydrate rotating OAuth grants with refreshToken across machines.
      if (remote.tokens.refreshToken) continue;
      const localBundle = ownGet<HelperOAuthBundle>(bundles, name);
      if (!localBundle || finiteExpiresAt(remote) > finiteExpiresAt(localBundle)) {
        const safeRemote = copySafeRecord(remote);
        const safeTokens = copySafeRecord(remote.tokens);
        setOwn(safeTokens, "accessToken", typeof remote.tokens.accessToken === "string" ? remote.tokens.accessToken : "");
        setOwn(bundles, name, {
          ...safeRemote,
          tokens: safeTokens,
          origin: remote.origin === "host" ? "host" : "factory",
        } as HelperOAuthBundle);
      }
    }
  }
  materializeHelperOAuth(options, bundles);
}
