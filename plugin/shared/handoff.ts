import { z } from "zod";

export const LaneRefSchema = z.object({
  provider: z.string(),
  model: z.string(),
  thinking: z.string().optional(),
  accountSlot: z.string().optional(),
});
export type LaneRef = z.infer<typeof LaneRefSchema>;
export const HandoffProgressSchema = z.object({
  seat: z.string(),
  reason: z.enum(["context-mark", "provider-change", "owner", "quota-limit"]),
  state: z.enum(["scheduled", "handing-over", "creating-successor", "done", "substitute", "failed"]),
  fromLane: LaneRefSchema,
  toLane: LaneRefSchema,
  waitingPeers: z.number().int().optional(),
  handover: z.enum(["extracted", "substitute"]).optional(),
  failure: z.string().optional(),
  startedAt: z.string(),
  updatedAt: z.string(),
});
export type HandoffProgress = z.infer<typeof HandoffProgressSchema>;
export type HandoffAction = "start" | "replaceNow" | "cancel" | "retry" | "handover";
export interface HandoffRequest {
  slug: string;
  seat?: string;
  action: HandoffAction;
  reason?: HandoffProgress["reason"];
  fromLane?: string;
  toLane?: string;
  /** Optional Owner choice for a Peer successor. */
  lane?: string;
  /** Optional Codex account slot id for the successor seat. */
  toAccountSlot?: string;
  /** When true on action: "start", hold in rotation_pending until Lead is seat-ready and no Peer is in flight. */
  quietPoint?: boolean;
}
export type HandoffReply =
  | { ok: true; progress: HandoffProgress | null; text?: string; source?: "extracted" | "substitute" }
  | { ok: false; code: string; error: string };
