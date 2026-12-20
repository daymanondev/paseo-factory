import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { repoRoot } from "./helpers.ts";
import type { DocsAlignmentView, PanelView } from "../plugin/shared/view.ts";

type Exports = Record<string, any>;

async function loadPanelModule(): Promise<Exports> {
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
          b.onResolve({ filter: /^(react-native|@getpaseo\/plugin\/client\/ui|@getpaseo\/plugin\/client)$/ }, (args) => ({
            path: args.path,
            namespace: "native",
          }));
          b.onLoad({ filter: /.*/, namespace: "native" }, () => ({
            loader: "js",
            contents: `
              const React = require('react');
              const tag = (name) => ({ children, onPress, disabled, testID, style, accessibilityRole, accessibilityState, accessibilityLabel }) =>
                React.createElement(name, {
                  disabled,
                  onClick: onPress,
                  'data-testid': testID,
                  'data-role': accessibilityRole,
                  'aria-label': accessibilityLabel,
                  'data-checked': accessibilityState && accessibilityState.checked !== undefined ? String(accessibilityState.checked) : undefined,
                  'data-selected': accessibilityState && accessibilityState.selected !== undefined ? String(accessibilityState.selected) : undefined,
                  'data-style': typeof style === 'object' && style !== null ? JSON.stringify(style) : undefined,
                }, typeof children === 'function' ? children({ pressed: false }) : children);
              exports.View = tag('div');
              exports.Text = tag('span');
              exports.Pressable = tag('button');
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
  const compiled = { exports: {} as Exports };
  new Function("require", "module", "exports", bundle.outputFiles[0]!.text)(createRequire(import.meta.url), compiled, compiled.exports);
  return compiled.exports;
}

const theme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f5f5f5",
    surface2: "#eeeeee",
    foreground: "#111111",
    foregroundMuted: "#555555",
    accent: "#3355aa",
    border: "#cccccc",
    statusSuccess: "#217342",
    statusWarning: "#aa8800",
    statusDanger: "#cc0000",
  },
};

const seatDefaults = {
  lane: { provider: "pi", model: "glm-5.3", scope: "machine" as const },
  pendingLane: null,
  markTokens: 128_000,
  allowedActions: ["switch-model", "hand-off-now"] as ("switch-model" | "hand-off-now")[],
};

const healthySeats: NonNullable<PanelView["seats"]> = {
  supervisor: { ...seatDefaults, role: "supervisor", vacant: false, agentId: "agent-sup", statusLabel: "idle", tone: "normal", model: "opus-4-8", hint: null, context: null, handoff: null },
  lead: {
    ...seatDefaults,
    role: "lead",
    vacant: false,
    agentId: "agent-lead",
    statusLabel: "working",
    tone: "normal",
    model: "glm-5.3",
    hint: null,
    context: { state: "used", usedTokens: 40_000, markTokens: 128_000, label: "40k / 128k", fraction: 0.31 },
    handoff: null,
  },
  peers: [],
  supervisorCandidates: [],
};

function makePanel(overrides: Partial<PanelView> = {}): PanelView {
  return {
    handoffs: [],
    profile: { active: null, list: [], modified: false },
    defaultWorker: null,
    isProject: true,
    name: "my-app",
    summary: "Lead working · nothing needs you",
    needsYou: [],
    seats: healthySeats,
    openDesign: { state: "unlinked", projectName: null, syncedAt: null, detail: null },
    onboarding: null,
    ...overrides,
  };
}

function makeDocsAlignment(overrides: Partial<DocsAlignmentView> = {}): DocsAlignmentView {
  return {
    status: "aligned",
    mode: "aligned",
    alignedAt: "2026-12-20T09:00:00.000Z",
    commitSha: "abc1234",
    docsDigest: "a".repeat(64),
    driftReasons: [],
    warnings: [],
    notes: null,
    error: null,
    bootstrapHint: null,
    summary: "Aligned (v1)",
    ...overrides,
  };
}

const noopActions = () => ({
  openAgent() {},
  installPrerequisites() {},
  handoffStart() {},
  handoffReplaceNow() {},
  handoffCancel() {},
  handoffRetry() {},
  viewHandover() {},
  startSupervisor() {},
  syncOpenDesign() {},
  adoptSupervisor() {},
  busy: false,
});

async function renderProjectTab(
  panel: PanelView,
  opts: {
    mobile?: boolean;
    width?: number;
    docsAlignmentActions?: { run: () => Promise<void> | void; busy?: boolean };
  } = {},
): Promise<string> {
  const { ProjectPanel } = await loadPanelModule();
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  return renderToStaticMarkup(
    createElement(ProjectPanel, {
      theme,
      panel,
      mobile: opts.mobile ?? false,
      width: opts.width ?? (opts.mobile ? 390 : 960),
      now: Date.now(),
      daemonError: null,
      actions: noopActions(),
      initialUi: { tab: "project" },
      ...(opts.docsAlignmentActions === undefined ? {} : { docsAlignmentActions: opts.docsAlignmentActions }),
    }),
  );
}

const hasHook = (html: string, id: string): boolean => html.includes(`data-testid="${id}"`);
const at = (html: string, id: string): number => html.indexOf(`data-testid="${id}"`);

function elementOf(html: string, id: string): string {
  const start = html.lastIndexOf("<div", at(html, id));
  if (start === -1) throw new Error(`missing element ${id}`);
  let depth = 0;
  for (const m of html.slice(start).matchAll(/<div\b|<\/div>/g)) {
    depth += m[0] === "</div>" ? -1 : 1;
    if (depth === 0) return html.slice(start, start + m.index! + m[0].length);
  }
  throw new Error(`unbalanced markup for ${id}`);
}

test("DocsAlignmentCard renders all 6 statuses, action labels, and 1-line notes/warnings on desktop Project tab", async () => {
  const cases: Array<{
    view: DocsAlignmentView;
    expectedStatus: string;
    expectedAction: string;
    expectedDisabled: boolean;
    expectedNote?: RegExp;
  }> = [
    {
      view: makeDocsAlignment({ status: "not-aligned", mode: null, alignedAt: null, commitSha: null, docsDigest: null, summary: "Not aligned" }),
      expectedStatus: "Not aligned",
      expectedAction: "Setup Docs",
      expectedDisabled: false,
    },
    {
      view: makeDocsAlignment({
        status: "bootstrap",
        mode: "bootstrap",
        bootstrapHint: "Code detected — run Setup Docs to align repo docs.",
        summary: "Bootstrap",
      }),
      expectedStatus: "Bootstrap",
      expectedAction: "Setup Docs",
      expectedDisabled: false,
      expectedNote: /Code detected/,
    },
    {
      view: makeDocsAlignment({
        status: "aligned",
        mode: "aligned",
        notes: "Merged AGENTS.md and ARCHITECTURE.md cleanly.",
        summary: "Aligned (v1)",
      }),
      expectedStatus: "Aligned (v1)",
      expectedAction: "Re-align Docs",
      expectedDisabled: false,
      expectedNote: /Merged AGENTS\.md/,
    },
    {
      view: makeDocsAlignment({
        status: "drifted",
        mode: "aligned",
        driftReasons: ["CLAUDE.md does not match @AGENTS.md"],
        warnings: [".github/copilot-instructions.md exists and may override AGENTS.md"],
        summary: "Drifted",
      }),
      expectedStatus: "Drifted",
      expectedAction: "Re-align Docs",
      expectedDisabled: false,
      expectedNote: /CLAUDE\.md|copilot-instructions\.md/,
    },
    {
      view: makeDocsAlignment({
        status: "running",
        mode: "aligned",
        summary: "Running",
      }),
      expectedStatus: "Running",
      expectedAction: "Aligning…",
      expectedDisabled: true,
    },
    {
      view: makeDocsAlignment({
        status: "failed",
        mode: "aligned",
        error: "Mechanical Docs Gate failed after 3 attempts",
        summary: "Failed",
      }),
      expectedStatus: "Failed",
      expectedAction: "Retry",
      expectedDisabled: false,
      expectedNote: /Gate failed after 3 attempts/,
    },
  ];

  for (const c of cases) {
    const html = await renderProjectTab(makePanel({ docsAlignment: c.view }), {
      mobile: false,
      width: 960,
      docsAlignmentActions: { run() {}, busy: false },
    });
    const card = elementOf(html, "factory-docs-alignment-card");
    assert.ok(hasHook(card, "factory-docs-alignment-status"), `status testID present for ${c.view.status}`);
    assert.match(card, new RegExp(c.expectedStatus.replace(/[()]/g, "\\$&")));
    assert.ok(hasHook(card, "factory-docs-alignment-action"), `action testID present for ${c.view.status}`);
    assert.match(card, new RegExp(c.expectedAction));
    if (c.expectedDisabled) {
      assert.match(card, /<button[^>]*disabled/);
    }
    if (c.expectedNote !== undefined) {
      assert.ok(hasHook(card, "factory-docs-alignment-note"), `note testID present for ${c.view.status}`);
      assert.match(card, c.expectedNote);
    }
  }
});

test("pressing factory-docs-alignment-action invokes docsAlignmentActions.run() on interactive desktop mount", async () => {
  const { ProjectPanel } = await loadPanelModule();
  const { createElement, act } = await import("react");
  const { JSDOM } = await import(["jsdom"].join(""));
  const dom = new JSDOM("<!doctype html><div id=root></div>");
  const g = globalThis as Record<string, any>;
  const saved = { window: g.window, document: g.document, IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT };
  g.window = dom.window;
  g.document = dom.window.document;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let runCount = 0;

  try {
    await act(() =>
      root.render(
        createElement(ProjectPanel, {
          theme,
          panel: makePanel({
            docsAlignment: makeDocsAlignment({ status: "not-aligned", mode: null, alignedAt: null, commitSha: null, docsDigest: null }),
          }),
          mobile: false,
          width: 960,
          now: Date.now(),
          daemonError: null,
          actions: noopActions(),
          initialUi: { tab: "project" },
          docsAlignmentActions: {
            run() {
              runCount += 1;
            },
            busy: false,
          },
        }),
      ),
    );
    const btn = container.querySelector('[data-testid="factory-docs-alignment-action"]') as HTMLButtonElement | null;
    assert.ok(btn, "docs alignment action button mounts");
    assert.equal(btn.disabled, false);
    assert.match(btn.textContent ?? "", /Setup Docs/);
    await act(() => btn.click());
    assert.equal(runCount, 1);
  } finally {
    await act(() => root.unmount());
    Object.assign(g, saved);
    dom.window.close();
  }
});

test("DocsAlignmentCard stays strictly read-only on mobile (390px) with desktop-only hint and no action button", async () => {
  const html = await renderProjectTab(
    makePanel({
      docsAlignment: makeDocsAlignment({
        status: "drifted",
        driftReasons: ["AGENTS.md exceeds 200 lines"],
      }),
    }),
    {
      mobile: true,
      width: 390,
      docsAlignmentActions: { run() {}, busy: false },
    },
  );
  const card = elementOf(html, "factory-docs-alignment-card");
  assert.ok(hasHook(card, "factory-docs-alignment-status"));
  assert.match(card, /Drifted/);
  assert.equal(hasHook(card, "factory-docs-alignment-action"), false, "mobile omits mutating action button");
  assert.doesNotMatch(card, /<button/, "mobile card renders no buttons");
  assert.match(card, /Paseo Desktop/i);
});

test("ProjectPanel renders cleanly without docsAlignment or docsAlignmentActions (fixture compatibility)", async () => {
  const omitted = await renderProjectTab(makePanel(), { mobile: false, width: 960 });
  assert.ok(hasHook(omitted, "factory-tab-body-project"));
  assert.ok(hasHook(omitted, "factory-skill-packs"));

  const nulled = await renderProjectTab(makePanel({ docsAlignment: null }), { mobile: false, width: 960 });
  assert.ok(hasHook(nulled, "factory-tab-body-project"));
  assert.ok(hasHook(nulled, "factory-skill-packs"));
});
