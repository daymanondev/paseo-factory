import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const STRIPPED_ENV_PREFIX =
  /^(PASEO_|FACTORY_|PI_|CLAUDE_|CODEX_|GEMINI_|OPENCODE_|OMP_|XDG_|ASC_|GPLAY_|APPLE_TEAM_ID)/;

const STRIPPED_GIT_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_COMMON_DIR",
  "GIT_EXEC_PATH",
];

const LANE_NAMES = ["supervisor", "lead", "worker", "watch", "freshEyes"];
const DEFAULT_LANE = "pi/zcode/glm-5.3";
const moduleCache = new Map();
const clientBundleCache = new Map();
const clientModuleCache = new Map();

export function nodePath() {
  return process.execPath;
}

export function stateDirFor(paseoHome) {
  return join(paseoHome, "plugin-state", "paseo-factory");
}

export function spoolRootFor(stateDir) {
  return join(stateDir, "spool");
}

function isFactoryBinPathSegment(segment) {
  const normalized = segment.replace(/\\/g, "/").replace(/\/+$/, "");
  return (
    normalized.endsWith("/plugin-state/paseo-factory/bin") ||
    normalized.endsWith("/owner-bin")
  );
}

export function sanitizedEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (STRIPPED_ENV_PREFIX.test(key)) {
      delete env[key];
    }
  }
  for (const key of STRIPPED_GIT_ENV_KEYS) {
    delete env[key];
  }

  const nodeDir = dirname(nodePath());
  const rawPath = env.PATH ?? "";
  const filteredSegments = rawPath
    .split(delimiter)
    .filter((segment) => segment !== "" && !isFactoryBinPathSegment(segment));
  const deduped = filteredSegments.filter((segment) => segment !== nodeDir);
  env.PATH = [nodeDir, ...deduped].join(delimiter);
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

export async function createE2ESandbox(t, options = {}) {
  const rootDir = await realpath(
    await mkdtemp(join(tmpdir(), options.prefix ?? "e2e-adr0080-")),
  );
  const homeDir = join(rootDir, "home");
  const paseoHome = join(rootDir, "paseo-home");
  const stateDir = stateDirFor(paseoHome);
  const workspaceDir = join(rootDir, "workspace");
  const gitConfigFile = join(rootDir, "gitconfig");
  const xdgConfigHome = join(rootDir, "xdg-config");
  const xdgDataHome = join(rootDir, "xdg-data");
  const xdgStateHome = join(rootDir, "xdg-state");
  const xdgCacheHome = join(rootDir, "xdg-cache");

  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(paseoHome, { recursive: true }),
    options.createStateDir !== false ? mkdir(stateDir, { recursive: true }) : Promise.resolve(),
    options.createWorkspaceDir !== false ? mkdir(workspaceDir, { recursive: true }) : Promise.resolve(),
    mkdir(xdgConfigHome, { recursive: true }),
    mkdir(xdgDataHome, { recursive: true }),
    mkdir(xdgStateHome, { recursive: true }),
    mkdir(xdgCacheHome, { recursive: true }),
    writeFile(gitConfigFile, "", "utf8"),
  ]);

  const env = sanitizedEnv({
    HOME: homeDir,
    USERPROFILE: homeDir,
    PASEO_HOME: paseoHome,
    XDG_CONFIG_HOME: xdgConfigHome,
    XDG_DATA_HOME: xdgDataHome,
    XDG_STATE_HOME: xdgStateHome,
    XDG_CACHE_HOME: xdgCacheHome,
    GIT_CONFIG_GLOBAL: gitConfigFile,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...(options.extraEnv ?? options.env ?? {}),
  });

  const cleanup = async () => {
    await rm(rootDir, { recursive: true, force: true });
  };
  t?.after(cleanup);

  return {
    rootDir,
    homeDir,
    paseoHome,
    stateDir,
    workspaceDir,
    gitConfigFile,
    xdgConfigHome,
    xdgDataHome,
    xdgStateHome,
    xdgCacheHome,
    env,
    cleanup,
  };
}

function buildIsolatedGitEnv(rawEnv) {
  if (rawEnv) {
    return sanitizedEnv({
      ...rawEnv,
      GIT_CONFIG_GLOBAL: rawEnv.GIT_CONFIG_GLOBAL ?? "/dev/null",
      GIT_CONFIG_NOSYSTEM: rawEnv.GIT_CONFIG_NOSYSTEM ?? "1",
      GIT_TERMINAL_PROMPT: rawEnv.GIT_TERMINAL_PROMPT ?? "0",
    });
  }
  return sanitizedEnv({
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  });
}

async function execGit(cwd, args, env) {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return {
      status: typeof err?.code === "number" ? err.code : 1,
      stdout: typeof err?.stdout === "string" ? err.stdout : "",
      stderr: typeof err?.stderr === "string" ? err.stderr : String(err),
    };
  }
}

async function writeRepoFiles(root, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = resolve(root, relPath);
    if (content === null || content === undefined) {
      await rm(absPath, { force: true });
    } else {
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, content, "utf8");
    }
  }
}

export async function initGitRepo(
  dir,
  files = { "README.md": "# test\n" },
  commitMessage = "init",
  options = {},
) {
  await mkdir(dir, { recursive: true });
  const gitEnv = buildIsolatedGitEnv(options.env);
  const branch = options.branch ?? "main";
  const authorName = options.authorName ?? "E2E Test";
  const authorEmail = options.authorEmail ?? "e2e@example.com";

  let initRes = await execGit(dir, ["init", "-q", "-b", branch], gitEnv);
  if (initRes.status !== 0) {
    initRes = await execGit(dir, ["init", "-q"], gitEnv);
    assert.equal(initRes.status, 0, `git init failed: ${initRes.stderr}`);
  }

  const nameRes = await execGit(dir, ["config", "user.name", authorName], gitEnv);
  assert.equal(nameRes.status, 0, `git config user.name failed: ${nameRes.stderr}`);
  const emailRes = await execGit(dir, ["config", "user.email", authorEmail], gitEnv);
  assert.equal(emailRes.status, 0, `git config user.email failed: ${emailRes.stderr}`);

  const fileEntries = Object.entries(files ?? {});
  if (fileEntries.length > 0) {
    await writeRepoFiles(dir, files);
    const addRes = await execGit(dir, ["add", "-A"], gitEnv);
    assert.equal(addRes.status, 0, `git add failed: ${addRes.stderr}`);
  }
  const commitArgs =
    fileEntries.length > 0
      ? ["commit", "-q", "-m", commitMessage]
      : ["commit", "-q", "--allow-empty", "-m", commitMessage];
  const commitRes = await execGit(dir, commitArgs, gitEnv);
  assert.equal(commitRes.status, 0, `git commit failed: ${commitRes.stderr}`);

  const topRes = await execGit(dir, ["rev-parse", "--show-toplevel", "--git-common-dir", "HEAD"], gitEnv);
  assert.equal(topRes.status, 0, `git rev-parse failed: ${topRes.stderr}`);
  const [rawTop, rawCommon, rawHead] = topRes.stdout.trim().split("\n");
  const root = await realpath(rawTop.trim());
  const commonDirAbs = isAbsolute(rawCommon.trim()) ? rawCommon.trim() : resolve(root, rawCommon.trim());
  const gitCommonDir = await realpath(commonDirAbs);
  const hash = createHash("sha1").update(gitCommonDir).digest("hex").slice(0, 6);
  const slug = `${basename(root)}-${hash}`;
  const initialSha = rawHead.trim();

  const git = (args) => execGit(root, args, gitEnv);
  const headSha = async () => {
    const res = await git(["rev-parse", "HEAD"]);
    assert.equal(res.status, 0, `git rev-parse HEAD failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  const commitFiles = async (nextFiles, message = "update") => {
    await writeRepoFiles(root, nextFiles);
    const addRes = await git(["add", "-A"]);
    assert.equal(addRes.status, 0, `git add failed: ${addRes.stderr}`);
    const cRes = await git(["commit", "-q", "-m", message]);
    assert.equal(cRes.status, 0, `git commit failed: ${cRes.stderr}`);
    return headSha();
  };
  const stageFiles = async (nextFiles, stageOptions = {}) => {
    await writeRepoFiles(root, nextFiles);
    if (stageOptions.add !== false) {
      const addRes = await git(["add", "-A"]);
      assert.equal(addRes.status, 0, `git add failed: ${addRes.stderr}`);
    }
  };
  const diff = async (args = ["HEAD"]) => {
    const res = await git(["diff", ...args]);
    assert.equal(res.status, 0, `git diff failed: ${res.stderr}`);
    return res.stdout;
  };

  return {
    root,
    gitCommonDir,
    slug,
    initialSha,
    commitFiles,
    stageFiles,
    diff,
    headSha,
    git,
  };
}

function tryParseJson(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function shouldSpawnDirectly(resolvedPath, options) {
  if (options.executable === true) return true;
  if (options.executable === false) return false;
  return !(
    resolvedPath.endsWith(".mjs") ||
    resolvedPath.endsWith(".js") ||
    resolvedPath.endsWith(".cjs") ||
    resolvedPath.endsWith(".ts")
  );
}

export function runNodeCli(scriptRelPathOrAbs, args = [], options = {}) {
  const isBareCommand =
    options.executable === true &&
    !isAbsolute(scriptRelPathOrAbs) &&
    !scriptRelPathOrAbs.includes("/") &&
    !scriptRelPathOrAbs.includes("\\");
  const resolved = isBareCommand
    ? scriptRelPathOrAbs
    : isAbsolute(scriptRelPathOrAbs)
      ? scriptRelPathOrAbs
      : resolve(repoRoot, scriptRelPathOrAbs);
  const direct = isBareCommand || shouldSpawnDirectly(resolved, options);
  const command = direct ? resolved : nodePath();
  const spawnArgs = direct ? [...args] : [resolved, ...args];
  const timeoutMs = options.timeoutMs ?? 15_000;
  const cwd = options.cwd ?? repoRoot;
  const env = options.env ?? sanitizedEnv();

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, spawnArgs, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      const out = Buffer.concat(stdoutChunks).toString("utf8");
      const err = Buffer.concat(stderrChunks).toString("utf8");
      rejectPromise(
        new Error(
          `CLI timed out after ${timeoutMs}ms: ${command} ${spawnArgs.join(" ")}\nstdout: ${out}\nstderr: ${err}`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const json = options.parseJson === false ? undefined : tryParseJson(stdout);
      resolvePromise({ status, signal, stdout, stderr, json });
    });

    if (options.stdin !== undefined) {
      child.stdin.end(options.stdin);
    } else {
      child.stdin.end();
    }
  });
}

export function runShellShim(shimPath, args = [], options = {}) {
  return runNodeCli(shimPath, args, { ...options, executable: true });
}

export async function spawnMcpBridge(args = [], options = {}) {
  const finalArgs = [...args];
  if (options.stateDir && !finalArgs.includes("--state-dir")) {
    finalArgs.push("--state-dir", options.stateDir);
  }
  if (!finalArgs.includes("--role")) {
    if (options.role) {
      finalArgs.push("--role", options.role);
    } else if (options.allowParentEnvFallback !== true && !finalArgs.includes("--correlation")) {
      finalArgs.push("--role", "unbound");
    }
  }

  const baseEnv = options.env ? { ...options.env } : sanitizedEnv();
  if (baseEnv.PASEO_FACTORY_SPOOL_WAIT_MS === undefined) {
    baseEnv.PASEO_FACTORY_SPOOL_WAIT_MS = "5000";
  }

  const framing = options.framing ?? "newline";
  const defaultTimeoutMs = options.timeoutMs ?? 15_000;
  const bridgePath = resolve(repoRoot, "plugin/bin/bridge.mjs");
  const child = spawn(nodePath(), [bridgePath, ...finalArgs], {
    cwd: options.cwd ?? repoRoot,
    env: baseEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  let buffer = Buffer.alloc(0);
  let stderrStr = "";
  let closed = false;
  let exitInfo = null;
  const notifications = [];
  const pending = new Map();
  const exitWaiters = [];

  const rejectAllPending = (reason) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new Error(`${reason}\nbridge stderr:\n${stderrStr}`));
    }
  };

  const handleMessage = (msg) => {
    if (msg === null || typeof msg !== "object") return;
    if (msg.id !== undefined && msg.id !== null) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      if (msg.error !== undefined) {
        const err = new Error(
          `MCP error ${msg.error.code ?? "unknown"}: ${msg.error.message ?? JSON.stringify(msg.error)}`,
        );
        err.mcpError = msg.error;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    } else {
      notifications.push(msg);
    }
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      const startsWithHeader =
        buffer.subarray(0, 15).toString("ascii").toLowerCase().startsWith("content-length:");
      if (startsWithHeader) {
        let headerEnd = buffer.indexOf("\r\n\r\n");
        let sepLen = 4;
        if (headerEnd === -1) {
          headerEnd = buffer.indexOf("\n\n");
          sepLen = 2;
        }
        if (headerEnd === -1) return;
        const headerText = buffer.subarray(0, headerEnd).toString("ascii");
        const match = /content-length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          throw new Error(`Malformed MCP Content-Length header: ${headerText}`);
        }
        const contentLen = Number.parseInt(match[1], 10);
        const bodyStart = headerEnd + sepLen;
        const bodyEnd = bodyStart + contentLen;
        if (buffer.length < bodyEnd) return;
        const jsonText = buffer.subarray(bodyStart, bodyEnd).toString("utf8");
        buffer = buffer.subarray(bodyEnd);
        handleMessage(JSON.parse(jsonText));
      } else {
        const nl = buffer.indexOf("\n");
        if (nl === -1) return;
        const line = buffer.subarray(0, nl).toString("utf8").trim();
        buffer = buffer.subarray(nl + 1);
        if (line === "") continue;
        handleMessage(JSON.parse(line));
      }
    }
  };

  child.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    try {
      drainBuffer();
    } catch (err) {
      rejectAllPending(`Failed to parse MCP bridge output: ${String(err)}`);
    }
  });

  child.stderr.on("data", (chunk) => {
    stderrStr += chunk.toString("utf8");
  });

  child.on("error", (err) => {
    closed = true;
    rejectAllPending(`MCP bridge spawn error: ${String(err)}`);
    for (const waiter of exitWaiters.splice(0)) waiter({ code: null, signal: null, error: err });
  });

  child.on("close", (code, signal) => {
    closed = true;
    exitInfo = { code, signal };
    if (pending.size > 0) {
      rejectAllPending(`MCP bridge exited unexpectedly (code=${code}, signal=${signal})`);
    }
    for (const waiter of exitWaiters.splice(0)) waiter(exitInfo);
  });

  const writeFrame = (payloadObj) => {
    if (closed) {
      throw new Error(`Cannot write to closed MCP bridge (stderr: ${stderrStr})`);
    }
    const body = JSON.stringify(payloadObj);
    if (framing === "content-length") {
      const byteLength = Buffer.byteLength(body, "utf8");
      child.stdin.write(`Content-Length: ${byteLength}\r\n\r\n${body}`);
    } else {
      child.stdin.write(`${body}\n`);
    }
  };

  const request = (method, params, reqTimeoutMs = defaultTimeoutMs) => {
    const id = nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        rejectPromise(
          new Error(
            `MCP request timed out after ${reqTimeoutMs}ms: ${method}\nbridge stderr:\n${stderrStr}`,
          ),
        );
      }, reqTimeoutMs);
      timer.unref?.();
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      try {
        writeFrame({
          jsonrpc: "2.0",
          id,
          method,
          ...(params === undefined ? {} : { params }),
        });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        rejectPromise(err);
      }
    });
  };

  const notify = async (method, params) => {
    writeFrame({
      jsonrpc: "2.0",
      method,
      ...(params === undefined ? {} : { params }),
    });
  };

  const initialize = async (params = {}) =>
    request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "e2e-adr0080", version: "1.0.0" },
      ...params,
    });

  const listTools = async () => {
    const res = await request("tools/list", {});
    return res?.tools ?? [];
  };

  const callTool = async (name, toolArgs = {}, reqTimeoutMs = defaultTimeoutMs) => {
    const res = await request(
      "tools/call",
      { name, arguments: toolArgs },
      reqTimeoutMs,
    );
    if (res && typeof res === "object") {
      Object.defineProperty(res, "text", {
        value: () =>
          Array.isArray(res.content)
            ? res.content.map((item) => (typeof item?.text === "string" ? item.text : "")).join("")
            : "",
        enumerable: false,
        configurable: true,
      });
    }
    return res;
  };

  const close = async () => {
    if (closed) return exitInfo ?? { code: 0, signal: null };
    return new Promise((resolvePromise) => {
      let killTimer;
      const done = (info) => {
        clearTimeout(killTimer);
        resolvePromise(info);
      };
      exitWaiters.push(done);
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        if (!closed) {
          child.kill("SIGKILL");
        }
      }, 2_000);
      killTimer.unref?.();
    });
  };

  if (options.autoInitialize !== false) {
    try {
      await initialize();
      await notify("notifications/initialized");
    } catch (err) {
      await close();
      throw err;
    }
  }

  return {
    initialize,
    notify,
    request,
    listTools,
    callTool,
    notifications,
    stderr: () => stderrStr,
    close,
  };
}

async function writeAtomicJson(targetPath, data) {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tmpPath, targetPath);
}

async function readJsonOrNull(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

export async function registerProjectInState(stateDir, input) {
  const rawWorkspace = input.workspace ?? input.root;
  assert.ok(typeof rawWorkspace === "string" && rawWorkspace.trim() !== "", "workspace is required");
  const root = await realpath(rawWorkspace);

  let slug = input.slug;
  let commonDir = input.commonDir;
  if (!slug || !commonDir) {
    const gitEnv = buildIsolatedGitEnv();
    const res = await execGit(root, ["rev-parse", "--show-toplevel", "--git-common-dir"], gitEnv);
    if (res.status === 0) {
      const [rawTop, rawCommon] = res.stdout.trim().split("\n");
      const topReal = await realpath(rawTop.trim());
      const commonAbs = isAbsolute(rawCommon.trim()) ? rawCommon.trim() : resolve(root, rawCommon.trim());
      const commonReal = await realpath(commonAbs);
      if (!commonDir) commonDir = commonReal;
      if (!slug) {
        const hash = createHash("sha1").update(commonReal).digest("hex").slice(0, 6);
        slug = `${basename(topReal)}-${hash}`;
      }
    }
  }
  assert.ok(typeof slug === "string" && slug !== "", "could not derive project slug; provide slug explicitly");

  const {
    workspace: _w,
    root: _r,
    slug: _s,
    name,
    commonDir: _c,
    supervisor,
    lead,
    ...rest
  } = input;
  const record = {
    root,
    name: name ?? basename(root),
    ...(commonDir ? { commonDir } : {}),
    ...(supervisor ? { supervisor } : {}),
    ...(lead ? { lead } : {}),
    ...rest,
  };
  const targetPath = join(stateDir, "projects", slug, "project.json");
  await writeAtomicJson(targetPath, record);
  return { slug, root, path: targetPath, record };
}

export async function seedGateQueue(stateDir, entriesOrFile = [], options = {}) {
  const isQueueObject =
    entriesOrFile !== null &&
    typeof entriesOrFile === "object" &&
    !Array.isArray(entriesOrFile);

  const rawItems = isQueueObject ? entriesOrFile.items ?? [] : entriesOrFile;
  const paused = isQueueObject ? entriesOrFile.paused === true : options.paused === true;
  const pausedAt = isQueueObject
    ? entriesOrFile.pausedAt
    : paused
      ? options.pausedAt ?? new Date().toISOString()
      : undefined;
  const concurrency = isQueueObject
    ? entriesOrFile.concurrency ?? 1
    : options.concurrency ?? 1;

  const items = rawItems.map((entry, idx) => ({
    id: entry.id ?? `gq-${idx + 1}`,
    projectSlug: entry.projectSlug ?? "demo-000000",
    task: entry.task ?? `T-${String(idx + 1).padStart(2, "0")}`,
    attempt: entry.attempt ?? 1,
    sha: entry.sha ?? "0".repeat(40),
    cmd: entry.cmd ?? "true",
    cwd: entry.cwd ?? stateDir,
    timeoutMs: entry.timeoutMs ?? 900_000,
    enqueuedAt: entry.enqueuedAt ?? new Date().toISOString(),
    status: entry.status ?? "queued",
    ...entry,
  }));

  const file = {
    schemaVersion: 1,
    paused,
    ...(paused && pausedAt ? { pausedAt } : {}),
    concurrency,
    items,
  };
  const targetPath = join(stateDir, "gate-queue.json");
  await writeAtomicJson(targetPath, file);
  return { path: targetPath, file };
}

function laneProfileIdFromName(name) {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return slug === "" ? "profile" : slug;
}

export async function seedLaneProfile(stateDir, profile) {
  const targetPath = join(stateDir, "profiles.json");
  let current = { profiles: {} };
  try {
    current = JSON.parse(await readFile(targetPath, "utf8"));
  } catch {
    // missing file starts empty
  }
  if (!current || typeof current !== "object" || !current.profiles) {
    current = { profiles: {} };
  }

  const id = profile.id ?? laneProfileIdFromName(profile.name ?? "profile");
  const lanes = {};
  for (const laneName of LANE_NAMES) {
    lanes[laneName] = profile.lanes?.[laneName] ?? DEFAULT_LANE;
  }

  const entry = {
    name: profile.name ?? id,
    ...(typeof profile.description === "string" ? { description: profile.description } : {}),
    lanes,
    updatedAt: profile.updatedAt ?? new Date().toISOString(),
  };

  current.profiles[id] = entry;
  if (typeof profile.activeScope === "string" && profile.activeScope.trim() !== "") {
    current.activeProfileByScope = {
      ...(current.activeProfileByScope ?? {}),
      [profile.activeScope.trim()]: id,
    };
  }

  await writeAtomicJson(targetPath, current);
  return { id, path: targetPath, profile: { id, ...entry } };
}

export async function seedLedgerEvents(stateDir, slug, events) {
  const targetPath = join(stateDir, "projects", slug, "ledger.jsonl");
  await mkdir(dirname(targetPath), { recursive: true });
  const lines = events.map((event) => `${JSON.stringify(event)}\n`).join("");
  await writeFile(targetPath, lines, { encoding: "utf8", flag: "a" });
  return { path: targetPath };
}

export async function startMockSpoolServer(stateDir, handler, options = {}) {
  const spoolRoot = spoolRootFor(stateDir);
  const requestsDir = join(spoolRoot, "requests");
  const repliesDir = join(spoolRoot, "replies");
  const processedDir = join(spoolRoot, "processed");

  await Promise.all([
    mkdir(requestsDir, { recursive: true }),
    mkdir(repliesDir, { recursive: true }),
    mkdir(processedDir, { recursive: true }),
  ]);

  const pollMs = options.pollMs ?? 15;
  const requests = [];
  const inFlight = new Set();
  let stopped = false;
  let pumping = false;

  const pump = async () => {
    if (stopped || pumping) return;
    pumping = true;
    try {
      let names;
      try {
        names = (await readdir(requestsDir)).filter((n) => n.endsWith(".json")).sort();
      } catch {
        return;
      }
      for (const name of names) {
        if (stopped) break;
        const id = name.slice(0, -".json".length);
        if (inFlight.has(id)) continue;
        const reqPath = join(requestsDir, name);
        const replyPath = join(repliesDir, name);
        const processedPath = join(processedDir, name);

        let alreadyAnswered = false;
        try {
          await lstat(replyPath);
          alreadyAnswered = true;
        } catch {
          alreadyAnswered = false;
        }
        if (alreadyAnswered) {
          try {
            await rename(reqPath, processedPath);
          } catch {
            // ignore race
          }
          continue;
        }

        inFlight.add(id);
        try {
          const raw = await readFile(reqPath, "utf8");
          const req = JSON.parse(raw);
          requests.push(req);
          const reply = handler
            ? await handler(req, { stateDir, spoolRoot, id })
            : { ok: true, summary: "ok" };
          if (reply === null || reply === undefined) {
            continue;
          }
          const payload = {
            id: req.id ?? id,
            ok: reply.ok === false ? false : true,
            ...reply,
          };
          await writeAtomicJson(replyPath, payload);
          try {
            await rename(reqPath, processedPath);
          } catch {
            // ignore if withdrawn concurrently
          }
        } catch {
          inFlight.delete(id);
        }
      }
    } finally {
      pumping = false;
    }
  };

  const timer = setInterval(() => {
    void pump();
  }, pollMs);
  timer.unref?.();

  const stop = async () => {
    stopped = true;
    clearInterval(timer);
  };
  options.t?.after(stop);

  return { spoolRoot, requests, stop };
}

export async function importRepoModule(relPath) {
  const absPath = isAbsolute(relPath) ? relPath : resolve(repoRoot, relPath);
  if (moduleCache.has(absPath)) {
    return moduleCache.get(absPath);
  }
  const mod = await import(pathToFileURL(absPath).href);
  moduleCache.set(absPath, mod);
  return mod;
}

export function optionalExport(mod, exportName) {
  return mod?.[exportName];
}

export function requireExport(mod, relPath, exportName) {
  const value = optionalExport(mod, exportName);
  assert.notEqual(
    value,
    undefined,
    `Expected export "${exportName}" on module ${relPath} (available: ${Object.keys(mod ?? {}).join(", ")})`,
  );
  return value;
}

export function createMockDaemonApi(options = {}) {
  let seq = 1;
  const agentsMap = new Map();
  const sentMessages = [];
  const createdAgents = [];
  const archivedAgents = [];
  const timelines = new Map(Object.entries(options.timelines ?? {}));
  const providers = options.providers ?? [
    {
      provider: "pi",
      available: true,
      models: [
        {
          id: "zcode/glm-5.3",
          label: "GLM-5.3",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
          defaultThinkingOptionId: "medium",
        },
      ],
    },
  ];

  for (const seed of options.agents ?? []) {
    agentsMap.set(seed.id, {
      provider: "pi",
      title: null,
      status: "idle",
      model: "zcode/glm-5.3",
      thinkingOptionId: null,
      lastError: null,
      labels: {},
      archivedAt: null,
      requiresAttention: false,
      attentionReason: null,
      updatedAt: new Date().toISOString(),
      cwd: options.defaultCwd ?? "/tmp",
      lastUsage: null,
      persistence: null,
      runtimeInfo: null,
      config: { model: "zcode/glm-5.3" },
      workspaceId: null,
      parentAgentId: null,
      lastUserMessageAt: null,
      backgroundWork: null,
      ...seed,
    });
  }

  const createAgentRecord = async (input, workspaceId = null) => {
    const id = `mock-agent-${seq++}`;
    const fullProvider = input.config?.provider ?? "pi/zcode/glm-5.3";
    const slash = fullProvider.indexOf("/");
    const provider = slash === -1 ? fullProvider : fullProvider.slice(0, slash);
    const model = slash === -1 ? fullProvider : fullProvider.slice(slash + 1);
    const snapshot = {
      id,
      provider,
      title: input.title ?? null,
      status: "idle",
      model,
      thinkingOptionId: input.config?.thinkingOptionId ?? null,
      lastError: null,
      labels: { ...(input.labels ?? {}) },
      archivedAt: null,
      requiresAttention: false,
      attentionReason: null,
      updatedAt: new Date().toISOString(),
      cwd: input.cwd ?? options.defaultCwd ?? "/tmp",
      lastUsage: null,
      persistence: null,
      runtimeInfo: null,
      config: { model },
      workspaceId,
      parentAgentId: input.parent ?? null,
      lastUserMessageAt: input.prompt ? new Date().toISOString() : null,
      backgroundWork: null,
    };
    agentsMap.set(id, snapshot);
    createdAgents.push({ id, input, workspaceId });
    if (typeof input.prompt === "string" && input.prompt !== "") {
      sentMessages.push({ agentId: id, text: input.prompt, kind: "prompt" });
    }
    return { id };
  };

  return {
    state: {
      agentsMap,
      sentMessages,
      createdAgents,
      archivedAgents,
      setTimeline(agentId, entries) {
        timelines.set(agentId, entries);
      },
    },
    agents: {
      async list(listOptions = {}) {
        const filterLabels = listOptions?.filter?.labels;
        const includeArchived = listOptions?.filter?.includeArchived === true;
        const entries = [];
        for (const agent of agentsMap.values()) {
          if (!includeArchived && agent.archivedAt !== null) continue;
          if (filterLabels) {
            let match = true;
            for (const [k, v] of Object.entries(filterLabels)) {
              if (agent.labels?.[k] !== v) {
                match = false;
                break;
              }
            }
            if (!match) continue;
          }
          entries.push({ agent });
        }
        return { entries };
      },
      async create(input) {
        return createAgentRecord(input, null);
      },
      ref(id) {
        return {
          async send(text) {
            sentMessages.push({ agentId: id, text, kind: "send" });
            const agent = agentsMap.get(id);
            if (agent) {
              agent.lastUserMessageAt = new Date().toISOString();
              agent.updatedAt = new Date().toISOString();
            }
            if (typeof options.onSend === "function") {
              await options.onSend(id, text, agentsMap.get(id));
            }
          },
          async archive() {
            const archivedAt = new Date().toISOString();
            const agent = agentsMap.get(id);
            if (agent) {
              agent.archivedAt = archivedAt;
              agent.updatedAt = archivedAt;
            }
            archivedAgents.push({ id, archivedAt });
            return { archivedAt };
          },
          async update(input) {
            const agent = agentsMap.get(id);
            if (agent) {
              if (input.labels) agent.labels = { ...agent.labels, ...input.labels };
              if (input.title !== undefined) agent.title = input.title;
              agent.updatedAt = new Date().toISOString();
            }
            return { ok: true };
          },
          timeline: {
            async refetch() {
              return { entries: timelines.get(id) ?? [] };
            },
          },
        };
      },
    },
    workspaces: {
      async open({ cwd }) {
        return { id: `ws-${createHash("sha1").update(cwd).digest("hex").slice(0, 6)}`, projectId: null };
      },
      async create({ source }) {
        return { id: `ws-${createHash("sha1").update(source.path).digest("hex").slice(0, 6)}`, projectId: source.projectId ?? null };
      },
      async archive() {
        return { ok: true };
      },
      ref(workspaceId) {
        return {
          agents: {
            async create(input) {
              return createAgentRecord(input, workspaceId);
            },
          },
        };
      },
    },
    providers: {
      async listAvailable() {
        return {
          providers: providers.map((p) => ({
            provider: p.provider,
            available: p.available,
          })),
        };
      },
      async listModels(providerName) {
        const match = providers.find((p) => p.provider === providerName);
        return { models: match?.models ?? [] };
      },
    },
  };
}

// ---------------------------------------------------------------------------
// ADR 0080 Non-UI Harness Extensions
// ---------------------------------------------------------------------------

export async function runAgyPreToolHook(toolCall, options = {}) {
  const hookPath = options.hookPath ?? "plugin/bin/agy-pre-tool-hook.mjs";
  const resolvedHook = isAbsolute(hookPath) ? hookPath : resolve(repoRoot, hookPath);
  const env = options.env
    ? { ...options.env }
    : options.sandbox
      ? { ...options.sandbox.env }
      : sanitizedEnv();

  if (options.fastPath === true) {
    delete env.PASEO_FACTORY_SEAT;
    delete env.PASEO_FACTORY_CORRELATION;
  } else {
    if (options.seat !== undefined) env.PASEO_FACTORY_SEAT = options.seat;
    if (options.correlation !== undefined) env.PASEO_FACTORY_CORRELATION = options.correlation;
    const stateDir = options.stateDir ?? options.sandbox?.stateDir;
    if (stateDir !== undefined) env.PASEO_FACTORY_STATE_DIR = stateDir;
    if (options.projectRoot !== undefined) env.PASEO_FACTORY_PROJECT_ROOT = options.projectRoot;
    const projectSlug = options.projectSlug ?? options.project;
    if (projectSlug !== undefined) env.PASEO_FACTORY_PROJECT = projectSlug;
    if (options.task !== undefined) env.PASEO_FACTORY_TASK = options.task;
    if (options.agyPluginsDir !== undefined) env.PASEO_FACTORY_AGY_PLUGINS_DIR = options.agyPluginsDir;
    const homeDir = options.homeDir ?? options.sandbox?.homeDir;
    if (homeDir !== undefined) env.HOME = homeDir;
  }

  if (options.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }

  let stdinPayload;
  if (options.stdinRaw !== undefined) {
    stdinPayload = options.stdinRaw;
  } else if (
    options.rawPayload === true ||
    toolCall?.toolCall !== undefined ||
    toolCall?.tool_name !== undefined
  ) {
    stdinPayload = JSON.stringify(toolCall);
  } else {
    const workspacePaths =
      options.workspacePaths ?? (options.projectRoot ? [options.projectRoot] : []);
    stdinPayload = JSON.stringify({
      toolCall,
      workspacePaths,
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
  }

  const cwd = options.cwd ?? options.projectRoot ?? options.sandbox?.workspaceDir ?? repoRoot;
  const start = performance.now();

  let res;
  if (options.unclosedStdin === true) {
    const timeoutMs = options.timeoutMs ?? 2_000;
    res = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(nodePath(), [resolvedHook], {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const stdoutChunks = [];
      const stderrChunks = [];
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGKILL");
        child.stdin.destroy();
        rejectPromise(
          new Error(
            `agy-pre-tool-hook timed out with unclosed stdin after ${timeoutMs}ms\nstdout: ${Buffer.concat(stdoutChunks).toString("utf8")}\nstderr: ${Buffer.concat(stderrChunks).toString("utf8")}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
      child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdin.destroy();
        rejectPromise(err);
      });
      child.on("close", (status, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdin.destroy();
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        resolvePromise({
          status,
          signal,
          stdout,
          stderr,
          json: tryParseJson(stdout),
        });
      });
      // Deliberately leave child.stdin open (unclosed) to verify fast-path exit before EOF.
    });
  } else {
    res = await runNodeCli(resolvedHook, [], {
      cwd,
      env,
      stdin: stdinPayload,
      timeoutMs: options.timeoutMs ?? 10_000,
    });
  }

  const durationMs = performance.now() - start;
  if (options.allowNonZero !== true) {
    assert.equal(
      res.status,
      0,
      `agy-pre-tool-hook exited with ${res.status} (stderr: ${res.stderr}, stdout: ${res.stdout})`,
    );
  }

  return {
    status: res.status,
    decision: res.json?.decision,
    reason: res.json?.reason,
    json: res.json,
    stdout: res.stdout,
    stderr: res.stderr,
    durationMs,
  };
}

const HELPER_METADATA_KEYS = new Set([
  "sources",
  "targetProviders",
  "vaultSync",
  "overrideEnabled",
  "staticBearerToken",
  "staticHeaders",
  "oauthBundle",
  "transport",
]);

export async function seedUserHelperMcps(homeDir, servers = {}, options = {}) {
  const entries = Array.isArray(servers)
    ? servers.map((s) => {
        const { name, ...rest } = s;
        return [name, rest];
      })
    : Object.entries(servers ?? {});

  const defaultSources = options.defaultSources ?? ["pi"];
  const piServers = {};
  const claudeServers = {};
  const agyServers = {};

  const stateOverrides = {};
  const stateTargets = {};
  const stateVaultSync = {};
  const secretServers = {};
  const oauthBundles = {};
  let hasHelperMcpsState = false;
  let hasSecretState = false;
  let hasOauthState = false;

  for (const [name, spec] of entries) {
    if (!spec || typeof spec !== "object") continue;
    const rawEntry = {};
    for (const [k, v] of Object.entries(spec)) {
      if (!HELPER_METADATA_KEYS.has(k) && v !== undefined) {
        rawEntry[k] = v;
      }
    }
    if (spec.transport === "stdio" && rawEntry.command === undefined && rawEntry.url === undefined) {
      rawEntry.command = process.execPath;
      rawEntry.args = rawEntry.args ?? ["-e", "0"];
    }

    const sources = Array.isArray(spec.sources) ? spec.sources : defaultSources;
    for (const source of sources) {
      if (source === "pi") piServers[name] = { ...rawEntry };
      else if (source === "claude") claudeServers[name] = { ...rawEntry };
      else if (source === "antigravity") agyServers[name] = { ...rawEntry };
    }

    if (spec.overrideEnabled !== undefined) {
      stateOverrides[name] = Boolean(spec.overrideEnabled);
      hasHelperMcpsState = true;
    }
    if (Array.isArray(spec.targetProviders)) {
      stateTargets[name] = [...spec.targetProviders];
      hasHelperMcpsState = true;
    }
    if (spec.vaultSync !== undefined) {
      stateVaultSync[name] = Boolean(spec.vaultSync);
      hasHelperMcpsState = true;
    }
    if (spec.staticBearerToken !== undefined || spec.staticHeaders !== undefined) {
      secretServers[name] = {
        ...(spec.staticBearerToken !== undefined ? { bearerToken: spec.staticBearerToken } : {}),
        ...(spec.staticHeaders !== undefined ? { headers: spec.staticHeaders } : {}),
        updatedAt: new Date().toISOString(),
      };
      hasSecretState = true;
    }
    if (spec.oauthBundle !== undefined) {
      oauthBundles[name] = spec.oauthBundle;
      hasOauthState = true;
    }
  }

  const writtenPaths = [];
  const piMcpPath = join(homeDir, ".pi", "agent", "mcp.json");
  const claudeConfigPath = join(homeDir, ".claude.json");
  const antigravityConfigPath =
    options.antigravityPath === "antigravity"
      ? join(homeDir, ".gemini", "antigravity", "mcp_config.json")
      : join(homeDir, ".gemini", "config", "mcp_config.json");

  if (Object.keys(piServers).length > 0) {
    const existing = (await readJsonOrNull(piMcpPath)) ?? {};
    await writeAtomicJson(piMcpPath, {
      ...existing,
      mcpServers: { ...(existing.mcpServers ?? {}), ...piServers },
    });
    writtenPaths.push(piMcpPath);
  }

  if (Object.keys(claudeServers).length > 0) {
    const existing = (await readJsonOrNull(claudeConfigPath)) ?? {};
    await writeAtomicJson(claudeConfigPath, {
      ...existing,
      mcpServers: { ...(existing.mcpServers ?? {}), ...claudeServers },
    });
    writtenPaths.push(claudeConfigPath);
  }

  if (Object.keys(agyServers).length > 0) {
    const existing = (await readJsonOrNull(antigravityConfigPath)) ?? {};
    await writeAtomicJson(antigravityConfigPath, {
      ...existing,
      mcpServers: { ...(existing.mcpServers ?? {}), ...agyServers },
    });
    writtenPaths.push(antigravityConfigPath);
  }

  if (options.piAuth !== undefined) {
    const authPath = join(homeDir, ".pi", "agent", "auth.json");
    await writeAtomicJson(authPath, options.piAuth);
    writtenPaths.push(authPath);
  }

  if (options.piWebSearch !== undefined) {
    const wsPath = join(homeDir, ".pi", "agent", "web-search.json");
    await writeAtomicJson(wsPath, options.piWebSearch);
    writtenPaths.push(wsPath);
  }

  if (options.stateDir) {
    if (hasHelperMcpsState) {
      const helperMcpsPath = join(options.stateDir, "helper-mcps.json");
      const existing = (await readJsonOrNull(helperMcpsPath)) ?? {};
      await writeAtomicJson(helperMcpsPath, {
        ...existing,
        overrides: { ...(existing.overrides ?? {}), ...stateOverrides },
        targets: { ...(existing.targets ?? {}), ...stateTargets },
        vaultSync: { ...(existing.vaultSync ?? {}), ...stateVaultSync },
      });
      writtenPaths.push(helperMcpsPath);
    }
    if (hasSecretState) {
      const secretsPath = join(options.stateDir, "helper-mcp-secrets.json");
      const existing = (await readJsonOrNull(secretsPath)) ?? {};
      await writeAtomicJson(secretsPath, {
        ...existing,
        servers: { ...(existing.servers ?? {}), ...secretServers },
      });
      writtenPaths.push(secretsPath);
    }
    if (hasOauthState) {
      const oauthPath = join(options.stateDir, "helper-mcp-oauth.json");
      const existing = (await readJsonOrNull(oauthPath)) ?? {};
      await writeAtomicJson(oauthPath, {
        ...existing,
        ...oauthBundles,
      });
      writtenPaths.push(oauthPath);
    }
  }

  return {
    piMcpPath,
    claudeConfigPath,
    antigravityConfigPath,
    writtenPaths,
    serverNames: entries.map(([name]) => name),
  };
}

function normalizeRepoMcpConfig(obj) {
  if (!obj || typeof obj !== "object") return obj;
  if (obj.raw === true) {
    const { raw: _raw, ...rest } = obj;
    return rest;
  }
  if ("mcpServers" in obj) return obj;
  return { mcpServers: obj };
}

export async function seedRepoCapabilities(repoRootDir, spec = {}) {
  const writtenPaths = [];
  const skillDirs = [];

  const rawSkills = Array.isArray(spec.skills)
    ? spec.skills
    : Object.entries(spec.skills ?? {}).map(([name, val]) =>
        typeof val === "string" ? { name, content: val } : { name, ...(val ?? {}) },
      );

  for (const skill of rawSkills) {
    const source = skill.source ?? "claude";
    const skillDir = join(repoRootDir, `.${source}`, "skills", skill.name);
    await mkdir(skillDir, { recursive: true });
    skillDirs.push(skillDir);
    const skillMdPath = join(skillDir, "SKILL.md");
    const content =
      skill.content ??
      `---\nname: ${skill.name}\ndescription: Repo skill ${skill.name}\n---\n# ${skill.name}\n`;
    await writeFile(skillMdPath, content, "utf8");
    writtenPaths.push(skillMdPath);
    if (skill.files) {
      for (const [relFile, fileContent] of Object.entries(skill.files)) {
        const absFile = join(skillDir, relFile);
        await mkdir(dirname(absFile), { recursive: true });
        await writeFile(absFile, fileContent, "utf8");
        writtenPaths.push(absFile);
      }
    }
  }

  let skillsJsonPath = null;
  if (spec.skillsJson !== undefined) {
    skillsJsonPath = join(repoRootDir, ".agents", "skills.json");
    await mkdir(dirname(skillsJsonPath), { recursive: true });
    const text =
      typeof spec.skillsJson === "string"
        ? spec.skillsJson
        : `${JSON.stringify(spec.skillsJson, null, 2)}\n`;
    await writeFile(skillsJsonPath, text, "utf8");
    writtenPaths.push(skillsJsonPath);
  }

  let mcpJsonPath = null;
  if (spec.mcpJson !== undefined) {
    mcpJsonPath = join(repoRootDir, ".mcp.json");
    const text =
      typeof spec.mcpJson === "string"
        ? spec.mcpJson
        : `${JSON.stringify(normalizeRepoMcpConfig(spec.mcpJson), null, 2)}\n`;
    await writeFile(mcpJsonPath, text, "utf8");
    writtenPaths.push(mcpJsonPath);
  }

  let piMcpJsonPath = null;
  if (spec.piMcpJson !== undefined) {
    piMcpJsonPath = join(repoRootDir, ".pi", "mcp.json");
    await mkdir(dirname(piMcpJsonPath), { recursive: true });
    const text =
      typeof spec.piMcpJson === "string"
        ? spec.piMcpJson
        : `${JSON.stringify(normalizeRepoMcpConfig(spec.piMcpJson), null, 2)}\n`;
    await writeFile(piMcpJsonPath, text, "utf8");
    writtenPaths.push(piMcpJsonPath);
  }

  if (spec.packageJson !== undefined) {
    const pkgPath = join(repoRootDir, "package.json");
    const text =
      typeof spec.packageJson === "string"
        ? spec.packageJson
        : `${JSON.stringify(spec.packageJson, null, 2)}\n`;
    await writeFile(pkgPath, text, "utf8");
    writtenPaths.push(pkgPath);
  }

  if (spec.files) {
    for (const [relPath, fileContent] of Object.entries(spec.files)) {
      const absPath = resolve(repoRootDir, relPath);
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, fileContent, "utf8");
      writtenPaths.push(absPath);
    }
  }

  if (Array.isArray(spec.symlinks)) {
    for (const entry of spec.symlinks) {
      const absLink = isAbsolute(entry.linkPath)
        ? entry.linkPath
        : resolve(repoRootDir, entry.linkPath);
      await mkdir(dirname(absLink), { recursive: true });
      await rm(absLink, { recursive: true, force: true });
      await symlink(entry.targetPath, absLink, entry.type);
      writtenPaths.push(absLink);
    }
  }

  return {
    writtenPaths,
    skillDirs,
    mcpJsonPath,
    piMcpJsonPath,
    skillsJsonPath,
  };
}

export async function snapshotRepoTree(repoRootDir, options = {}) {
  const includeGit = options.includeGit === true;
  const collected = [];

  const walk = async (dir) => {
    const dirents = await readdir(dir, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of dirents) {
      if (!includeGit && dirent.name === ".git") continue;
      const absPath = join(dir, dirent.name);
      const relPath = relative(repoRootDir, absPath).replace(/\\/g, "/");
      const st = await lstat(absPath);
      if (st.isSymbolicLink()) {
        const linkTarget = await readlink(absPath);
        collected.push([relPath, { kind: "symlink", linkTarget }]);
      } else if (st.isDirectory()) {
        collected.push([relPath, { kind: "dir" }]);
        await walk(absPath);
      } else if (st.isFile()) {
        const buf = await readFile(absPath);
        const sha256 = createHash("sha256").update(buf).digest("hex");
        collected.push([
          relPath,
          { kind: "file", size: st.size, sha256, mtimeMs: st.mtimeMs },
        ]);
      } else {
        collected.push([relPath, { kind: "other" }]);
      }
    }
  };

  await walk(repoRootDir);
  collected.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const entries = Object.fromEntries(collected);

  let gitStatus = null;
  if (options.gitStatus !== false && existsSync(join(repoRootDir, ".git"))) {
    const res = await execGit(
      repoRootDir,
      ["status", "--porcelain=v1", "-uall"],
      buildIsolatedGitEnv(options.env),
    );
    gitStatus = res.stdout;
  }

  return { root: repoRootDir, entries, gitStatus };
}

export async function assertRepoClean(repoRootDir, beforeSnapshot, options = {}) {
  const after = await snapshotRepoTree(repoRootDir, options);
  const beforeEntries = beforeSnapshot.entries ?? {};
  const afterEntries = after.entries ?? {};
  const allPaths = Array.from(
    new Set([...Object.keys(beforeEntries), ...Object.keys(afterEntries)]),
  ).sort();

  const added = [];
  const removed = [];
  const modified = [];

  for (const relPath of allPaths) {
    const prev = beforeEntries[relPath];
    const next = afterEntries[relPath];
    if (!prev) {
      added.push(relPath);
    } else if (!next) {
      removed.push(relPath);
    } else if (
      prev.kind !== next.kind ||
      prev.sha256 !== next.sha256 ||
      prev.linkTarget !== next.linkTarget ||
      (options.checkMtime === true && prev.mtimeMs !== next.mtimeMs)
    ) {
      modified.push(relPath);
    }
  }

  const gitChanged =
    options.gitStatus !== false &&
    (after.gitStatus !== beforeSnapshot.gitStatus ||
      (options.requireCleanGit === true && (after.gitStatus ?? "") !== ""));

  if (added.length > 0 || removed.length > 0 || modified.length > 0 || gitChanged) {
    const parts = [`Repository mutated unexpectedly at ${repoRootDir}:`];
    if (added.length > 0) parts.push(`  added: ${added.join(", ")}`);
    if (removed.length > 0) parts.push(`  removed: ${removed.join(", ")}`);
    if (modified.length > 0) parts.push(`  modified: ${modified.join(", ")}`);
    if (gitChanged) {
      parts.push(
        `  git status changed: before=${JSON.stringify(beforeSnapshot.gitStatus)} after=${JSON.stringify(after.gitStatus)}`,
      );
    }
    assert.fail(parts.join("\n"));
  }

  return after;
}

const DEFAULT_FOUR_PROVIDERS = [
  {
    provider: "pi",
    available: true,
    models: [
      {
        id: "zcode/glm-5.3",
        label: "GLM-5.3",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
        defaultThinkingOptionId: "medium",
      },
    ],
  },
  {
    provider: "claude",
    available: true,
    models: [
      {
        id: "claude-sonnet-4-5",
        label: "Claude Sonnet 4.5",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "max", label: "Max" },
        ],
        defaultThinkingOptionId: "medium",
      },
    ],
  },
  {
    provider: "codex",
    available: true,
    models: [
      {
        id: "gpt-5.3-codex",
        label: "GPT-5.3 Codex",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High" },
        ],
        defaultThinkingOptionId: "medium",
      },
    ],
  },
  {
    provider: "antigravity",
    available: true,
    models: [
      {
        id: "gemini-2.5-pro",
        label: "Gemini 2.5 Pro",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
        defaultThinkingOptionId: "high",
      },
    ],
  },
];

export function createFourProviderMockDaemon(options = {}) {
  const unavailable = new Set(options.unavailable ?? []);
  let baseProviders = options.providers
    ? structuredClone(options.providers)
    : structuredClone(DEFAULT_FOUR_PROVIDERS);

  if (options.includeAliases === true) {
    const claude = baseProviders.find((p) => p.provider === "claude");
    const agy = baseProviders.find((p) => p.provider === "antigravity");
    if (claude && !baseProviders.some((p) => p.provider === "claude-code")) {
      baseProviders.push({ ...structuredClone(claude), provider: "claude-code" });
    }
    if (agy && !baseProviders.some((p) => p.provider === "agy")) {
      baseProviders.push({ ...structuredClone(agy), provider: "agy" });
    }
  }

  if (Array.isArray(options.extraProviders)) {
    baseProviders = [...baseProviders, ...structuredClone(options.extraProviders)];
  }

  for (const p of baseProviders) {
    if (unavailable.has(p.provider)) {
      p.available = false;
    }
  }

  return createMockDaemonApi({
    ...options,
    providers: baseProviders,
  });
}

// ---------------------------------------------------------------------------
// ADR 0080 Client UI & Markup Adapter Extensions
// ---------------------------------------------------------------------------

export const testTheme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f5f5f5",
    surface2: "#eeeeee",
    foreground: "#111111",
    foregroundMuted: "#555555",
    accent: "#3355aa",
    border: "#cccccc",
    statusSuccess: "#217342",
    statusWarning: "#aa8800",
    statusDanger: "#cc0000",
  },
};

export async function loadClientModule(entry, options = {}) {
  const platformOs = options.platformOs ?? "ios";
  const workspaceRoot = options.workspaceRoot ?? "/project";
  const rpcGlobal = options.rpcGlobal ?? "__e2eClientRpc";
  const errorsGlobal = options.errorsGlobal ?? "__e2eClientErrors";
  const toastsGlobal = options.toastsGlobal ?? "__e2eClientToasts";
  const cacheKey = JSON.stringify({
    entry,
    platformOs,
    workspaceRoot,
    rpcGlobal,
    errorsGlobal,
    toastsGlobal,
  });

  if (options.fresh !== true && clientModuleCache.has(cacheKey)) {
    return clientModuleCache.get(cacheKey);
  }

  let text = clientBundleCache.get(cacheKey);
  if (text === undefined || options.fresh === true) {
    const { build } = await import("esbuild");
    const bundle = await build({
      entryPoints: [isAbsolute(entry) ? entry : join(repoRoot, entry)],
      bundle: true,
      write: false,
      platform: "node",
      format: "cjs",
      jsx: "automatic",
      external: ["react", "react/jsx-runtime"],
      plugins: [
        {
          name: "native-adapter",
          setup(b) {
            b.onResolve(
              { filter: /^(react-native|@getpaseo\/plugin\/client\/ui|@getpaseo\/plugin\/client)$/ },
              (args) => ({ path: args.path, namespace: "native" }),
            );
            b.onLoad({ filter: /.*/, namespace: "native" }, () => ({
              loader: "js",
              contents: `
                const React = require("react");
                const safeJson = (val) => {
                  try { return JSON.stringify(val); } catch { return undefined; }
                };
                const tag = (name) => ({
                  children,
                  onPress,
                  disabled,
                  testID,
                  style,
                  accessibilityRole,
                  accessibilityState,
                  accessibilityLabel,
                }) => {
                  const resolvedStyle = typeof style === "function" ? undefined : style;
                  const resolvedIdleStyle = typeof style === "function" ? style({ pressed: false }) : undefined;
                  return React.createElement(
                    name,
                    {
                      disabled,
                      onClick: onPress,
                      "data-testid": testID,
                      "data-role": accessibilityRole,
                      "aria-label": accessibilityLabel,
                      "data-checked": accessibilityState && accessibilityState.checked !== undefined ? String(accessibilityState.checked) : undefined,
                      "data-selected": accessibilityState && accessibilityState.selected !== undefined ? String(accessibilityState.selected) : undefined,
                      "data-style": resolvedStyle !== undefined ? safeJson(resolvedStyle) : undefined,
                      "data-idle-style": resolvedIdleStyle !== undefined ? safeJson(resolvedIdleStyle) : undefined,
                    },
                    typeof children === "function" ? children({ pressed: false }) : children,
                  );
                };
                exports.View = tag("div");
                exports.ScrollView = tag("div");
                exports.Text = tag("span");
                exports.Pressable = tag("button");
                exports.Icon = () => null;
                exports.Loading = () => null;
                exports.TextInput = ({ value, placeholder, testID, onChangeText, editable }) =>
                  React.createElement("input", {
                    value: value ?? "",
                    placeholder,
                    readOnly: !onChangeText || editable === false,
                    onInput: (event) => onChangeText && onChangeText(event.currentTarget.value),
                    "data-testid": testID,
                  });
                const Modal = ({ children, open, title }) =>
                  open ? React.createElement("div", { "data-modal-title": title }, children) : null;
                Modal.Content = tag("div");
                exports.Modal = Modal;
                exports.DocumentFrame = ({ url, testID }) =>
                  React.createElement("section", { "data-document-frame": url, "data-testid": testID });
                exports.Platform = {
                  OS: ${JSON.stringify(platformOs)},
                  select: (spec) => (spec[${JSON.stringify(platformOs)}] !== undefined ? spec[${JSON.stringify(platformOs)}] : spec.default),
                };
                exports.useRpc = (contract) =>
                  React.useCallback(
                    (input) => globalThis[${JSON.stringify(rpcGlobal)}]?.(contract.name, input),
                    [contract],
                  );
                exports.useSubscription = () => ({ status: "live" });
                exports.useWorkspace = () => ${JSON.stringify(workspaceRoot)};
                exports.usePaseo = () => ({});
                exports.useToast = () => ({
                  show(msg, opts) { globalThis[${JSON.stringify(toastsGlobal)}]?.push({ msg, opts }); },
                  error(msg) {
                    globalThis[${JSON.stringify(errorsGlobal)}]?.push(msg);
                    globalThis[${JSON.stringify(toastsGlobal)}]?.push({ msg, error: true });
                  },
                });
                exports.openExternalUrl = async () => {};
                exports.copyText = async () => {};
              `,
            }));
          },
        },
      ],
    });
    text = bundle.outputFiles[0].text;
    clientBundleCache.set(cacheKey, text);
  }

  const compiled = { exports: {} };
  new Function("require", "module", "exports", text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  clientModuleCache.set(cacheKey, compiled.exports);
  return compiled.exports;
}

export async function renderClientMarkup(element) {
  const { renderToStaticMarkup } = await import("react-dom/server");
  return renderToStaticMarkup(element);
}

export async function mountClientDom(element, options = {}) {
  const { JSDOM } = await import("jsdom");
  const { createRoot } = await import("react-dom/client");
  const { act } = await import("react");

  const rpcGlobal = options.rpcGlobal ?? "__e2eClientRpc";
  const errorsGlobal = options.errorsGlobal ?? "__e2eClientErrors";
  const toastsGlobal = options.toastsGlobal ?? "__e2eClientToasts";
  const settleMs = options.settleMs ?? 15;

  const g = globalThis;
  const savedKeys = [
    "window",
    "document",
    "IS_REACT_ACT_ENVIRONMENT",
    rpcGlobal,
    errorsGlobal,
    toastsGlobal,
  ];
  const savedDescriptors = new Map();
  for (const key of savedKeys) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(g, key));
  }

  const dom = new JSDOM("<!doctype html><div id=root></div>");
  const calls = [];
  const errors = [];
  const toasts = [];

  g.window = dom.window;
  g.document = dom.window.document;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g[rpcGlobal] = async (name, input) => {
    calls.push({ name, input });
    if (options.rpc) {
      return await options.rpc(name, input);
    }
    return { ok: false, code: "unhandled", error: `Unhandled RPC: ${name}` };
  };
  g[errorsGlobal] = errors;
  g[toastsGlobal] = toasts;

  const container = dom.window.document.getElementById("root");
  // Prime jsdom@29 DOMSelector before goNative() strips window.addEventListener.
  container.querySelector("div");
  const root = createRoot(container);

  if (options.nativeWindow === true) {
    for (const key of ["addEventListener", "removeEventListener", "dispatchEvent"]) {
      Object.defineProperty(dom.window, key, {
        value: undefined,
        configurable: true,
        writable: true,
      });
    }
    delete g.document;
  }

  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    try {
      // Ensure React DOM cleanup sees document if nativeWindow deleted it.
      if (g.document === undefined) {
        g.document = dom.window.document;
      }
      await act(async () => {
        root.unmount();
      });
    } finally {
      for (const [key, desc] of savedDescriptors.entries()) {
        if (desc === undefined) {
          delete g[key];
        } else {
          Object.defineProperty(g, key, desc);
        }
      }
      dom.window.close();
    }
  };
  options.t?.after(unmount);

  const runAct = async (fn) => act(async () => {
    await fn();
  });

  try {
    await runAct(async () => {
      root.render(element);
      if (settleMs > 0) {
        await new Promise((r) => setTimeout(r, settleMs));
      }
    });
  } catch (err) {
    await unmount();
    throw err;
  }

  const byId = (testId) => container.querySelector(`[data-testid="${testId}"]`);

  const click = async (target) => {
    const el = typeof target === "string" ? byId(target) : target;
    assert.ok(el, `Element not found for click: ${String(target)}`);
    await runAct(async () => {
      el.click();
      if (settleMs > 0) {
        await new Promise((r) => setTimeout(r, settleMs));
      }
    });
  };

  const fill = async (target, value) => {
    const el = typeof target === "string" ? byId(target) : target;
    assert.ok(el, `Input not found for fill: ${String(target)}`);
    await runAct(async () => {
      el.value = value;
      el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };

  const render = async (nextElement) => {
    await runAct(async () => {
      root.render(nextElement);
      if (settleMs > 0) {
        await new Promise((r) => setTimeout(r, settleMs));
      }
    });
  };

  return {
    container,
    window: dom.window,
    root,
    act: runAct,
    render,
    click,
    fill,
    byId,
    html: () => container.innerHTML,
    text: () => container.textContent ?? "",
    calls,
    errors,
    toasts,
    unmount,
  };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const VOID_TAGS = new Set(["input", "img", "br", "hr"]);

function extractBalancedElement(html, openMatch, tag) {
  const start = openMatch.index;
  if (VOID_TAGS.has(tag.toLowerCase()) || openMatch[0].endsWith("/>")) {
    return openMatch[0];
  }
  const tagRe = new RegExp(`<(\/?)${escapeRegExp(tag)}\\b[^>]*>`, "gi");
  tagRe.lastIndex = start;
  let depth = 0;
  let match;
  while ((match = tagRe.exec(html)) !== null) {
    if (match[1] === "/") {
      depth -= 1;
      if (depth === 0) {
        return html.slice(start, tagRe.lastIndex);
      }
    } else if (!match[0].endsWith("/>")) {
      depth += 1;
    }
  }
  throw new Error(`Unclosed <${tag}> element for match ${openMatch[0]}`);
}

export function hasTestId(html, testId) {
  return html.includes(`data-testid="${testId}"`);
}

export function elementOf(html, testId) {
  const openRe = new RegExp(
    `<([a-z0-9]+)\\b[^>]*data-testid="${escapeRegExp(testId)}"[^>]*>`,
    "i",
  );
  const open = openRe.exec(html);
  assert.ok(open, `Expected element with data-testid="${testId}"`);
  return extractBalancedElement(html, open, open[1]);
}

export function leafOf(html, testId) {
  const openRe = new RegExp(
    `<(span|button|input)\\b[^>]*data-testid="${escapeRegExp(testId)}"[^>]*>`,
    "i",
  );
  const open = openRe.exec(html);
  assert.ok(open, `Expected leaf (span|button|input) with data-testid="${testId}"`);
  return extractBalancedElement(html, open, open[1]);
}

export function assertZeroButtons(htmlSegment, message) {
  assert.doesNotMatch(
    htmlSegment,
    /<button\b/i,
    message ?? "expected zero <button> elements",
  );
}
