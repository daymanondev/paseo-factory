/** Owner CLI handlers for `factory helper-mcp` (ADR 0076). */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { provisionAgyPlugin } from "./agy-home.ts";
import { startFactoryOAuthFlow } from "./helper-mcp-oauth-flow.ts";
import {
  clearHelperMcpAuth,
  discoverHelperMcps,
  helperMcpRoster,
  setHelperMcpStaticToken,
  syncHelperMcps,
  type HelperMcpServerEntry,
} from "./helper-mcp-sync.ts";

export interface HelperMcpCliContext {
  stateDir: string;
  userHome?: string;
}

function formatServerLine(server: HelperMcpServerEntry): string {
  const scope = server.enabled ? server.status : "local-only";
  const auth = server.transport === "http" ? ` · auth:${server.authMode}` : "";
  const detail = server.statusDetail ? ` — ${server.statusDetail}` : "";
  const warn = server.vaultWarning ? `\n  warning: ${server.vaultWarning}` : "";
  return `${server.name} [${server.transport} · ${scope}${auth}]${detail}${warn}`;
}

async function readStdinToken(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error("Provide --token-env <VAR> or pipe the token on stdin (e.g. printf '%s' \"$TOKEN\" | factory helper-mcp set-token <name> --stdin)");
  }
  return readFileSync(0, "utf8").trim();
}

function openBrowserBestEffort(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : null;
  if (!cmd) return;
  try {
    const child = spawn(cmd, [url], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch { /* Non-fatal; URL is already printed to stdout. */ }
}

const CLI_USAGE = `usage: factory [--home <paseoHome>] helper-mcp <subcommand>
  list [--json]
  check [--json]
  set-token <name> [--token-env <VAR> | --stdin] [--no-probe] [--json]
  login <name> [--no-open]
  clear-auth <name> [--json]`;

export async function helperMcpCommand(argv: string[], context: HelperMcpCliContext): Promise<number> {
  const subcommand = argv[0];
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    console.log(CLI_USAGE);
    return 0;
  }
  const rest = argv.slice(1);
  const options = { stateDir: context.stateDir, userHome: context.userHome ?? homedir() };
  const syncAgy = () => {
    try { provisionAgyPlugin({ stateDir: options.stateDir, userHome: options.userHome }); } catch { /* Best-effort agy plugin sync. */ }
  };

  if (subcommand === "list") {
    const parsed = parseArgs({ args: rest, options: { json: { type: "boolean", default: false } }, allowPositionals: false });
    const catalog = discoverHelperMcps(options);
    if (parsed.values.json) {
      console.log(JSON.stringify({ ok: true, helperMcps: helperMcpRoster(catalog.servers) }, null, 2));
    } else {
      for (const server of catalog.servers) console.log(formatServerLine(server));
    }
    return 0;
  }

  if (subcommand === "check") {
    const parsed = parseArgs({ args: rest, options: { json: { type: "boolean", default: false } }, allowPositionals: false });
    const catalog = await syncHelperMcps({ ...options, probe: true });
    syncAgy();
    if (parsed.values.json) {
      console.log(JSON.stringify({ ok: true, helperMcps: helperMcpRoster(catalog.servers) }, null, 2));
    } else {
      for (const server of catalog.servers.filter(s => s.enabled)) console.log(formatServerLine(server));
    }
    return 0;
  }

  if (subcommand === "set-token") {
    const parsed = parseArgs({
      args: rest,
      options: {
        "token-env": { type: "string" },
        stdin: { type: "boolean", default: false },
        "no-probe": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const name = parsed.positionals[0];
    if (!name || parsed.positionals.length > 1) {
      console.error("helper-mcp set-token: <name> is required");
      return 2;
    }
    const envVar = parsed.values["token-env"];
    const bearerToken = envVar ? (process.env[envVar] ?? "").trim() : await readStdinToken();
    if (!bearerToken) {
      console.error(envVar ? `helper-mcp set-token: environment variable ${envVar} is empty or unset` : "helper-mcp set-token: token from stdin was empty");
      return 2;
    }
    const catalog = await setHelperMcpStaticToken(
      { ...options, probe: !parsed.values["no-probe"] },
      name,
      { bearerToken },
    );
    syncAgy();
    const updated = catalog.servers.find(s => s.name === name);
    if (parsed.values.json) {
      console.log(JSON.stringify({ ok: true, helperMcps: helperMcpRoster(catalog.servers) }, null, 2));
    } else if (updated) {
      console.log(formatServerLine(updated));
    }
    return 0;
  }

  if (subcommand === "clear-auth") {
    const parsed = parseArgs({ args: rest, options: { json: { type: "boolean", default: false } }, allowPositionals: true });
    const name = parsed.positionals[0];
    if (!name || parsed.positionals.length > 1) {
      console.error("helper-mcp clear-auth: <name> is required");
      return 2;
    }
    const catalog = await clearHelperMcpAuth(options, name);
    syncAgy();
    const updated = catalog.servers.find(s => s.name === name);
    if (parsed.values.json) {
      console.log(JSON.stringify({ ok: true, helperMcps: helperMcpRoster(catalog.servers) }, null, 2));
    } else if (updated) {
      console.log(formatServerLine(updated));
    }
    return 0;
  }

  if (subcommand === "login") {
    const parsed = parseArgs({
      args: rest,
      options: { "no-open": { type: "boolean", default: false } },
      allowPositionals: true,
    });
    const name = parsed.positionals[0];
    if (!name || parsed.positionals.length > 1) {
      console.error("helper-mcp login: <name> is required");
      return 2;
    }
    const handle = await startFactoryOAuthFlow({ ...options, serverName: name });
    console.log(`Open this URL to sign in (${name}): ${handle.authUrl}`);
    if (!parsed.values["no-open"]) openBrowserBestEffort(handle.authUrl);
    const result = await handle.waitForCompletion();
    if (!result.ok) {
      console.error(`helper-mcp login: ${result.error}`);
      return 2;
    }
    syncAgy();
    const updated = result.servers.find(s => s.name === name);
    if (updated) console.log(formatServerLine(updated));
    return 0;
  }

  console.error(`helper-mcp: unknown subcommand "${subcommand}"\n${CLI_USAGE}`);
  return 2;
}
