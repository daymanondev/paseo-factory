/**
 * Seam 4 (UI Wave B): Overview Write Modal (`Create Product` / `Manage Product`),
 * Desktop-only `+ Create Product` & `Manage` triggers, mobile read-only parity,
 * inline error banners, `supervisorNeedsHandoff` info notice, and `factory.product.*` RPCs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { repoRoot } from "./helpers.ts";
import { testTheme } from "./client-markup.ts";
import type { FactoryOverviewView, OverviewProjectEntry, ProductSummaryView } from "../plugin/shared/view.ts";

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
        name: "product-modal-native-adapter",
        setup(b) {
          b.onResolve({ filter: /^(react-native|@getpaseo\/plugin\/client\/ui|@getpaseo\/plugin\/client)$/ }, (args) => ({
            path: args.path,
            namespace: "native",
          }));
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
              exports.Loading = () => React.createElement('div', { 'data-testid': 'host-loading' }, 'Loading...');
              const Modal = ({ children, open, title }) =>
                open ? React.createElement('div', { 'data-testid': 'host-modal', 'data-modal-title': title }, children) : null;
              Modal.Content = tag('div');
              exports.Modal = Modal;
              exports.copyText = async () => {};
              exports.useToast = () => ({
                show(msg, opts) { globalThis.__productModalTestToasts?.push({ msg, opts }); },
                error(msg) { globalThis.__productModalTestToasts?.push({ msg, error: true }); },
              });
              exports.useRpc = (contract) => (input) => globalThis.__productModalTestRpc(contract.name, input);
              exports.useSubscription = (contract, input, onEvent) => {
                const subFn = globalThis.__productModalTestUseSubscription;
                return subFn ? subFn(contract, input, onEvent) : { status: 'live' };
              };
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
  new Function("require", "module", "exports", bundle.outputFiles[0]!.text)(createRequire(import.meta.url), compiled, compiled.exports);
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

function makeProject(overrides: Partial<OverviewProjectEntry> = {}): OverviewProjectEntry {
  return {
    slug: "pos-tax-be",
    name: "POS Tax Backend",
    root: "/work/pos-tax-be",
    workspaceId: "ws-be",
    needsYouCount: 0,
    handoffActive: false,
    supervisor: { statusLabel: "idle", tone: "normal", vacant: false, agentId: "sup-be" },
    lead: { statusLabel: "idle", tone: "normal", vacant: false, agentId: "lead-be" },
    peers: [],
    latestGate: null,
    gateQueueStatus: null,
    gateQueuePosition: null,
    ...overrides,
  };
}

function makeProductFixture(overrides: Partial<ProductSummaryView> = {}): ProductSummaryView {
  return {
    slug: "pos-tax",
    name: "POS Tax",
    primaryProject: "pos-tax-be",
    topologyRevision: 1,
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
        lead: { statusLabel: "idle", tone: "normal", vacant: false, agentId: "lead-be" },
        peerCount: 0,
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
        lead: { statusLabel: "idle", tone: "normal", vacant: false, agentId: "lead-web" },
        peerCount: 0,
      },
    ],
    ...overrides,
  };
}

function makeOverviewFixture(overrides: Partial<FactoryOverviewView> = {}): FactoryOverviewView {
  return {
    generatedAt: "2026-12-09T05:00:00.000Z",
    daemonError: null,
    gateQueue: { paused: false, pausedAt: null, concurrency: 1, running: [], queued: [] },
    projects: [
      makeProject({ slug: "pos-tax-be", name: "POS Tax Backend", root: "/work/pos-tax-be", workspaceId: "ws-be" }),
      makeProject({ slug: "pos-tax-web", name: "POS Tax Web", root: "/work/pos-tax-web", workspaceId: "ws-web" }),
      makeProject({ slug: "pos-tax-mobile", name: "POS Tax Mobile", root: "/work/pos-tax-mobile", workspaceId: "ws-mobile" }),
    ],
    products: [],
    ...overrides,
  };
}

test("Desktop Overview shows + Create Product and Manage triggers; mobile hides all Product write controls and ProductModal returns null", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");

  const view = makeOverviewFixture({
    products: [makeProductFixture()],
    projects: [
      makeProject({
        slug: "pos-tax-be",
        name: "POS Tax Backend",
        productSlug: "pos-tax",
        productName: "POS Tax",
        isProductPrimary: true,
      }),
      makeProject({
        slug: "pos-tax-web",
        name: "POS Tax Web",
        productSlug: "pos-tax",
        productName: "POS Tax",
        isProductPrimary: false,
      }),
      makeProject({ slug: "pos-tax-mobile", name: "POS Tax Mobile" }),
    ],
  });

  // Desktop renders create + manage controls
  const desktopOverview = await loadClientModule("plugin/client/factory/overview-screen.tsx", { platformOs: "web" });
  const desktopHtml = renderToStaticMarkup(
    createElement(desktopOverview.FactoryOverviewView, {
      theme: testTheme,
      view,
      mobile: false,
      onCreateProduct: () => {},
      onManageProduct: () => {},
    }),
  );
  assert.ok(desktopHtml.includes('data-testid="factory-overview-create-product-btn"'));
  assert.ok(desktopHtml.includes('data-testid="factory-overview-manage-product-pos-tax"'));

  // Mobile ("ios" and "android") hides create + manage controls even if callbacks passed, and ProductModal returns null
  for (const os of ["ios", "android"] as const) {
    const mobileOverview = await loadClientModule("plugin/client/factory/overview-screen.tsx", { platformOs: os });
    const mobileHtml = renderToStaticMarkup(
      createElement(mobileOverview.FactoryOverviewView, {
        theme: testTheme,
        view,
        mobile: false,
        onCreateProduct: () => {},
        onManageProduct: () => {},
      }),
    );
    assert.equal(mobileHtml.includes("factory-overview-create-product-btn"), false, `${os} hides create-product-btn`);
    assert.equal(mobileHtml.includes("factory-overview-manage-product-pos-tax"), false, `${os} hides manage-product`);

    const mobileModal = await loadClientModule("plugin/client/factory/product-modal.tsx", { platformOs: os });
    const modalHtml = renderToStaticMarkup(
      createElement(mobileModal.ProductModal, {
        theme: testTheme,
        open: true,
        mode: "create",
        product: null,
        projects: view.projects,
        onClose: () => {},
        onCreateProduct: async () => ({ ok: true, product: makeProductFixture(), summary: "ok" }),
        onAddMember: async () => ({ ok: true, product: makeProductFixture(), summary: "ok" }),
        onRemoveMember: async () => ({ ok: true, product: makeProductFixture(), summary: "ok" }),
        onSetMemberContract: async () => ({ ok: true, product: makeProductFixture(), summary: "ok" }),
        onSetPrimary: async () => ({ ok: true, product: makeProductFixture(), summary: "ok" }),
        onDeleteProduct: async () => ({ ok: true, summary: "ok" }),
      }),
    );
    assert.equal(modalHtml, "", `${os} ProductModal returns null`);
  }
});

test("OverviewScreen Create Product modal dispatches factory.product.create with role/dependsOn/contractPaths, surfaces inline errors, and refreshes overview", async () => {
  const { OverviewScreen } = await loadClientModule("plugin/client/factory/overview-screen.tsx", { platformOs: "web" });
  const { createElement } = await import("react");

  const rpcCalls: Array<{ name: string; input: any }> = [];
  const toasts: any[] = [];
  let currentOverview = makeOverviewFixture();
  let createErrorToReturn: { code: string; error: string } | null = {
    code: "supervisor-busy",
    error: "Supervisor for pos-tax-web is currently working; wait until its turn completes.",
  };

  const g = globalThis as Record<string, any>;
  g.__productModalTestToasts = toasts;
  g.__productModalTestUseSubscription = () => ({ status: "live" });
  g.__productModalTestRpc = async (name: string, input: any) => {
    rpcCalls.push({ name, input });
    if (name === "factory.overview") return { ok: true, ...structuredClone(currentOverview) };
    if (name === "factory.product.create") {
      if (createErrorToReturn !== null) {
        return { ok: false, ...createErrorToReturn };
      }
      const created = makeProductFixture({ slug: input.slug ?? "pos-tax", name: input.name });
      currentOverview = makeOverviewFixture({
        products: [created],
        projects: currentOverview.projects.map((p) =>
          input.members.some((m: any) => m.project === p.slug)
            ? { ...p, productSlug: created.slug, productName: created.name, isProductPrimary: p.slug === input.primaryProject }
            : p,
        ),
      });
      return {
        ok: true,
        product: created,
        summary: `Created Product "${created.name}"`,
      };
    }
    return { ok: false, code: "unexpected", error: `unexpected ${name}` };
  };

  await mountDom(async (createRoot, container, act) => {
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(OverviewScreen, {
            theme: testTheme,
            host: { id: "host-1", label: "Local" },
            layout: { compact: false, platform: "web" },
            params: {},
          }),
        );
        await new Promise<void>((r) => setTimeout(r, 15));
      });

      const createBtn = container.querySelector('[data-testid="factory-overview-create-product-btn"]') as HTMLButtonElement;
      assert.ok(createBtn, "renders + Create Product button on desktop");
      await act(() => createBtn.click());

      assert.ok(container.querySelector('[data-testid="factory-product-modal"]'), "opens ProductModal");

      await setInputValue(container, "factory-product-name-input", "POS Tax", act);
      await setInputValue(container, "factory-product-slug-input", "pos-tax", act);

      // Toggle two members
      await act(() => (container.querySelector('[data-testid="factory-product-member-toggle-pos-tax-be"]') as HTMLButtonElement).click());
      await act(() => (container.querySelector('[data-testid="factory-product-member-toggle-pos-tax-web"]') as HTMLButtonElement).click());

      // Configure role, dependsOn, contractPaths
      await setInputValue(container, "factory-product-member-role-pos-tax-be", "backend", act);
      await setInputValue(container, "factory-product-member-contracts-pos-tax-be", "openapi.yaml, prisma/schema.prisma", act);
      await setInputValue(container, "factory-product-member-role-pos-tax-web", "web", act);
      await setInputValue(container, "factory-product-member-depends-pos-tax-web", "pos-tax-be", act);
      await setInputValue(container, "factory-product-member-contracts-pos-tax-web", "src/types/api.ts", act);

      // Select primary project
      await act(() => (container.querySelector('[data-testid="factory-product-primary-option-pos-tax-be"]') as HTMLButtonElement).click());

      // 1. First submit hits supervisor-busy error -> modal stays open with inline error banner
      await act(async () => {
        (container.querySelector('[data-testid="factory-product-modal-submit"]') as HTMLButtonElement).click();
        await new Promise<void>((r) => setTimeout(r, 15));
      });
      const errBanner = container.querySelector('[data-testid="factory-product-modal-error"]');
      assert.ok(errBanner, "renders inline error banner on failure");
      assert.match(errBanner.textContent ?? "", /supervisor-busy/);
      assert.match(errBanner.textContent ?? "", /pos-tax-web is currently working/);
      assert.ok(container.querySelector('[data-testid="factory-product-modal"]'), "modal remains open on error");

      // 2. Retry succeeds -> closes modal and refreshes overview
      createErrorToReturn = null;
      const overviewsBefore = rpcCalls.filter((c) => c.name === "factory.overview").length;
      await act(async () => {
        (container.querySelector('[data-testid="factory-product-modal-submit"]') as HTMLButtonElement).click();
        await new Promise<void>((r) => setTimeout(r, 20));
      });

      const createCalls = rpcCalls.filter((c) => c.name === "factory.product.create");
      assert.equal(createCalls.length, 2);
      assert.deepEqual(createCalls[1]!.input, {
        slug: "pos-tax",
        name: "POS Tax",
        primaryProject: "pos-tax-be",
        members: [
          {
            project: "pos-tax-be",
            role: "backend",
            contractPaths: ["openapi.yaml", "prisma/schema.prisma"],
          },
          {
            project: "pos-tax-web",
            role: "web",
            dependsOn: ["pos-tax-be"],
            contractPaths: ["src/types/api.ts"],
          },
        ],
      });
      assert.equal(container.querySelector('[data-testid="factory-product-modal"]'), null, "closes modal after create");
      assert.ok(rpcCalls.filter((c) => c.name === "factory.overview").length > overviewsBefore, "refreshes overview on create");
      assert.ok(container.querySelector('[data-testid="factory-overview-product-pos-tax"]'), "renders new Product group");
      assert.ok(container.querySelector('[data-testid="factory-overview-manage-product-pos-tax"]'), "renders Manage trigger");
    } finally {
      await act(() => root.unmount());
      delete g.__productModalTestToasts;
      delete g.__productModalTestUseSubscription;
      delete g.__productModalTestRpc;
    }
  });
});

test("ProductModal surfaces project-already-in-product, product-dependency-cycle, invalid-contract-paths, and supervisorNeedsHandoff notice", async () => {
  const { ProductModal } = await loadClientModule("plugin/client/factory/product-modal.tsx", { platformOs: "web" });
  const { createElement } = await import("react");

  const projects = [
    makeProject({ slug: "alpha", name: "Alpha" }),
    makeProject({ slug: "beta", name: "Beta" }),
  ];

  let nextCreateReply: any = {
    ok: false,
    code: "project-already-in-product",
    error: 'Project "beta" already belongs to Product "existing-prod".',
  };
  let mutatedEvents: any[] = [];
  let closedCount = 0;

  await mountDom(async (createRoot, container, act) => {
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(ProductModal, {
            theme: testTheme,
            open: true,
            mode: "create",
            product: null,
            projects,
            onClose: () => { closedCount += 1; },
            onMutated: (info: any) => { mutatedEvents.push(info); },
            onCreateProduct: async () => nextCreateReply,
            onAddMember: async () => ({ ok: true, product: makeProductFixture(), summary: "ok" }),
            onRemoveMember: async () => ({ ok: true, product: makeProductFixture(), summary: "ok" }),
            onSetMemberContract: async () => ({ ok: true, product: makeProductFixture(), summary: "ok" }),
            onSetPrimary: async () => ({ ok: true, product: makeProductFixture(), summary: "ok" }),
            onDeleteProduct: async () => ({ ok: true, summary: "ok" }),
          }),
        );
      });

      await setInputValue(container, "factory-product-name-input", "Goal Partner", act);
      await act(() => (container.querySelector('[data-testid="factory-product-member-toggle-alpha"]') as HTMLButtonElement).click());
      await act(() => (container.querySelector('[data-testid="factory-product-member-toggle-beta"]') as HTMLButtonElement).click());

      for (const errCase of [
        { code: "project-already-in-product", error: 'Project "beta" already belongs to Product "existing-prod".' },
        { code: "product-dependency-cycle", error: "Dependency cycle detected: alpha -> beta -> alpha" },
        { code: "invalid-contract-paths", error: 'Contract path ".env.local" is excluded as a secret path' },
      ]) {
        nextCreateReply = { ok: false, ...errCase };
        await act(async () => {
          (container.querySelector('[data-testid="factory-product-modal-submit"]') as HTMLButtonElement).click();
          await new Promise<void>((r) => setTimeout(r, 10));
        });
        const errEl = container.querySelector('[data-testid="factory-product-modal-error"]');
        assert.ok(errEl, `renders error banner for ${errCase.code}`);
        assert.match(errEl.textContent ?? "", new RegExp(errCase.code));
        assert.equal(closedCount, 0);
      }

      // Now return supervisorNeedsHandoff: true -> notice renders inside modal and modal stays open until Done
      nextCreateReply = {
        ok: true,
        product: makeProductFixture({ slug: "goal-partner", name: "Goal Partner" }),
        summary: 'Created Product "Goal Partner"',
        supervisorNeedsHandoff: true,
      };
      await act(async () => {
        (container.querySelector('[data-testid="factory-product-modal-submit"]') as HTMLButtonElement).click();
        await new Promise<void>((r) => setTimeout(r, 10));
      });

      assert.equal(container.querySelector('[data-testid="factory-product-modal-error"]'), null, "clears prior error on success");
      const handoffEl = container.querySelector('[data-testid="factory-product-modal-handoff-notice"]');
      assert.ok(handoffEl, "renders supervisorNeedsHandoff info notice inside modal");
      assert.match(handoffEl.textContent ?? "", /handoff/i);
      assert.equal(mutatedEvents.length, 1);
      assert.equal(mutatedEvents[0].supervisorNeedsHandoff, true);
      assert.equal(closedCount, 0, "keeps modal open so user sees handoff notice");

      await act(() => (container.querySelector('[data-testid="factory-product-modal-cancel"]') as HTMLButtonElement).click());
      assert.equal(closedCount, 1);
    } finally {
      await act(() => root.unmount());
    }
  });
});

test("OverviewScreen Manage Product modal supports addMember, setPrimary, removeMember, setMemberContract, supervisorNeedsHandoff banner, and deleteProduct", async () => {
  const { OverviewScreen } = await loadClientModule("plugin/client/factory/overview-screen.tsx", { platformOs: "web" });
  const { createElement } = await import("react");

  const rpcCalls: Array<{ name: string; input: any }> = [];
  let currentProduct = makeProductFixture();
  let currentOverview = makeOverviewFixture({
    products: [currentProduct],
    projects: [
      makeProject({ slug: "pos-tax-be", name: "POS Tax Backend", productSlug: "pos-tax", productName: "POS Tax", isProductPrimary: true }),
      makeProject({ slug: "pos-tax-web", name: "POS Tax Web", productSlug: "pos-tax", productName: "POS Tax", isProductPrimary: false }),
      makeProject({ slug: "pos-tax-mobile", name: "POS Tax Mobile" }),
    ],
  });

  const g = globalThis as Record<string, any>;
  g.__productModalTestToasts = [];
  g.__productModalTestUseSubscription = () => ({ status: "live" });
  g.__productModalTestRpc = async (name: string, input: any) => {
    rpcCalls.push({ name, input });
    if (name === "factory.overview") return { ok: true, ...structuredClone(currentOverview) };
    if (name === "factory.product.add_member") {
      currentProduct = {
        ...currentProduct,
        topologyRevision: currentProduct.topologyRevision + 1,
        members: [
          ...currentProduct.members,
          {
            slug: input.project,
            name: "POS Tax Mobile",
            root: "/work/pos-tax-mobile",
            workspaceId: "ws-mobile",
            role: input.role ?? null,
            dependsOn: input.dependsOn ?? [],
            contractPaths: input.contractPaths ?? [],
            contractPolicy: "read-only",
            isPrimary: false,
          },
        ],
      };
      currentOverview = { ...currentOverview, products: [currentProduct] };
      return { ok: true, product: currentProduct, summary: `Added ${input.project}`, supervisorNeedsHandoff: true };
    }
    if (name === "factory.product.set_primary") {
      currentProduct = {
        ...currentProduct,
        primaryProject: input.project,
        topologyRevision: currentProduct.topologyRevision + 1,
        members: currentProduct.members.map((m) => ({ ...m, isPrimary: m.slug === input.project })),
      };
      currentOverview = { ...currentOverview, products: [currentProduct] };
      return { ok: true, product: currentProduct, summary: `Primary set to ${input.project}` };
    }
    if (name === "factory.product.remove_member") {
      currentProduct = {
        ...currentProduct,
        topologyRevision: currentProduct.topologyRevision + 1,
        members: currentProduct.members
          .filter((m) => m.slug !== input.project)
          .map((m) => ({ ...m, dependsOn: m.dependsOn.filter((d) => d !== input.project) })),
      };
      currentOverview = { ...currentOverview, products: [currentProduct] };
      return { ok: true, product: currentProduct, dissolved: false, summary: `Removed ${input.project}` };
    }
    if (name === "factory.product.set_member_contract") {
      currentProduct = {
        ...currentProduct,
        topologyRevision: currentProduct.topologyRevision + 1,
        members: currentProduct.members.map((m) =>
          m.slug !== input.project
            ? m
            : {
                ...m,
                ...(input.role !== undefined ? { role: input.role || null } : {}),
                ...(input.dependsOn !== undefined ? { dependsOn: input.dependsOn } : {}),
                ...(input.contractPaths !== undefined ? { contractPaths: input.contractPaths } : {}),
              },
        ),
      };
      currentOverview = { ...currentOverview, products: [currentProduct] };
      return { ok: true, product: currentProduct, summary: `Updated ${input.project}` };
    }
    if (name === "factory.product.delete") {
      currentOverview = { ...currentOverview, products: [] };
      return { ok: true, summary: `Deleted Product ${input.product}` };
    }
    return { ok: false, code: "unexpected", error: `unexpected ${name}` };
  };

  await mountDom(async (createRoot, container, act) => {
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(OverviewScreen, {
            theme: testTheme,
            host: { id: "host-1", label: "Local" },
            layout: { compact: false, platform: "web" },
            params: {},
          }),
        );
        await new Promise<void>((r) => setTimeout(r, 15));
      });

      const manageBtn = container.querySelector('[data-testid="factory-overview-manage-product-pos-tax"]') as HTMLButtonElement;
      assert.ok(manageBtn, "renders Manage button on Product group");
      await act(() => manageBtn.click());

      assert.ok(container.querySelector('[data-testid="factory-product-modal"]'), "opens Manage modal");
      assert.ok(container.querySelector('[data-testid="factory-product-modal-delete"]'), "shows Delete Product button in Manage mode");

      // Add pos-tax-mobile, switch primary to pos-tax-web, remove old primary pos-tax-be, update pos-tax-web contractPaths
      await act(() => (container.querySelector('[data-testid="factory-product-member-toggle-pos-tax-mobile"]') as HTMLButtonElement).click());
      await setInputValue(container, "factory-product-member-role-pos-tax-mobile", "mobile", act);
      await setInputValue(container, "factory-product-member-depends-pos-tax-mobile", "pos-tax-web", act);
      await setInputValue(container, "factory-product-member-contracts-pos-tax-mobile", "app.json", act);

      await act(() => (container.querySelector('[data-testid="factory-product-primary-option-pos-tax-web"]') as HTMLButtonElement).click());
      await act(() => (container.querySelector('[data-testid="factory-product-member-toggle-pos-tax-be"]') as HTMLButtonElement).click());
      await setInputValue(container, "factory-product-member-contracts-pos-tax-web", "src/types/api.ts, openapi/", act);

      await act(async () => {
        (container.querySelector('[data-testid="factory-product-modal-submit"]') as HTMLButtonElement).click();
        await new Promise<void>((r) => setTimeout(r, 25));
      });

      const mutCalls = rpcCalls.filter((c) => c.name.startsWith("factory.product."));
      assert.deepEqual(
        mutCalls.map((c) => c.name),
        [
          "factory.product.add_member",
          "factory.product.set_primary",
          "factory.product.remove_member",
          "factory.product.set_member_contract",
        ],
        "executes add -> set_primary -> remove -> set_member_contract in safe order",
      );
      assert.deepEqual(mutCalls[0]!.input, {
        product: "pos-tax",
        project: "pos-tax-mobile",
        role: "mobile",
        dependsOn: ["pos-tax-web"],
        contractPaths: ["app.json"],
      });
      assert.deepEqual(mutCalls[1]!.input, { product: "pos-tax", project: "pos-tax-web" });
      assert.deepEqual(mutCalls[2]!.input, { product: "pos-tax", project: "pos-tax-be" });
      assert.deepEqual(mutCalls[3]!.input, {
        product: "pos-tax",
        project: "pos-tax-web",
        dependsOn: [],
        contractPaths: ["src/types/api.ts", "openapi/"],
        contractPolicy: "read-only",
      });

      // Because add_member returned supervisorNeedsHandoff: true, both modal notice & overview notice appear
      assert.ok(container.querySelector('[data-testid="factory-product-modal-handoff-notice"]'), "modal displays handoff notice");
      assert.ok(container.querySelector('[data-testid="factory-overview-product-handoff-notice"]'), "overview displays handoff notice");

      // Delete Product from Manage modal
      await act(async () => {
        (container.querySelector('[data-testid="factory-product-modal-delete"]') as HTMLButtonElement).click();
        await new Promise<void>((r) => setTimeout(r, 20));
      });
      assert.ok(rpcCalls.some((c) => c.name === "factory.product.delete" && c.input.product === "pos-tax"));
      assert.equal(container.querySelector('[data-testid="factory-product-modal"]'), null, "closes modal after delete");
      assert.equal(container.querySelector('[data-testid="factory-overview-product-pos-tax"]'), null, "deleted product disappears after refresh");
    } finally {
      await act(() => root.unmount());
      delete g.__productModalTestToasts;
      delete g.__productModalTestUseSubscription;
      delete g.__productModalTestRpc;
    }
  });
});
