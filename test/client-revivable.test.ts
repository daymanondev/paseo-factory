import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { repoRoot } from "./helpers.ts";
import { testTheme } from "./client-markup.ts";
import { FACTORY_VIEW_VERSION, type FactoryOverviewView, type FactoryView, type PanelView, type ProductSummaryView } from "../plugin/shared/view.ts";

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
        name: "revivable-native-adapter",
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
                    onClick: disabled ? undefined : onPress,
                    'data-testid': rest.testID,
                    'data-role': rest.accessibilityRole,
                    'aria-label': rest.accessibilityLabel,
                    'data-style': typeof style === 'object' && style !== null ? JSON.stringify(style) : undefined,
                  },
                  typeof children === 'function' ? children({ pressed: false }) : children,
                );
              exports.View = tag('div');
              exports.ScrollView = tag('div');
              exports.Text = tag('span');
              exports.Pressable = tag('div');
              exports.TextInput = ({ value, placeholder, ...rest }) =>
                React.createElement('input', { value: value ?? '', placeholder, readOnly: true, 'data-testid': rest.testID });
              exports.Icon = ({ name }) => React.createElement('span', { 'data-icon': name });
              exports.Loading = () => React.createElement('div', { 'data-testid': 'host-loading' }, 'Loading...');
              const Modal = ({ children, open, title }) =>
                open ? React.createElement('div', { 'data-testid': 'host-modal', 'data-modal-title': title }, children) : null;
              Modal.Content = tag('div');
              exports.Modal = Modal;
              exports.copyText = async () => {};
              exports.useToast = () => ({
                show(msg, opts) { globalThis.__revivableToasts?.push({ msg, opts }); },
                error(msg) { globalThis.__revivableToasts?.push({ msg, error: true }); },
              });
              exports.useRpc = (contract) => (input) => globalThis.__revivableRpc(contract.name, input);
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

const seatDefaults = {
  lane: { provider: "pi", model: "glm-5.3", scope: "machine" as const },
  pendingLane: null,
  markTokens: 128_000,
  allowedActions: ["reopen"] as ("reopen" | "view-handover")[],
};

function makeRevivablePanel(): PanelView {
  return {
    handoffs: [],
    profile: { active: null, list: [], modified: false },
    defaultWorker: null,
    isProject: true,
    name: "rev-app",
    summary: "Supervisor closed (revivable) · Lead closed (revivable) · 1 Peer · 1 needs you",
    needsYou: [
      {
        key: "no-supervisor",
        kind: "no-supervisor",
        title: "Supervisor closed · 2 reports waiting",
        detail: null,
        action: { kind: "reopen-seat", seat: "supervisor", label: "Reopen Supervisor" },
      },
    ],
    seats: {
      supervisor: {
        ...seatDefaults,
        role: "supervisor",
        vacant: true,
        agentId: null,
        revivable: true,
        revivableAgentId: "sup-arch-1",
        statusLabel: "Closed · Revivable",
        tone: "waiting",
        model: null,
        hint: "Session closed — reopen to resume where it left off.",
        context: null,
        handoff: null,
      },
      lead: {
        ...seatDefaults,
        allowedActions: ["view-handover", "reopen"],
        role: "lead",
        vacant: true,
        agentId: null,
        revivable: true,
        revivableAgentId: "lead-arch-1",
        statusLabel: "Closed · Revivable",
        tone: "waiting",
        model: null,
        hint: "Session closed — reopen to resume where it left off.",
        context: null,
        handoff: null,
      },
      peers: [
        {
          ...seatDefaults,
          allowedActions: ["view-handover", "reopen"],
          role: "peer",
          context: { state: "unknown", usedTokens: null, markTokens: 160_000, label: "context unknown", fraction: null },
          handoff: null,
          agentId: "peer-arch-1",
          task: "T-1",
          title: "Peer · T-1",
          disposition: "engineer",
          statusLabel: "Closed · Revivable",
          tone: "waiting",
          model: "glm-5.3",
          revivable: true,
          canReopen: true,
          canHandBackToLead: true,
          wasRunningAtArchive: true,
        },
      ],
      supervisorCandidates: [],
    },
    openDesign: null,
    onboarding: null,
  };
}

function makeFactoryView(panel: PanelView): FactoryView {
  const lanes = {
    supervisor: "pi/zai/glm-5.3",
    lead: "pi/zai/glm-5.3",
    worker: "pi/zai/glm-5.3",
    watch: "pi/zai/glm-5.3",
    freshEyes: "pi/zai/glm-5.3",
  };
  return {
    version: FACTORY_VIEW_VERSION,
    stateDir: "/state",
    generatedAt: "2026-12-16T00:00:00.000Z",
    providers: [],
    providersLoading: false,
    daemonError: null,
    lanes,
    machineLanes: lanes,
    agents: [],
    supervisor: null,
    lead: null,
    kpis: { needsHuman: 0, running: 0, readyToAccept: 0, accepted: 0, totalCostUsd: 0, totalTokens: 0 },
    companions: [],
    pluginsCheckedAt: null,
    profiles: [],
    activeProfileId: null,
    activeProfileModified: false,
    hasProjectLaneOverride: false,
    vault: {
      configured: false,
      repo: null,
      branch: "main",
      nodeId: "node",
      hasPassphrase: false,
      cloneExists: false,
      lastHydratedAt: null,
      lastHydrateMode: null,
      lastPushedAt: null,
      sharedSecrets: { ascKey: false, ascCredentials: false, gplayServiceAccount: false, eyeConfig: false },
      hydratedApps: [],
      ghInstalled: false,
      ghAuthenticated: false,
      ghUser: null,
      suggestedRepo: null,
      error: null,
    },
    project: { slug: "rev-app", root: "/work/rev-app", name: "rev-app" },
    panel,
  } as unknown as FactoryView;
}

test("STATUS_BADGE_TONES maps closed · revivable to wait (amber) in both light and dark palettes", async () => {
  const themeMod = await loadClientModule("plugin/client/kit/theme.ts");
  assert.equal(themeMod.statusBadgeTone("Closed · Revivable"), "wait");
  assert.equal(themeMod.statusBadgeTone("closed · revivable"), "wait");
  assert.equal(themeMod.statusBadgeColour(testTheme, "Closed · Revivable"), themeMod.FACTORY_PALETTE.light.wait);
  const darkTheme = { ...testTheme, colors: { ...testTheme.colors, surface0: "#111111" } };
  assert.equal(themeMod.statusBadgeColour(darkTheme, "Closed · Revivable"), themeMod.FACTORY_PALETTE.dark.wait);
});

test("ProjectPanel renders Closed · Revivable seats & peers on desktop and mobile without Start Supervisor or Collapsed Closed toggle", async () => {
  const panelMod = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const panel = makeRevivablePanel();

  for (const mobile of [false, true]) {
    const reopenSeatCalls: string[] = [];
    const resumePeerCalls: string[] = [];
    const handBackCalls: string[] = [];
    const html = renderToStaticMarkup(
      createElement(panelMod.ProjectPanel, {
        theme: testTheme,
        panel,
        mobile,
        now: Date.now(),
        daemonError: null,
        actions: {
          openAgent() {},
          installPrerequisites() {},
          handoffStart() {},
          handoffReplaceNow() {},
          handoffCancel() {},
          handoffRetry() {},
          viewHandover() {},
          startSupervisor() {},
          reopenSeat: (seat: string) => { reopenSeatCalls.push(seat); },
          resumePeer: (task: string) => { resumePeerCalls.push(task); },
          handBackPeerToLead: (task: string) => { handBackCalls.push(task); },
          syncOpenDesign() {},
          adoptSupervisor() {},
          busy: false,
        },
      }),
    );

    // Needs you Reopen Supervisor button renders on BOTH desktop and mobile
    assert.ok(html.includes('data-testid="factory-panel-needs-you-action-no-supervisor"'), `mobile=${mobile}: Needs you action renders`);
    assert.match(html, /Supervisor closed · 2 reports waiting/);
    assert.match(html, /Reopen Supervisor/);

    // Supervisor & Lead SeatRow render Reopen, suppress Start Supervisor
    assert.ok(html.includes('data-testid="factory-panel-reopen-supervisor"'));
    assert.ok(html.includes('data-testid="factory-panel-reopen-lead"'));
    assert.equal(html.includes('data-testid="factory-panel-start-supervisor"'), false, "Start Supervisor suppressed when revivable");
    assert.equal(html.includes('data-testid="factory-panel-open-supervisor"'), false);
    assert.equal(html.includes('data-testid="factory-panel-open-lead"'), false);

    // PeerRowView stays visible in PEERS (not collapsed under Closed toggle), renders Reopen Peer & Hand back to Lead, omits Open
    assert.equal(html.includes('data-testid="factory-panel-peers-closed-toggle"'), false, "Revivable peer is not collapsed under Closed");
    assert.ok(html.includes('data-testid="factory-panel-seat-peer-T-1"'));
    assert.ok(html.includes('data-testid="peer-reopen-T-1"'));
    assert.ok(html.includes('data-testid="peer-hand-back-T-1"'));
    assert.equal(html.includes('data-testid="factory-panel-open-peer-T-1"'), false, "No Open button on archived revivable Peer");
  }
});

test("FactoryShell invokes factory.seat.reopen, factory.peer.resume, and factory.peer.hand_back and navigates via openAgent", async () => {
  const shellMod = await loadClientModule("plugin/client/factory/shell.tsx");
  const { createElement } = await import("react");
  const rpcCalls: Array<{ name: string; input: unknown }> = [];
  const openedAgents: Array<{ agentId: string; serverId?: string; focusHost?: boolean }> = [];
  const g = globalThis as Record<string, unknown>;
  g.__revivableToasts = [];
  g.__revivableRpc = async (name: string, input: unknown) => {
    rpcCalls.push({ name, input });
    if (name === "factory.snapshot") {
      return { ok: true, view: makeFactoryView(makeRevivablePanel()) };
    }
    if (name === "factory.seat.reopen") {
      return { ok: true, seat: (input as { seat: string }).seat, agentId: "sup-reopened-99", revived: true, summary: "Reopened Supervisor" };
    }
    if (name === "factory.peer.resume") {
      return { ok: true, task: "T-1", agentId: "peer-reopened-77", reopened: true, fallbackReplaced: false, summary: "Reopened Peer" };
    }
    if (name === "factory.peer.hand_back") {
      return { ok: true, project: "rev-app", task: "T-1", worktree: "/tmp/wt", branch: "factory/T-1", commitsAhead: 0, dirtyFiles: [], mailId: "m-1", summary: "Handed back" };
    }
    if (name === "factory.release.read" || name === "factory.store_release.read") {
      return { ok: false, code: "unavailable", error: "none" };
    }
    return { ok: true };
  };

  try {
    await mountDom(async (createRoot, container, act) => {
      const root = createRoot(container);
      await act(async () => {
        root.render(
          createElement(shellMod.FactoryShell, {
            theme: testTheme,
            dir: "/work/rev-app",
            serverId: "host-1",
            navigation: {
              supportsFocusHost: true,
              openAgent: (arg: { agentId: string; serverId?: string; focusHost?: boolean }) => openedAgents.push(arg),
            },
          }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      const reopenSupBtn = container.querySelector('[data-testid="factory-panel-reopen-supervisor"]') as HTMLButtonElement | null;
      assert.ok(reopenSupBtn, "Reopen Supervisor button mounted");
      await act(async () => {
        reopenSupBtn.click();
      });
      assert.ok(rpcCalls.some((c) => c.name === "factory.seat.reopen" && (c.input as { seat: string }).seat === "supervisor"));
      assert.deepEqual(openedAgents[0], { agentId: "sup-reopened-99", serverId: "host-1", focusHost: true });

      const reopenPeerBtn = container.querySelector('[data-testid="peer-reopen-T-1"]') as HTMLButtonElement | null;
      assert.ok(reopenPeerBtn, "Reopen Peer button mounted");
      await act(async () => {
        reopenPeerBtn.click();
      });
      assert.ok(rpcCalls.some((c) => c.name === "factory.peer.resume" && (c.input as { task: string }).task === "T-1"));
      assert.deepEqual(openedAgents[1], { agentId: "peer-reopened-77", serverId: "host-1", focusHost: true });

      const handBackBtn = container.querySelector('[data-testid="peer-hand-back-T-1"]') as HTMLButtonElement | null;
      assert.ok(handBackBtn, "Hand back to Lead button mounted");
      await act(async () => {
        handBackBtn.click();
      });
      assert.ok(rpcCalls.some((c) => c.name === "factory.peer.hand_back" && (c.input as { task: string }).task === "T-1"));

      await act(async () => {
        root.unmount();
      });
    });
  } finally {
    delete g.__revivableToasts;
    delete g.__revivableRpc;
  }
});

test("OverviewScreen renders Closed · Revivable + Reopen on Project, Product, and Member rows, guards Pressable propagation, and calls navigation.openAgent", async () => {
  const overviewMod = await loadClientModule("plugin/client/factory/overview-screen.tsx");
  const { createElement } = await import("react");

  const prodSummary: ProductSummaryView = {
    slug: "prod-1",
    name: "Prod One",
    primaryProject: "mem-a",
    topologyRevision: 1,
    supervisor: { statusLabel: "Closed · Revivable", tone: "waiting", vacant: true, agentId: null, revivable: true },
    supervisorWorkspaceId: "ws-mem-a",
    members: [
      {
        slug: "mem-a",
        name: "Member A",
        root: "/work/mem-a",
        workspaceId: "ws-mem-a",
        role: "api",
        dependsOn: [],
        contractPaths: [],
        contractPolicy: "read-only",
        isPrimary: true,
        lead: { statusLabel: "Closed · Revivable", tone: "waiting", vacant: true, agentId: null, revivable: true },
      },
    ],
  };

  const overviewView: FactoryOverviewView = {
    generatedAt: "2026-12-16T00:00:00.000Z",
    daemonError: null,
    gateQueue: { paused: false, pausedAt: null, concurrency: 1, running: [], queued: [] },
    products: [prodSummary],
    projects: [
      {
        slug: "standalone-p",
        name: "Standalone P",
        root: "/work/standalone-p",
        workspaceId: "ws-standalone",
        needsYouCount: 0,
        handoffActive: false,
        supervisor: { statusLabel: "Closed · Revivable", tone: "waiting", vacant: true, agentId: null, revivable: true },
        lead: { statusLabel: "Closed · Revivable", tone: "waiting", vacant: true, agentId: null, revivable: true },
        peers: [{ agentId: "peer-s-1", task: "T-OV", disposition: "engineer", statusLabel: "Closed · Revivable", tone: "waiting", revivable: true }],
        latestGate: null,
        gateQueueStatus: null,
        gateQueuePosition: null,
      },
      {
        slug: "mem-a",
        name: "Member A",
        root: "/work/mem-a",
        workspaceId: "ws-mem-a",
        needsYouCount: 0,
        handoffActive: false,
        supervisor: prodSummary.supervisor,
        lead: prodSummary.members[0]!.lead!,
        peers: [],
        latestGate: null,
        gateQueueStatus: null,
        gateQueuePosition: null,
        productSlug: "prod-1",
        productName: "Prod One",
        isProductPrimary: true,
      },
    ],
  };

  // 1. Propagation guard in FactoryOverviewView: clicking Reopen inside Pressable row must NOT trigger onOpenProject
  const openedProjects: string[] = [];
  const reopenTargets: unknown[] = [];
  await mountDom(async (createRoot, container, act) => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(overviewMod.FactoryOverviewView, {
          theme: testTheme,
          view: overviewView,
          onOpenProject: (p: { slug: string }) => openedProjects.push(p.slug),
          onReopenSeat: (target: unknown) => reopenTargets.push(target),
        }),
      );
    });

    const buttons = [
      "factory-overview-reopen-standalone-p-supervisor",
      "factory-overview-reopen-standalone-p-lead",
      "factory-overview-reopen-product-prod-1-supervisor",
      "factory-overview-reopen-mem-a-lead",
    ];
    for (const id of buttons) {
      const btn = container.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;
      assert.ok(btn, `${id} renders`);
      await act(async () => {
        btn.click();
      });
    }
    assert.equal(openedProjects.length, 0, "clicking Reopen did not bubble to onOpenProject");
    assert.equal(reopenTargets.length, 4);

    // Verify clicking the project row itself still opens the project
    const projRow = container.querySelector('[data-testid="factory-overview-project-standalone-p"]') as HTMLButtonElement | null;
    assert.ok(projRow);
    await act(async () => {
      projRow.click();
    });
    assert.deepEqual(openedProjects, ["standalone-p"]);

    await act(async () => {
      root.unmount();
    });
  });

  // 2. Full OverviewScreen RPC + navigation.openAgent({ agentId, serverId })
  const rpcCalls: Array<{ name: string; input: unknown }> = [];
  const openedAgents: Array<{ agentId: string; serverId?: string }> = [];
  const g = globalThis as Record<string, unknown>;
  g.__revivableToasts = [];
  g.__revivableRpc = async (name: string, input: unknown) => {
    rpcCalls.push({ name, input });
    if (name === "factory.overview") return { ok: true, ...overviewView };
    if (name === "factory.seat.reopen") {
      return { ok: true, seat: (input as { seat: string }).seat, agentId: "ov-reopened-1", revived: true, summary: "Reopened seat" };
    }
    return { ok: true };
  };

  try {
    await mountDom(async (createRoot, container, act) => {
      const root = createRoot(container);
      await act(async () => {
        root.render(
          createElement(overviewMod.OverviewScreen, {
            theme: testTheme,
            host: { id: "host-ov" },
            layout: { compact: false, platform: "web" },
            navigation: {
              openAgent: (arg: { agentId: string; serverId?: string }) => openedAgents.push(arg),
            },
          }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      const prodReopenBtn = container.querySelector('[data-testid="factory-overview-reopen-product-prod-1-supervisor"]') as HTMLButtonElement | null;
      assert.ok(prodReopenBtn);
      await act(async () => {
        prodReopenBtn.click();
      });

      assert.ok(
        rpcCalls.some((c) => c.name === "factory.seat.reopen" && (c.input as { product?: string; seat: string }).product === "prod-1"),
      );
      assert.deepEqual(openedAgents, [{ agentId: "ov-reopened-1", serverId: "host-ov" }]);

      await act(async () => {
        root.unmount();
      });
    });
  } finally {
    delete g.__revivableToasts;
    delete g.__revivableRpc;
  }
});
