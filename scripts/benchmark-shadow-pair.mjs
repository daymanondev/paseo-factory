// Local synthetic fixture only. No daemon, remote, shell scripts or external services.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, realpathSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { recordShadowPair } from "../plugin/server/shadow-pair.ts";

const trials = Number(process.argv[2] ?? 5);
if (!Number.isSafeInteger(trials) || trials < 1) throw Error("Expected a positive trial count");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const cases = ["independent", "shared-file", "signature", "device", "failed-integration"];
const results = [];
async function trial(scenario, mode) {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "pair-measure-")));
  try {
    const root = join(stateDir, "repo");
    mkdirSync(root);
    git(root, "init", "-q");
    git(root, "config", "user.email", "fixture@example.invalid");
    git(root, "config", "user.name", "Fixture");
    git(root, "config", "commit.gpgsign", "false");
    git(root, "config", "core.hooksPath", "/dev/null");
    const put = (cwd, file, content) => writeFileSync(join(cwd, file), content + "\n");
    put(root, "api.mjs", "export const value=x=>x");
    put(root, "client.mjs", "export const call=()=>1");
    put(root, "shared", "original");
    put(
      root,
      "verify.mjs",
      `import {call} from "./client.mjs";import {value} from "./api.mjs";import {existsSync} from "node:fs";
      if(call(value)!==1 || (process.argv.includes("combined") && existsSync("bad-a") && existsSync("bad-b")))process.exit(1)`,
    );
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");
    const base = git(root, "rev-parse", "HEAD");
    const events = [
      { event: "contract_set", gateTier: "checkpoint" },
      { event: "claim_reported", sha: base },
      { event: "gate_finished", verdict: "green", sha: base },
      { event: "report_written" },
      { event: "attempt_accepted" },
    ].map((e, i) => ({ ...e, task: "base", seq: i + 1, attempt: 1, workspace: root }));
    const candidates = ["a", "b"].map((task, i) => {
      const seq = events.length + 1;
      events.push({ seq, event: "contract_set", task, base, workspace: root, disposition: "engineer" });
      const file =
        scenario === "shared-file"
          ? "shared"
          : scenario === "signature"
            ? i
              ? "client.mjs"
              : "api.mjs"
            : scenario === "failed-integration"
              ? "bad-" + task
              : task;
      return {
        task,
        contractSeq: seq,
        inputs: [{ task: "base", sha: base }],
        independent: true,
        ready: true,
        complete: true,
        reads: scenario === "signature" && i ? ["api:value"] : [],
        writes: ["file:" + file, ...(scenario === "signature" && !i ? ["api:value"] : [])],
        exclusive: scenario === "device" ? ["device:only"] : [],
        effects: [],
      };
    });
    const start = performance.now();
    const decision =
      mode === "guarded"
        ? recordShadowPair({ slug: "fixture", stateDir, root, events }, { base, candidates })
        : undefined;
    const pair = mode === "unsafe-control" || decision?.eligible === true;
    const shadow = performance.now() - start;
    let gate = 0,
      queue = 0,
      combined = 0,
      failed = "",
      busy = false;
    let available = Promise.resolve();
    async function work(i) {
      const { task, writes } = candidates[i];
      const path = join(stateDir, task);
      git(root, "worktree", "add", "-q", "--detach", path, pair ? base : "HEAD");
      if (scenario === "device" && busy) failed = "resource collision";
      busy = true;
      await wait(180); // Simulated independent authoring time. All actual verification is serial.
      busy = false;
      const content =
        scenario === "signature"
          ? i
            ? pair
              ? "export const call=f=>f(1)"
              : "export const call=f=>f({x:1})"
            : "export const value=({x})=>x"
          : task;
      put(path, writes[0].slice(5), content);
      git(path, "add", ".");
      git(path, "commit", "-qm", task);
      const arrival = performance.now();
      const check = available.then(async () => {
        const began = performance.now();
        queue += began - arrival;
        execFileSync(process.execPath, ["verify.mjs"], { cwd: path });
        await wait(30);
        gate += performance.now() - began;
      });
      available = check;
      await check;
      return git(path, "rev-parse", "HEAD");
    }
    function merge(sha) {
      try {
        git(root, "merge", "--no-ff", "--no-edit", sha);
      } catch (error) {
        if (!git(root, "ls-files", "-u")) throw error;
        failed = "merge conflict";
      }
    }
    if (pair) {
      const shas = await Promise.all([work(0), work(1)]);
      for (const sha of shas) merge(sha);
    } else {
      merge(await work(0));
      merge(await work(1));
    }
    if (failed !== "merge conflict") {
      const from = performance.now();
      const head = git(root, "rev-parse", "HEAD");
      try {
        execFileSync(process.execPath, ["verify.mjs", "combined"], { cwd: root });
      } catch (error) {
        if (error.status !== 1) throw error;
        failed = "combined check";
      }
      if (git(root, "rev-parse", "HEAD") !== head) throw Error("HEAD changed");
      combined = performance.now() - from;
    }
    const total = performance.now() - start;
    return {
      scenario,
      mode,
      pair,
      failed,
      total,
      gate,
      queue,
      combined,
      shadow,
      overhead: total - gate - combined - (pair ? 180 : 360),
    };
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}
for (let i = 0; i < trials; i++)
  for (const scenario of cases) {
    const modes = ["serial", "guarded"];
    if (i % 2) modes.reverse();
    if (["shared-file", "signature", "device"].includes(scenario)) modes.push("unsafe-control");
    for (const mode of modes) results.push(await trial(scenario, mode));
  }
for (const scenario of cases)
  for (const mode of ["serial", "guarded", "unsafe-control"]) {
    const rows = results.filter((r) => r.scenario === scenario && r.mode === mode);
    if (!rows.length) continue;
    const times = (key) => rows.map((r) => r[key]).sort((a, b) => a - b);
    const median = (key) =>
      Math.round((times(key)[Math.floor((rows.length - 1) / 2)] + times(key)[Math.floor(rows.length / 2)]) / 2);
    console.log(
      JSON.stringify({
        scenario,
        mode,
        n: rows.length,
        paired: rows.filter((r) => r.pair).length,
        failures: rows.filter((r) => r.failed).length,
        reason: rows.find((r) => r.failed)?.failed ?? "",
        min: Math.round(times("total")[0]),
        max: Math.round(times("total").at(-1)),
        ...Object.fromEntries(
          ["total", "gate", "queue", "combined", "shadow", "overhead"].map((key) => [key, median(key)]),
        ),
      }),
    );
  }
