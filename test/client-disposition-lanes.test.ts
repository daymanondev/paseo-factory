import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { loadClientModule, testTheme } from "./client-markup.ts";
import { repoRoot } from "./helpers.ts";

async function loadPanelModule() {
  const bundle = await build({
    entryPoints: [join(repoRoot, "plugin/client/factory/project-panel.tsx")],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    external: ["react", "react/jsx-runtime"],
    plugins: [
      {
        name: "native-adapter",
        setup(b) {
          b.onResolve({ filter: /^(react-native|@getpaseo\/plugin\/client\/ui|@getpaseo\/plugin\/client)$/ }, (args) => ({ path: args.path, namespace: "native" }));
          b.onLoad({ filter: /.*/, namespace: "native" }, () => ({
            loader: "js",
            contents: `
              const React = require('react');
              const tag = (name) => ({ children, onPress, disabled, testID, style, accessibilityRole, accessibilityState, accessibilityLabel }) =>
                React.createElement(name, { disabled, onClick: onPress, 'data-testid': testID, 'data-role': accessibilityRole, 'aria-label': accessibilityLabel, 'data-checked': accessibilityState && accessibilityState.checked !== undefined ? String(accessibilityState.checked) : undefined, 'data-selected': accessibilityState && accessibilityState.selected !== undefined ? String(accessibilityState.selected) : undefined }, typeof children === 'function' ? children({ pressed: false }) : children);
              exports.View = tag('div'); exports.Text = tag('span'); exports.Pressable = tag('button');
              exports.Icon = () => null;
              const Modal = ({ children, open }) => open ? React.createElement('div', {}, children) : null;
              Modal.Content = tag('div');
              exports.Modal = Modal;
              exports.TextInput = ({ value, placeholder, testID }) => React.createElement('input', { value: value ?? '', placeholder, readOnly: true, 'data-testid': testID });
              exports.Platform = { OS: 'ios', select: (spec) => (spec.ios !== undefined ? spec.ios : spec.default) };
            `,
          }));
        },
      },
    ],
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0]!.text)(createRequire(import.meta.url), compiled, compiled.exports);
  return compiled.exports;
}

test("DispositionLanesSection renders all 5 roles, scout cap hint, override badge, and 429 fallback toggle", async () => {
  const mod = await loadClientModule("plugin/client/factory/disposition-lanes.tsx");
  const html = renderToStaticMarkup(
    createElement(mod.DispositionLanesSection, {
      theme: testTheme,
      dispositionLanes: {
        scout: "antigravity/gemini-helium:low",
      },
      fallbackToWorker: false,
      defaultWorkerLane: "codex/gpt-6.2-sol:high",
      modelView: {
        lanes: {
          supervisor: "antigravity/gemini-4-hydrogen:high",
          lead: "antigravity/gemini-4-hydrogen:high",
          worker: "codex/gpt-6.2-sol:high",
          watch: "pi/zcode/glm-5.3-flash",
          freshEyes: "pi/zcode/glm-5.3-flash",
        },
        providers: [],
        providersLoading: false,
      },
      onSetLane: () => true,
      onSetFallback: () => true,
    }),
  );

  assert.match(html, /factory-disposition-lanes/);
  for (const role of ["scout", "designer", "reviewer", "architect", "engineer"]) {
    assert.match(html, new RegExp(`factory-disposition-row-${role}`));
    assert.match(html, new RegExp(`factory-disposition-change-${role}`));
  }
  assert.match(html, /thinking capped at low\/medium/);
  assert.match(html, /antigravity\/gemini-helium:low/);
  assert.match(html, /factory-disposition-clear-scout/);
  assert.match(html, /Inherits Default worker/);
  assert.match(html, /factory-disposition-fallback-toggle/);
  assert.match(html, /Strict isolation/);
});

test("SettingsReadOnly models section shows disposition overrides and fallbackToWorker=false", async () => {
  const { SettingsReadOnly } = await loadClientModule("plugin/client/factory/settings.tsx");
  const html = renderToStaticMarkup(
    createElement(SettingsReadOnly, {
      theme: testTheme,
      section: "models",
      view: {
        lanes: {
          supervisor: "antigravity/gemini-4-hydrogen:high",
          lead: "antigravity/gemini-4-hydrogen:high",
          worker: "codex/gpt-6.2-sol:high",
          watch: "pi/zcode/glm-5.3-flash",
          freshEyes: "pi/zcode/glm-5.3-flash",
        },
        machineDispositionLanes: {
          scout: "antigravity/gemini-helium:low",
        },
        machineDispositionFallbackToWorker: false,
      },
    }),
  );
  assert.match(html, /disposition\.scout/);
  assert.match(html, /antigravity\/gemini-helium:low/);
  assert.match(html, /disposition\.fallbackToWorker/);
  assert.match(html, /false/);
});

test("ProjectPanel ModelsTab badges profiles carrying dispositionLanes overrides", async () => {
  const { ProjectPanel } = await loadPanelModule();
  const lanes = {
    supervisor: "antigravity/gemini-4-hydrogen:high",
    lead: "antigravity/gemini-4-hydrogen:high",
    worker: "codex/gpt-6.2-sol:high",
    watch: "pi/zcode/glm-5.3-flash",
    freshEyes: "pi/zcode/glm-5.3-flash",
  };
  const html = renderToStaticMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      initialUi: { tab: "models" },
      mobile: false,
      hasProjectLaneOverride: false,
      modelView: { lanes, providers: [], providersLoading: false },
      panel: {
        isProject: true,
        project: { slug: "demo", root: "/tmp/demo", name: "demo" },
        seats: null,
        defaultWorker: {
          lane: { provider: "codex", model: "gpt-6.2-sol", scope: "project", sharedByProduct: false },
        },
        profile: {
          active: null,
          modified: false,
          list: [
            {
              id: "scout-split",
              name: "Scout Split",
              description: null,
              lanes,
              dispositionLanes: { scout: "antigravity/gemini-helium:low" },
              hasQuotaFallback: true,
              updatedAt: "2026-12-25T00:00:00.000Z",
            },
          ],
        },
        handoffs: [],
        tasks: [],
        peers: [],
        needsYou: [],
        gateQueue: [],
        ledger: null,
        usage: null,
        warnings: [],
      },
      actions: {
        applyProfile: () => {},
        saveProfile: () => true,
        busy: false,
      },
    }),
  );
  assert.match(html, /includes role overrides/);
  assert.match(html, /includes fallback/);
});
