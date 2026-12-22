/** Synchronous Play operations have their own receipts, separate from phase-run ledger actions. */
export const PLAY_ACTIONS = [
  "inspect-store", "watch-review", "reconcile-store", "audit-listing", "sync-listing",
  "prepare-production", "validate-release", "create-draft", "submit-review",
] as const;
export type PlayAction = typeof PLAY_ACTIONS[number];
export function isPlayAction(action: string): action is PlayAction {
  return (PLAY_ACTIONS as readonly string[]).includes(action);
}
