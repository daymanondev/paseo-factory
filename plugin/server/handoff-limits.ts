/**
 * The seat handoff's limits, in a leaf module (v0.6.0 W5, ADR 0056):
 * `lead-mailbox.ts` owns the rotation runtime and re-exports these names,
 * while `panel.ts` (reached from `view.ts`, which the mailbox itself imports)
 * reads them here so the Project panel never imports the runtime — that
 * import would close a cycle.
 */

/**
 * The unknown-window caps (ADR 0057 §7; amended by ADR 0093): Lead 160k,
 * Supervisor and Peer 200k. A model whose window is known still hands off at
 * 65% (Lead) / 80% (Supervisor/Peer) of it when that is lower, so the
 * extraction turn always has room.
 */
export const SUPERVISOR_HANDOFF_MARK_TOKENS = 200_000;
export const LEAD_ROTATE_TOKENS = 160_000;
export const PEER_CONTEXT_MARK_TOKENS = 200_000;
/** Stop writable zero-progress Peers early (150k on 200k mark) instead of burning 150k -> 200k with zero edits. */
export const ZERO_PROGRESS_EARLY_STOP_RATIO = 0.75;

/** One mark for both the runtime trigger and the Owner's context bar. */
export function handoffMarkTokens(role: "supervisor" | "lead" | "peer", maxTokens?: number | null): number {
  const cap =
    role === "lead"
      ? LEAD_ROTATE_TOKENS
      : role === "supervisor"
        ? SUPERVISOR_HANDOFF_MARK_TOKENS
        : PEER_CONTEXT_MARK_TOKENS;
  if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0) return cap;
  return Math.min(cap, Math.floor(maxTokens * (role === "lead" ? 0.65 : 0.8)));
}

/** Early-stop threshold for writable Peers with zero worktree progress (75% of the Peer mark). */
export function peerZeroProgressStopTokens(maxTokens?: number | null): number {
  return Math.floor(handoffMarkTokens("peer", maxTokens) * ZERO_PROGRESS_EARLY_STOP_RATIO);
}

/**
 * The Dual-Fuse `Lead handoff` extraction window (v0.0.28, ADR 0018 §3;
 * pause-aware since v0.2.2, ADR 0050 Decision 3): 180,000 ms (180 seconds)
 * per extraction send. When the window elapses, the runtime trips Fuse 2 only
 * over a genuinely dead or hung Lead (absent, `error`, or still `running`) —
 * an alive `idle`/`closed` Lead (the paused-mid-extraction shape) is re-sent
 * the fixed prompt within `HANDOFF_EXTRACTION_MAX_SENDS` instead, and the
 * window resets with each send.
 */
export const HANDOFF_EXTRACTION_TIMEOUT_MS = 180_000;

/**
 * The per-`handing_over`-episode extraction send ceiling (v0.2.2, ADR 0050
 * Decision 2): the original prompt plus at most 2 re-sends. A repeatedly
 * stopped extraction can never ping-pong forever — at the ceiling the
 * runtime completes the handoff via the degraded path instead of sending
 * again.
 */
export const HANDOFF_EXTRACTION_MAX_SENDS = 3;
