/**
 * Seam 4 (UI Wave D — Milestone M4d): Project Panel Product write controls & Shell RPC wiring.
 *
 * Tests Desktop-only `Edit contract paths` (`factory.product.set_member_contract`),
 * `Set primary` (`factory.product.set_primary`), `snapshot` + `overview` refresh,
 * inline error banners (`invalid-contract-paths`, `product-dependency-cycle`, `supervisor-busy`),
 * `supervisorNeedsHandoff` notice, and strict Mobile (`ios` / `android`) read-only parity.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { repoRoot } from "./helpers.ts";
import { testTheme } from "./client-markup.ts";
import type { FactoryView, PanelView, ProductSummaryView } from "../plugin/shared/view.ts";

type Exports = Record<string, any>;

async function loadClientModule(
  entry: string,
  options: { platformOs?: "web" | "ios" | "android" } = {},
): Promise<Exports> {
  const platformOs = options.platformOs ?? "web";
  const bundle = await build({
    entryPoints: [join(repoRoot, entry)],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    external: ["react", "react/jsx-runtime"],
    plugins: [
      {
        name: "product-panel-writes-native-adapter",
        setup(b) {
          b.onResolve(
            { filter: /^(react-native|@getpaseo\/plugin\/client\/ui|@getpaseo\/plugin\/client)$/ },
            (args) => ({ path: args.path, namespace: "native" }),
          );
          b.onLoad({ filter: /.*/, namespace: "native" }, () => ({
            loader: "js",
            contents: `
              const React = require('react');
              const tag = (name) => ({ children, onPress, disabled, style, ...rest }) =>
                React.createElement(
                  name,
                  {
                    disabled,
                    onClick: onPress,
                    'data-testid': rest.testID,
                    'data-role': rest.accessibilityRole,
                    'aria-label': rest.accessibilityLabel,
                    'data-selected': rest.accessibilityState?.selected !== undefined ? String(Boolean(rest.accessibilityState.selected)) : undefined,
                    'data-checked': rest.accessibilityState?.checked !== undefined ? String(Boolean(rest.accessibilityState.checked)) : undefined,
                    'data-style': typeof style === 'object' && style !== null ? JSON.stringify(style) : undefined,
                  },
                  typeof children === 'function' ? children({ pressed: false }) : children,
                );
              exports.View = tag('div');
              exports.ScrollView = tag('div');
              exports.Text = tag('span');
              exports.Pressable = tag('button');
              exports.TextInput = ({ value, placeholder, onChangeText, editable, ...rest }) =>
                React.createElement('input', {
                  value: value ?? '',
                  placeholder,
                  disabled: editable === false,
                  readOnly: editable === false,
                  onChange: (event) => onChangeText && onChangeText(event.target.value),
                  'data-testid': rest.testID,
                  'aria-label': rest.accessibilityLabel,
                });
              exports.Icon = ({ name }) => React.createElement('span', { 'data-icon': name });
              const Modal = ({ children, open, title }) =>
                open ? React.createElement('div', { 'data-testid': 'host-modal', 'data-modal-title': title }, children) : null;
              Modal.Content = tag('div');
              exports.Modal = Modal;
              exports.useToast = () => ({
                show(msg, opts) { globalThis.__panelWritesToasts?.push({ msg, opts }); },
                error(msg) { globalThis.__panelWritesToasts?.push({ msg, error: true }); },
              });
              exports.useRpc = (contract) => (input) => globalThis.__panelWritesRpc(contract.name, input);
              exports.useSubscription = () => ({ status: 'live' });
              exports.openExternalUrl = async () => {};
              exports.Platform = {
                OS: ${JSON.stringify(platformOs)},
                select: (spec) => (spec[${JSON.stringify(platformOs)}] !== undefined ? spec[${JSON.stringify(platformOs)}] : spec.default),
              };
            `,
          }));
        },
      },
    ],
  });
  const compiled = { exports: {} as Exports };
  new Function("require", "module", "exports", bundle.outputFiles[0]!.text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  return compiled.exports;
}

async function mountDom<T>(
  run: (
    createRoot: typeof import("react-dom/client").createRoot,
    container: HTMLElement,
    act: (fn: () => void | Promise<void>) => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  const { JSDOM } = (await import(["jsdom"].join(""))) as { JSDOM: new (html: string) => { window: any } };
  const dom = new JSDOM("<!doctype html><div id=root></div>");
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, document: g.document, IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT };
  g.window = dom.window;
  g.document = dom.window.document;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { act } = await import("react");
  try {
    return await run(createRoot, dom.window.document.getElementById("root")!, (fn) =>
      act(async () => {
        await fn();
      }),
    );
  } finally {
    g.window = saved.window;
    g.document = saved.document;
    g.IS_REACT_ACT_ENVIRONMENT = saved.IS_REACT_ACT_ENVIRONMENT;
    dom.window.close();
  }
}

async function setInputValue(
  container: HTMLElement,
  testId: string,
  value: string,
  act: (fn: () => void | Promise<void>) => Promise<void>,
): Promise<void> {
  const el = container.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement | null;
  assert.ok(el, `input ${testId} should be present`);
  const view = el.ownerDocument.defaultView!;
  const setter = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new view.Event("input", { bubbles: true }));
  });
}

function makeProductSummaryFixture(): ProductSummaryView {
  return {
    slug: "pos-tax",
    name: "POS Tax",
    primaryProject: "pos-tax-be",
    topologyRevision: 2,
    supervisor: { statusLabel: "idle", tone: "normal", vacant: false, agentId: "sup-pos-tax" },
    supervisorWorkspaceId: "ws-be",
    members: [
      {
        slug: "pos-tax-be",
        name: "POS Tax Backend",
        root: "/work/pos-tax-be",
        workspaceId: "ws-be",
        role: "backend",
        dependsOn: [],
        contractPaths: ["openapi.yaml"],
        contractPolicy: "read-only",
        isPrimary: true,
      },
      {
        slug: "pos-tax-web",
        name: "POS Tax Web",
        root: "/work/pos-tax-web",
        workspaceId: "ws-web",
        role: "web",
        dependsOn: ["pos-tax-be"],
        contractPaths: ["src/types/api.ts"],
        contractPolicy: "read-only",
        isPrimary: false,
      },
      {
        slug: "pos-tax-mobile",
        name: "POS Tax Mobile",
        root: "/work/pos-tax-mobile",
        workspaceId: "ws-mobile",
        role: "mobile",
        dependsOn: ["pos-tax-be"],
        contractPaths: [],
        contractPolicy: "read-only",
        isPrimary: false,
      },
    ],
  };
}

function makePanelForProduct(
  productSummary: ProductSummaryView,
  currentSlug = "pos-tax-web",
): PanelView {
  const self = productSummary.members.find((m) => m.slug === currentSlug) ?? productSummary.members[0]!;
  const seatDefaults = {
    lane: { provider: "pi", model: "glm-5.3", scope: "machine" as const },
    pendingLane: null,
    markTokens: 128_000,
    allowedActions: ["switch-model", "hand-off-now"] as ("switch-model" | "hand-off-now")[],
  };
  return {
    handoffs: [],
    profile: { active: null, list: [], modified: false },
    defaultWorker: null,
    isProject: true,
    name: self.name,
    summary: "Lead idle · 0 Peers",
    needsYou: [],
    seats: {
      supervisor: {
        ...seatDefaults,
        lane: { provider: "pi", model: "opus-4-8", scope: "project", sharedByProduct: true },
        role: "supervisor",
        vacant: false,
        agentId: "sup-pos-tax",
        statusLabel: "idle",
        tone: "normal",
        model: "opus-4-8",
        hint: null,
        context: null,
        handoff: null,
      },
      lead: {
        ...seatDefaults,
        role: "lead",
        vacant: false,
        agentId: `lead-${currentSlug}`,
        statusLabel: "idle",
        tone: "normal",
        model: "glm-5.3",
        hint: null,
        context: null,
        handoff: null,
      },
      peers: [],
      supervisorCandidates: [],
    },
    openDesign: null,
    onboarding: null,
    product: {
      slug: productSummary.slug,
      name: productSummary.name,
      primaryProject: productSummary.primaryProject,
      isPrimary: self.isPrimary,
      role: self.role,
      dependsOn: [...self.dependsOn],
      topologyRevision: productSummary.topologyRevision,
      members: productSummary.members.map((m) => ({
        slug: m.slug,
        name: m.name,
        role: m.role,
        dependsOn: [...m.dependsOn],
        isPrimary: m.isPrimary,
        contractPaths: [...m.contractPaths],
        contractPolicy: m.contractPolicy,
      })),
    },
  };
}

function makeShellView(
  productSummary: ProductSummaryView,
  currentSlug = "pos-tax-web",
): FactoryView {
  const self = productSummary.members.find((m) => m.slug === currentSlug) ?? productSummary.members[0]!;
  const lanes = {
    supervisor: "pi/opus-4-8",
    lead: "pi/glm-5.3",
    worker: "pi/glm-5.3",
    watch: "pi/glm-5.3",
    freshEyes: "pi/glm-5.3",
  };
  return {
    version: 5,
    stateDir: "/state",
    generatedAt: "2026-12-09T05:30:00.000Z",
    lanes,
    machineLanes: lanes,
    kpis: { running: 0, needsHuman: 0, idle: 2, failed: 0 },
    agents: [],
    providers: [],
    supervisor: null,
    lead: null,
    daemonError: null,
    project: {
      slug: self.slug,
      name: self.name,
      root: self.root,
      missingRoot: true,
    },
    corePlugin: {
      id: "paseo-factory",
      name: "paseo-factory",
      description: "",
      installed: true,
      enabled: true,
      status: "running",
      currentRevision: "1.0.0",
      latestRevision: "1.0.0",
      updateAvailable: false,
      installKind: "git",
      error: null,
    },
    companions: [],
    companionTools: [],
    pluginsCheckedAt: "2026-12-09T05:30:00.000Z",
    vault: {
      configured: false,
      repo: null,
      branch: null,
      hasPassphrase: false,
      lastSyncAt: null,
      pendingImports: 0,
      historyImports: [],
    },
    profiles: [],
    activeProfileId: null,
    activeProfileModified: false,
    hasProjectLaneOverride: false,
    products: [productSummary],
    activeProduct: productSummary,
    panel: makePanelForProduct(productSummary, currentSlug),
  } as unknown as FactoryView;
}

test("Desktop FactoryShell Edit contract paths dispatches factory.product.set_member_contract, refreshes snapshot + overview, renders inline error banners & supervisorNeedsHandoff notice", async () => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: "web" });
  const { createElement } = await import("react");

  let currentProduct = makeProductSummaryFixture();
  const currentSlug = "pos-tax-web";
  const rpcCalls: Array<{ name: string; input: any }> = [];
  const toasts: any[] = [];
  let nextContractError: { code: string; error: string } | null = {
    code: "invalid-contract-paths",
    error: 'Contract path ".env.local" is excluded as a secret path',
  };
  let nextNeedsHandoff = false;

  const g = globalThis as Record<string, any>;
  const priorRpc = g.__panelWritesRpc;
  const priorToasts = g.__panelWritesToasts;
  g.__panelWritesToasts = toasts;
  g.__panelWritesRpc = async (name: string, input: any) => {
    rpcCalls.push({ name, input });
    if (name === "factory.snapshot") {
      return { ok: true, view: structuredClone(makeShellView(currentProduct, currentSlug)) };
    }
    if (name === "factory.overview") {
      return {
        ok: true,
        generatedAt: "2026-12-09T05:31:00.000Z",
        daemonError: null,
        gateQueue: { paused: false, pausedAt: null, concurrency: 1, running: [], queued: [] },
        projects: [],
        products: [structuredClone(currentProduct)],
      };
    }
    if (name === "factory.product.set_member_contract") {
      if (nextContractError !== null) {
        return { ok: false, ...nextContractError };
      }
      currentProduct = {
        ...currentProduct,
        topologyRevision: currentProduct.topologyRevision + 1,
        members: currentProduct.members.map((m) =>
          m.slug !== input.project
            ? m
            : {
                ...m,
                role: input.role === "" ? null : (input.role ?? m.role),
                dependsOn: input.dependsOn ?? m.dependsOn,
                contractPaths: input.contractPaths ?? m.contractPaths,
              },
        ),
      };
      return {
        ok: true,
        product: structuredClone(currentProduct),
        summary: `Updated contract for "${input.project}" in Product "${currentProduct.name}" (rev ${currentProduct.topologyRevision}).`,
        ...(nextNeedsHandoff ? { supervisorNeedsHandoff: true } : {}),
      };
    }
    return { ok: true };
  };

  try {
    await mountDom(async (createRoot, container, act) => {
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(FactoryShell, {
              theme: testTheme,
              dir: "/work/pos-tax-web",
              layout: { compact: false, platform: "web" },
            }),
          );
          await new Promise<void>((r) => setTimeout(r, 15));
        });

        // Switch to Project tab
        const projectTab = container.querySelector('[data-testid="factory-tab-project"]') as HTMLButtonElement;
        assert.ok(projectTab);
        await act(() => projectTab.click());

        const card = container.querySelector('[data-testid="factory-panel-product-contracts-card"]');
        assert.ok(card, "SiblingContractsCard renders on Project tab");
        assert.ok(
          container.querySelector('[data-testid="factory-panel-product-edit-contract-pos-tax-web"]'),
          "Desktop renders Edit button for member row",
        );

        // Open and Cancel without dispatching RPC
        await act(() =>
          (container.querySelector('[data-testid="factory-panel-product-edit-contract-pos-tax-web"]') as HTMLButtonElement).click(),
        );
        assert.ok(
          container.querySelector('[data-testid="factory-panel-product-editor-pos-tax-web"]'),
          "inline editor opens",
        );
        await act(() =>
          (container.querySelector('[data-testid="factory-panel-product-cancel-contract-pos-tax-web"]') as HTMLButtonElement).click(),
        );
        assert.equal(
          container.querySelector('[data-testid="factory-panel-product-editor-pos-tax-web"]'),
          null,
          "Cancel closes inline editor",
        );
        assert.equal(
          rpcCalls.filter((c) => c.name === "factory.product.set_member_contract").length,
          0,
          "Cancel does not call set_member_contract",
        );

        // Re-open editor and submit invalid paths -> error banner renders and editor remains open
        await act(() =>
          (container.querySelector('[data-testid="factory-panel-product-edit-contract-pos-tax-web"]') as HTMLButtonElement).click(),
        );
        await setInputValue(container, "factory-panel-product-edit-role-pos-tax-web", "frontend", act);
        await setInputValue(container, "factory-panel-product-edit-depends-pos-tax-web", "pos-tax-be", act);
        await setInputValue(container, "factory-panel-product-edit-paths-pos-tax-web", ".env.local", act);

        await act(async () => {
          (container.querySelector('[data-testid="factory-panel-product-save-contract-pos-tax-web"]') as HTMLButtonElement).click();
          await new Promise<void>((r) => setTimeout(r, 15));
        });

        const errBanner = container.querySelector('[data-testid="factory-panel-product-error"]');
        assert.ok(errBanner, "renders inline error banner on RPC failure");
        assert.match(errBanner.textContent ?? "", /invalid-contract-paths/);
        assert.match(errBanner.textContent ?? "", /secret path/);
        assert.ok(
          container.querySelector('[data-testid="factory-panel-product-editor-pos-tax-web"]'),
          "keeps inline editor open for retry",
        );
        assert.ok(
          toasts.some((t) => t.error === true && String(t.msg).includes("secret path")),
          "surfaces error toast",
        );

        // Next test cycle error banner too
        nextContractError = {
          code: "product-dependency-cycle",
          error: "Dependency cycle detected: pos-tax-web -> pos-tax-be -> pos-tax-web",
        };
        await setInputValue(container, "factory-panel-product-edit-paths-pos-tax-web", "src/contracts/", act);
        await act(async () => {
          (container.querySelector('[data-testid="factory-panel-product-save-contract-pos-tax-web"]') as HTMLButtonElement).click();
          await new Promise<void>((r) => setTimeout(r, 15));
        });
        assert.match(
          container.querySelector('[data-testid="factory-panel-product-error"]')?.textContent ?? "",
          /product-dependency-cycle/,
        );

        // Now succeed with supervisorNeedsHandoff: true
        nextContractError = null;
        nextNeedsHandoff = true;
        const snapshotsBefore = rpcCalls.filter((c) => c.name === "factory.snapshot").length;
        const overviewsBefore = rpcCalls.filter((c) => c.name === "factory.overview").length;
        await setInputValue(
          container,
          "factory-panel-product-edit-paths-pos-tax-web",
          "src/contracts/, shared/schema.ts",
          act,
        );
        await act(async () => {
          (container.querySelector('[data-testid="factory-panel-product-save-contract-pos-tax-web"]') as HTMLButtonElement).click();
          await new Promise<void>((r) => setTimeout(r, 20));
        });

        const lastContractCall = rpcCalls.filter((c) => c.name === "factory.product.set_member_contract").at(-1);
        assert.deepEqual(lastContractCall?.input, {
          product: "pos-tax",
          project: "pos-tax-web",
          role: "frontend",
          dependsOn: ["pos-tax-be"],
          contractPaths: ["src/contracts/", "shared/schema.ts"],
          contractPolicy: "read-only",
        });

        assert.equal(
          container.querySelector('[data-testid="factory-panel-product-error"]'),
          null,
          "clears inline error banner on success",
        );
        assert.equal(
          container.querySelector('[data-testid="factory-panel-product-editor-pos-tax-web"]'),
          null,
          "closes inline editor on success",
        );
        assert.ok(
          rpcCalls.filter((c) => c.name === "factory.snapshot").length > snapshotsBefore,
          "refreshes factory.snapshot after contract update",
        );
        assert.ok(
          rpcCalls.filter((c) => c.name === "factory.overview").length > overviewsBefore,
          "refreshes factory.overview after contract update",
        );

        const handoffNotice = container.querySelector('[data-testid="factory-panel-product-handoff-notice"]');
        assert.ok(handoffNotice, "renders supervisorNeedsHandoff notice");
        assert.match(handoffNotice.textContent ?? "", /handoff/i);

        const pathsText = container.querySelector('[data-testid="factory-panel-product-contract-paths-pos-tax-web"]')?.textContent ?? "";
        assert.match(pathsText, /src\/contracts\//);
        assert.match(pathsText, /shared\/schema\.ts/);

        // Dismiss handoff notice
        await act(() =>
          (container.querySelector('[data-testid="factory-panel-product-handoff-dismiss"]') as HTMLButtonElement).click(),
        );
        assert.equal(container.querySelector('[data-testid="factory-panel-product-handoff-notice"]'), null);
      } finally {
        await act(() => root.unmount());
      }
    });
  } finally {
    g.__panelWritesRpc = priorRpc;
    g.__panelWritesToasts = priorToasts;
  }
});

test("Desktop FactoryShell Set primary dispatches factory.product.set_primary, refreshes snapshot + overview, and handles errors", async () => {
  const { FactoryShell } = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: "web" });
  const { createElement } = await import("react");

  let currentProduct = makeProductSummaryFixture();
  const currentSlug = "pos-tax-web";
  const rpcCalls: Array<{ name: string; input: any }> = [];
  const toasts: any[] = [];
  let failSetPrimary = true;

  const g = globalThis as Record<string, any>;
  const priorRpc = g.__panelWritesRpc;
  const priorToasts = g.__panelWritesToasts;
  g.__panelWritesToasts = toasts;
  g.__panelWritesRpc = async (name: string, input: any) => {
    rpcCalls.push({ name, input });
    if (name === "factory.snapshot") {
      return { ok: true, view: structuredClone(makeShellView(currentProduct, currentSlug)) };
    }
    if (name === "factory.overview") {
      return {
        ok: true,
        generatedAt: "2026-12-09T05:32:00.000Z",
        daemonError: null,
        gateQueue: { paused: false, pausedAt: null, concurrency: 1, running: [], queued: [] },
        projects: [],
        products: [structuredClone(currentProduct)],
      };
    }
    if (name === "factory.product.set_primary") {
      if (failSetPrimary) {
        return {
          ok: false,
          code: "supervisor-busy",
          error: "Product Supervisor is currently working; retry once its turn finishes.",
        };
      }
      currentProduct = {
        ...currentProduct,
        primaryProject: input.project,
        topologyRevision: currentProduct.topologyRevision + 1,
        members: currentProduct.members.map((m) => ({
          ...m,
          isPrimary: m.slug === input.project,
        })),
      };
      return {
        ok: true,
        product: structuredClone(currentProduct),
        summary: `Primary Project set to "${input.project}" in Product "${currentProduct.name}".`,
      };
    }
    return { ok: true };
  };

  try {
    await mountDom(async (createRoot, container, act) => {
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(FactoryShell, {
              theme: testTheme,
              dir: "/work/pos-tax-web",
              layout: { compact: false, platform: "web" },
            }),
          );
          await new Promise<void>((r) => setTimeout(r, 15));
        });

        await act(() => (container.querySelector('[data-testid="factory-tab-project"]') as HTMLButtonElement).click());

        const setPrimaryBtn = container.querySelector('[data-testid="factory-panel-product-set-primary-btn"]') as HTMLButtonElement;
        assert.ok(setPrimaryBtn, "renders Set as Primary button when viewing non-primary member");

        // 1. Failure shows inline error banner
        await act(async () => {
          setPrimaryBtn.click();
          await new Promise<void>((r) => setTimeout(r, 15));
        });
        const errBanner = container.querySelector('[data-testid="factory-panel-product-error"]');
        assert.ok(errBanner, "renders error banner when set_primary fails");
        assert.match(errBanner.textContent ?? "", /supervisor-busy/);

        // 2. Retry succeeds -> promotes pos-tax-web, refreshes snapshot & overview, hides header Set as Primary btn
        failSetPrimary = false;
        const snapshotsBefore = rpcCalls.filter((c) => c.name === "factory.snapshot").length;
        const overviewsBefore = rpcCalls.filter((c) => c.name === "factory.overview").length;
        await act(async () => {
          (container.querySelector('[data-testid="factory-panel-product-set-primary-btn"]') as HTMLButtonElement).click();
          await new Promise<void>((r) => setTimeout(r, 20));
        });

        const setPrimaryCalls = rpcCalls.filter((c) => c.name === "factory.product.set_primary");
        assert.equal(setPrimaryCalls.length, 2);
        assert.deepEqual(setPrimaryCalls[1]!.input, {
          product: "pos-tax",
          project: "pos-tax-web",
        });
        assert.ok(
          rpcCalls.filter((c) => c.name === "factory.snapshot").length > snapshotsBefore,
          "refreshes factory.snapshot after set_primary",
        );
        assert.ok(
          rpcCalls.filter((c) => c.name === "factory.overview").length > overviewsBefore,
          "refreshes factory.overview after set_primary",
        );
        assert.equal(
          container.querySelector('[data-testid="factory-panel-product-error"]'),
          null,
          "clears error banner after set_primary succeeds",
        );
        assert.equal(
          container.querySelector('[data-testid="factory-panel-product-set-primary-btn"]'),
          null,
          "hides Set as Primary header button once current project is Primary",
        );
        assert.match(
          container.querySelector('[data-testid="factory-panel-product-contract-row-pos-tax-web"]')?.textContent ?? "",
          /Primary/,
        );
        assert.ok(
          container.querySelector('[data-testid="factory-panel-product-set-primary-pos-tax-be"]'),
          "remaining non-primary row still offers per-row Set primary",
        );
      } finally {
        await act(() => root.unmount());
      }
    });
  } finally {
    g.__panelWritesRpc = priorRpc;
    g.__panelWritesToasts = priorToasts;
  }
});

test("Mobile (ios / android and mobile: true) hides factory-panel-product-edit-contract-* and factory-panel-product-set-primary-btn completely", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const productSummary = makeProductSummaryFixture();
  const panel = makePanelForProduct(productSummary, "pos-tax-web");

  // 1. ProjectPanel on web with mobile: true
  const webPanelMod = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "web" });
  const mobilePropHtml = renderToStaticMarkup(
    createElement(webPanelMod.ProjectPanel, {
      theme: testTheme,
      panel,
      projectSlug: "pos-tax-web",
      mobile: true,
      now: Date.now(),
      daemonError: null,
      initialUi: { tab: "project" },
      actions: {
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
        onSetProductMemberContract: async () => {
          assert.fail("mobile must never call onSetProductMemberContract");
        },
        onSetProductPrimary: async () => {
          assert.fail("mobile must never call onSetProductPrimary");
        },
        busy: false,
      },
    }),
  );
  assert.ok(mobilePropHtml.includes('data-testid="factory-panel-product-contracts-card"'));
  assert.equal(mobilePropHtml.includes("factory-panel-product-edit-contract-"), false);
  assert.equal(mobilePropHtml.includes("factory-panel-product-set-primary-btn"), false);
  assert.equal(mobilePropHtml.includes("factory-panel-product-set-primary-"), false);

  // 2. Platform.OS = "ios" / "android" even if mobile prop is false + FactoryShell on ios/android
  for (const os of ["ios", "android"] as const) {
    const nativePanelMod = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: os });
    const nativeHtml = renderToStaticMarkup(
      createElement(nativePanelMod.ProjectPanel, {
        theme: testTheme,
        panel,
        projectSlug: "pos-tax-web",
        mobile: false,
        now: Date.now(),
        daemonError: null,
        initialUi: { tab: "project" },
        actions: {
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
          onSetProductMemberContract: async () => ({ ok: true, product: productSummary, summary: "ok" }),
          onSetProductPrimary: async () => ({ ok: true, product: productSummary, summary: "ok" }),
          busy: false,
        },
      }),
    );
    assert.ok(nativeHtml.includes('data-testid="factory-panel-product-contracts-card"'), `${os} renders read-only card`);
    assert.equal(nativeHtml.includes("factory-panel-product-edit-contract-"), false, `${os} hides edit-contract`);
    assert.equal(nativeHtml.includes("factory-panel-product-set-primary-btn"), false, `${os} hides set-primary-btn`);
    assert.equal(nativeHtml.includes("factory-panel-product-set-primary-"), false, `${os} hides per-row set-primary`);

    const nativeShellMod = await loadClientModule("plugin/client/factory/shell.tsx", { platformOs: os });
    const g = globalThis as Record<string, any>;
    const priorRpc = g.__panelWritesRpc;
    g.__panelWritesRpc = async (name: string) => {
      if (name === "factory.snapshot") {
        return { ok: true, view: structuredClone(makeShellView(productSummary, "pos-tax-web")) };
      }
      return { ok: false, code: "unexpected", error: `unexpected ${name}` };
    };
    try {
      await mountDom(async (createRoot, container, act) => {
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(
              createElement(nativeShellMod.FactoryShell, {
                theme: testTheme,
                dir: "/work/pos-tax-web",
                layout: { compact: true, platform: os },
              }),
            );
            await new Promise<void>((r) => setTimeout(r, 15));
          });
          await act(() => (container.querySelector('[data-testid="factory-tab-project"]') as HTMLButtonElement).click());
          const card = container.querySelector('[data-testid="factory-panel-product-contracts-card"]');
          assert.ok(card, `${os} FactoryShell renders Sibling Contracts card`);
          assert.equal(card.querySelectorAll("button").length, 0, `${os} renders zero buttons in Sibling Contracts card`);
          assert.equal(card.querySelectorAll("input").length, 0, `${os} renders zero inputs in Sibling Contracts card`);
          assert.equal(container.querySelector('[data-testid="factory-panel-product-set-primary-btn"]'), null);
          assert.equal(container.querySelector('[data-testid="factory-panel-product-edit-contract-pos-tax-web"]'), null);
        } finally {
          await act(() => root.unmount());
        }
      });
    } finally {
      g.__panelWritesRpc = priorRpc;
    }
  }
});

test("ModelsTab Reset to Machine Default excludes shared Product Supervisor from resetChanges confirmation", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx", { platformOs: "web" });
  const { createElement } = await import("react");
  const productSummary = makeProductSummaryFixture();
  const panel = makePanelForProduct(productSummary, "pos-tax-web");
  const machineLanes = {
    supervisor: "pi/glm-5.3",
    lead: "pi/glm-5.3",
    worker: "pi/glm-5.3",
    watch: "pi/glm-5.3",
    freshEyes: "pi/glm-5.3",
  };
  const providers = [
    {
      provider: "pi",
      available: true,
      models: [
        { id: "opus-4-8", label: "Opus 4.8", thinkingOptions: [] },
        { id: "glm-5.3", label: "GLM 5.3", thinkingOptions: [] },
      ],
    },
  ];
  let resetCalls = 0;

  await mountDom(async (createRoot, container, act) => {
    const root = createRoot(container);
    try {
      // 1. Only shared Supervisor differs from machineLanes -> clicking Reset invokes resetProjectLanes directly (no Supervisor reset modal)
      await act(() =>
        root.render(
          createElement(ProjectPanel, {
            theme: testTheme,
            panel,
            projectSlug: "pos-tax-web",
            mobile: false,
            now: Date.now(),
            daemonError: null,
            initialUi: { tab: "models" },
            hasProjectLaneOverride: true,
            machineLanes,
            modelView: {
              lanes: { ...machineLanes, supervisor: "pi/opus-4-8" },
              providers,
            },
            actions: {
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
              resetProjectLanes: () => {
                resetCalls += 1;
              },
              busy: false,
            },
          }),
        ),
      );
      await act(() =>
        (container.querySelector('[data-testid="factory-lanes-reset-project"]') as HTMLButtonElement).click(),
      );
      assert.equal(
        container.querySelector('[data-testid="factory-lanes-reset-confirmation"]'),
        null,
        "does not show reset confirmation modal when only shared Product Supervisor differs",
      );
      assert.equal(resetCalls, 1, "invokes resetProjectLanes directly");

      // 2. Both shared Supervisor and Lead differ -> confirmation modal lists Lead only, never Supervisor
      await act(() =>
        root.render(
          createElement(ProjectPanel, {
            theme: testTheme,
            panel,
            projectSlug: "pos-tax-web",
            mobile: false,
            now: Date.now(),
            daemonError: null,
            initialUi: { tab: "models" },
            hasProjectLaneOverride: true,
            machineLanes,
            modelView: {
              lanes: { ...machineLanes, supervisor: "pi/opus-4-8", lead: "pi/opus-4-8" },
              providers,
            },
            actions: {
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
              resetProjectLanes: () => {
                resetCalls += 1;
              },
              busy: false,
            },
          }),
        ),
      );
      await act(() =>
        (container.querySelector('[data-testid="factory-lanes-reset-project"]') as HTMLButtonElement).click(),
      );
      const modal = container.querySelector('[data-testid="factory-lanes-reset-confirmation"]');
      assert.ok(modal, "shows reset confirmation modal when Lead differs");
      assert.match(modal.textContent ?? "", /Lead ·/);
      assert.doesNotMatch(modal.textContent ?? "", /Supervisor ·/);
    } finally {
      await act(() => root.unmount());
    }
  });
});
