/**
 * Antigravity (`agy`) plugin auto-provisioner (v0.0.26, ADR 0016 §3; ADR 0067):
 * On Paseo `<0.17.1`, `paseo-factory` omits `config.mcpServers` on `antigravity`
 * sessions and provisions `<agyPluginsDir>/paseo-factory/{plugin.json,mcp_config.json,hooks.json}`.
 * On Paseo `>=0.17.1` (`perSessionMcp: true`), `paseo_factory` and Helper MCPs
 * ride per-session `config.mcpServers`, so `provisionAgyPlugin` keeps `plugin.json`
 * and `hooks.json` (`PreToolUse` fence) fresh while removing stale `mcp_config.json`.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolvePeerHelperMcpPartitions } from "./helper-mcp-sync.ts";
import { isElectronNodeBinary } from "./pi-home.ts";

export const AGY_HELPER_CODEMODE_KEY = "helper_codemode";
export const AGY_HELPER_CODEMODE_SERVER_NAME = "paseo-factory_helper_codemode";

export interface ProvisionAgyPluginOptions {
  stateDir: string;
  /**
   * Optional override for `~/.gemini/config/plugins`. Defaults to
   * `process.env.PASEO_FACTORY_AGY_PLUGINS_DIR`, `<userHome>/.gemini/config/plugins`,
   * or `<stateDir>/agy-plugins` when `stateDir` sits inside an OS temp dir.
   */
  agyPluginsDir?: string;
  userHome?: string;
  nodePath?: string;
  pluginDir?: string;
  /**
   * When true (Paseo `>=0.17.1`), `paseo_factory` is attached per-session via
   * `config.mcpServers`, so `mcp_config.json` is omitted and any stale copy removed.
   */
  perSessionMcp?: boolean;
}

function isTempDirPath(p: string): boolean {
  const resolved = resolve(p);
  const sysTmp = resolve(tmpdir());
  return (
    resolved.startsWith(`${sysTmp}/`) ||
    resolved.startsWith("/tmp/") ||
    resolved.startsWith("/private/tmp/") ||
    resolved.startsWith("/var/folders/") ||
    resolved.startsWith("/private/var/folders/")
  );
}

function defaultRepoBinDir(): string {
  try {
    const here = dirname(new URL(import.meta.url).pathname);
    const candidate1 = resolve(here, "../plugin/bin");
    if (existsSync(candidate1)) return candidate1;
    const candidate2 = resolve(here, "../../bin");
    if (existsSync(candidate2)) return candidate2;
  } catch {
    // ignore URL resolution errors (e.g. CJS bundle where import.meta is {})
  }
  return "";
}

function resolveNewestManagedCheckout(recordedPath: string, paseoHome?: string): string {
  const homes = paseoHome ? [paseoHome] : [resolve(recordedPath, "../../../..")];
  for (const home of homes) {
    const managedRoot = join(home, "plugins", "paseo-factory");
    const rel = relative(managedRoot, recordedPath);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
    const parts = rel.split(sep);
    const subpath = parts.slice(1).join(sep);
    let entries;
    try {
      entries = readdirSync(managedRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    let bestPath: string | undefined;
    let bestMtime = -1;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const versionDir = join(managedRoot, entry.name);
      const candidate = subpath !== "" ? join(versionDir, subpath) : versionDir;
      if (!existsSync(candidate)) continue;
      let mtime = 0;
      try {
        mtime = Math.max(statSync(versionDir).mtimeMs, statSync(candidate).mtimeMs);
      } catch {
        continue;
      }
      if (mtime > bestMtime || (mtime === bestMtime && candidate !== recordedPath)) {
        bestMtime = mtime;
        bestPath = candidate;
      }
    }
    if (bestPath !== undefined) return bestPath;
  }
  return recordedPath;
}

function resolvePluginBinDir(stateDir: string, pluginDir?: string): string {
  if (pluginDir !== undefined) {
    const resolved = resolveNewestManagedCheckout(pluginDir);
    if (existsSync(join(resolved, "bin"))) {
      return join(resolved, "bin");
    }
  }
  const configCandidates = [
    resolve(stateDir, "../..", "config.json"),
    join(homedir(), ".paseo-factory", "config.json"),
    join(homedir(), ".paseo", "config.json"),
  ];
  for (const configPath of configCandidates) {
    try {
      if (!existsSync(configPath)) continue;
      const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
        plugins?: Record<string, { path?: unknown }>;
      };
      const recordedPath = cfg.plugins?.["paseo-factory"]?.path;
      if (typeof recordedPath === "string") {
        const resolved = resolveNewestManagedCheckout(recordedPath, dirname(configPath));
        if (existsSync(join(resolved, "bin"))) {
          return join(resolved, "bin");
        }
      }
    } catch {
      // ignore unreadable config.json
    }
  }
  const stagedRuntimeBin = join(stateDir, "runtime-bin");
  if (existsSync(join(stagedRuntimeBin, "bridge.mjs"))) {
    return stagedRuntimeBin;
  }
  return defaultRepoBinDir();
}

const RELATIVE_MJS_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']\.\/([\w.-]+\.mjs)["']/g;

/**
 * The entry files that exist in `sourceBinDir` plus every `./<name>.mjs` they
 * import (static or dynamic), transitively — what must sit beside a staged
 * copy for it to load. Missing imports are skipped (the copy cannot invent them).
 */
export function factoryBinImportClosure(sourceBinDir: string, entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (seen.has(name)) continue;
    let text: string;
    try { text = readFileSync(join(sourceBinDir, name), "utf8"); } catch { continue; }
    seen.add(name);
    for (const match of text.matchAll(RELATIVE_MJS_IMPORT)) queue.push(match[1]!);
  }
  return [...seen];
}

export function ensureFactoryBinScripts(stateDir: string, pluginDir?: string): {
  bridgeBinPath: string;
  agyHookBinPath: string;
  helperCodemodeBinPath: string;
} {
  const binDir = join(stateDir, "bin");
  mkdirSync(binDir, { recursive: true });
  const sourceBinDir = resolvePluginBinDir(stateDir, pluginDir);

  const bridgeBinPath = join(binDir, "bridge.mjs");
  const agyHookBinPath = join(binDir, "agy-pre-tool-hook.mjs");
  const helperCodemodeBinPath = join(stateDir, "runtime-bin", "helper-codemode.mjs");

  if (sourceBinDir !== "") {
    // Both staged binaries plus every sibling module they import, transitively
    // (v0.8.4): a hand-kept list missed `project.mjs` / `worktree-policy.mjs`
    // when the bridge started importing them (v0.6.1), so every seat started
    // since then got a bridge that died on load — no `paseo_factory` MCP tools.
    for (const name of factoryBinImportClosure(sourceBinDir, ["bridge.mjs", "agy-pre-tool-hook.mjs"])) {
      const dest = join(binDir, name);
      copyFileSync(join(sourceBinDir, name), dest);
      chmodSync(dest, 0o755);
    }
    const stagedRuntimeBin = join(stateDir, "runtime-bin");
    if (resolve(sourceBinDir) !== resolve(stagedRuntimeBin)) {
      try {
        const mjsFiles = readdirSync(sourceBinDir).filter((name) => name.endsWith(".mjs"));
        if (mjsFiles.length > 0) {
          mkdirSync(stagedRuntimeBin, { recursive: true });
          for (const name of mjsFiles) {
            const srcFile = join(sourceBinDir, name);
            const destFile = join(stagedRuntimeBin, name);
            copyFileSync(srcFile, destFile);
            chmodSync(destFile, 0o755);
          }
        }
      } catch {
        // ignore if sourceBinDir is not listable
      }
    }
  }
  return { bridgeBinPath, agyHookBinPath, helperCodemodeBinPath };
}

export function resolveAgyPluginsDir(options: ProvisionAgyPluginOptions): string {
  if (typeof options.agyPluginsDir === "string" && options.agyPluginsDir.trim() !== "") {
    return options.agyPluginsDir.trim();
  }
  const envDir = process.env.PASEO_FACTORY_AGY_PLUGINS_DIR;
  if (typeof envDir === "string" && envDir.trim() !== "") {
    return envDir.trim();
  }
  if (typeof options.userHome === "string" && options.userHome.trim() !== "") {
    return join(options.userHome.trim(), ".gemini", "config", "plugins");
  }
  if (isTempDirPath(options.stateDir)) {
    return join(options.stateDir, "agy-plugins");
  }
  return join(homedir(), ".gemini", "config", "plugins");
}

export function agyHelperMcpKey(name: string): string {
  return `helper_${name.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

export function agyHelperMcpServerName(name: string): string {
  return `paseo-factory_${agyHelperMcpKey(name)}`;
}

export function provisionAgyPlugin(options: ProvisionAgyPluginOptions): string {
  const nodePath = options.nodePath ?? process.execPath;
  const { bridgeBinPath, agyHookBinPath, helperCodemodeBinPath } = ensureFactoryBinScripts(options.stateDir, options.pluginDir);
  const pluginsRoot = resolveAgyPluginsDir(options);
  const pluginDir = join(pluginsRoot, "paseo-factory");
  mkdirSync(pluginDir, { recursive: true });

  const pluginJson = {
    name: "paseo-factory",
    version: "0.0.26",
    description: "Role-scoped MCP bridge and PreToolUse execution fence for paseo-factory seats on Antigravity (agy)",
  };
  const mcpServers: Record<string, unknown> = {
    paseo_factory: {
      command: nodePath,
      args: [bridgeBinPath, "--state-dir", options.stateDir],
      // Paseo Desktop's execPath is an Electron helper — bridge.mjs must run
      // in Node mode (v0.0.27, ADR 0017 §2).
      ...(isElectronNodeBinary(nodePath) ? { env: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
    },
  };
  if (!options.perSessionMcp) {
    mcpServers[AGY_HELPER_CODEMODE_KEY] = {
      command: nodePath,
      args: [helperCodemodeBinPath, "--state-dir", options.stateDir],
      ...(isElectronNodeBinary(nodePath) ? { env: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
    };
    try {
      const { passthrough } = resolvePeerHelperMcpPartitions({
        stateDir: options.stateDir,
        userHome: options.userHome,
        role: "agent",
        provider: "antigravity",
      });
      for (const [name, rawEntry] of Object.entries(passthrough)) {
        const raw = rawEntry as Record<string, unknown>;
        const key = agyHelperMcpKey(name);
        if (typeof raw.url === "string") {
          mcpServers[key] = {
            serverUrl: raw.url,
            ...(raw.headers && typeof raw.headers === "object" ? { headers: raw.headers } : {}),
          };
        } else if (typeof raw.command === "string") {
          mcpServers[key] = {
            command: raw.command,
            ...(Array.isArray(raw.args) ? { args: raw.args } : {}),
            ...(raw.env && typeof raw.env === "object" ? { env: raw.env } : {}),
          };
        }
      }
    } catch {
      // Never let Helper MCP discovery block provisioning paseo_factory and helper_codemode.
    }
  }
  const mcpConfigJson = { mcpServers };
  const quoted = (s: string) => (/\s/.test(s) ? `"${s}"` : s);
  // Plain Node starts the hook; it can launch an Electron binary in Node mode on every OS.
  const hookLauncher = join(pluginDir, "hook-launcher.cjs");
  writeFileSync(hookLauncher, `const { spawnSync } = require('node:child_process');\nconst r = spawnSync(${JSON.stringify(nodePath)}, [${JSON.stringify(agyHookBinPath)}], { stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });\nif (r.error) { console.error(r.error.message); process.exit(1); }\nprocess.exit(r.status ?? 1);\n`);
  const hooksJson = {
    hooks: {
      PreToolUse: [
        {
          matcher: ".*",
          hooks: [
            {
              type: "command",
              // The hook is a Node script too — under Paseo Desktop it runs the
              // same Electron binary in Node mode.
              command: `node ${quoted(hookLauncher)}`,
            },
          ],
        },
      ],
    },
  };

  const mcpConfigPath = join(pluginDir, "mcp_config.json");
  writeFileSync(join(pluginDir, "plugin.json"), `${JSON.stringify(pluginJson, null, 2)}\n`);
  if (options.perSessionMcp) {
    rmSync(mcpConfigPath, { force: true });
  } else {
    writeFileSync(mcpConfigPath, `${JSON.stringify(mcpConfigJson, null, 2)}\n`, { mode: 0o600 });
    chmodSync(mcpConfigPath, 0o600);
  }
  writeFileSync(join(pluginDir, "hooks.json"), `${JSON.stringify(hooksJson, null, 2)}\n`);
  return pluginDir;
}
