import { ensureGitShim } from "../plugin/server/shell.ts";
import { judgeShellCommand } from "../src/choke.ts";
import { runGate } from "../src/gate.ts";
import { withHostExecution } from "../src/host-execution.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { disposeDir, makeTempDir, repoRoot } from "./helpers.ts";

const node = promisify(execFile);
const fixture = (dir: string) => {
  const file = join(dir, "run.mjs");
  const moduleURL = (path: string) => pathToFileURL(join(repoRoot, path)).href;
  writeFileSync(
    file,
    `
    import { runGate } from '${moduleURL("src/gate.ts")}';
    import { builtinStoreReleaseRunner } from '${moduleURL("plugin/server/store-release.ts")}';
    const [dir,kind,id]=process.argv.slice(2);
    for (const url of ['${moduleURL("src/host-execution.ts")}','${moduleURL("plugin/server/core/host-execution.ts")}']) {
      const host=await import(url);
      host.machine.directory=()=>dir+'/host';
    }
    if(kind==='gate'){
      const result=await runGate({cmd:'exec "'+process.execPath+'" job.mjs '+id,cwd:dir,timeoutMs:5000});
      if(result.verdict!=='green')throw Error(result.note);
    }else{
      const result=await builtinStoreReleaseRunner({binPath:dir+'/job.mjs',args:[id],cwd:dir,env:{}});
      if(result.exitCode!==0)throw Error(result.stderr);
    }
  `,
  );
  writeFileSync(
    join(dir, "job.mjs"),
    `
    import {appendFileSync,existsSync,writeFileSync} from 'node:fs';
    import {setTimeout as sleep} from 'node:timers/promises';
    const id=process.argv[2];
    appendFileSync("trace","start "+id+"\\n");
    writeFileSync(id+'.started',String(process.pid));
    if(id==="D"){
      const {spawn}=await import('node:child_process');
      spawn(process.execPath,['-e','setTimeout(()=>require("node:fs").writeFileSync("detached.done",""),650)'],{detached:true,stdio:"ignore"}).unref();
    }
    const until=Date.now()+4500;
    while(id==='A' && !existsSync('continue') && Date.now()<until)await sleep(10);
    await sleep(65);
    appendFileSync("trace","end "+id+"\\n");
  `,
  );
  return file;
};
async function waitFor(path: string) {
  for (let i = 0; i < 500 && !existsSync(path); i++) await sleep(10);
  assert.ok(existsSync(path), path);
}
test("R5.1 Gate and Store from separate daemon homes never overlap across Lead replacement", async (t) => {
  const dir = makeTempDir("factory-host-");
  disposeDir(t, dir);
  const file = fixture(dir);
  const run = (kind: string, id: string) =>
    node(process.execPath, [file, dir, kind, id], {
      env: { ...process.env, PASEO_HOME: join(dir, id), PASEO_FACTORY_SEAT: "lead", PASEO_AGENT_ID: "lead-" + id },
      timeout: 12000,
    });
  const first = run("gate", "A");
  await waitFor(join(dir, "A.started"));
  const rest = [run("gate", "B"), run("store", "C")];
  await sleep(800);
  writeFileSync(join(dir, "continue"), "");
  await Promise.all([first, ...rest]);
  const trace = readFileSync(join(dir, "trace"), "utf8").trim().split("\n");
  assert.equal(trace.length, 6);
  for (let i = 0; i < 6; i += 2) assert.equal(trace[i + 1], trace[i]!.replace("start", "end"), trace.join(", "));
});

test("R5.1 lost daemon cannot free a running job, even after its child exits", async (t) => {
  const dir = makeTempDir("factory-crash-");
  disposeDir(t, dir);
  const file = fixture(dir);
  const daemon = spawn(process.execPath, [file, dir, "gate", "A"], { stdio: "ignore" });
  await waitFor(join(dir, "A.started"));
  const exit = once(daemon, "exit");
  daemon.kill("SIGKILL");
  await exit;
  const refuse = (kind: string, id: string) =>
    assert.rejects(node(process.execPath, [file, dir, kind, id], { timeout: 6000 }), /quarantined/);
  await Promise.all([refuse("gate", "B"), refuse("store", "C")]);
  const { machine } = await import("../src/host-execution.ts");
  const { statusGateQueueLines } = await import("../src/gate-queue-status.ts");
  t.mock.method(machine, "directory", () => join(dir, "host"));
  assert.match(statusGateQueueLines(dir).join(" "), /quarantined.*gate.*Reboot/);
  assert.equal(readFileSync(join(dir, "trace"), "utf8"), "start A\n");
  writeFileSync(join(dir, "continue"), "");
  for (let i = 0; i < 250 && !readFileSync(join(dir, "trace"), "utf8").includes("end A"); i++) await sleep(10);
  await refuse("gate", "E");
  assert.equal(readFileSync(join(dir, "trace"), "utf8"), "start A\nend A\n");
});

test("R5.2 a detached grandchild outliving the shell keeps the slot", async (t) => {
  const dir = makeTempDir("factory-detached-");
  disposeDir(t, dir);
  await node(process.execPath, [fixture(dir), dir, "gate", "D"], { timeout: 8000 });
  assert.ok(existsSync(join(dir, "detached.done")));
});

test("R5.2 a Peer package command and its nested Node process wait for Gate even with a forged marker", async (t) => {
  const dir = makeTempDir("factory-peer-");
  disposeDir(t, dir);
  const file = fixture(dir);
  const first = node(process.execPath, [file, dir, "gate", "A"], { timeout: 10000 });
  await waitFor(join(dir, "A.started"));
  const state = join(dir, "state");
  ensureGitShim(state, join(repoRoot, "plugin"), process.execPath);
  const marker = JSON.parse(readFileSync(join(dir, "host", "active"), "utf8")).id;
  const setup = `import {machine} from '${pathToFileURL(join(state, "runtime-bin/host-execution.mjs")).href}'; machine.directory=()=>${JSON.stringify(join(dir, "host"))};`;
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { build: "node job.mjs P" } }));
  const env = {
    ...process.env,
    PASEO_FACTORY_SEAT: "agent",
    PATH: join(state, "bin") + ":" + process.env.PATH,
    NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(setup),
  };
  await assert.rejects(
    node(join(state, "bin/node"), ["job.mjs", "forged"], {
      cwd: dir,
      env: { ...env, PASEO_FACTORY_EXECUTION: marker },
      timeout: 4000,
    }),
    /outside the active process tree/,
  );
  const peer = node(join(state, "bin/npm"), ["run", "build"], { cwd: dir, env, timeout: 10000 });
  await sleep(900);
  writeFileSync(join(dir, "continue"), "");
  await Promise.all([first, peer]);
  assert.equal(readFileSync(join(dir, "trace"), "utf8"), "start A\nend A\nstart P\nend P\n");
});

test("R5.2 permission requests reject absolute build paths, wrappers and PATH overrides", () => {
  const roots = { workspace: "/work", stateDir: "/state", tmp: [], homeDir: "/home" };
  for (const cmd of [
    "./gradlew assembleDebug",
    "env /usr/bin/node verify.mjs",
    "PATH=/tmp npm test",
    "echo ok && /bin/make",
  ]) {
    assert.equal(judgeShellCommand(cmd, roots).behavior, "deny", cmd);
  }
  for (const cmd of ["rg gradlew", "cat package.json", "git status", "npm run build"]) {
    assert.equal(judgeShellCommand(cmd, roots).behavior, "allow", cmd);
  }
});

test("R5.1 cancelling a waiting Gate launches nothing and preserves the holder", async () => {
  await withHostExecution("helper", async () => {
    const abort = new AbortController();
    let started = false;
    const result = await runGate({
      cmd: "exit 0",
      cwd: repoRoot,
      signal: abort.signal,
      onStage: () => abort.abort(),
      onSpawn: () => {
        started = true;
      },
    });
    assert.ok(result.cancelled);
    assert.equal(started, false);
  });
});

test("R5.2 the same daemon cannot lend a Gate marker to an unrelated sibling", async () => {
  const { machine } = await import("../src/host-execution.ts");
  const guard = pathToFileURL(join(repoRoot, "src/host-execution.ts")).href;
  await withHostExecution("gate", async (job) => {
    const probe = `import { insideHostExecution, machine } from "${guard}";
      machine.directory = () => ${JSON.stringify(machine.directory())};
      if (insideHostExecution()) process.exit(0);`;
    await assert.rejects(
      node(process.execPath, ["--input-type=module", "-e", probe], {
        env: { ...process.env, ...job.env },
      }),
      /outside the active process tree/,
    );
  });
});
