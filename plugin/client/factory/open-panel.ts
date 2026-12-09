/**
 * Capability-gated Factory panel opener (ADR 0086):
 * - Uses `workspaceLayout(workspaceId).open({ panelId: "paseo-factory" }, { placement: { type: "focused" } })`
 *   when the Paseo v0.20+ layout API is available.
 * - For cross-screen global callers (Overview / Onboarding), pairs `workspaceLayout(workspaceId).open(...)`
 *   with `navigation.openWorkspace(...)`.
 * - Falls back to `openPanel` when `workspaceLayout` (or `navigation.openWorkspace` in global mode) is
 *   absent or when `PluginWorkspaceUnavailableError` is thrown.
 *
 * Uses a namespace import for `@getpaseo/plugin/client` (never a named value import for
 * `PluginWorkspaceUnavailableError`) so legacy hosts and minimal test mocks without it still bundle.
 */
import * as pluginClient from "@getpaseo/plugin/client";
import type {
  PluginClientContext,
  PluginClientOpenPanelOptions,
  PluginHostNavigationActions,
  PluginWorkspaceLayout,
} from "@getpaseo/plugin/client";

const FACTORY_PANEL_ID = "paseo-factory";

export type OpenFactoryWorkspacePanelOptions = {
  mode?: "workspace";
  workspaceId?: string | undefined;
  workspaceLayout?: PluginWorkspaceLayout | ((workspaceId: string) => PluginWorkspaceLayout) | undefined;
  openPanel?: (() => void) | undefined;
};

export type OpenFactoryGlobalPanelOptions = {
  mode: "global";
  workspaceId: string;
  hostId?: string | undefined;
  navigation?: (Pick<PluginHostNavigationActions, "openWorkspace"> & { supportsFocusHost?: boolean }) | undefined;
  workspaceLayout?: ((workspaceId: string) => PluginWorkspaceLayout) | undefined;
  openPanel?: ((id: string, options: PluginClientOpenPanelOptions) => void) | undefined;
};

export type OpenFactoryPanelOptions = OpenFactoryWorkspacePanelOptions | OpenFactoryGlobalPanelOptions;

export function workspaceLayoutOf(
  client: PluginClientContext,
): ((workspaceId: string) => PluginWorkspaceLayout) | undefined {
  return typeof (client as { workspaceLayout?: unknown }).workspaceLayout === "function"
    ? (workspaceId: string) => client.workspaceLayout(workspaceId)
    : undefined;
}

export function isWorkspaceUnavailableError(error: unknown): boolean {
  const ctor = (pluginClient as { PluginWorkspaceUnavailableError?: unknown }).PluginWorkspaceUnavailableError;
  if (typeof ctor === "function" && error instanceof (ctor as new (...args: never[]) => Error)) {
    return true;
  }
  return error instanceof Error && error.name === "PluginWorkspaceUnavailableError";
}

export function openFactoryPanel(options: OpenFactoryPanelOptions): void {
  if (options.mode === "global") {
    const focusHostOption = options.navigation?.supportsFocusHost === true ? { focusHost: true } : {};
    const navInput = {
      workspaceId: options.workspaceId,
      ...(options.hostId ? { serverId: options.hostId } : {}),
      ...focusHostOption,
    };
    if (
      options.workspaceId.trim() !== "" &&
      typeof options.workspaceLayout === "function" &&
      typeof options.navigation?.openWorkspace === "function"
    ) {
      try {
        options.workspaceLayout(options.workspaceId).open(
          { panelId: FACTORY_PANEL_ID },
          { placement: { type: "focused" } },
        );
        options.navigation.openWorkspace(navInput);
        return;
      } catch (err) {
        if (!isWorkspaceUnavailableError(err)) throw err;
      }
    }
    if (typeof options.navigation?.openWorkspace === "function") {
      options.navigation.openWorkspace(navInput);
    }
    options.openPanel?.(FACTORY_PANEL_ID, { workspaceId: options.workspaceId, location: "workspace" });
    return;
  }

  try {
    const handle =
      typeof options.workspaceLayout === "function"
        ? typeof options.workspaceId === "string" && options.workspaceId.trim() !== ""
          ? options.workspaceLayout(options.workspaceId)
          : undefined
        : options.workspaceLayout;
    if (typeof handle?.open === "function") {
      handle.open({ panelId: FACTORY_PANEL_ID }, { placement: { type: "focused" } });
      return;
    }
  } catch (err) {
    if (!isWorkspaceUnavailableError(err)) throw err;
  }
  options.openPanel?.();
}
