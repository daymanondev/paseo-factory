import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadClientModule, testTheme } from "./client-markup.ts";
import type { CodexAccountView, FactoryView } from "../plugin/shared/view.ts";

const theme = testTheme as never;

const accounts: CodexAccountView[] = [
  {
    id: "anh",
    label: "anh",
    email: "buildreamcz@gmail.com",
    plan: "team",
    hasAuth: true,
    codexHome: "/tmp/accounts/codex/anh",
    quota: {
      status: "available",
      fiveHourRemainingPct: 8,
      fiveHourResetsAt: new Date(Date.now() + 73 * 60_000).toISOString(),
      weeklyRemainingPct: 84,
      weeklyResetsAt: new Date(Date.now() + 6 * 86400_000).toISOString(),
      fetchedAt: new Date().toISOString(),
      error: null,
    },
  },
  {
    id: "tuan1",
    label: "tuan1",
    email: "nmtuan8797@gmail.com",
    plan: "team",
    hasAuth: true,
    codexHome: "/tmp/accounts/codex/tuan1",
    quota: {
      status: "available",
      fiveHourRemainingPct: 99,
      fiveHourResetsAt: new Date(Date.now() + 299 * 60_000).toISOString(),
      weeklyRemainingPct: 37,
      weeklyResetsAt: new Date(Date.now() + 5 * 86400_000).toISOString(),
      fetchedAt: new Date().toISOString(),
      error: null,
    },
  },
];

const noopActions = {
  busy: false,
  importCodex: () => {},
  loginCodex: () => {},
  testCodex: () => {},
  removeCodex: () => {},
};

test("AccountsSettingsBody renders empty state with Import and Login controls", async () => {
  const { AccountsSettingsBody } = await loadClientModule("plugin/client/factory/accounts-settings.tsx");
  const html = renderToStaticMarkup(createElement(AccountsSettingsBody, { theme, accounts: [], actions: noopActions }));
  assert.match(html, /data-testid="settings-accounts-empty"/);
  assert.match(html, /data-testid="factory-account-import-open"/);
  assert.match(html, /data-testid="factory-account-login-open"/);
});

test("AccountsSettingsBody renders anh and tuan1 with live quota and Test/Remove actions", async () => {
  const { AccountsSettingsBody } = await loadClientModule("plugin/client/factory/accounts-settings.tsx");
  const html = renderToStaticMarkup(createElement(AccountsSettingsBody, { theme, accounts, actions: noopActions }));
  assert.match(html, /data-testid="factory-account-row-anh"/);
  assert.match(html, /data-testid="factory-account-row-tuan1"/);
  assert.match(html, /buildreamcz@gmail\.com/);
  assert.match(html, /nmtuan8797@gmail\.com/);
  assert.match(html, /5h: 8%/);
  assert.match(html, /wk: 84%/);
  assert.match(html, /5h: 99%/);
  assert.match(html, /wk: 37%/);
  assert.match(html, /data-testid="factory-account-test-anh"/);
  assert.match(html, /data-testid="factory-account-remove-tuan1"/);
});

test("settingsWarnings flags broken Codex accounts and SettingsReadOnly stays view-only on mobile", async () => {
  const { settingsWarnings } = await loadClientModule("plugin/client/factory/settings-state.ts");
  const { SettingsReadOnly } = await loadClientModule("plugin/client/factory/settings.tsx");

  const view = {
    lanes: { supervisor: "codex/gpt-5.3-codex", lead: "codex/gpt-5.3-codex", worker: "codex/gpt-5.3-codex", watch: "pi/zcode/glm-5.3", freshEyes: "eye.json" },
    providers: [{ provider: "codex", available: true, models: [] }],
    codexAccounts: [{ ...accounts[0]!, hasAuth: false, quota: null }],
    corePlugin: { id: "paseo-factory", title: "Core", status: "running", version: "0.60.4", error: null },
    companions: [],
    companionTools: [],
    helperMcps: [],
    vault: { configured: false, repo: null, error: null, lastPushedAt: null },
    daemonError: null,
    stateDir: "/tmp/state",
  } as unknown as FactoryView;

  const warnings = settingsWarnings(view);
  assert.match(warnings.accounts ?? "", /1 Codex account/i);

  const mobileHtml = renderToStaticMarkup(createElement(SettingsReadOnly, { theme, view: { ...view, codexAccounts: accounts }, section: "accounts" }));
  assert.match(mobileHtml, /buildreamcz@gmail\.com/);
  assert.match(mobileHtml, /5h 8%/);
  assert.doesNotMatch(mobileHtml, /<button|<input/, "mobile Settings accounts must stay strictly view-only");
});

test("Agent Switch shows saved profiles, expired grants and missing bindings separately from imported slots", async () => {
  const { AccountsSettingsBody } = await loadClientModule("plugin/client/factory/accounts-settings.tsx");
  const html = renderToStaticMarkup(createElement(AccountsSettingsBody, {
    theme, accounts: [], actions: noopActions,
    agentSwitch: {
      profiles: [{ id: "one", alias: "Work", email: "work@example.org", plan: "team", expiresAt: 1 }],
      projects: [{ slug: "demo", name: "Demo", profileId: "missing" }], skipped: 0, unavailable: false,
    },
  }));
  assert.match(html, /factory-agent-switch-profile-one/);
  assert.match(html, /Refresh in Agent Switch/);
  assert.match(html, /Linked login missing/);
  assert.doesNotMatch(html, /factory-account-remove-one/);
});

test("Desktop owner can sync, link the chosen identity and unlink without importing a slot", async () => {
  const { JSDOM } = await import(["jsdom"].join(""));
  const dom = new JSDOM("<div id='root'></div>");
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, document: g.document, IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(g, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const { act } = await import("react");
  const container = dom.window.document.querySelector("#root");
  const root = createRoot(container);
  try {
    const { AccountsSettingsBody } = await loadClientModule("plugin/client/factory/accounts-settings.tsx");
    const calls: unknown[] = [];
    const actions = { ...noopActions, agentSwitch: async (input: unknown) => { calls.push(input); return { ok: true }; } };
    const render = (profileId?: string | null) => act(async () => {
      root.render(createElement(AccountsSettingsBody, {
        theme, accounts: [], actions, agentSwitch: profileId === undefined ? undefined : {
          profiles: [{ id: "p", alias: "Work", expiresAt: Date.now() + 120_000, email: null, plan: null }],
          projects: [{ name: "Demo", slug: "demo", profileId }], skipped: 0, unavailable: false,
        },
      }));
    });
    const click = (name: string) => act(async () => container.querySelector('[data-testid="factory-agent-switch-' + name + '"]').click());
    await render();
    await click("sync");
    await render(null);
    await click("bind-demo");
    await click("select-demo-p");
    await render("p");
    await click("bind-demo");
    await click("unlink-demo");
    assert.deepEqual(calls, [{ action: "sync" }, { action: "bind", slug: "demo", profileId: "p" },
      { action: "bind", slug: "demo", profileId: null }]);
  } finally {
    await act(async () => root.unmount());
    Object.assign(g, saved);
    dom.window.close();
  }
});
