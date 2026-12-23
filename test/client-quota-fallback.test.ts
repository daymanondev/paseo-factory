import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { createRequire } from "node:module";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { repoRoot } from "./helpers.ts";
import { loadClientModule, testTheme } from "./client-markup.ts";
import type { CodexAccountView, PanelView, ProjectQuotaFallbackView } from "../plugin/shared/view.ts";

async function loadPanelWithModal(): Promise<Record<string, any>> {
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

const theme = testTheme as never;

const codexAccounts: CodexAccountView[] = [
  { id: "anh", label: "anh", email: "buildreamcz@gmail.com", plan: "team", hasAuth: true, codexHome: "/tmp/anh", quota: null },
  { id: "tuan1", label: "tuan1", email: "nmtuan8797@gmail.com", plan: "team", hasAuth: true, codexHome: "/tmp/tuan1", quota: null },
];

const quotaFallback: ProjectQuotaFallbackView = {
  config: {
    version: 1,
    mode: "sticky",
    returnMinPct: 25,
    policy: {
      applyOnSpawnAndHandoff: true,
      proactiveHandoff: true,
      reactiveFallbackOn429: true,
    },
    roles: {
      worker: {
        chain: [
          { id: "codex-anh", lane: "codex/gpt-5.3-codex", account: "anh", guard: { fiveHourMinPct: 10, weeklyMinPct: 10 } },
          { id: "codex-tuan1", lane: "codex/gpt-5.3-codex", account: "tuan1", guard: { fiveHourMinPct: 10, weeklyMinPct: 10 } },
          { id: "agy-claude", lane: "antigravity/claude-opus-5-5", guard: { bucketMinPct: 20 } },
        ],
      },
      lead: { chain: [] },
      supervisor: { chain: [] },
    },
  },
  activeStepByRole: { worker: "codex-tuan1" },
  stepStatusByRole: {
    worker: [
      { stepId: "codex-anh", status: "low", fiveHourRemainingPct: 8, weeklyRemainingPct: 84, fiveHourResetsAt: new Date(Date.now() + 73 * 60_000).toISOString(), reason: "5h 8% < 10%" },
      { stepId: "codex-tuan1", status: "ok", fiveHourRemainingPct: 99, weeklyRemainingPct: 37 },
      { stepId: "agy-claude", status: "ok", bucketRemainingPct: 72, bucketLabel: "Claude 5h" },
    ],
    lead: [],
    supervisor: [],
  },
  allExhaustedByRole: { worker: false, lead: false, supervisor: false },
  earliestResetAtByRole: { worker: null, lead: null, supervisor: null },
  lastQuotaRefreshAt: new Date().toISOString(),
};

const modelView = {
  lanes: { supervisor: "codex/gpt-5.3-codex", lead: "codex/gpt-5.3-codex", worker: "codex/gpt-5.3-codex", watch: "pi/zcode/glm-5.3", freshEyes: "eye.json" },
  providers: [
    { provider: "codex", available: true, models: [{ id: "gpt-5.3-codex", label: "gpt-5.3-codex", thinkingOptions: null }] },
    { provider: "antigravity", available: true, models: [{ id: "claude-opus-5-5", label: "claude-opus-5-5", thinkingOptions: null }] },
  ],
};

test("QuotaFallbackSection renders mode, role tabs, ordered steps with badges, and desktop write controls", async () => {
  const { QuotaFallbackSection } = await loadClientModule("plugin/client/factory/quota-fallback.tsx");
  const html = renderToStaticMarkup(
    createElement(QuotaFallbackSection, {
      theme,
      quotaFallback,
      codexAccounts,
      modelView,
      mobile: false,
      busy: false,
      onSave: () => {},
      onRefresh: () => {},
    }),
  );
  assert.match(html, /data-testid="factory-quota-fallback"/);
  assert.match(html, /data-testid="factory-quota-fallback-mode"/);
  assert.match(html, /data-testid="factory-quota-fallback-role"/);
  assert.match(html, /Worker · 3/);
  assert.match(html, /data-testid="factory-quota-fallback-step-codex-anh"/);
  assert.match(html, /data-testid="factory-quota-fallback-step-codex-tuan1"/);
  assert.match(html, /data-testid="factory-quota-fallback-step-agy-claude"/);
  assert.match(html, /LOW/);
  assert.match(html, /ACTIVE/);
  assert.match(html, /NEXT/);
  assert.match(html, /acc: anh/);
  assert.match(html, /acc: tuan1/);
  assert.match(html, /data-testid="factory-quota-step-add"/);
  assert.match(html, /data-testid="factory-quota-refresh"/);
  assert.match(html, /data-testid="factory-quota-policy-spawn"/);
  assert.match(html, /data-testid="factory-quota-policy-proactive"/);
  assert.match(html, /data-testid="factory-quota-policy-reactive"/);
  assert.match(html, /data-testid="factory-quota-discard"/);
  assert.match(html, /data-testid="factory-quota-apply"/);
});

test("QuotaFallbackSection stays strictly read-only on mobile", async () => {
  const { QuotaFallbackSection } = await loadClientModule("plugin/client/factory/quota-fallback.tsx");
  const html = renderToStaticMarkup(
    createElement(QuotaFallbackSection, {
      theme,
      quotaFallback,
      codexAccounts,
      modelView,
      mobile: true,
      busy: false,
    }),
  );
  assert.match(html, /data-testid="factory-quota-fallback-mode-readonly"/);
  assert.doesNotMatch(html, /data-testid="factory-quota-step-add"/);
  assert.doesNotMatch(html, /data-testid="factory-quota-step-edit-/);
  assert.doesNotMatch(html, /data-testid="factory-quota-step-delete-/);
  assert.doesNotMatch(html, /data-testid="factory-quota-policy-/);
  assert.doesNotMatch(html, /data-testid="factory-quota-apply"/);
  assert.doesNotMatch(html, /data-testid="factory-quota-discard"/);
  assert.doesNotMatch(html, /<input/);
});

test("QuotaFallbackSection edits stay local in draft until Apply is pressed", async () => {
  const { QuotaFallbackSection } = await loadClientModule("plugin/client/factory/quota-fallback.tsx");
  let savedCount = 0;
  const html = renderToStaticMarkup(
    createElement(QuotaFallbackSection, {
      theme,
      projectSlug: "proj-a",
      quotaFallback,
      codexAccounts,
      modelView,
      mobile: false,
      busy: false,
      onSave: () => { savedCount += 1; },
    }),
  );
  assert.equal(savedCount, 0);
  assert.match(html, /All changes applied/);
  assert.match(html, /returns to Codex only when AGY drops low/);
});

test("QuotaFallbackSection renders Copilot Premium threshold and live quota", async () => {
  const { QuotaFallbackSection } = await loadClientModule("plugin/client/factory/quota-fallback.tsx");
  const copilotView: ProjectQuotaFallbackView = {
    ...quotaFallback,
    config: {
      ...quotaFallback.config,
      roles: {
        ...quotaFallback.config.roles,
        worker: {
          chain: [
            { id: "copilot-main", lane: "copilot/claude-sonnet-4.5" },
          ],
        },
      },
    },
    activeStepByRole: { worker: "copilot-main" },
    stepStatusByRole: {
      worker: [
        { stepId: "copilot-main", status: "ok", bucketRemainingPct: 60, bucketLabel: "Premium (180/300)" },
      ],
      lead: [],
      supervisor: [],
    },
  };
  const html = renderToStaticMarkup(
    createElement(QuotaFallbackSection, {
      theme,
      projectSlug: "proj-copilot",
      quotaFallback: copilotView,
      codexAccounts,
      modelView,
      mobile: false,
      busy: false,
      onSave: () => {},
    }),
  );
  assert.match(html, /Premium &lt; 10%/);
  assert.match(html, /Premium \(180\/300\) 60%/);
});

test("ProjectPanel Team tab renders account badges and Quota limit handoff reason, and Models tab marks profiles with fallback", async () => {
  const { ProjectPanel } = await loadPanelWithModal();
  const seatDefaults = { lane: { provider: "codex", model: "gpt-5.3-codex", scope: "project" as const }, pendingLane: null, markTokens: 160_000, allowedActions: ["switch-model", "hand-off-now"] as ("switch-model" | "hand-off-now")[] };
  const panel: PanelView = {
    handoffs: [
      {
        seat: "lead",
        reason: "quota-limit",
        state: "handing-over",
        fromLane: { provider: "codex", model: "gpt-5.3-codex", accountSlot: "anh" },
        toLane: { provider: "antigravity", model: "claude-opus-5-5" },
        startedAt: "2026-12-23T16:00:00Z",
        updatedAt: "2026-12-23T16:00:00Z",
        allowedActions: ["replace-now"],
      },
    ],
    profile: {
      active: null,
      list: [
        {
          id: "std-team",
          name: "Standard Team",
          description: null,
          lanes: modelView.lanes,
          hasQuotaFallback: true,
          updatedAt: "2026-12-23T16:00:00Z",
        },
      ],
      modified: false,
    },
    defaultWorker: { role: "worker", title: "Default worker", lane: { provider: "codex", model: "gpt-5.3-codex", scope: "project" } },
    isProject: true,
    name: "my-app",
    summary: "Working",
    needsYou: [],
    seats: {
      supervisor: { ...seatDefaults, role: "supervisor", vacant: false, agentId: "s1", statusLabel: "idle", tone: "normal", model: "gpt-5.3-codex", hint: null, context: null, handoff: null, accountSlot: "anh" },
      lead: { ...seatDefaults, role: "lead", vacant: false, agentId: "l1", statusLabel: "working", tone: "normal", model: "gpt-5.3-codex", hint: null, context: null, handoff: null, accountSlot: "tuan1" },
      peers: [{ ...seatDefaults, role: "peer", agentId: "p1", task: "T-12", title: "Peer · T-12", disposition: "engineer", statusLabel: "working", tone: "normal", model: "gpt-5.3-codex", context: { state: "unknown", usedTokens: null, markTokens: 200000, label: "unknown", fraction: null }, handoff: null, accountSlot: "tuan1" }],
      supervisorCandidates: [],
    },
    openDesign: null,
    onboarding: null,
    quotaFallback,
  };

  const actions = {
    openAgent: () => {}, installPrerequisites: () => {}, handoffStart: () => {}, handoffReplaceNow: () => {}, handoffCancel: () => {},
    handoffRetry: () => {}, viewHandover: () => {}, startSupervisor: () => {}, syncOpenDesign: () => {}, adoptSupervisor: () => {},
    applyProfile: () => {}, setQuotaFallback: () => {}, refreshQuotaFallback: () => {}, busy: false,
  };

  const teamHtml = renderToStaticMarkup(createElement(ProjectPanel, { theme, panel, mobile: false, now: Date.now(), daemonError: null, actions, modelView, codexAccounts, initialUi: { tab: "team" } }));
  assert.match(teamHtml, /data-testid="factory-seat-account-supervisor"/);
  assert.match(teamHtml, /data-testid="factory-seat-account-lead"/);
  assert.match(teamHtml, /data-testid="factory-peer-account-T-12"/);
  assert.match(teamHtml, /Quota limit/);

  const modelsHtml = renderToStaticMarkup(createElement(ProjectPanel, { theme, panel, mobile: false, now: Date.now(), daemonError: null, actions, modelView, codexAccounts, initialUi: { tab: "models" } }));
  assert.match(modelsHtml, /data-testid="factory-quota-fallback"/);
  assert.match(modelsHtml, /includes fallback/);
});
