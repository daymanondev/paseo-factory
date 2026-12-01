/**
 * A request channel owned by one contributed client (and therefore one host)
 * for deep-linking into a specific Settings section (for example, `vault`
 * with a Project's pre-selected `appKey` / `projectRoot`). The SDK
 * `openSettings` API takes only the settings screen id, so this channel
 * delivers the focus context without polluting the server snapshot.
 */
import type { SettingsSectionId } from "./settings-state.ts";

export interface SettingsOpenRequest {
  readonly sequence: number;
  readonly section?: SettingsSectionId;
  readonly appKey?: string;
  readonly projectRoot?: string;
  readonly openImport?: boolean;
}

export type SettingsOpenInput = Omit<SettingsOpenRequest, "sequence">;

export function createSettingsRequests() {
  let sequence = 0;
  let pending: SettingsOpenRequest | null = null;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get(): SettingsOpenRequest | null {
      return pending;
    },
    request(input: SettingsOpenInput): void {
      pending = { sequence: ++sequence, ...input };
      notify();
    },
    consume(request: SettingsOpenRequest): void {
      if (pending?.sequence !== request.sequence) return;
      pending = null;
      notify();
    },
  };
}

export type SettingsRequests = ReturnType<typeof createSettingsRequests>;
