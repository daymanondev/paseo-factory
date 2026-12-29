import { isDirective, preserveSource } from "./requirement-source.ts";
import { appendFileSync, closeSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { FactoryError } from "./errors.ts";
import { findProductByProject, productMailboxPath } from "./products.ts";
import { projectStateDir } from "./project.ts";

/**
 * Resolves the authoritative Supervisor mailbox path for `projectSlug`:
 * `<stateDir>/products/<P>/supervisor-mailbox.jsonl` when the Project belongs
 * to Product `P`, otherwise `<projectStateDir>/mailbox.jsonl` (ADR 0085).
 */
export function resolveSupervisorMailboxPath(stateDir: string, projectSlug: string): string {
  const product = findProductByProject(stateDir, projectSlug);
  if (product !== undefined) {
    return productMailboxPath(stateDir, product.slug);
  }
  return join(projectStateDir(stateDir, projectSlug), "mailbox.jsonl");
}

/**
 * The Lead mailbox — one append-only `mailbox.jsonl` per Project, the sole
 * mail channel into the standing `Lead` seat (ADR 0013 Decision 4).
 *
 * Never a mutable JSON array, never SQLite (ADR 0004's law): every state
 * transition is one immutable JSONL line — `mail_queued`, `mail_delivered`,
 * `mail_acked`, `mail_requeued` — appended by the single-writer plugin with
 * `fs.appendFileSync`, so the file is the audit trail and any reader can
 * rebuild the present from it alone.
 *
 * The split this module keeps deliberately sharp: the fold
 * (`foldLeadMailboxEvents` / `readLeadMailbox`) is pure and deterministic and
 * *tolerates* sequences that cannot happen (a second delivery while one is
 * live, a settle naming a foreign deliveryId — ignored, never crashed on,
 * never double-counted), while the write helpers *prevent* those same
 * sequences by re-reading the file before every append. The one recovery we
 * own is startup: an in-flight batch with no settle yet came back, so
 * `recoverLeadMailbox` appends exactly one `mail_requeued` (`"daemon-restart"`
 * on plugin boot, `"lead-rotated"` on rotation) and is a no-op on the second
 * run — zero mail is ever lost across a restart.
 */

export type MailRecipient = "lead" | "supervisor";
export type LeadMailFrom = "supervisor" | "lead" | "owner" | "peer" | "system";
export type MailSource = LeadMailFrom;
export type LeadMailKind = "directive" | "verdict" | "needs_human" | "peer_challenge" | "report";
export type MailKind = LeadMailKind;

export type LeadMailboxEvent =
  | {
      seq: number;
      ts: string;
      type: "mail_queued";
      mailId: string;
      sourceVersion?: 1;
      directiveText?: string;
      requestId?: string;
      to?: MailRecipient;
      from: LeadMailFrom;
      kind: LeadMailKind;
      task?: string;
      storeRelease?: boolean;
      fromProject?: string;
      dispatchId?: string;
      reportOutcome?: "progress" | "complete" | "blocked" | "needs_human";
      reportRevision?: string;
      topologyRevision?: number;
      contractDigestSummary?: string;
      text: string;
    }
  | {
      seq: number;
      ts: string;
      type: "mail_delivered";
      deliveryId: string;
      mailIds: string[];
      toAgentId: string;
      to?: MailRecipient;
    }
  | {
      seq: number;
      ts: string;
      type: "mail_acked";
      deliveryId: string;
      mailIds: string[];
      byAgentId: string;
      to?: MailRecipient;
    }
  | {
      seq: number;
      ts: string;
      type: "mail_requeued";
      deliveryId: string;
      mailIds: string[];
      reason: string;
      to?: MailRecipient;
    };

export type MailQueuedEvent = Extract<LeadMailboxEvent, { type: "mail_queued" }>;
export type MailDeliveredEvent = Extract<LeadMailboxEvent, { type: "mail_delivered" }>;
export type MailAckedEvent = Extract<LeadMailboxEvent, { type: "mail_acked" }>;
export type MailRequeuedEvent = Extract<LeadMailboxEvent, { type: "mail_requeued" }>;

export interface LeadMailItem {
  requestId?: string;
  mailId: string;
  seq: number;
  ts: string;
  to?: MailRecipient;
  from: LeadMailFrom;
  kind: LeadMailKind;
  task?: string;
  storeRelease?: boolean;
  fromProject?: string;
  dispatchId?: string;
  reportOutcome?: "progress" | "complete" | "blocked" | "needs_human";
  reportRevision?: string;
  topologyRevision?: number;
  contractDigestSummary?: string;
  text: string;
  status: "queued" | "delivered" | "acked";
  deliveryId?: string;
  toAgentId?: string;
}

export type LeadMailMessage = LeadMailItem;

export interface InFlightDelivery {
  deliveryId: string;
  toAgentId: string;
  to?: MailRecipient;
  items: LeadMailItem[];
}

export interface LeadMailboxState {
  queued: LeadMailItem[];
  inFlight: InFlightDelivery | null;
  supervisorQueued: LeadMailItem[];
  supervisorInFlight: InFlightDelivery | null;
  ackedCount: number;
}

type QueuedEvent = MailQueuedEvent;
type DeliveredEvent = MailDeliveredEvent;
type AckedEvent = MailAckedEvent;
type RequeuedEvent = MailRequeuedEvent;

/** An event minus the two stamps `appendMailboxEvent` owns. */
type PendingMailboxEvent = DistributiveOmit<LeadMailboxEvent, "seq" | "ts">;

// `Omit` does not distribute over unions; this one does.
type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

const RECIPIENTS: readonly string[] = ["lead", "supervisor"];
const FROMS: readonly string[] = ["supervisor", "lead", "owner", "peer", "system"];
const KINDS: readonly string[] = ["directive", "verdict", "needs_human", "peer_challenge", "report"];
const EVENT_TYPES: readonly string[] = ["mail_queued", "mail_delivered", "mail_acked", "mail_requeued"];

/**
 * Folds mailbox events into the present `LeadMailboxState` — pure, no I/O,
 * deterministic: the same events always fold to the same state.
 *
 * `mail_queued` pushes a queued item into the recipient's slice (`"lead"` by
 * default, or `"supervisor"` when `to === "supervisor"`). `mail_delivered`
 * moves the currently-queued items it names into that recipient's `inFlight`
 * slice — at most one live delivery per recipient, so a second deliver is
 * ignored (the writer prevents it). `mail_acked` closes the live delivery
 * into `ackedCount`. `mail_requeued` returns the batch to `queued` /
 * `supervisorQueued` and clears the active in-flight slice. Settles naming a
 * delivery that is not the live one are ignored. Queues come back in enqueue
 * order (`seq` ascending) even after a requeue interleaved with new arrivals.
 */
export function foldLeadMailboxEvents(events: readonly LeadMailboxEvent[]): LeadMailboxState {
  const queued: LeadMailItem[] = [];
  let inFlight: LeadMailboxState["inFlight"] = null;
  const supervisorQueued: LeadMailItem[] = [];
  let supervisorInFlight: LeadMailboxState["supervisorInFlight"] = null;
  let ackedCount = 0;

  for (const evt of events) {
    switch (evt.type) {
      case "mail_queued": {
        const target = evt.to === "supervisor" ? supervisorQueued : queued;
        target.push({
          mailId: evt.mailId,
          seq: evt.seq,
          ts: evt.ts,
          ...(evt.to === undefined ? {} : { to: evt.to }),
          from: evt.from,
          kind: evt.kind,
          ...(evt.task === undefined ? {} : { task: evt.task }),
          ...(evt.storeRelease === undefined ? {} : { storeRelease: evt.storeRelease }),
          ...(evt.fromProject === undefined ? {} : { fromProject: evt.fromProject }),
          ...(evt.reportOutcome === undefined ? {} : {reportOutcome:evt.reportOutcome}),
          ...(evt.reportRevision === undefined ? {} : {reportRevision:evt.reportRevision}),
          ...(evt.dispatchId === undefined ? {} : { dispatchId: evt.dispatchId }),
          ...(evt.topologyRevision === undefined ? {} : { topologyRevision: evt.topologyRevision }),
          ...(evt.contractDigestSummary === undefined ? {} : { contractDigestSummary: evt.contractDigestSummary }),
          text: evt.text,
          ...(evt.requestId === undefined ? {} : { requestId: evt.requestId }),
          status: "queued",
        });
        break;
      }
      case "mail_delivered": {
        const named = new Set(evt.mailIds);
        const isSupervisor =
          evt.to === "supervisor" ||
          (evt.to === undefined &&
            queued.every((item) => !named.has(item.mailId)) &&
            supervisorQueued.some((item) => named.has(item.mailId)));
        if (isSupervisor) {
          if (supervisorInFlight !== null) break;
          const items = supervisorQueued.filter((item) => named.has(item.mailId));
          if (items.length === 0) break;
          for (let i = supervisorQueued.length - 1; i >= 0; i--) {
            if (named.has(supervisorQueued[i]!.mailId)) supervisorQueued.splice(i, 1);
          }
          supervisorInFlight = {
            deliveryId: evt.deliveryId,
            toAgentId: evt.toAgentId,
            ...(evt.to === undefined ? {} : { to: evt.to }),
            items: items.map((item) => ({
              ...item,
              status: "delivered" as const,
              deliveryId: evt.deliveryId,
              toAgentId: evt.toAgentId,
            })),
          };
          break;
        }
        if (inFlight !== null) break; // impossible from this writer; tolerated here
        const items = queued.filter((item) => named.has(item.mailId));
        if (items.length === 0) break;
        for (let i = queued.length - 1; i >= 0; i--) {
          if (named.has(queued[i]!.mailId)) queued.splice(i, 1);
        }
        inFlight = {
          deliveryId: evt.deliveryId,
          toAgentId: evt.toAgentId,
          ...(evt.to === undefined ? {} : { to: evt.to }),
          items: items.map((item) => ({ ...item, status: "delivered" as const, deliveryId: evt.deliveryId, toAgentId: evt.toAgentId })),
        };
        break;
      }
      case "mail_acked": {
        const isSupervisor =
          evt.to === "supervisor" || (evt.to === undefined && supervisorInFlight?.deliveryId === evt.deliveryId);
        if (isSupervisor) {
          if (supervisorInFlight === null || supervisorInFlight.deliveryId !== evt.deliveryId) break;
          ackedCount += supervisorInFlight.items.length;
          supervisorInFlight = null;
          break;
        }
        if (inFlight === null || inFlight.deliveryId !== evt.deliveryId) break;
        ackedCount += inFlight.items.length;
        inFlight = null;
        break;
      }
      case "mail_requeued": {
        const isSupervisor =
          evt.to === "supervisor" || (evt.to === undefined && supervisorInFlight?.deliveryId === evt.deliveryId);
        if (isSupervisor) {
          if (supervisorInFlight === null || supervisorInFlight.deliveryId !== evt.deliveryId) break;
          for (const item of supervisorInFlight.items) {
            supervisorQueued.push({
              mailId: item.mailId,
              seq: item.seq,
              ts: item.ts,
              ...(item.to === undefined ? {} : { to: item.to }),
              from: item.from,
              kind: item.kind,
              ...(item.task === undefined ? {} : { task: item.task }),
              ...(item.storeRelease === undefined ? {} : { storeRelease: item.storeRelease }),
              ...(item.fromProject === undefined ? {} : { fromProject: item.fromProject }),
              ...(item.reportOutcome === undefined ? {} : { reportOutcome: item.reportOutcome }),
              ...(item.reportRevision === undefined ? {} : { reportRevision: item.reportRevision }),
              ...(item.dispatchId === undefined ? {} : { dispatchId: item.dispatchId }),
              ...(item.topologyRevision === undefined ? {} : { topologyRevision: item.topologyRevision }),
              ...(item.contractDigestSummary === undefined ? {} : { contractDigestSummary: item.contractDigestSummary }),
              text: item.text,
            ...(item.requestId === undefined ? {} : { requestId: item.requestId }),
              status: "queued",
            });
          }
          supervisorInFlight = null;
          break;
        }
        if (inFlight === null || inFlight.deliveryId !== evt.deliveryId) break;
        for (const item of inFlight.items) {
          queued.push({
            mailId: item.mailId,
            seq: item.seq,
            ts: item.ts,
            ...(item.to === undefined ? {} : { to: item.to }),
            from: item.from,
            kind: item.kind,
            ...(item.task === undefined ? {} : { task: item.task }),
            ...(item.storeRelease === undefined ? {} : { storeRelease: item.storeRelease }),
            ...(item.fromProject === undefined ? {} : { fromProject: item.fromProject }),
            ...(item.dispatchId === undefined ? {} : { dispatchId: item.dispatchId }),
            ...(item.topologyRevision === undefined ? {} : { topologyRevision: item.topologyRevision }),
            ...(item.contractDigestSummary === undefined ? {} : { contractDigestSummary: item.contractDigestSummary }),
            text: item.text,
            ...(item.requestId === undefined ? {} : { requestId: item.requestId }),
            status: "queued",
          });
        }
        inFlight = null;
        break;
      }
    }
  }

  return {
    queued: [...queued].sort((a, b) => a.seq - b.seq),
    inFlight,
    supervisorQueued: [...supervisorQueued].sort((a, b) => a.seq - b.seq),
    supervisorInFlight,
    ackedCount,
  };
}

export const foldMailboxEvents = foldLeadMailboxEvents;

/** Reads `<projectStateDir>/mailbox.jsonl` (missing = empty) and folds it into the present state. */
export function readLeadMailbox(path: string): LeadMailboxState {
  return foldLeadMailboxEvents(readMailboxEvents(path));
}

/** Appends `mail_queued` — the one ingress verb; `mailId` generated, `seq` prior-max+1, `ts` ISO now. */
export function enqueueLeadMail(
  path: string,
  mail: {
    requestId?: string;
    directiveText?: string;
    to?: MailRecipient;
    from: LeadMailFrom;
    kind: LeadMailKind;
    task?: string;
    storeRelease?: boolean;
    fromProject?: string;
    dispatchId?: string;
    reportOutcome?: "progress" | "complete" | "blocked" | "needs_human";
    reportRevision?: string;
    topologyRevision?: number;
    contractDigestSummary?: string;
    text: string;
  },
): QueuedEvent {
  if (mail.requestId) {
    const previous = readMailboxEvents(path).find(e => e.type === "mail_queued" && e.requestId === mail.requestId);
    if (previous?.type === "mail_queued") {
      if (isDirective(previous) && (previous.from!==mail.from || (previous.directiveText??previous.text)!==(mail.directiveText??mail.text)))
        throw Error("Directive retry changed source");
      return previous;
    }
  }
  return appendMailboxEvent(path, {
    type: "mail_queued",
    mailId: randomUUID(),
    ...(mail.kind === "directive" && mail.to !== "supervisor" && (mail.from === "owner" || mail.from === "supervisor") ? {sourceVersion: 1 as const} : {}),
    ...(mail.directiveText === undefined ? {} : { directiveText: mail.directiveText }),
    ...(mail.requestId === undefined ? {} : { requestId: mail.requestId }),
    ...(mail.to === undefined ? {} : { to: mail.to }),
    from: mail.from,
    kind: mail.kind,
    ...(mail.task === undefined ? {} : { task: mail.task }),
    ...(mail.storeRelease === undefined ? {} : { storeRelease: mail.storeRelease }),
    ...(mail.fromProject === undefined ? {} : { fromProject: mail.fromProject }),
    ...(mail.reportOutcome === undefined ? {} : {reportOutcome:mail.reportOutcome}),
    ...(mail.reportRevision === undefined ? {} : {reportRevision:mail.reportRevision}),
    ...(mail.dispatchId === undefined ? {} : { dispatchId: mail.dispatchId }),
    ...(mail.topologyRevision === undefined ? {} : { topologyRevision: mail.topologyRevision }),
    ...(mail.contractDigestSummary === undefined ? {} : { contractDigestSummary: mail.contractDigestSummary }),
    text: mail.text,
  });
}

/**
 * Appends `mail_delivered` for a batch of currently-queued mailIds with a
 * generated `deliveryId`. Refuses a second live delivery for the target
 * recipient, an empty batch, and any mailId not currently queued — the
 * impossibilities the fold only tolerates.
 */
export function deliverLeadMail(
  path: string,
  delivery: { to?: MailRecipient; mailIds: string[]; toAgentId: string },
): DeliveredEvent {
  const state = readLeadMailbox(path);
  const recipient: MailRecipient =
    delivery.to ??
    (delivery.mailIds.length > 0 &&
    state.queued.every((item) => !delivery.mailIds.includes(item.mailId)) &&
    state.supervisorQueued.some((item) => delivery.mailIds.includes(item.mailId))
      ? "supervisor"
      : "lead");
  const activeInFlight = recipient === "supervisor" ? state.supervisorInFlight : state.inFlight;
  const activeQueued = recipient === "supervisor" ? state.supervisorQueued : state.queued;
  if (activeInFlight !== null) {
    throw new FactoryError("mailbox-in-flight", `delivery ${activeInFlight.deliveryId} is still live in ${path} — settle it before delivering again`);
  }
  if (delivery.mailIds.length === 0) {
    throw new FactoryError("mailbox-empty-delivery", `a delivery into ${path} must carry at least one mail item`);
  }
  const queuedIds = new Set(activeQueued.map((item) => item.mailId));
  const unknown = delivery.mailIds.filter((id) => !queuedIds.has(id));
  if (unknown.length > 0) {
    throw new FactoryError("mailbox-unknown-mail", `cannot deliver mail that is not queued in ${path}: ${unknown.join(", ")}`);
  }
  const toField = delivery.to !== undefined ? { to: delivery.to } : recipient === "supervisor" ? { to: "supervisor" as const } : {};
  return appendMailboxEvent(path, {
    type: "mail_delivered",
    deliveryId: randomUUID(),
    mailIds: [...delivery.mailIds],
    toAgentId: delivery.toAgentId,
    ...toField,
  });
}

export const markMailDelivered = deliverLeadMail;

/**
 * Appends `mail_acked` — only the plugin calls this, when the `Lead` or
 * `Supervisor` turn that received the live delivery finishes with
 * `outcome === "completed"` (ADR 0013 Decision 4's 3-state turn-end rule).
 * Refuses anything but the live delivery and its exact batch.
 */
export function ackLeadMail(
  path: string,
  ack: { to?: MailRecipient; deliveryId: string; mailIds: string[]; byAgentId: string },
): AckedEvent {
  const recipient = requireLiveDelivery(path, ack.deliveryId, ack.mailIds, "ack", ack.to);
  const toField = ack.to !== undefined ? { to: ack.to } : recipient === "supervisor" ? { to: "supervisor" as const } : {};
  return appendMailboxEvent(path, {
    type: "mail_acked",
    deliveryId: ack.deliveryId,
    mailIds: [...ack.mailIds],
    byAgentId: ack.byAgentId,
    ...toField,
  });
}

export const ackMailDelivery = ackLeadMail;

/**
 * Appends `mail_requeued` — a failed or cancelled `Lead` or `Supervisor` turn
 * returning its batch to `queued` / `supervisorQueued`. Same live-delivery law
 * as the ack.
 */
export function requeueLeadMail(
  path: string,
  requeue: { to?: MailRecipient; deliveryId: string; mailIds: string[]; reason: string },
): RequeuedEvent {
  const recipient = requireLiveDelivery(path, requeue.deliveryId, requeue.mailIds, "requeue", requeue.to);
  const toField = requeue.to !== undefined ? { to: requeue.to } : recipient === "supervisor" ? { to: "supervisor" as const } : {};
  return appendMailboxEvent(path, {
    type: "mail_requeued",
    deliveryId: requeue.deliveryId,
    mailIds: [...requeue.mailIds],
    reason: requeue.reason,
    ...toField,
  });
}

export const requeueMailDelivery = requeueLeadMail;

/**
 * Startup recovery: fold the file and, when a delivered batch never got its
 * settle, append `mail_requeued` carrying the caller's reason
 * (`"daemon-restart"` on plugin boot recovers both `lead` and `supervisor`
 * slices; `"lead-rotated"` or `to === "lead"` recovers the `lead` slice).
 * Nothing in flight — nothing appended, so a second run never duplicates the
 * line.
 */
export function recoverLeadMailbox(path: string, reason: string, to?: MailRecipient): RequeuedEvent[] {
  const state = readLeadMailbox(path);
  const events: RequeuedEvent[] = [];
  const recoverLead = to === "lead" || to === undefined;
  const recoverSupervisor = to === "supervisor" || (to === undefined && reason !== "lead-rotated");

  if (recoverLead && state.inFlight !== null) {
    events.push(
      appendMailboxEvent(path, {
        type: "mail_requeued",
        deliveryId: state.inFlight.deliveryId,
        mailIds: state.inFlight.items.map((item) => item.mailId),
        reason,
        ...(to === "lead" ? { to: "lead" as const } : {}),
      }),
    );
  }
  if (recoverSupervisor && state.supervisorInFlight !== null) {
    events.push(
      appendMailboxEvent(path, {
        type: "mail_requeued",
        deliveryId: state.supervisorInFlight.deliveryId,
        mailIds: state.supervisorInFlight.items.map((item) => item.mailId),
        reason,
        to: "supervisor",
      }),
    );
  }
  return events;
}

/** The shared writer-side law of ack and requeue: they settle THE live delivery, naming exactly its batch. */
function requireLiveDelivery(
  path: string,
  deliveryId: string,
  mailIds: string[],
  act: string,
  to?: MailRecipient,
): MailRecipient {
  const state = readLeadMailbox(path);
  const recipient: MailRecipient =
    to ?? (state.supervisorInFlight?.deliveryId === deliveryId ? "supervisor" : "lead");
  const activeInFlight = recipient === "supervisor" ? state.supervisorInFlight : state.inFlight;
  if (activeInFlight === null) {
    throw new FactoryError("mailbox-idle", `no delivery is live in ${path} — nothing to ${act}`);
  }
  if (activeInFlight.deliveryId !== deliveryId) {
    throw new FactoryError("mailbox-idle", `delivery ${deliveryId} is not the live delivery (${activeInFlight.deliveryId}) in ${path}`);
  }
  const live = new Set(activeInFlight.items.map((item) => item.mailId));
  if (mailIds.length !== live.size || mailIds.some((id) => !live.has(id))) {
    throw new FactoryError("mailbox-unknown-mail", `the ${act} of ${deliveryId} must name exactly the live batch in ${path}`);
  }
  return recipient;
}

/**
 * Assigns `seq` = prior-max+1, stamps `ts` (ISO 8601 UTC), appends one JSONL
 * line, and returns the event. Re-reads (and re-validates) the whole file
 * first: the single writer's serialized lane makes read-then-append atomic in
 * practice, and a corrupted file refuses to grow rather than appending onto
 * damage.
 */
function appendMailboxEvent<T extends PendingMailboxEvent>(path: string, pending: T): T & { seq: number; ts: string } {
  mkdirSync(dirname(path), { recursive: true });
  const events = readMailboxEvents(path);
  const record = { seq: (events.at(-1)?.seq ?? 0) + 1, ts: new Date().toISOString(), ...pending } as T & { seq: number; ts: string };
  if (isDirective(record)) preserveSource(path, record);
  appendFileSync(path, `${JSON.stringify(record)}\n`);
  return record;
}

/** Loads and validates every line, quarantining an unterminated tail (a torn append was never an event). */
export function readMailboxEvents(path: string): LeadMailboxEvent[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }

  if (raw !== "" && !raw.endsWith("\n")) {
    raw = quarantineUnterminatedTail(path, raw);
  }
  if (raw === "") return [];

  const events: LeadMailboxEvent[] = [];
  const lines = raw.split("\n");
  let prevSeq = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === "") {
      if (i === lines.length - 1) break; // trailing newline after the last event is fine
      throw new FactoryError("corrupted-mailbox", `blank line at line ${i + 1} of ${path}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new FactoryError("corrupted-mailbox", `line ${i + 1} of ${path} is not valid JSON: ${line.slice(0, 80)}`);
    }
    const evt = parsed as LeadMailboxEvent;
    if (!shapeIsValid(evt, prevSeq)) {
      throw new FactoryError("corrupted-mailbox", `line ${i + 1} of ${path} is not a valid mailbox event`);
    }
    prevSeq = evt.seq;
    events.push(evt);
  }
  return events;
}

/** Per-event required shape, mirroring the ledger's law: damage is refused, never guessed at. */
function shapeIsValid(evt: LeadMailboxEvent, prevSeq: number): boolean {
  if (typeof evt !== "object" || evt === null) return false;
  const asRecord = evt as unknown as Record<string, unknown>;
  if (typeof asRecord.seq !== "number" || !Number.isInteger(asRecord.seq) || asRecord.seq <= prevSeq) return false;
  if (typeof asRecord.ts !== "string") return false;
  if (!EVENT_TYPES.includes(asRecord.type as string)) return false;
  if (asRecord.to !== undefined && !RECIPIENTS.includes(asRecord.to as string)) return false;
  const mailIdsOk = (value: unknown): boolean => Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string");
  switch (evt.type) {
    case "mail_queued":
      return (
        typeof asRecord.mailId === "string" &&
        FROMS.includes(asRecord.from as string) &&
        KINDS.includes(asRecord.kind as string) &&
        (asRecord.task === undefined || typeof asRecord.task === "string") &&
        (asRecord.storeRelease === undefined || typeof asRecord.storeRelease === "boolean") &&
        (asRecord.fromProject === undefined || typeof asRecord.fromProject === "string") &&
        (asRecord.directiveText === undefined || typeof asRecord.directiveText === "string") &&
        (asRecord.sourceVersion === undefined || asRecord.sourceVersion === 1) &&
        (asRecord.reportOutcome === undefined || ["progress", "complete", "blocked", "needs_human"].includes(String(asRecord.reportOutcome))) &&
        (asRecord.reportRevision === undefined || typeof asRecord.reportRevision === "string") &&
        (asRecord.dispatchId === undefined || typeof asRecord.dispatchId === "string") &&
        (asRecord.topologyRevision === undefined || (typeof asRecord.topologyRevision === "number" && Number.isInteger(asRecord.topologyRevision) && asRecord.topologyRevision >= 0)) &&
        (asRecord.contractDigestSummary === undefined || typeof asRecord.contractDigestSummary === "string") &&
        typeof asRecord.text === "string"
      );
    case "mail_delivered":
      return typeof asRecord.deliveryId === "string" && mailIdsOk(asRecord.mailIds) && typeof asRecord.toAgentId === "string";
    case "mail_acked":
      return typeof asRecord.deliveryId === "string" && mailIdsOk(asRecord.mailIds) && typeof asRecord.byAgentId === "string";
    case "mail_requeued":
      return typeof asRecord.deliveryId === "string" && mailIdsOk(asRecord.mailIds) && typeof asRecord.reason === "string";
  }
}

/**
 * Moves the unterminated tail of the mailbox file to `<path>.quarantine` and
 * truncates the mailbox to its last complete line — the ledger's own recovery
 * (ADR 0003), reused: nothing half-written is trusted, and nothing is
 * silently lost.
 */
function quarantineUnterminatedTail(path: string, raw: string): string {
  const lastNewline = raw.lastIndexOf("\n");
  const complete = lastNewline === -1 ? "" : raw.slice(0, lastNewline + 1);
  const tail = raw.slice(lastNewline + 1);
  appendFileSync(`${path}.quarantine`, `${tail}\n`);
  const fd = openSync(path, "r+");
  try {
    writeSync(fd, complete);
    ftruncateSync(fd, Buffer.byteLength(complete));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return complete;
}

export const ACTIVE_DIRECTIVE_MAX_BYTES = 2560;
const DIRECTIVE_ELISION_SEPARATOR = "\n… [middle elided] …\n";

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text === "") return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

function sliceUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text === "") return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const chars = [...text];
  let start = chars.length;
  let bytes = 0;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const chBytes = Buffer.byteLength(chars[i]!, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    start = i;
  }
  return chars.slice(start).join("");
}

/**
 * Middle-elides an oversized directive to at most `maxBytes` UTF-8 bytes
 * using `"\n… [middle elided] …\n"`, reserving ~55% for head and ~45% for tail
 * while respecting UTF-8 codepoint boundaries and line boundaries when convenient.
 */
export function elideDirectiveMiddle(text: string, maxBytes: number = ACTIVE_DIRECTIVE_MAX_BYTES): string {
  if (maxBytes <= 0) return "";
  if (!Number.isFinite(maxBytes)) return text;
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;

  const sepBytes = Buffer.byteLength(DIRECTIVE_ELISION_SEPARATOR, "utf8");
  if (maxBytes <= sepBytes) {
    return sliceUtf8Prefix(text, maxBytes);
  }

  const remaining = maxBytes - sepBytes;
  const headBudget = Math.floor(remaining * 0.55);
  const tailBudget = remaining - headBudget;

  let head = sliceUtf8Prefix(text, headBudget);
  if (head.length < text.length) {
    const lastNewline = head.lastIndexOf("\n");
    if (lastNewline > 0) {
      const snapped = head.slice(0, lastNewline);
      if (Buffer.byteLength(snapped, "utf8") >= Math.floor(headBudget * 0.4)) {
        head = snapped;
      }
    }
  }

  let tail = sliceUtf8Suffix(text, tailBudget);
  if (tail.length < text.length) {
    const firstNewline = tail.indexOf("\n");
    if (firstNewline !== -1 && firstNewline < tail.length - 1) {
      const snapped = tail.slice(firstNewline + 1);
      if (Buffer.byteLength(snapped, "utf8") >= Math.floor(tailBudget * 0.4)) {
        tail = snapped;
      }
    }
  }

  const combined = `${head}${DIRECTIVE_ELISION_SEPARATOR}${tail}`;
  if (Buffer.byteLength(combined, "utf8") <= maxBytes) {
    return combined;
  }
  return `${sliceUtf8Prefix(head, headBudget)}${DIRECTIVE_ELISION_SEPARATOR}${sliceUtf8Suffix(tail, tailBudget)}`;
}

export interface AggregateActiveDirectiveOptions {
  productMailboxEvents?: readonly LeadMailboxEvent[];
  projectSlug?: string;
  maxBytes?: number;
}

interface ReportBoundary {
  ts: string;
  tsMs: number;
  seq: number;
  idx: number;
}

function parseTimestampMs(ts: string): number {
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function isNewerBoundary(candidate: ReportBoundary, current: ReportBoundary | undefined): boolean {
  if (current === undefined) return true;
  if (!Number.isNaN(candidate.tsMs) && !Number.isNaN(current.tsMs)) {
    if (candidate.tsMs !== current.tsMs) return candidate.tsMs > current.tsMs;
  } else if (candidate.ts !== current.ts) {
    return candidate.ts > current.ts;
  }
  if (candidate.seq !== current.seq) return candidate.seq > current.seq;
  return candidate.idx > current.idx;
}

function isDirectiveAfterStandaloneBoundary(
  evt: MailQueuedEvent,
  idx: number,
  boundary: ReportBoundary,
): boolean {
  const dMs = parseTimestampMs(evt.ts);
  if (!Number.isNaN(dMs) && !Number.isNaN(boundary.tsMs)) {
    if (dMs !== boundary.tsMs) return dMs > boundary.tsMs;
  } else if (evt.ts !== boundary.ts) {
    return evt.ts > boundary.ts;
  }
  return evt.seq !== boundary.seq ? evt.seq > boundary.seq : idx > boundary.idx;
}

function isDirectiveAfterProductBoundary(evt: MailQueuedEvent, boundary: ReportBoundary): boolean {
  const dMs = parseTimestampMs(evt.ts);
  if (!Number.isNaN(dMs) && !Number.isNaN(boundary.tsMs)) {
    return dMs > boundary.tsMs;
  }
  return evt.ts > boundary.ts;
}

/**
 * Aggregates all active Supervisor->Lead directive texts (`evt.type === "mail_queued"`,
 * `evt.to === undefined || evt.to === "lead"`, `evt.from === "supervisor"`, `evt.kind === "directive"`)
 * recorded after the latest completed `lead_report_to_supervisor` boundary across standalone
 * `<projectStateDir>/mailbox.jsonl` and optional `<productDir>/supervisor-mailbox.jsonl`.
 * Returns `null` when no active directive exists, or middle-elides to `ACTIVE_DIRECTIVE_MAX_BYTES`.
 */
export function aggregateActiveDirective(
  events: readonly LeadMailboxEvent[],
  options?: AggregateActiveDirectiveOptions,
): string | null {
  const settled = new Set<string>();
  let latestStandaloneReport: ReportBoundary | undefined;
  for (let i = 0; i < events.length; i += 1) {
    const evt = events[i]!;
    if (
      evt.type === "mail_queued" &&
      evt.to === "supervisor" &&
      evt.from === "lead" &&
      evt.kind === "report"
    ) {
      if (evt.reportOutcome !== undefined) {
        if(evt.reportOutcome==="complete" && evt.reportRevision) settled.add(evt.reportRevision);
        continue;
      }
      const candidate: ReportBoundary = {
        ts: evt.ts,
        tsMs: parseTimestampMs(evt.ts),
        seq: evt.seq,
        idx: i,
      };
      if (isNewerBoundary(candidate, latestStandaloneReport)) {
        latestStandaloneReport = candidate;
      }
    }
  }

  let latestProductReport: ReportBoundary | undefined;
  const productEvents = options?.productMailboxEvents;
  if (productEvents !== undefined) {
    const projectSlug = options?.projectSlug;
    for (let i = 0; i < productEvents.length; i += 1) {
      const evt = productEvents[i]!;
      if (
        evt.type === "mail_queued" &&
        evt.to === "supervisor" &&
        evt.from === "lead" &&
        evt.kind === "report" &&
        (projectSlug === undefined || evt.fromProject === projectSlug)
      ) {
        if (evt.reportOutcome !== undefined) {
          if(evt.reportOutcome==="complete" && evt.reportRevision) settled.add(evt.reportRevision);
          continue;
        }
        const candidate: ReportBoundary = {
          ts: evt.ts,
          tsMs: parseTimestampMs(evt.ts),
          seq: evt.seq,
          idx: i,
        };
        if (isNewerBoundary(candidate, latestProductReport)) {
          latestProductReport = candidate;
        }
      }
    }
  }

  const activeTexts: string[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const evt = events[i]!;
    if (
      evt.type !== "mail_queued" ||
      (evt.to !== undefined && evt.to !== "lead") ||
      evt.from !== "supervisor" ||
      evt.kind !== "directive"
    ) {
      continue;
    }
    if (settled.has(evt.mailId)) continue;
    if (latestStandaloneReport !== undefined && !isDirectiveAfterStandaloneBoundary(evt, i, latestStandaloneReport)) {
      continue;
    }
    if (latestProductReport !== undefined && !isDirectiveAfterProductBoundary(evt, latestProductReport)) {
      continue;
    }
    const trimmed = evt.text.trim();
    if (trimmed !== "") {
      activeTexts.push(trimmed);
    }
  }

  if (activeTexts.length === 0) return null;
  const joined = activeTexts.length === 1 ? activeTexts[0]! : activeTexts.join("\n\n---\n\n");
  const maxBytes = options?.maxBytes ?? ACTIVE_DIRECTIVE_MAX_BYTES;
  return elideDirectiveMiddle(joined, maxBytes);
}
