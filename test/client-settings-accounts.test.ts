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
