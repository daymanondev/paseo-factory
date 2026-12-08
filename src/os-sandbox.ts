/**
 * Host OS network-isolation capability probing and spawn wrapper for the
 * Code Mode runner (ADR 0082). Pure Node — zero `import.meta` usage so
 * `plugin/server/*` CJS bundles stay clean.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

export type OsSandboxKind = "sandbox-exec" | "bwrap" | "unshare" | "none";

export interface OsNetworkSandboxStatus {
  supported: boolean;
  kind: OsSandboxKind;
  detail?: string;
}

export interface OsNetworkSandboxProbeResult extends OsNetworkSandboxStatus {
  binaryPath?: string;
}

export interface ProbeOsSandboxOptions {
  platform?: NodeJS.Platform;
  nodePath?: string;
  envPath?: string;
  exists?: (path: string) => boolean;
  isExecutable?: (path: string) => boolean;
  execProbe?: (command: string, args: string[]) => { ok: boolean; error?: string };
}

const DARWIN_SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";
const DARWIN_SANDBOX_PROFILE = "(version 1)(allow default)(deny network*)";
export const MAX_RUNNER_OLD_SPACE_MB = 192;

let cachedDefaultProbe: OsNetworkSandboxProbeResult | undefined;

function isElectronBinary(execPath: string): boolean {
  return /Paseo Helper/i.test(execPath) || /electron/i.test(execPath) || process.versions.electron !== undefined;
}

function defaultIsExecutable(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function defaultExecProbe(nodePath: string, command: string, args: string[]): { ok: boolean; error?: string } {
  try {
    const res = spawnSync(command, args, {
      env: isElectronBinary(nodePath) ? { ELECTRON_RUN_AS_NODE: "1" } : {},
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 5_000,
    });
    if (res.error) {
      return { ok: false, error: res.error.message };
    }
    if (res.status !== 0) {
      const stderr = typeof res.stderr === "string" ? res.stderr.trim() : "";
      return { ok: false, error: stderr !== "" ? stderr : `exit code ${res.status ?? "unknown"}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function findExecutable(
  binaryName: string,
  envPath: string,
  checkExecutable: (path: string) => boolean,
): string | undefined {
  const pathDirs = envPath
    .split(delimiter === ";" ? /[:;]/ : delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  const dirs = [...new Set([...pathDirs, "/usr/bin", "/bin", "/usr/local/bin"])];
  for (const dir of dirs) {
    const candidate = join(dir, binaryName);
    if (checkExecutable(candidate)) return candidate;
  }
  return undefined;
}

function runProbe(options?: ProbeOsSandboxOptions): OsNetworkSandboxProbeResult {
  const platform = options?.platform ?? process.platform;
  const nodePath = options?.nodePath ?? process.execPath;
  const envPath = options?.envPath ?? process.env.PATH ?? "";
  const existsFn = options?.exists;
  const execCheckFn = options?.isExecutable ?? (existsFn ? existsFn : defaultIsExecutable);
  const checkExecutable = (candidate: string): boolean => {
    if (existsFn && !existsFn(candidate)) return false;
    return execCheckFn(candidate);
  };
  const execProbe =
    options?.execProbe ?? ((command: string, args: string[]) => defaultExecProbe(nodePath, command, args));
  const probeNodeArgs = [
    "--permission",
    "--disable-proto=delete",
    `--max-old-space-size=${MAX_RUNNER_OLD_SPACE_MB}`,
    "-e",
    "0",
  ];

  if (platform === "darwin") {
    if (!checkExecutable(DARWIN_SANDBOX_EXEC_PATH)) {
      return {
        supported: false,
        kind: "none",
        detail: `${DARWIN_SANDBOX_EXEC_PATH} is missing or not executable on this macOS host.`,
      };
    }
    const probe = execProbe(DARWIN_SANDBOX_EXEC_PATH, [
      "-p",
      DARWIN_SANDBOX_PROFILE,
      nodePath,
      ...probeNodeArgs,
    ]);
    if (probe.ok) {
      return {
        supported: true,
        kind: "sandbox-exec",
        binaryPath: DARWIN_SANDBOX_EXEC_PATH,
      };
    }
    return {
      supported: false,
      kind: "none",
      detail: `${DARWIN_SANDBOX_EXEC_PATH} probe with --permission failed: ${probe.error ?? "unknown error"}`,
    };
  }

  if (platform === "linux") {
    const bwrapPath = findExecutable("bwrap", envPath, checkExecutable);
    if (bwrapPath) {
      const bwrapProbe = execProbe(bwrapPath, [
        "--unshare-net",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--",
        nodePath,
        ...probeNodeArgs,
      ]);
      if (bwrapProbe.ok) {
        return {
          supported: true,
          kind: "bwrap",
          binaryPath: bwrapPath,
        };
      }
    }

    const unsharePath = findExecutable("unshare", envPath, checkExecutable);
    if (unsharePath) {
      const unshareProbe = execProbe(unsharePath, ["-rn", "--", nodePath, ...probeNodeArgs]);
      if (unshareProbe.ok) {
        return {
          supported: true,
          kind: "unshare",
          binaryPath: unsharePath,
        };
      }
    }

    return {
      supported: false,
      kind: "none",
      detail: "Neither bwrap (--unshare-net) nor unshare (-rn) is usable on this Linux host",
    };
  }

  return {
    supported: false,
    kind: "none",
    detail: `OS network isolation is unsupported on ${platform}; helper_execute fails closed until a cross-platform QuickJS WASM runner is available.`,
  };
}

export function probeOsNetworkSandbox(options?: ProbeOsSandboxOptions): OsNetworkSandboxProbeResult {
  if (options !== undefined) {
    return runProbe(options);
  }
  if (cachedDefaultProbe === undefined) {
    cachedDefaultProbe = runProbe();
  }
  return cachedDefaultProbe;
}

export function toPublicOsSandboxStatus(probe: OsNetworkSandboxProbeResult): OsNetworkSandboxStatus {
  return {
    supported: probe.supported,
    kind: probe.kind,
    ...(probe.detail ? { detail: probe.detail } : {}),
  };
}

export function buildOsNetworkIsolatedSpawn(
  probe: OsNetworkSandboxProbeResult,
  nodePath: string,
  nodeArgs: readonly string[],
): { command: string; args: string[] } {
  if (!probe.supported || probe.kind === "none") {
    throw new Error(
      probe.detail ??
        "OS network isolation is unavailable; refusing unsandboxed Code Mode runner execution.",
    );
  }
  if (probe.kind === "sandbox-exec") {
    return {
      command: probe.binaryPath ?? DARWIN_SANDBOX_EXEC_PATH,
      args: ["-p", DARWIN_SANDBOX_PROFILE, nodePath, ...nodeArgs],
    };
  }
  if (probe.kind === "bwrap") {
    if (!probe.binaryPath) {
      throw new Error("Missing bwrap binary path for OS network isolation.");
    }
    return {
      command: probe.binaryPath,
      args: [
        "--unshare-net",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--",
        nodePath,
        ...nodeArgs,
      ],
    };
  }
  if (!probe.binaryPath) {
    throw new Error("Missing unshare binary path for OS network isolation.");
  }
  return {
    command: probe.binaryPath,
    args: ["-rn", "--", nodePath, ...nodeArgs],
  };
}
