import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const STRIPPED_ENV_PREFIX =
  /^(PASEO_|FACTORY_|PI_|CLAUDE_|GEMINI_|OPENCODE_|XDG_|ASC_|GPLAY_|APPLE_TEAM_ID)/;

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
    await mkdtemp(join(tmpdir(), options.prefix ?? "e2e-adr0075-")),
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
      clientInfo: { name: "e2e-adr0075", version: "1.0.0" },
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
      const { readdir, stat } = await import("node:fs/promises");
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
          await stat(replyPath);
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
          // leave transient partial read for next tick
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
