import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { createFactory } from "../plugin/server/core/factory.ts";
import { evaluatePair, recordShadowPair } from "../plugin/server/shadow-pair.ts";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

test("R4 shadow checks current Contracts, verified inputs, hidden dependencies and ownership without spawning", async (t) => {
  const stateDir = makeTempDir("shadow-pair-");
  disposeDir(t, stateDir);
  const root = join(stateDir, "root"),
    slug = "sample";
  mkdirSync(root);
  writeFileSync(join(root, "base"), "v1");
  const base = gitCommitAll(root);
  const factory = createFactory({ stateDir: join(stateDir, "projects", slug) });
  t.after(() => factory.history.stop());
  const task = "base";
  factory.setContract({ task, workspace: root, gate: "true", gateTier: "checkpoint" });
  factory.ledger.append({ event: "claim_reported", task, attempt: 1, sha: base });
  factory.ledger.append({ event: "gate_finished", task, attempt: 1, exit: 0, verdict: "green", note: "ok", sha: base });
  factory.ledger.append({ event: "report_written", task, attempt: 1, path: "report.md" });
  await factory.accept({ task, attempt: 1, accepted_by: "lead" });
  function candidate(task: string) {
    factory.setContract({ task, workspace: root, gate: "true", disposition: "engineer" });
    return {
      task,
      contractSeq: factory.ledger.events.at(-1)!.seq,
      ready: true,
      independent: true,
      complete: true,
      inputs: [{ task: "base", sha: base }],
      reads: ["api:catalog"],
      writes: ["file:src/" + task],
      exclusive: [] as string[],
      effects: [] as string[],
    };
  }
  const a = candidate("buyer"),
    b = candidate("seller");
  const ctx = { stateDir, slug, root, events: factory.ledger.events };
  const before = ctx.events.length;
  const decision = recordShadowPair(ctx, { base, candidates: [a, b] });
  assert.equal(decision.eligible, true, JSON.stringify(decision));
  assert.equal(decision.execution, "serial");
  assert.equal(readdirSync(join(factory.stateDir, "pair-decisions")).length, 1);
  for (const change of [
    { writes: ["file:src"] },
    { reads: ["file:src/buyer/x"] },
    { writes: ["api:catalog"] },
    { writes: ["file:../other"] },
    { complete: false },
    { inputs: [{ task: "buyer", sha: base }] },
    { inputs: [{ task: "base", sha: "a".repeat(40) }] },
    { effects: ["migration"] },
    { effects: ["release"] },
    { reads: undefined },
    { contractSeq: a.contractSeq },
    { ready: false },
  ]) {
    const result = evaluatePair(ctx, { base, candidates: [a, { ...b, ...change }] });
    assert.equal(result.eligible, false, JSON.stringify(change));
    assert(result.reasons.length);
  }
  for (const resource of ["port:3000", "device:tablet", "fixture:cart", "data:db", "lifecycle:app"]) {
    const result = evaluatePair(ctx, {
      base,
      candidates: [
        { ...a, exclusive: [resource] },
        { ...b, reads: [resource] },
      ],
    });
    assert(!result.eligible);
    assert(result.overlap.includes(resource));
  }
  assert.equal(factory.ledger.events.length, before);
  assert(!evaluatePair(ctx, { base: "b".repeat(40), candidates: [a, b] }).eligible);
});
