import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectStateDir } from "../plugin/server/core/project.ts";
import {
  enqueueLeadMail,
  readMailboxEvents,
  requeueLeadMail,
  deliverLeadMail,
  readLeadMailbox,
} from "../plugin/server/core/mailbox.ts";
import {
  deliveryIndex,
  requirementBlock,
  requirementPage,
  requirementState,
  reviewRequirements,
  supervisorIndex,
} from "../plugin/server/requirements.ts";
import { disposeDir, makeTempDir } from "./helpers.ts";

function fixture(t: Parameters<typeof disposeDir>[0]) {
  const stateDir = makeTempDir("requirement-recovery-");
  disposeDir(t, stateDir);
  const slug = "alpha";
  const dir = projectStateDir(stateDir, slug);
  mkdirSync(dir, { recursive: true });
  const ctx = { stateDir, slug, root: stateDir, events: [] };
  const path = join(dir, "mailbox.jsonl");
  const relay = (text: string) => enqueueLeadMail(path, { from: "supervisor", kind: "directive", text });
  return { dir, ctx, path, relay };
}

test("R1 a torn mailbox append preserves the full orphan source but cannot authorize publication", (t) => {
  const { path, ctx, relay } = fixture(t);
  const text = "@review source " + "điều kiện 🥑".repeat(500);
  const { mailId } = relay(text);
  const complete = readFileSync(path);
  writeFileSync(path, complete.subarray(0, complete.length - 30));
  assert.match(requirementBlock(ctx, "publish")!, /Missing/);
  assert.deepEqual(requirementState(path).gaps, [mailId]);
  const page = requirementPage(path, { revision: mailId });
  assert("text" in page && text.startsWith(page.text));
  assert.throws(() => reviewRequirements(ctx, mailId, mailId, [{ id: "source", verification: "reviewed" }], true));
  writeFileSync(path, complete);
  assert.deepEqual(requirementState(path).gaps, []);
  reviewRequirements(ctx, mailId, mailId, [{ id: "source", verification: "Read entire source" }], true);
  assert.equal(requirementBlock(ctx, "publish"), undefined);
});

test("R1 legacy source, stale amendment, supervisor privacy and Owner scope survive replay", (t) => {
  const { path, relay, ctx } = fixture(t);
  const original = enqueueLeadMail(path, {
    from: "owner",
    kind: "directive",
    text: "@stop production Confidential copy",
  });
  const { sourceVersion, ...legacy } = original;
  assert.equal(sourceVersion, 1);
  rmSync(join(projectStateDir(ctx.stateDir, ctx.slug), "requirements", original.mailId + ".json"));
  writeFileSync(path, JSON.stringify(legacy) + "\n");
  assert.match(deliveryIndex(path, ctx.slug), /legacy, reconcile/);
  const amendment = relay("@cancel " + original.mailId + " unapproved");
  assert.match(requirementBlock(ctx, "production")!, /prohibits/);
  assert(!supervisorIndex(ctx.stateDir, ctx.slug).includes("Confidential copy"));
  assert.throws(() =>
    reviewRequirements(
      ctx,
      amendment.mailId,
      amendment.mailId,
      [{ id: "invalid-amendment", verification: "invalid" }],
      true,
    ),
  );
  enqueueLeadMail(path, {
    from: "owner",
    kind: "directive",
    text: "@cancel " + amendment.mailId + " withdraw invalid relay",
  });
  const edit = enqueueLeadMail(path, {
    from: "owner",
    kind: "directive",
    text: "@replace " + original.mailId + " new scope\n@review decision Confirm plan",
  });
  const stale = enqueueLeadMail(path, {
    from: "owner",
    kind: "directive",
    text: "@cancel " + original.mailId + " late retry",
  });
  assert.equal(requirementState(path).current.find((d) => d.revision === edit.mailId)?.dispatchId, original.mailId);
  assert.equal(
    requirementState(path).current.find((d) => d.revision === stale.mailId)?.criteria[0]?.id,
    "invalid-amendment",
  );
  assert.match(requirementBlock(ctx, "publish")!, /Open|prohibits/);
});

test("R1 bounded delivery index, stable pages and replay reject missing or reordered history", (t) => {
  const { path, relay, ctx, dir } = fixture(t);
  const first = relay(Array.from({ length: 80 }, (_, i) => "@review item" + i + " " + "漢字".repeat(75)).join("\n"));
  assert(Buffer.byteLength(deliveryIndex(path, ctx.slug)) < 4096);
  const page = requirementPage(path, { revision: first.mailId, criterionOffset: 10 });
  assert("criteria" in page && page.criteria[0]!.id === "item10");
  assert.throws(() => requirementPage(path, { revision: first.mailId, offset: 100000 }), /gap/);
  for (let n = 0; n < 2; n++)
    reviewRequirements(ctx, first.mailId, first.mailId, [{ id: "item" + n, verification: "Reviewed item " + n }]);
  const history = join(dir, "requirements", "reviews", "0000000001.json");
  rmSync(history);
  assert.match(requirementBlock(ctx, "publish")!, /Cannot verify/);
  relay("@review end Newer revision");
  const events = readMailboxEvents(path);
  writeFileSync(
    path,
    events
      .reverse()
      .map((e) => JSON.stringify(e) + "\n")
      .join(""),
  );
  assert.throws(() => readMailboxEvents(path), /valid mailbox/);
});

test("R2 Supervisor requeue preserves explicit outcome, revision and dispatch", (t) => {
  const { path } = fixture(t);
  const message = enqueueLeadMail(path, {
    from: "lead",
    to: "supervisor",
    kind: "report",
    text: "wave finished",
    dispatchId: "request",
    reportOutcome: "progress",
    reportRevision: "rev",
  });
  const delivery = deliverLeadMail(path, { to: "supervisor", mailIds: [message.mailId], toAgentId: "first" });
  requeueLeadMail(path, {
    to: "supervisor",
    deliveryId: delivery.deliveryId,
    mailIds: delivery.mailIds,
    reason: "daemon-restart",
  });
  const item = readLeadMailbox(path).supervisorQueued[0]!;
  assert.deepEqual([item.reportOutcome, item.reportRevision, item.dispatchId], ["progress", "rev", "request"]);
});

test("R2 unrelated revisions need an exact checkpoint, changed candidate files need renewed acceptance", async (t) => {
  const { createFactory } = await import("../plugin/server/core/factory.ts");
  const { gitCommitAll } = await import("./helpers.ts");
  const { ctx, relay, dir } = fixture(t);
  const factory = createFactory({ stateDir: dir });
  t.after(() => factory.history.stop());
  const root = join(ctx.stateDir, "repo");
  mkdirSync(root);
  const target = {
    ...ctx,
    root,
    get events() {
      return factory.ledger.events;
    },
  };
  const { mailId } = relay("@code label Replace label");
  const commit = (file: string, text: string) => {
    writeFileSync(join(root, file), text);
    return gitCommitAll(root);
  };
  const check = async (task: string, sha: string, gateTier: "wave" | "checkpoint") => {
    factory.setContract({ task, workspace: root, gate: "true", gateTier });
    const contractSeq = factory.contractFor(task)!.seq;
    factory.ledger.append({
      event: "claim_reported",
      task,
      attempt: 1,
      sha,
      handoff: { outcome: "complete", scope: "label", verification: "Inspected label text", unknowns: "None" },
    });
    factory.ledger.append({ event: "gate_started", task, attempt: 1, cmd: "true" });
    factory.ledger.append({ event: "gate_finished", task, attempt: 1, exit: 0, verdict: "green", note: "OK", sha });
    factory.ledger.append({ event: "report_written", task, attempt: 1, path: task + ".md" });
    await factory.accept({ task, attempt: 1, accepted_by: "lead" });
    return { task, attempt: 1, sha, contractSeq, id: "label", verification: "Confirmed current label" };
  };
  const sha = commit("label", "New label");
  const proof = await check("label", sha, "wave");
  reviewRequirements(target, mailId, mailId, [proof]);
  assert.match(requirementBlock(target, "stage")!, /stale/);
  await check("check-one", sha, "checkpoint");
  assert.equal(requirementBlock(target, "stage"), undefined);
  const unrelated = commit("notes", "Updated documentation");
  assert.match(requirementBlock(target, "stage")!, /stale/);
  await check("check-two", unrelated, "checkpoint");
  assert.equal(requirementBlock(target, "stage"), undefined);
  const changed = commit("label", "Adjusted label");
  const replacement = await check("label-update", changed, "checkpoint");
  assert.match(requirementBlock(target, "stage")!, /stale/);
  reviewRequirements(target, mailId, mailId, [replacement], true);
  assert.equal(requirementBlock(target, "stage"), undefined);
});
