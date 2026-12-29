import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readMailboxEvents } from "./core/mailbox.ts";
import { atomicRecord, isDirective, requirementDir, type Source } from "./core/requirement-source.ts";
import { projectStateDir } from "./core/project.ts";
import { execFileSync } from "node:child_process";
import type { LedgerEvent } from "./core/events.ts";
import { integrationTarget, isIntegrated, type IntegrationContext } from "./core/integration.ts";
import { projectTask } from "./core/task-state.ts";

export type Criterion = { id: string; kind: "code" | "review" | "constraint" | "receipt" | "stop"; text: string };
export type Directive = {
  revision: string;
  dispatchId: string;
  from: string;
  ts: string;
  text: string;
  legacy: boolean;
  criteria: Criterion[];
  retiredBy?: string;
  replaces?: string;
  decision?: string;
};
type Proof = {
  id: string;
  verification: string;
  task?: string;
  attempt?: number;
  contractSeq?: number;
  sha?: string;
  reviewedHead?: string;
  receipt?: string;
};
type Review = { proofs: Proof[]; completed?: string };
type Reviews = Record<string, Review>;

function parse(source: Source, prior: Directive[]): Directive {
  const text = source.directiveText ?? source.text;
  const lines = text.split(/\r?\n/);
  const amendment =
    source.sourceVersion === 1 && /^@(replace|cancel|defer) ([a-f0-9-]{36}) (\S.*)$/.exec(lines[0] ?? "");
  const previous = amendment && prior.find((d) => d.revision === amendment[2] && !d.retiredBy);
  const valid =
    previous &&
    (previous.from !== "owner" || source.from === "owner") &&
    (amendment[1] === "replace" ? lines.slice(1).join("").trim() !== "" : lines.slice(1).join("").trim() === "");
  const directive: Directive = {
    revision: source.mailId,
    dispatchId: source.dispatchId ?? source.mailId,
    from: source.from,
    ts: source.ts,
    text,
    legacy: source.sourceVersion !== 1,
    criteria: [],
  };
  if (valid && previous && amendment) {
    previous.retiredBy = source.mailId;
    directive.replaces = previous.revision;
    directive.dispatchId = source.dispatchId ?? previous.dispatchId;
    directive.decision = lines.shift()!;
    if (amendment[1] !== "replace") {
      directive.retiredBy = source.mailId;
      return directive;
    }
  }
  // A malformed or stale amendment must never become an ordinary code task.
  if (source.sourceVersion === 1 && /^@(replace|cancel|defer)\b/.test(lines[0] ?? "") && !valid) {
    directive.criteria.push({
      id: "invalid-amendment",
      kind: "stop",
      text: "Reconcile this invalid or stale amendment",
    });
    return directive;
  }
  // Preserve every passage. Only a typed declaration can lower the default
  // evidence requirement. Unstructured requests need Lead reconciliation.
  for (const line of lines) {
    if (!line.trim()) continue;
    const match = /^@(code|review|constraint|receipt|stop) ([a-zA-Z0-9_.-]{1,64}) (\S.*)$/.exec(line);
    let id = match?.[2] ?? "line-" + (directive.criteria.length + 1);
    while (directive.criteria.some((c) => c.id === id)) id += "-";
    directive.criteria.push({ id, kind: (match?.[1] ?? "code") as Criterion["kind"], text: match?.[3] ?? line });
  }
  if (!directive.criteria.length) throw Error("Empty directive");
  return directive;
}

export function requirementState(mailbox: string) {
  const dir = requirementDir(mailbox);
  const files = new Set(existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".json")) : []);
  const history = join(dir, "reviews");
  const records = existsSync(history)
    ? readdirSync(history)
        .filter((n) => n.endsWith(".json"))
        .sort()
    : [];
  const reviews: Reviews = Object.create(null);
  for (const [i, file] of records.entries()) {
    if (file !== String(i + 1).padStart(10, "0") + ".json") throw Error("Requirement review history gap");
    const { revision, review } = JSON.parse(readFileSync(join(history, file), "utf8"));
    reviews[revision] = review;
  }
  const path = join(history, String(records.length + 1).padStart(10, "0") + ".json");
  const directives: Directive[] = [];
  const seen = new Set<string>();
  const gaps: string[] = [];
  for (const e of readMailboxEvents(mailbox)) {
    if (!isDirective(e)) continue;
    if (seen.has(e.mailId)) throw Error("Duplicate directive revision");
    seen.add(e.mailId);
    if (e.sourceVersion === 1) {
      const name = e.mailId + ".json";
      if (!files.delete(name) || readFileSync(join(dir, name), "utf8") !== JSON.stringify(e)) gaps.push(e.mailId);
    }
    directives.push(parse(e, directives));
  }
  for (const file of files) {
    gaps.push(file.slice(0, -5));
    const orphan = JSON.parse(readFileSync(join(dir, file), "utf8"));
    // Keep the exact orphan accessible. Never apply an unconfirmed amendment.
    if (isDirective(orphan) && orphan.mailId + ".json" === file) directives.push(parse(orphan, []));
  }
  for (const key of Object.keys(reviews)) if (!seen.has(key)) gaps.push(key);
  const current = directives.filter((d) => !d.retiredBy && !reviews[d.revision]?.completed);
  return { directives, current, reviews, gaps, path };
}

export function supervisorIndex(stateDir: string, slug: string, product?: { members: readonly { slug: string }[] }) {
  const members = product?.members ?? [{ slug }];
  const text = members
    .map((m) => deliveryIndex(join(projectStateDir(stateDir, m.slug), "mailbox.jsonl"), m.slug, true))
    .join("");
  return text.length > 3800 ? text.slice(0, 3740) + "\nRead remaining member indexes separately.\n\n" : text;
}

export function deliveryIndex(mailbox: string, slug: string, supervisor = false) {
  try {
    const { current, reviews, gaps, directives } = requirementState(mailbox);
    const stops = directives
      .filter((d) => !d.retiredBy)
      .flatMap((d) => d.criteria.filter((c) => c.kind === "stop").map((c) => c.id));
    if (!current.length && !gaps.length && !stops.length) return "";
    const rows = [
      `[Requirements for ${slug}] ${current.length} active. Stops: ${stops.slice(0, 8).join(", ") || "none declared"}. ${gaps.length} source gaps. Reconcile before acting. Read all pages via ${supervisor ? "supervisor" : "lead"}_read_ledger(requirements: {offset: 0}), then {revision, offset}. Handoff prose may be stale.`,
    ];
    let bytes = Buffer.byteLength(rows[0]!);
    for (const d of current.slice().reverse()) {
      const proofs = reviews[d.revision]?.proofs ?? [];
      const items = [
        `dispatch=${d.dispatchId} revision=${d.revision} from=${d.from} ${d.legacy ? "legacy, reconcile" : ""} criteria=${d.criteria.length}`,
        ...d.criteria.map(
          (c) =>
            `${c.id} ${c.kind} ${proofs.some((p) => p.id === c.id) ? "reviewed, recheck" : "open"}${supervisor ? "" : " " + c.text.slice(0, 140)}`,
        ),
      ];
      for (const item of items) {
        bytes += Buffer.byteLength(item) + 1;
        if (bytes > 3800) return rows.join("\n") + "\nMore requirements on disk. Read all pages.\n\n";
        rows.push(item);
      }
    }
    return rows.join("\n") + "\n\n";
  } catch {
    return "[Requirement source unavailable. Reconcile before acting.]\n\n";
  }
}

function offsetOf(value: unknown) {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw Error("Invalid requirement offset");
  return value;
}
export function requirementPage(mailbox: string, request: Record<string, unknown>) {
  const { directives, reviews, gaps } = requirementState(mailbox);
  const offset = offsetOf(request.offset);
  if (request.revision === undefined) {
    const rows = directives.map(({ text, criteria, decision, ...d }) => ({
      ...d,
      count: criteria.length,
      completed: reviews[d.revision]?.completed,
    }));
    if (offset > rows.length) throw Error("Requirement index gap");
    return {
      gaps,
      offset,
      total: rows.length,
      rows: rows.slice(offset, offset + 10),
      next: offset + 10 < rows.length ? offset + 10 : null,
    };
  }
  const d = directives.find((d) => d.revision === request.revision);
  if (!d) throw Error("Unknown requirement revision in this Project");
  const { text, criteria, decision, ...meta } = d;
  const chars = Array.from(text);
  if (offset > chars.length) throw Error("Source page gap");
  const start = offsetOf(request.criterionOffset);
  if (start > criteria.length) throw Error("Criterion page gap");
  const review = reviews[d.revision];
  return {
    ...meta,
    gaps,
    offset,
    total: chars.length,
    text: chars.slice(offset, offset + 3000).join(""),
    next: offset + 3000 < chars.length ? offset + 3000 : null,
    completed: review?.completed,
    criteria: criteria
      .slice(start, start + 10)
      .map((c) => ({ ...c, text: c.text.slice(0, 160), proof: review?.proofs.find((p) => p.id === c.id) })),
    nextCriterion: start + 10 < criteria.length ? start + 10 : null,
  };
}

type Context = IntegrationContext & { events: readonly LedgerEvent[] };
function mailboxOf(ctx: IntegrationContext) {
  return join(projectStateDir(ctx.stateDir, ctx.slug), "mailbox.jsonl");
}
function git(path: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: path, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function checkout(ctx: Context) {
  return integrationTarget(ctx) ?? { path: ctx.root, head: git(ctx.root, "rev-parse", "HEAD"), branch: "" };
}

function validCode(ctx: Context, p: Proof, final: boolean, expectedHead?: string) {
  if (typeof p.task !== "string" || typeof p.sha !== "string" || !/^[a-f0-9]{40,64}$/.test(p.sha)) return false;
  const s = projectTask(ctx.events, p.task);
  const attempt = s.currentAttempt;
  const claim = attempt?.events.find((e) => e.event === "claim_reported");
  if (
    !s.contract ||
    (s.contract.disposition ?? "engineer") !== "engineer" ||
    s.epochSeq !== p.contractSeq ||
    !s.settled ||
    s.closed ||
    s.needsHuman ||
    !s.acceptance ||
    !s.epoch.includes(s.acceptance) ||
    s.maxAttempt !== p.attempt ||
    !attempt?.reportComplete ||
    attempt.attempt !== p.attempt ||
    attempt.gate?.verdict !== "green" ||
    attempt.gate.sha !== p.sha ||
    attempt.gate.seq >= s.acceptance.seq ||
    !claim ||
    claim.handoff?.outcome !== "complete" ||
    !claim.handoff.verification.trim()
  )
    return false;
  const target = checkout(ctx);
  if (expectedHead && target.head !== expectedHead) return false;
  if (!isIntegrated(target, p.sha)) return false;
  if (!final) return true;
  if (!p.reviewedHead || !isIntegrated(target, p.reviewedHead)) return false;
  if (p.reviewedHead !== target.head) {
    const touched = new Set(
      git(target.path, "diff-tree", "--no-commit-id", "--name-only", "-r", "--root", "-m", "-z", p.sha)
        .split("\0")
        .filter(Boolean),
    );
    if (
      !touched.size ||
      git(target.path, "diff", "--name-only", "-z", p.reviewedHead, target.head)
        .split("\0")
        .some((file) => touched.has(file))
    )
      return false;
  }
  // A wave-only Gate cannot stand in for the final checkpoint.
  const checkpoint = ctx.events.findLast(
    (e) =>
      e.event === "gate_finished" &&
      e.sha === target.head &&
      projectTask(ctx.events, e.task).contract?.gateTier === "checkpoint",
  );
  if (checkpoint?.event !== "gate_finished" || checkpoint.verdict !== "green") return false;
  const check = projectTask(ctx.events, checkpoint.task);
  return (
    !check.closed &&
    !check.needsHuman &&
    !check.pendingLanding &&
    check.currentAttempt?.gate === checkpoint &&
    check.currentAttempt.reportComplete &&
    check.maxAttempt === checkpoint.attempt
  );
}

export function receiptRevisions(stateDir: string, slug: string, action: string) {
  return requirementState(join(projectStateDir(stateDir, slug), "mailbox.jsonl"))
    .current.filter((d) => d.criteria.some((c) => c.kind === "receipt" && c.text.split(/\s/)[0] === action))
    .map((d) => d.revision);
}

function validProof(ctx: Context, d: Directive, c: Criterion, p: Proof | undefined, final: boolean, head?: string) {
  if (!p || typeof p.verification !== "string" || !p.verification.trim() || p.verification.length > 1000) return false;
  if (c.kind === "stop" && c.id === "invalid-amendment") return false;
  if (c.kind === "code") return validCode(ctx, p, final, head);
  if (c.kind === "receipt") {
    const action = c.text.split(/\s/)[0];
    return ctx.events.some(
      (e) =>
        e.ts >= d.ts &&
        ((e.event === "store_release_completed" &&
          e.projectSlug === ctx.slug &&
          e.action === action &&
          e.runId === p.receipt &&
          ctx.events.some(
            (start) =>
              start.event === "store_release_started" &&
              start.runId === (e.trackingRunId ?? e.runId) &&
              start.action === action &&
              start.projectSlug === ctx.slug &&
              start.requirementRevisions?.includes(d.revision) &&
              start.ts >= d.ts &&
              start.seq < e.seq,
          )) ||
          (e.event === "release_published" &&
            e.projectSlug === ctx.slug &&
            e.requirementRevisions?.includes(d.revision) &&
            action === "publish" &&
            e.tag === p.receipt &&
            e.commit === checkout(ctx).head)),
    );
  }
  return true;
}

export function reviewRequirements(
  ctx: Context,
  dispatchId: string | undefined,
  revision: string | undefined,
  proofs: unknown,
  complete = false,
) {
  const state = requirementState(mailboxOf(ctx));
  const d = state.current.find((d) => d.revision === revision && d.dispatchId === dispatchId);
  if (state.gaps.length || !d || state.current.filter((x) => x.dispatchId === dispatchId).length !== 1)
    throw Error("Missing, stale or ambiguous directive. Read current requirements and reconcile.");
  const review = state.reviews[d.revision] ?? { proofs: [] };
  if (proofs !== undefined) {
    if (!Array.isArray(proofs) || !proofs.length || proofs.length > 100) throw Error("Expected 1-100 criterion proofs");
    for (const proof of proofs) {
      const c = d.criteria.find((c) => c.id === proof?.id);
      if (!c || !validProof(ctx, d, c, proof, false))
        throw Error("Invalid or stale evidence for " + (c?.id ?? "unknown criterion"));
      const { id, verification, task, contractSeq, attempt, sha, receipt } = proof;
      const value: Proof =
        c.kind === "code"
          ? { id, verification, task, contractSeq, attempt, sha, reviewedHead: checkout(ctx).head }
          : c.kind === "receipt"
            ? { id, verification, receipt }
            : { id, verification };
      review.proofs = review.proofs.filter((p) => p.id !== c.id).concat(value);
    }
  }
  if (complete) {
    const open = d.criteria.filter(
      (c) =>
        !validProof(
          ctx,
          d,
          c,
          review.proofs.find((p) => p.id === c.id),
          true,
        ),
    );
    if (open.length) throw Error("Open requirements or missing checkpoint: " + open.map((c) => c.id).join(", "));
    review.completed = new Date().toISOString();
  }
  atomicRecord(state.path, { revision: d.revision, dispatchId: d.dispatchId, at: new Date().toISOString(), review });
}

// Re-read synchronously at each boundary. A receipt is a postcondition only.
export function requirementBlock(ctx: Context, action: string, head?: string): string | undefined {
  try {
    const { directives, reviews, gaps } = requirementState(mailboxOf(ctx));
    if (gaps.length) return "Missing directive source. Reconcile before acting.";
    for (const d of directives) {
      if (d.retiredBy) continue;
      for (const c of d.criteria) {
        if (c.kind === "receipt") continue;
        if (
          c.kind === "stop" &&
          (c.id === action ||
            c.id === "all" ||
            (action !== "publish" && c.id === "store") ||
            !["production", "store", "publish", "all"].includes(c.id))
        )
          return "Directive prohibits " + action;
        if (reviews[d.revision]?.completed && c.kind !== "code") continue;
        const p = reviews[d.revision]?.proofs.find((p) => p.id === c.id);
        if (!validProof(ctx, d, c, p, true, head)) return "Open or stale requirement " + d.revision + "/" + c.id;
      }
    }
  } catch {
    return "Cannot verify current requirements and integration. Reconcile before acting.";
  }
  return undefined;
}
