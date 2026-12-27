import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadClientModule } from "./client-markup.ts";
import type { PanelView } from "../plugin/shared/view.ts";

const theme = {
  mode: "dark",
  colors: {
    surface0: "#0b0d12",
    surface1: "#12161f",
    surface2: "#1a202c",
    border: "#2a3342",
    foreground: "#edf2f7",
    foregroundMuted: "#a0aec0",
    accent: "#38bdf8",
    accentForeground: "#0b0d12",
    statusSuccess: "#34d399",
    statusWarning: "#fbbf24",
    statusDanger: "#f87171",
    statusInfo: "#60a5fa",
  },
};

function makeDraftPanel(): PanelView {
  return {
    handoffs: [],
    profile: { active: null, list: [], modified: false },
    defaultWorker: null,
    isProject: true,
    name: "PlayfulApp",
    summary: "Idle",
    needsYou: [
      {
        key: "design-draft-review",
        kind: "design-draft-review",
        title: "Design draft ready for preview & approval",
        detail: "2 screen(s) · 1 changed/new awaiting review in Factory Design Studio.",
        action: { kind: "open-design-studio", label: "Open Design Studio" },
      },
    ],
    seats: {
      supervisor: { role: "supervisor", vacant: true, agentId: null, statusLabel: "vacant", tone: "normal", model: null, hint: null, context: null, allowedActions: [] },
      lead: { role: "lead", vacant: true, agentId: null, statusLabel: "vacant", tone: "normal", model: null, hint: null, context: null, allowedActions: [] },
      peers: [],
      supervisorCandidates: [],
    },
    openDesign: {
      state: "linked",
      projectName: "Factory Design Studio",
      syncedAt: null,
      detail: null,
      source: "factory-native",
      status: "draft",
      archetype: "playful-gamified",
      archetypeLocked: true,
      screenCount: 2,
      changedCount: 1,
      pinCount: 0,
    },
    onboarding: null,
    taskCounts: { active: 0, ready: 0, accepted: 0, closed: 0 },
    now: Date.now(),
  } as unknown as PanelView;
}

const noop = () => {};
const actions = {
  openAgent: noop,
  installPrerequisites: noop,
  handoffStart: noop,
  handoffReplaceNow: noop,
  handoffCancel: noop,
  handoffRetry: noop,
  viewHandover: noop,
  startSupervisor: noop,
  reopenSeat: noop,
  syncOpenDesign: noop,
  openDesignStudio: noop,
  adoptSupervisor: noop,
  saveSeatModel: noop,
  setMachineDefault: noop,
  applyProfile: noop,
  toggleSkillPack: noop,
  resetSkillPacks: noop,
  saveProfile: noop,
  resetProjectLanes: noop,
  cancelGateQueueItem: noop,
  resumePeer: noop,
  handBackPeerToLead: noop,
  approveSetupProposal: noop,
  declineSetupProposal: noop,
  dismissSetupProposal: noop,
  manageSkillPacks: noop,
  busy: false,
};

test("Design Studio card renders Factory-native draft badge, locked Brand Style, and mobile read-only safety", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const desktop = renderToStaticMarkup(
    createElement(ProjectPanel, {
      theme,
      panel: makeDraftPanel(),
      mobile: false,
      now: Date.now(),
      daemonError: null,
      initialUi: { tab: "project" },
      actions,
      openDesignActions: createElement("div", { "data-testid": "studio-controls" }, "controls"),
    }),
  );
  assert.match(desktop, /Design Studio/);
  assert.match(desktop, /Draft · Review/);
  assert.match(desktop, /Brand: playful-gamified \(Locked\)/);
  assert.match(desktop, /2 screen\(s\) · 1 changed\/new/);
  assert.match(desktop, /studio-controls/);

  const mobile = renderToStaticMarkup(
    createElement(ProjectPanel, {
      theme,
      panel: makeDraftPanel(),
      mobile: true,
      now: Date.now(),
      daemonError: null,
      initialUi: { tab: "project" },
      actions,
    }),
  );
  assert.match(mobile, /Draft · Review/);
  assert.match(mobile, /Brand: playful-gamified \(Locked\)/);
  assert.match(mobile, /Preview and approve in Design Studio on Paseo Desktop\./);
  assert.doesNotMatch(mobile, /studio-controls/);
});

test("OpenDesignControl opens external standalone web URL without preview.bundle fallback or Brand Style / Prep modals", async () => {
  const { build } = await import("esbuild");
  const { createRequire } = await import("node:module");
  const { JSDOM } = await import(["jsdom"].join(""));
  const { createRoot } = await import("react-dom/client");
  const { act } = await import("react");

  const bundle = await build({
    entryPoints: ["plugin/client/factory/open-design.tsx"],
    bundle: true,
    write: false,
    format: "cjs",
    jsx: "automatic",
    external: ["react", "react/jsx-runtime"],
    plugins: [
      {
        name: "od-native-adapter",
        setup(b) {
          b.onResolve({ filter: /^(react-native|@getpaseo\/plugin\/client\/ui|@getpaseo\/plugin\/client)$/ }, (args) => ({ path: args.path, namespace: "od-native" }));
          b.onLoad({ filter: /.*/, namespace: "od-native" }, () => ({
            loader: "js",
            contents: `
              const React = require('react');
              const tag = (name) => ({ children, onPress, disabled, testID, style }) =>
                React.createElement(name, { disabled, onClick: onPress, 'data-testid': testID, 'data-style': typeof style === 'object' && style !== null ? JSON.stringify(style) : undefined }, typeof children === 'function' ? children({ pressed: false }) : children);
              exports.View = tag('div'); exports.ScrollView = tag('div'); exports.Text = tag('span'); exports.Pressable = tag('button');
              exports.Icon = () => null;
              exports.Platform = { OS: 'web', select: (spec) => spec.web ?? spec.default };
              exports.useRpc = (contract) => React.useCallback((input) => globalThis.__odTestRpc(contract.name, input), [contract]);
              exports.openExternalUrl = async (url) => globalThis.__odTestOpenUrl(url);
              exports.DocumentFrame = () => React.createElement('div', { 'data-testid': 'studio-frame' });
              const Modal = ({ children, open }) => open ? React.createElement('div', {}, children) : null;
              Modal.Content = tag('div');
              exports.Modal = Modal;
            `,
          }));
        },
      },
    ],
  });
  const mod = { exports: {} as { OpenDesignControl: (props: Record<string, unknown>) => any } };
  new Function("require", "module", "exports", bundle.outputFiles[0]!.text)(createRequire(import.meta.url), mod, mod.exports);
  const { OpenDesignControl } = mod.exports;

  const dom = new JSDOM("<!doctype html><div id=root></div>");
  const g = globalThis as Record<string, any>;
  const saved = {
    window: g.window,
    document: g.document,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    __odTestRpc: g.__odTestRpc,
    __odTestOpenUrl: g.__odTestOpenUrl,
    fetch: g.fetch,
  };
  const openedUrls: string[] = [];
  const rpcCalls: Array<{ method: string; input: unknown }> = [];
  g.window = dom.window;
  g.document = dom.window.document;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.__odTestOpenUrl = async (url: string) => {
    openedUrls.push(url);
  };
  g.__odTestRpc = async (method: string, input: unknown) => {
    rpcCalls.push({ method, input });
    if (method === "factory.open_design.status") {
      return { ok: true, link: null, updateAvailable: false };
    }
    if (method === "factory.design_studio.status") {
      return { ok: true, source: "factory-native", status: "approved", bundleReady: true, brandStyle: { archetype: "tactile-utility" }, designState: null, archetypes: [], openDesignLink: null, approvedCommit: "abc123" };
    }
    if (method === "factory.open_design.preview") {
      return {
        ok: true,
        url: "http://127.0.0.1:41234/?token=secret-token",
        urls: ["http://127.0.0.1:41234/?token=secret-token"],
      };
    }
    return { ok: true };
  };
  g.fetch = async () => {
    throw new Error("CORS blocked in test");
  };

  try {
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(OpenDesignControl, { theme, root: "/repo/pos-tax-android", part: "unified", onChanged() {} }));
        await new Promise<void>((r) => setTimeout(r, 25));
      });
      assert.ok(container.querySelector('[data-testid="factory-open-design-studio"]'));
      assert.ok(container.querySelector('[data-testid="factory-open-design-lead"]'));
      assert.equal(container.querySelector('[data-testid="factory-design-brand-style"]'), null);
      assert.equal(container.querySelector('[data-testid="factory-design-prep"]'), null);

      await act(async () => {
        (container.querySelector('[data-testid="factory-open-design-studio"]') as HTMLElement).click();
        await new Promise<void>((r) => setTimeout(r, 30));
      });

      assert.deepEqual(openedUrls, ["http://127.0.0.1:41234/?token=secret-token"]);
      const previewCalls = rpcCalls.filter((c) => c.method === "factory.open_design.preview");
      assert.equal(previewCalls.length, 1);
      assert.deepEqual(previewCalls[0]?.input, { projectRoot: "/repo/pos-tax-android", operation: "preview.url" });
      assert.equal(container.querySelector('[data-testid="studio-frame"]'), null);
      assert.match(container.textContent ?? "", /Design Studio ready at http:\/\/127\.0\.0\.1:41234/);
    } finally {
      await act(() => root.unmount());
    }
  } finally {
    Object.assign(g, saved);
    dom.window.close();
  }
});
