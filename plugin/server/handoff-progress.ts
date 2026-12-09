/** Durable per-seat handoff progress, shared by all three seat runtimes. */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { atomicJson } from "./core/json-store.ts";
import { findProductByProject, productHandoffProgressPath, readProductRegistration } from "./core/products.ts";
import { projectStateDir } from "./core/project.ts";
import { parseLane } from "./core/lanes.ts";
import { HandoffProgressSchema } from "../shared/handoff.ts";
import type { HandoffProgress, LaneRef } from "../shared/handoff.ts";

export const HANDOFF_DONE_WINDOW_MS = 20_000;

export function laneRef(value: string): LaneRef {
  const lane = parseLane(value);
  return { provider: lane?.provider ?? value, model: lane?.model ?? "", ...(lane?.thinking ? { thinking: lane.thinking } : {}) };
}

export function laneValue(lane: LaneRef): string {
  return `${lane.provider}/${lane.model}${lane.thinking ? `:${lane.thinking}` : ""}`;
}

const resolveProductForSupervisorSeat = (stateDir: string, slug: string) =>
  findProductByProject(stateDir, slug) ?? readProductRegistration(stateDir, slug);

const pathOf = (stateDir: string, slug: string, seat: string) => {
  if (seat === "supervisor") {
    const product = resolveProductForSupervisorSeat(stateDir, slug);
    if (product !== undefined) return productHandoffProgressPath(stateDir, product.slug);
  }
  return join(projectStateDir(stateDir, slug), `handoff-${seat.replace(/[^a-zA-Z0-9-]/g, "-")}.json`);
};

/** Expiring the display record never removes the separate handover document. */
export function readHandoffProgress(stateDir: string, slug: string, seat: string): HandoffProgress | null {
  try {
    const parsed = HandoffProgressSchema.safeParse(JSON.parse(readFileSync(pathOf(stateDir, slug, seat), "utf8")));
    if (!parsed.success) return null;
    if (parsed.data.state === "done" && Date.now() - Date.parse(parsed.data.updatedAt) > HANDOFF_DONE_WINDOW_MS) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export interface HandoffProgressChangeEvent {
  stateDir: string;
  projectSlug: string;
  productSlug?: string;
  seat: string;
  progress: HandoffProgress | null;
}

export type HandoffProgressListener = (event: HandoffProgressChangeEvent) => void;

const progressListeners = new Set<HandoffProgressListener>();

/** Registers a listener notified whenever `writeHandoffProgress` persists or clears state. */
export function onHandoffProgressChange(listener: HandoffProgressListener): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}

export function writeHandoffProgress(stateDir: string, slug: string, progress: HandoffProgress | null, seat = progress?.seat ?? "lead"): void {
  const path = pathOf(stateDir, slug, seat);
  const product = seat === "supervisor" ? resolveProductForSupervisorSeat(stateDir, slug) : undefined;
  const projectSlug = product !== undefined && product.slug === slug ? product.primaryProject : slug;
  if (progress === null) rmSync(path, { force: true });
  else atomicJson(path, progress);
  for (const listener of [...progressListeners]) {
    try {
      listener({
        stateDir,
        projectSlug,
        ...(product !== undefined ? { productSlug: product.slug } : {}),
        seat,
        progress,
      });
    } catch {
      // listener failures never abort handoff progress persistence
    }
  }
}
