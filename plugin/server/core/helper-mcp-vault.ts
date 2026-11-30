/** Private vault projection: static credentials replicate safely; rotating OAuth refresh tokens stay local (ADR 0039, ADR 0076). */
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { readHelperJson as read, writeHelperJson as write } from "./helper-mcp-store.ts";
import {
  discoverHelperMcps,
  hasStaticOverride,
  helperMcpSecretsPath,
  helperOAuthPath,
  materializeHelperOAuth,
  readHelperMcpSecrets,
  readHelperOAuth,
  type HelperMcpOptions,
  type HelperMcpServerEntry,
  type HelperMcpStaticSecret,
  type HelperOAuthBundle,
} from "./helper-mcp-sync.ts";

export function collectHelperMcpVault(options: HelperMcpOptions, runtime: string): void {
  const servers = discoverHelperMcps(options).servers.filter(server => server.enabled && server.vaultSync);
  if (servers.length === 0 && !existsSync(join(runtime, "config/helper-mcps.json")) && !existsSync(join(runtime, "secrets/shared/mcp-oauth.json"))) return;
  const fields: Record<string, Partial<HelperMcpServerEntry>> = {};
  const sanitized = servers.map(server => {
    const copy = { ...server }, secret: Partial<HelperMcpServerEntry> = {};
    for (const key of ["env", "headers", "auth"] as const) if (copy[key]) { Object.assign(secret, { [key]: copy[key] }); delete copy[key]; }
    if (server.env) copy.env = Object.fromEntries(Object.keys(server.env).map(key => [key, ""]));
    if (copy.url) {
      try {
        const url = new URL(copy.url);
        if (url.search || url.username || url.password) { secret.url = copy.url; url.search = ""; url.username = ""; url.password = ""; copy.url = url.toString(); }
      } catch { /* Invalid endpoints remain visible as unreachable and never prevent vault sync. */ }
    }
    if (copy.args?.some(arg => /key|token|secret|password/i.test(arg))) { secret.args = copy.args; copy.args = []; }
    fields[server.name] = secret;
    return copy;
  });

  const localStatic = readHelperMcpSecrets(options.stateDir);
  const staticSecrets: Record<string, HelperMcpStaticSecret> = {};
  for (const server of servers) {
    if (hasStaticOverride(localStatic[server.name])) {
      staticSecrets[server.name] = localStatic[server.name];
    }
  }

  // ADR 0076 Static-Only Rule: never replicate rotating OAuth refresh tokens or borrowed host tokens.
  const oauth: Record<string, HelperOAuthBundle> = {};
  for (const [name, bundle] of Object.entries(readHelperOAuth(options, servers))) {
    if (bundle.origin !== "factory" || bundle.tokens.refreshToken) continue;
    oauth[name] = bundle;
  }

  write(join(runtime, "config/helper-mcps.json"), { servers: sanitized });
  write(join(runtime, "secrets/shared/mcp-oauth.json"), {
    oauth,
    fields,
    ...(Object.keys(staticSecrets).length ? { staticSecrets } : {}),
  });
}

export function hydrateHelperMcpVault(options: HelperMcpOptions, runtime: string, overwrite: boolean): void {
  const configPath = join(runtime, "config/helper-mcps.json");
  if (!existsSync(configPath)) return;
  const config = read(configPath, true), secrets = read(join(runtime, "secrets/shared/mcp-oauth.json"), true);
  const stored = read(join(options.stateDir, "helper-mcps.json"), true);
  const overrides = { ...stored.overrides }, targets = { ...stored.targets }, vaultSync = { ...stored.vaultSync };
  const local = discoverHelperMcps(options).servers;
  const byName = new Map(local.map(s => [s.name, s]));
  for (const server of config.servers ?? []) {
    if (overwrite || typeof overrides[server.name] !== "boolean") overrides[server.name] = true;
    if (overwrite || typeof vaultSync[server.name] !== "boolean") vaultSync[server.name] = true;
    if (Array.isArray(server.targetProviders) && (overwrite || !Array.isArray(targets[server.name]))) targets[server.name] = server.targetProviders;
    const remote = { ...server, ...secrets.fields?.[server.name], enabled: overrides[server.name], vaultSync: vaultSync[server.name], sources: [...new Set([...(server.sources ?? []), "vault"])] };
    const existing = byName.get(server.name);
    if (!overwrite && existing) {
      const merged = { ...existing, sources: [...new Set([...existing.sources, ...remote.sources])] };
      for (const key of ["env", "headers"] as const) {
        const values = { ...existing[key] };
        for (const [name, value] of Object.entries(remote[key] ?? {})) if (!values[name]?.trim()) values[name] = value as string;
        if (Object.keys(values).length) merged[key] = values;
      }
      byName.set(server.name, merged);
    } else byName.set(server.name, remote);
  }
  write(join(options.stateDir, "helper-mcps.json"), { ...stored, servers: [...byName.values()], overrides, targets, vaultSync });

  const localStatic = readHelperMcpSecrets(options.stateDir, true);
  const peerHome = options.roleHome ?? join(options.stateDir, "pi-agent/agent");
  let staticChanged = false;
  for (const [name, remoteSecret] of Object.entries((secrets.staticSecrets ?? {}) as Record<string, HelperMcpStaticSecret>)) {
    if (overrides[name] !== true || !hasStaticOverride(remoteSecret)) continue;
    if (overwrite || !hasStaticOverride(localStatic[name])) {
      localStatic[name] = remoteSecret;
      staticChanged = true;
      rmSync(dirname(helperOAuthPath(peerHome, name)), { recursive: true, force: true });
    }
  }
  if (staticChanged) {
    write(helperMcpSecretsPath(options.stateDir), { servers: localStatic });
  }

  const bundles = readHelperOAuth(options, discoverHelperMcps(options).servers.filter(s => s.enabled));
  for (const [name, remote] of Object.entries(secrets.oauth ?? {}) as Array<[string, HelperOAuthBundle]>) {
    if (overrides[name] !== true) continue;
    // Never hydrate rotating OAuth grants with refreshToken across machines.
    if (remote?.tokens?.refreshToken) continue;
    if (!bundles[name] || (remote.tokens.expiresAt ?? 0) > (bundles[name].tokens.expiresAt ?? 0)) {
      bundles[name] = { ...remote, origin: remote.origin ?? "factory" };
    }
  }
  materializeHelperOAuth(options, bundles);
}
