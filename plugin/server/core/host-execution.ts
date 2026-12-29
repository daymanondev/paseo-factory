/**
 * ADR 0106. One reservation per boot, shared by all Factory processes.
 * Only the holder may remove it. A lost holder leaves the machine fenced.
 */
import { randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import {
  existsSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export type HostWork = "gate" | "store" | "helper" | "peer" | "release";
interface Reservation {
  id: string;
  owner: number;
  kind: HostWork;
  created: string;
}
export interface Execution {
  readonly env: Record<string, string>;
  scanDescendants(): void;
  afterDrain(cleanup: () => void): void;
  track(pid: number | undefined, group?: boolean): void;
}
let boot: string | undefined;
function directory() {
  // Never depend on $HOME, TMPDIR, a checkout, seat, daemon or Project.
  if (!boot) {
    const id =
      process.platform === "darwin"
        ? execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", timeout: 2000 }).trim()
        : process.platform === "linux"
          ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
          : "";
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw Error("Cannot identify the host boot. Execution refused.");
    boot = id.toLowerCase();
  }
  const shared = process.platform === "darwin" ? "/Users/Shared" : "/var/tmp";
  return join(shared, "paseo-factory-host-v1-" + boot);
}
export const machine = { directory };

function syncDir(dir: string) {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw e;
  }
}
function read(path: string): Reservation | undefined {
  try {
    if (!lstatSync(path).isFile()) throw Error("Unexpected host execution record");
    const row = JSON.parse(readFileSync(path, "utf8"));
    if (typeof row?.id !== "string" || !Number.isSafeInteger(row.owner) || row.owner <= 0)
      throw Error("Invalid host execution record");
    return row;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
}

function blocked(dir: string, row: Reservation) {
  return !alive(row.owner) || existsSync(join(dir, "blocked-" + row.id));
}

export function hostExecutionStatus() {
  const active = read(join(machine.directory(), "active"));
  if (!active) return { status: "idle" as const };
  return {
    status: !blocked(machine.directory(), active) ? ("running" as const) : ("quarantined" as const),
    kind: active.kind,
    owner: active.owner,
    created: active.created,
  };
}

function first(dir: string, ticket: string) {
  for (const name of readdirSync(dir).filter((n) => n.startsWith("wait-") && n < ticket)) {
    const row = read(join(dir, name));
    // A dead waiter owns no execution. Never reap or overwrite an active record.
    if (row && alive(row.owner)) return false;
  }
  return true;
}

export async function withHostExecution<T>(
  kind: HostWork,
  run: (job: Execution) => Promise<T>,
  options: {
    cancelled?: () => boolean;
    onWait?: () => void;
    onCancel?: () => T;
  } = {},
): Promise<T> {
  const dir = machine.directory();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw Error("Host execution directory belongs to another account or is unsafe. Execution refused.");
  const row: Reservation = { kind, id: randomUUID(), owner: process.pid, created: new Date().toISOString() };
  const active = join(dir, "active");
  const temp = join(dir, "pending-" + row.id);
  // Monotonic across local processes. Random suffixes break simultaneous ties.
  const ticket = "wait-" + process.hrtime.bigint().toString().padStart(24, "0") + "-" + row.id;
  const waiting = join(dir, ticket);
  writeFileSync(temp, JSON.stringify(row), { flag: "wx", mode: 0o600, flush: true });
  try {
    linkSync(temp, waiting);
  } finally {
    unlinkSync(temp);
  }
  let acquired = false;
  let notified = false;
  try {
    while (!acquired) {
      if (options.cancelled?.()) {
        if (options.onCancel) return options.onCancel();
        throw Error("Host execution cancelled before launch");
      }
      const owner = read(active);
      if (owner && blocked(dir, owner)) {
        throw Error(
          "Host execution quarantined after runner loss. Do not retry until prior jobs are stopped. Reboot the execution host for safe recovery.",
        );
      }
      if (!owner && first(dir, ticket)) {
        try {
          linkSync(waiting, active);
          acquired = true;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        }
      }
      if (!acquired) {
        if (!notified) options.onWait?.();
        notified = true;
        await sleep(45);
      }
    }
    syncDir(dir);
  } finally {
    unlinkSync(waiting);
  }
  const targets = new Set<number>();
  const roots = new Set<string>();
  const cleanups: Array<() => void> = [];
  let scan = false;
  const job: Execution = {
    afterDrain(cleanup) {
      cleanups.push(cleanup);
    },
    scanDescendants() {
      scan = true;
    },
    env: { PASEO_FACTORY_EXECUTION: row.id },
    track(pid, group = false) {
      if (pid !== undefined) {
        targets.add(pid);
        if (group) targets.add(-pid);
        // Allow package subprocesses to reuse only their own execution.
        // A daemon can parent several unrelated agent processes.
        const root = join(dir, `root-${row.id}-${pid}`);
        if (!roots.has(root)) {
          linkSync(active, root);
          roots.add(root);
        }
      }
    },
  };
  try {
    return await run(job);
  } finally {
    // Never release on a timeout, a change of Lead or a process signal alone.
    try {
      if (scan || targets.size) await drain(targets, row.id);
      for (const cleanup of cleanups) cleanup();
      for (const root of roots) unlinkSync(root);
    } catch {
      writeFileSync(join(dir, "blocked-" + row.id), "Unverified cleanup", { flag: "wx", mode: 0o600, flush: true });
      throw Error(
        "Host execution quarantined. Could not verify child cleanup. Reboot the execution host for safe recovery.",
      );
    }
    if (read(active)?.id !== row.id) throw Error("Lost host execution reservation");
    unlinkSync(active);
    syncDir(dir);
  }
}

// A new session evades kill(-pgid, 0). Check for inherited execution markers
// too. Never log process arguments or environment, including in errors.
const inspectProcesses = promisify(execFile);
async function childExists(targets: Set<number>, id: string) {
  const uid = String(process.getuid!());
  const args =
    process.platform === "darwin"
      ? ["-Eww", "-U", uid, "-o", "pid=,pgid=,stat=,command="]
      : ["eww", "-u", uid, "-o", "pid=,pgid=,stat=,args="];
  const probe = randomUUID();
  const { stdout: output } = await inspectProcesses("/bin/ps", args, {
    timeout: 3000,
    maxBuffer: 64 * 1024 * 1024,
    env: { PASEO_FACTORY_OBSERVE: probe },
    encoding: "buffer",
  });
  if (!output.includes("PASEO_FACTORY_OBSERVE=" + probe)) throw Error("Cannot inspect child environment");
  if (output.includes("PASEO_FACTORY_EXECUTION=" + id)) return true;
  for (const line of output.toString("utf8").split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line);
    if (match && !match[3]!.startsWith("Z") && (targets.has(Number(match[1])) || targets.has(-Number(match[2]))))
      return true;
  }
  return false;
}
async function drain(targets: Set<number>, id: string) {
  const start = performance.now();
  while (await childExists(targets, id)) {
    if (performance.now() - start >= 5000) throw Error("Unconfirmed cleanup");
    await sleep(80);
  }
}

// An environment string alone must never bypass admission. A nested package
// invocation must also descend from the current, live host reservation owner.
export function insideHostExecution() {
  const id = process.env.PASEO_FACTORY_EXECUTION;
  if (!id) return false;
  const dir = machine.directory();
  const row = read(join(dir, "active"));
  if (!row || row.id !== id || blocked(dir, row)) return false;
  let pid = process.pid;
  let tracked = false;
  for (let i = 0; i < 64 && pid > 1; i++) {
    if (pid === row.owner) {
      if (tracked && read(join(dir, "active"))?.id === id) return true;
      break;
    }
    if (read(join(dir, `root-${row.id}-${pid}`))?.id === id) tracked = true;
    pid = Number(
      execFileSync("/bin/ps", ["-p", String(pid), "-o", "ppid="], { encoding: "utf8", timeout: 1500 }).trim(),
    );
  }
  throw Error("Refusing an inherited execution marker outside the active process tree");
}
