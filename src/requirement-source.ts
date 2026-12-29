import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeDurableFile } from "./history-stage.ts";
import type { LeadMailboxEvent } from "./mailbox.ts";

export type Source = Extract<LeadMailboxEvent, { type: "mail_queued" }>;

export function isDirective(e: LeadMailboxEvent): e is Source {
  return (
    e.type === "mail_queued" &&
    e.to !== "supervisor" &&
    e.kind === "directive" &&
    (e.from === "owner" || e.from === "supervisor")
  );
}

export function requirementDir(mailbox: string) {
  return join(dirname(mailbox), "requirements");
}

export function atomicRecord(path: string, value: unknown) {
  writeDurableFile(path, JSON.stringify(value));
}

// Write ahead of delivery. A crash before the mailbox append leaves an
// unconfirmed source, which blocks completion until reconciled.
export function preserveSource(mailbox: string, source: Source) {
  const path = join(requirementDir(mailbox), source.mailId + ".json");
  if (existsSync(path)) {
    if (readFileSync(path, "utf8") !== JSON.stringify(source)) throw Error("Directive ID collision");
    return;
  }
  atomicRecord(path, source);
}
