/**
 * v0.6.0 W0 (ADR 0056): the Factory client mounts on Paseo mobile. React
 * Native's `window` is a bare object with no `addEventListener` and there is
 * no DOM, so client modules that run on mount must treat the host as
 * possibly lacking browser methods. These tests mount the real client modules
 * (bundled from source, native primitives adapted to markup) under a
 * RN-like `window` and assert on what renders and whether mounting throws.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { repoRoot } from "./helpers.ts";

type Exports = Record<string, any>;

/** Bundles one client module with react-native / SDK ui replaced by markup adapters, then evaluates it. */
async function load(entry: string, platformOs = "ios"): Promise<Exports> {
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
        name: "native-adapter",
        setup(b) {
          b.onResolve({ filter: /^(react-native|@getpaseo\/plugin\/client\/ui|@getpaseo\/plugin\/client)$/ }, (args) => ({ path: args.path, namespace: "native" }));
          b.onLoad({ filter: /.*/, namespace: "native" }, () => ({
            loader: "js",
            contents: `
              const React = require('react');
              // Pressable children may be a render function (Tabs): call it unpressed. Role / label / selected / checked are exposed for tab and switch assertions.
              const tag = (name) => ({ children, onPress, disabled, style, ...rest }) => React.createElement(name, { disabled, onClick: onPress, 'data-testid': rest.testID, 'data-role': rest.accessibilityRole, 'aria-label': rest.accessibilityLabel, 'data-style': typeof style === 'object' && style !== null ? JSON.stringify(style) : undefined, 'data-selected': rest.accessibilityState && rest.accessibilityState.selected !== undefined ? String(rest.accessibilityState.selected) : undefined, 'data-checked': rest.accessibilityState && rest.accessibilityState.checked !== undefined ? String(rest.accessibilityState.checked) : undefined }, typeof children === 'function' ? children({ pressed: false }) : children);
              exports.View = tag('div'); exports.ScrollView = ({ children, style, ...rest }) => React.createElement('div', { 'data-scrollview': 'true', 'data-testid': rest.testID, 'data-style': typeof style === 'object' && style !== null ? JSON.stringify(style) : undefined }, children); exports.Text = tag('span'); exports.Pressable = tag('button'); exports.TextInput = ({ value, placeholder, onChangeText, ...rest }) => React.createElement('input', { value: value ?? '', placeholder, 'data-testid': rest.testID, onChange: (event) => onChangeText && onChangeText(event.target.value) });
              exports.Icon = () => null;
              exports.useRpc = contract => React.useCallback(input => globalThis.__factoryClientRpc(contract.name, input), [contract]);
              exports.useWorkspace = () => "/project";
              exports.useToast = () => ({ show(message) { globalThis.__factoryClientToasts?.push(message); }, error(message) { globalThis.__factoryClientErrors?.push(message); } });
              exports.Platform = { OS: ${JSON.stringify(platformOs)}, select: (spec) => (spec[${JSON.stringify(platformOs)}] !== undefined ? spec[${JSON.stringify(platformOs)}] : spec.default) };
              exports.DocumentFrame = ({ url }) => React.createElement('section', { 'data-document-frame': url });
              const Modal = ({ children, open, title }) => (open ? React.createElement('div', { 'data-modal-title': title }, children) : null);
              Modal.Content = tag('div');
              exports.Modal = Modal;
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

/** A DOM for React's renderer, whose `window` is then made RN-like: no event APIs, no document. */
async function mountUnderNativeWindow<T>(run: (render: typeof import("react-dom/client").createRoot, container: HTMLElement, act: (fn: () => void | Promise<void>) => Promise<void>) => Promise<T>): Promise<T> {
  // jsdom ships no types in this repo; it only stands in for the DOM React's renderer needs.
  const { JSDOM } = (await import(["jsdom"].join(""))) as { JSDOM: new (html: string) => { window: any } };
  const dom = new JSDOM("<!doctype html><div id=root></div>");
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, document: g.document, IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT };
  g.window = dom.window; g.document = dom.window.document; g.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { act } = await import("react");
  try {
    return await run(createRoot, dom.window.document.getElementById("root")!, (fn) => act(async () => { await fn(); }));
  } finally {
    g.window = saved.window; g.document = saved.document; g.IS_REACT_ACT_ENVIRONMENT = saved.IS_REACT_ACT_ENVIRONMENT;
    dom.window.close();
  }
}

/** React Native's window: no addEventListener / removeEventListener / dispatchEvent, and no `document` global. */
function goNative() {
  const w = (globalThis as Record<string, any>).window;
  for (const key of ["addEventListener", "removeEventListener", "dispatchEvent"]) Object.defineProperty(w, key, { value: undefined, configurable: true, writable: true });
  delete (globalThis as Record<string, unknown>).document;
}

test("usePoll mounts and unmounts under a RN-like window that has no addEventListener", async () => {
  const { usePoll } = await load("plugin/client/kit/poll.ts");
  const { createElement } = await import("react");
  let seen: { value: string | null } = { value: null };
  const Probe = () => { seen = usePoll(async () => ({ ok: true as const, value: "view" }), "key", () => 30000); return null; };
  await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    goNative();
    await act(() => root.render(createElement(Probe)));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
    assert.equal(seen.value, "view", "the poll still loads the first view without the focus listener");
    await act(() => root.unmount());
  });
});

test("StudioRelay mounts under a RN-like window and renders the SDK DocumentFrame, never a DOM iframe", async () => {
  const { StudioRelay } = await load("plugin/client/factory/studio-relay.tsx");
  const { createElement } = await import("react");
  const theme = { colors: { surface0: "#fff", surface1: "#fff", surface2: "#fff", foreground: "#111", foregroundMuted: "#555", accent: "#35a", border: "#ccc", statusSuccess: "#272", statusWarning: "#860", statusDanger: "#a33" } };
  const bundle = { studioHtml: "<p>Studio</p>", model: { revision: 1, runId: "r", design: { revision: 1, digest: "d" } } };
  const html = await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    goNative();
    await act(() => root.render(createElement(StudioRelay, { theme, bundle, close() {} })));
    const markup = container.innerHTML;
    await act(() => root.unmount());
    return markup;
  });
  assert.match(html, /data-document-frame="data:text\/html/, "Studio renders through DocumentFrame on a document URL");
  assert.doesNotMatch(html, /<iframe|<img/, "no DOM iframe or img element is created");
});

test("the Project panel mounts under a RN-like window on mobile and renders the no-supervisor item with the adopt button (ADR 0057 §5/§10)", async () => {
  const { ProjectPanel } = await load("plugin/client/factory/project-panel.tsx");
  const { createElement } = await import("react");
  const theme = { colors: { surface0: "#fff", surface1: "#fff", surface2: "#fff", foreground: "#111", foregroundMuted: "#555", accent: "#35a", border: "#ccc", statusSuccess: "#272", statusWarning: "#860", statusDanger: "#a33" } };
  const seatDefaults = { lane: { provider: "pi", model: "glm-5.3", scope: "machine" }, pendingLane: null, markTokens: 128000, allowedActions: ["switch-model", "hand-off-now"] };
  const panel = {
    handoffs: [], profile: { active: null, list: [], modified: false }, defaultWorker: null,
    isProject: true,
    name: "my-app",
    summary: "Lead idle · 1 needs you",
    needsYou: [{ key: "no-supervisor", kind: "no-supervisor", title: "No Supervisor · 2 reports waiting", detail: null, action: { kind: "start-supervisor", label: "Start Supervisor" } }],
    seats: {
      supervisor: { ...seatDefaults, role: "supervisor", vacant: true, agentId: null, statusLabel: "vacant", tone: "normal", model: null, hint: null, context: null, handoff: null },
      lead: { ...seatDefaults, role: "lead", vacant: false, agentId: "agent-lead", statusLabel: "idle", tone: "normal", model: "glm-5.3", hint: null, context: null, handoff: null },
      peers: [],
      supervisorCandidates: [{ agentId: "agent-candidate", title: "Chat about release", statusLabel: "idle", tone: "normal", model: "glm-5.3" }],
    },
    openDesign: null,
    onboarding: null,
  };
  const html = await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    goNative();
    await act(() => root.render(createElement(ProjectPanel, {
      theme, panel, mobile: true, now: Date.now(), daemonError: null,
      actions: { openAgent() {}, installPrerequisites() {}, handoffStart() {}, handoffReplaceNow() {}, handoffCancel() {}, handoffRetry() {}, viewHandover() {}, startSupervisor() {}, syncOpenDesign() {}, adoptSupervisor() {}, busy: false },
    })));
    const markup = container.innerHTML;
    await act(() => root.unmount());
    return markup;
  });
  assert.match(html, /No Supervisor · 2 reports waiting/, "the no-supervisor item renders on a RN-like window");
  assert.match(html, /data-testid="factory-panel-adopt-supervisor"/, "the adopt button renders on mobile");
  assert.match(html, /Use this chat as Supervisor/);
  assert.doesNotMatch(html, /data-testid="factory-panel-start-supervisor"/, "Start Supervisor stays desktop-only on mobile");
});

test("the code text role carries a font family iOS ships, not the bare 'monospace' keyword", async () => {
  const ios = await load("plugin/client/kit/theme.ts", "ios");
  const android = await load("plugin/client/kit/theme.ts", "android");
  const theme = { colors: { foreground: "#111", foregroundMuted: "#555" } };
  assert.equal(ios.text(theme, "code").fontFamily, "Menlo");
  assert.equal(android.text(theme, "code").fontFamily, "monospace");
});

test("W10: directory reconciles headers and pills independently, dedupes warnings and retains surfaces on failed polls", async () => {
  const { startSeatDirectory } = await load("plugin/client/factory/directory.tsx");
  const savedInterval = globalThis.setInterval;
  const savedClear = globalThis.clearInterval;
  const savedWarn = console.warn;
  const warnings: string[] = [];
  let poll: (() => void) | undefined;
  let failHeader = true, failPill = false;
  let reply: any = { ok: true, daemonError: null, projects: [{ slug: "app", workspaceId: "wks_root", needsYouCount: 0 }], seats: [{ agentId: "agent_1", workspaceId: "wks_root", role: "lead", model: "one" }] };
  const headers: string[] = [], pills: string[] = [], removed: string[] = [];
  globalThis.setInterval = ((fn: () => void) => { poll = fn; return 1; }) as any;
  globalThis.clearInterval = (() => {}) as any;
  console.warn = (...args) => { warnings.push(args.join(" ")); };
  const flush = async () => { await new Promise<void>((resolve) => setImmediate(resolve)); };
  let stop = () => {};
  try {
    stop = startSeatDirectory({
      rpc: async () => reply,
      addHeaderButton: ({ id }: any) => { if (failHeader) throw new Error("renderer refused"); headers.push(id); return { update() {}, remove() { removed.push(id); } }; },
      addComposerPill: ({ id }: any) => { if (failPill) throw new Error("renderer refused"); pills.push(id); return { update() { if (failPill) throw new Error("renderer refused"); }, remove() { removed.push(id); } }; },
    });
    await flush();
    assert.deepEqual(pills, ["factory-pill-agent-1"], "header failure cannot hide the pill");
    poll!(); await flush();
    assert.equal(warnings.length, 1, "the same header failure warns once");
    failHeader = false; failPill = true;
    reply = { ...reply, seats: [{ ...reply.seats[0], model: "two" }] };
    poll!(); await flush();
    assert.deepEqual(headers, ["factory-header-wks-root"], "pill failure cannot hide the header");
    assert.equal(warnings.length, 2, "the same message on another surface warns independently");
    reply = { ok: true, daemonError: "daemon unavailable", projects: [], seats: [] };
    poll!(); await flush();
    assert.deepEqual(removed, [], "an ok transport with daemonError is a failed directory poll");
    reply = { ok: false, error: "poll unavailable" };
    poll!(); await flush();
    assert.deepEqual(removed, []);
    reply = { ok: true, daemonError: null, projects: [], seats: [] };
    poll!(); await flush();
    assert.equal(removed.length, 2, "only a successful empty directory removes registrations");
  } finally { stop(); globalThis.setInterval = savedInterval; globalThis.clearInterval = savedClear; console.warn = savedWarn; }
});

test("W10: a descendant render throw shows the tab fallback with the section and logs the error", async () => {
  const { FactoryTabErrorBoundary } = await load("plugin/client/factory/tab-error-boundary.tsx");
  const { createElement } = await import("react");
  const theme = { colors: { foreground: "#111", statusDanger: "#c8253d" } };
  const ThrowingChild = () => { throw new Error("seat renderer failed"); };
  const savedError = console.error;
  const errors: unknown[][] = [];
  console.error = (...args) => { errors.push(args); };
  try {
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      goNative();
      await act(() => root.render(createElement(FactoryTabErrorBoundary, { theme, section: "Seats" }, createElement(ThrowingChild))));
      assert.match(container.innerHTML, /factory-tab-error/);
      assert.match(container.textContent!, /Seats/);
      assert.match(container.textContent!, /seat renderer failed/);
      assert.ok(errors.some((args) => args.some((x) => String(x).includes("Factory tab: Seats"))), "the plugin boundary itself logs the failing section");
      await act(() => root.unmount());
    });
  } finally { console.error = savedError; }
});


/** The Owner's fresh-tab model controls; the lane table intentionally differs from live lanes. */
function modelPanelFixture(): any {
  const lane = { provider: "codex", model: "gpt-live", thinking: "high", scope: "machine" };
  const row = { lane, pendingLane: null, markTokens: 128000, allowedActions: ["switch-model", "hand-off-now"], vacant: false, statusLabel: "idle", tone: "normal", model: "gpt-live", hint: null, context: null, handoff: null };
  return {
    handoffs: [], profile: { active: null, list: [{ id: "balanced", name: "Balanced" }], modified: false }, defaultWorker: { role: "worker", title: "Default worker", lane },
    isProject: true, name: "my-app", summary: "Ready", needsYou: [],
    seats: { supervisor: { ...row, role: "supervisor", vacant: true, agentId: null, allowedActions: [] }, lead: { ...row, role: "lead", agentId: "lead" }, peers: [{ ...row, task: "task-1", title: "Build it", agentId: "peer", disposition: "implementation", context: { state: "unknown", usedTokens: null, markTokens: 128000, fraction: null, label: "Context unknown" } }], supervisorCandidates: [] },
    openDesign: null, onboarding: null,
  };
}
const modelPickerFixture = {
  lanes: { supervisor: "claude/configured", lead: "claude/configured", worker: "codex/gpt-live", watch: "codex/gpt-live", freshEyes: "codex/gpt-live" },
  providers: [
    { provider: "codex", available: true, models: [{ id: "gpt-live", label: "GPT live", thinkingOptions: [{ id: "high", label: "High" }], defaultThinkingOptionId: "high" }, { id: "gpt-next", label: "GPT next", thinkingOptions: [] }] },
    { provider: "claude", available: true, models: [{ id: "opus", label: "Opus", thinkingOptions: [] }] },
  ],
};
const modelPanelActions = { openAgent() {}, installPrerequisites() {}, handoffStart() {}, handoffReplaceNow() {}, handoffCancel() {}, handoffRetry() {}, viewHandover() {}, startSupervisor() {}, syncOpenDesign() {}, adoptSupervisor() {}, busy: false };

test("W11: one tap on every fresh-tab model chip opens the inline picker, including vacant standing seats", async () => {
  const { ProjectPanel } = await load("plugin/client/factory/project-panel.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    const panel = modelPanelFixture();
    for (const vacant of [true, false]) {
      panel.seats.supervisor.vacant = vacant;
      panel.seats.supervisor.agentId = vacant ? null : "supervisor";
      panel.seats.supervisor.allowedActions = vacant ? [] : ["switch-model", "hand-off-now"];
      panel.seats.lead.vacant = vacant;
      panel.seats.lead.agentId = vacant ? null : "lead";
      panel.seats.lead.allowedActions = vacant ? [] : ["switch-model", "hand-off-now"];
      for (const seat of ["supervisor", "lead", "peer-task-1", "worker"]) {
        // The Default worker's chip lives on the Models tab; every seat's on Team.
        await act(() => root.render(createElement(ProjectPanel, { key: `${vacant}-${seat}`, theme: testTheme, panel, modelView: modelPickerFixture, mobile: false, now: Date.now(), daemonError: null, initialUi: { tab: seat === "worker" ? "models" : "team" }, actions: { ...modelPanelActions, saveSeatModel() {}, setMachineDefault() {} } })));
        const chip = container.querySelector(`[data-testid="factory-seat-chip-${seat}"]`);
        assert.equal(chip?.tagName, "BUTTON", `${seat} is editable on the fresh tab`);
        await act(() => (chip as HTMLElement).click());
        const editor = container.querySelector('[data-testid="factory-chip-editor"]');
        assert.ok(editor, `${seat} opens inline in one tap`);
        assert.match(editor.textContent!, /gpt-live/, "the picker starts from the displayed seat lane");
        assert.equal(container.querySelector('[data-testid="factory-chip-editor-machine-default"]'), null, "secondary acts stay behind ⋯ until it is opened");
        await act(() => (container.querySelector('[data-testid="lane-picker-more-toggle"]') as HTMLElement).click());
        assert.ok(container.querySelector('[data-testid="factory-chip-editor-machine-default"]'));
      }
    }
    await act(() => root.unmount());
  });
});

test("model picker hides Factory's role providers, warns on a provider whose models could not be listed, and tucks the custom ID behind a link", async () => {
  const { ProjectPanel } = await load("plugin/client/factory/project-panel.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const modelView = {
    ...modelPickerFixture,
    providers: [
      ...modelPickerFixture.providers,
      { provider: "antigravity", available: true, models: null },
      { provider: "factory-supervisor", available: true, models: [{ id: "seat", label: null }] },
    ],
  };
  await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    try {
      await act(() => root.render(createElement(ProjectPanel, { theme: testTheme, panel: modelPanelFixture(), modelView, mobile: false, now: Date.now(), daemonError: null, actions: { ...modelPanelActions, saveSeatModel() {} } })));
      await act(() => (container.querySelector('[data-testid="factory-seat-chip-lead"]') as HTMLElement).click());
      const editor = container.querySelector('[data-testid="factory-chip-editor"]')!;
      const buttons = () => [...editor.querySelectorAll("button")].map((b) => b.textContent ?? "");
      await act(() => (editor.querySelector('[data-testid="lane-picker-provider-select"]') as HTMLElement).click());
      assert.ok(!buttons().some((label) => label.startsWith("factory-supervisor")), "role providers are not lane targets");
      assert.equal(editor.querySelector('[data-testid="lane-picker-provider-factory-supervisor"]'), null);
      await act(() => (editor.querySelector('[data-testid="lane-picker-provider-select"]') as HTMLElement).click());
      assert.equal(editor.querySelector('[data-testid="lane-picker-unverified-provider"]'), null);
      assert.equal(editor.querySelector('[data-testid="lane-picker-custom-toggle"]'), null, "a listed model keeps the custom ID behind ⋯");
      await act(() => (editor.querySelector('[data-testid="lane-picker-more-toggle"]') as HTMLElement).click());
      assert.ok(editor.querySelector('[data-testid="lane-picker-custom-toggle"]'), "⋯ holds the custom model ID toggle");
      assert.doesNotMatch(editor.textContent!, /Custom model ID(?!…)/, "the field itself is closed while a list covers it");
      assert.doesNotMatch(editor.textContent!, /thinking: /, "model rows carry no repeated thinking pill");
      await act(() => (editor.querySelector('[data-testid="lane-picker-provider-select"]') as HTMLElement).click());
      await act(() => (editor.querySelector('[data-testid="lane-picker-provider-antigravity"]') as HTMLElement).click());
      assert.ok(editor.querySelector('[data-testid="lane-picker-unverified-provider"]'), "an unlisted provider is flagged before the handoff");
      assert.equal(editor.querySelector('[data-testid="lane-picker-custom-toggle"]'), null, "no list means the custom ID field shows directly");
    } finally { await act(() => root.unmount()); }
  });
});

test("W11: the tab saves standing models in Project scope, Peer choices through handoff, and explicit machine defaults separately", async () => {
  const { FactoryShell } = await load("plugin/client/factory/shell.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const calls: { method: string; input: any }[] = [];
  const errors: string[] = [];
  let refuse = false;
  const panel = modelPanelFixture();
  panel.seats.supervisor.vacant = false; panel.seats.supervisor.agentId = "supervisor"; panel.seats.supervisor.allowedActions = ["switch-model"];
  const view = { ...modelPickerFixture, panel, project: { root: "/project", slug: "my-app", missingRoot: true }, kpis: { running: 0, needsHuman: 0 }, companionTools: [], corePlugin: {}, vault: {}, skillHub: { projectPacks: [{ id: "expo", label: "Expo", enabled: false, autoDetected: false }] }, daemonError: null };
  const globals = globalThis as Record<string, any>;
  const prior = globals.__factoryClientRpc;
  const priorErrors = globals.__factoryClientErrors;
  globals.__factoryClientErrors = errors;
  globals.__factoryClientRpc = async (method: string, input: any) => {
    calls.push({ method, input });
    if (method === "factory.snapshot") return { ok: true, view };
    if (refuse) return { ok: false, code: "MODEL_UNAVAILABLE", error: "Model unavailable" };
    if (method === "factory.codex.auto_review.set") Object.assign(view.panel, { codexAutoReview: input.enabled });
    if (method === "factory.skills.toggle_pack") view.skillHub.projectPacks[0]!.enabled = input.enabled;
    if (method === "factory.profiles.apply") view.panel.profile.active = { id: "balanced", name: "Balanced" };
    return { ok: true };
  };
  const cases = [
    { seat: "supervisor", provider: "codex", modelLabel: "GPT next", button: "Switch model", method: "factory.lanes.set", input: { projectRoot: "/project", lane: "supervisor", value: "codex/gpt-next" } },
    { seat: "lead", provider: "claude", button: "Hand off to claude", method: "factory.lanes.set", input: { projectRoot: "/project", lane: "lead", value: "claude/opus" } },
    { seat: "peer-task-1", provider: "codex", button: "Hand off Peer", method: "factory.handoff.start", input: { projectRoot: "/project", seat: "peer:task-1", lane: "codex/gpt-live:high" } },
    { seat: "peer-task-1", provider: "claude", button: "Hand off Peer", method: "factory.handoff.start", input: { projectRoot: "/project", seat: "peer:task-1", lane: "claude/opus" } },
    { seat: "worker", provider: "claude", button: "Save Default worker", method: "factory.lanes.set", input: { projectRoot: "/project", lane: "worker", value: "claude/opus" } },
    // Value unchanged on a live Lead = rotate: no lane write, a bare handoff start for the seat.
    { seat: "lead", provider: "codex", button: "Hand off to a fresh session", method: "factory.handoff.start", input: { projectRoot: "/project", seat: "lead" } },
  ];
  try {
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      try {
      await act(() => root.render(createElement(FactoryShell, { theme: testTheme, dir: "/project", layout: { compact: false, platform: "web" } })));
      const click = async (id: string) => { const button = container.querySelector(`[data-testid="${id}"]`) as HTMLElement; assert.ok(button, id); await act(() => button.click()); };
      await click("factory-tab-models");
      await click("factory-codex-auto-review-toggle");
      assert.deepEqual(calls.filter(c => c.method !== "factory.snapshot").at(-1), {
        method: "factory.codex.auto_review.set", input: { projectRoot: "/project", enabled: false },
      });
      assert.match(container.querySelector('[data-testid="factory-codex-auto-review-toggle"]')!.textContent!, /Use Auto-review/);
      await click("factory-codex-auto-review-toggle");
      assert.deepEqual(calls.filter(c => c.method !== "factory.snapshot").at(-1), {
        method: "factory.codex.auto_review.set", input: { projectRoot: "/project", enabled: true },
      });
      for (const sample of cases) {
        await click(`factory-tab-${sample.seat === "worker" ? "models" : "team"}`);
        await click(`factory-seat-chip-${sample.seat}`);
        const editor = container.querySelector('[data-testid="factory-chip-editor"]')!;
        if (sample.provider === "claude") {
          await act(() => (editor.querySelector('[data-testid="lane-picker-provider-select"]') as HTMLElement).click());
          await act(() => (editor.querySelector('[data-testid="lane-picker-provider-claude"]') as HTMLElement).click());
        }
        if (sample.modelLabel) {
          const model = [...editor.querySelectorAll("button")].find(b => b.textContent?.startsWith(sample.modelLabel!))!;
          await act(() => model.click());
        }
        assert.equal(container.querySelector('[data-testid="factory-chip-editor-primary"]')?.textContent, sample.button);
        const before = calls.filter(c => c.method === "factory.snapshot").length;
        await click("factory-chip-editor-primary");
        assert.deepEqual(calls.filter(c => c.method !== "factory.snapshot").at(-1), { method: sample.method, input: sample.input });
        assert.ok(calls.filter(c => c.method === "factory.snapshot").length > before, "every save refreshes the snapshot");
        assert.equal(container.querySelector('[data-testid="factory-chip-editor"]'), null, "no confirmation step follows the labelled action");
      }
      refuse = true;
      await click("factory-tab-team");
      await click("factory-seat-chip-lead");
      await click("factory-chip-editor-primary");
      assert.ok(container.querySelector('[data-testid="factory-chip-editor"]'), "a refused rotate keeps the modal open for retry");
      // A refused write (a model change) stays open too.
      await click("lane-picker-provider-select");
      await click("lane-picker-provider-claude");
      await click("factory-chip-editor-primary");
      assert.ok(container.querySelector('[data-testid="factory-chip-editor"]'), "a refused save keeps the selection open for retry");
      assert.match(errors.at(-1)!, /Model unavailable/);
      refuse = false;
      await click("lane-picker-more-toggle");
      await click("factory-chip-editor-machine-default");
      assert.deepEqual(calls.filter(c => c.method !== "factory.snapshot").at(-1), { method: "factory.lanes.set", input: { lane: "lead", value: "claude/opus" } });
      // The header chip no longer opens an inline list: it switches to the Models tab, where each profile has an Apply row.
      await click("factory-tab-team");
      await click("factory-profile-chip");
      assert.equal(container.querySelector('[data-testid="factory-tab-models"]')?.getAttribute("data-selected"), "true", "the profile chip switches to the Models tab");
      assert.equal(container.querySelector('[data-testid="factory-profile-chip-menu"]'), null, "the old inline profile list is gone");
      await click("factory-profile-apply-balanced");
      assert.deepEqual(calls.filter(c => c.method !== "factory.snapshot").at(-1), { method: "factory.profiles.apply", input: { projectRoot: "/project", profileId: "balanced" } });
      assert.equal(container.querySelector('[data-testid="factory-profile-chip"]')?.textContent, "Balanced ▾", "the refreshed profile is visible");
      await click("factory-tab-project");
      await click("factory-skill-packs-inactive-toggle");
      await click("factory-skill-pack-expo");
      assert.deepEqual(calls.filter(c => c.method !== "factory.snapshot").at(-1), { method: "factory.skills.toggle_pack", input: { projectRoot: "/project", pack: "expo", enabled: true } });
      const pack = container.querySelector('[data-testid="factory-skill-pack-expo"]')!;
      assert.equal(pack.getAttribute("data-role"), "switch");
      assert.equal(pack.getAttribute("data-checked"), "true", "the refreshed enabled pack is a checked switch");
      assert.equal(pack.getAttribute("aria-label"), "Disable Expo");
      await click("factory-skill-pack-expo");
      assert.deepEqual(calls.filter(c => c.method !== "factory.snapshot").at(-1), { method: "factory.skills.toggle_pack", input: { projectRoot: "/project", pack: "expo", enabled: false } });
      assert.ok(container.querySelector('[data-testid="factory-skill-pack-expo"]'), "the inactive packs drawer stays open after toggling a pack off");
      } finally { await act(() => root.unmount()); }
    });
  } finally { globals.__factoryClientRpc = prior; globals.__factoryClientErrors = priorErrors; }
});


test("W11: mobile keeps every model chip editable and excludes machine-default, profile and skill-pack writes", async () => {
  const { ProjectPanel } = await load("plugin/client/factory/project-panel.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const saved: unknown[] = [];
  const rotated: string[] = [];
  await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    try {
      for (const seat of ["supervisor", "lead", "peer-task-1", "worker"]) {
        await act(() => root.render(createElement(ProjectPanel, { key: seat, theme: testTheme, panel: modelPanelFixture(), modelView: modelPickerFixture, mobile: true, now: Date.now(), daemonError: null, initialUi: { tab: seat === "worker" ? "models" : "team" }, skillPacks: [{ id: "expo", label: "Expo", enabled: false }], actions: { ...modelPanelActions, handoffStart: (target: string) => { rotated.push(target); }, saveSeatModel: (target: string, value: string) => { saved.push({ target, value }); }, setMachineDefault() { assert.fail("mobile machine write"); }, applyProfile() { assert.fail("mobile profile write"); }, toggleSkillPack() { assert.fail("mobile pack write"); } } })));
        await act(() => (container.querySelector(`[data-testid="factory-seat-chip-${seat}"]`) as HTMLElement).click());
        assert.ok(container.querySelector('[data-testid="factory-chip-editor"]'));
        assert.equal(container.querySelector('[data-testid="factory-chip-editor-machine-default"]'), null);
        assert.notEqual(container.querySelector('[data-testid="factory-profile-chip"]')?.tagName, "BUTTON");
        assert.equal(container.querySelector('[data-testid="factory-profile-chip-menu"]'), null);
        assert.equal(container.querySelector('[data-testid="factory-skill-pack-expo"]'), null);
        await act(() => (container.querySelector('[data-testid="factory-chip-editor-primary"]') as HTMLElement).click());
      }
      assert.deepEqual(saved, [
        { target: "supervisor", value: "codex/gpt-live:high" },
        { target: "peer:task-1", value: "codex/gpt-live:high" }, { target: "worker", value: "codex/gpt-live:high" },
      ]);
      assert.deepEqual(rotated, ["lead"], "an unchanged live Lead rotates instead of writing a lane");
      // The pack list is read-only on mobile: shown on the Project tab, with disclosure allowed and zero write switches.
      await act(() => root.render(createElement(ProjectPanel, { key: "project", theme: testTheme, panel: modelPanelFixture(), modelView: modelPickerFixture, mobile: true, now: Date.now(), daemonError: null, initialUi: { tab: "project" }, skillPacks: [{ id: "expo", label: "Expo", enabled: false }], actions: { ...modelPanelActions, toggleSkillPack() { assert.fail("mobile pack write"); } } })));
      await act(() => (container.querySelector('[data-testid="factory-skill-packs-inactive-toggle"]') as HTMLElement).click());
      assert.match(container.querySelector('[data-testid="factory-skill-packs"]')!.textContent!, /Expo/);
      assert.equal(container.querySelector('[data-testid="factory-skill-pack-expo"]'), null);
    } finally { await act(() => root.unmount()); }
  });
});

test('W12: handoff actions dispatch the typed RPC, refresh progress and open the sourced handover', async () => {
  const { FactoryShell } = await load('plugin/client/factory/shell.tsx');
  const { testTheme } = await import('./client-markup.ts');
  const { createElement } = await import('react');
  const panel = modelPanelFixture();
  const progress = { seat: 'lead', reason: 'provider-change', state: 'scheduled', allowedActions: ['cancel', 'hand-off-now'], waitingPeers: 2, fromLane: { provider: 'pi', model: 'old' }, toLane: { provider: 'codex', model: 'new' }, startedAt: '', updatedAt: '' };
  panel.handoffs = [progress, { ...progress, seat: 'peer:gone', state: 'failed', allowedActions: ['retry', 'replace-now'], failure: 'Provider unavailable' }];
  panel.seats.supervisor.vacant = false; panel.seats.supervisor.agentId = 'supervisor'; panel.seats.supervisor.allowedActions = ['hand-off-now'];
  panel.needsYou = [{ key: 'mark', kind: 'supervisor-near-mark', title: 'Supervisor is near its mark', detail: null, action: { kind: 'handoff-supervisor', label: 'Hand off now' } }, { key: 'failed-peer', kind: 'handoff-failed', title: 'Peer failed', detail: null, action: { kind: 'retry-handoff', seat: 'peer:gone', label: 'Try again' } }];
  const view = { ...modelPickerFixture, panel, project: { root: '/project', slug: 'my-app', missingRoot: true }, kpis: { running: 0, needsHuman: 0 }, companionTools: [], corePlugin: {}, vault: {}, skillHub: { projectPacks: [] }, daemonError: null };
  const calls: { method: string; input: unknown }[] = [];
  const g = globalThis as Record<string, any>, prior = g.__factoryClientRpc;
  g.__factoryClientRpc = async (method: string, input: any) => {
    calls.push({ method, input });
    if (method === 'factory.snapshot') return { ok: true, view: structuredClone(view) };
    if (method === 'factory.handoff.handover') return { ok: true, progress: null, text: 'Keep the Owner goals and the held reports.', source: 'substitute' };
    if (input.seat === 'lead' && method === 'factory.handoff.start') panel.handoffs[0] = { ...progress, state: 'handing-over', allowedActions: ['replace-now'] };
    return { ok: true, progress: null };
  };
  try {
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      try {
        await act(() => root.render(createElement(FactoryShell, { theme: testTheme, dir: '/project', layout: { compact: false, platform: 'web' } })));
        const click = async (id: string, method: string, seat: string, parent?: string) => {
          const before = calls.filter(c => c.method === 'factory.snapshot').length;
          const scope = parent ? container.querySelector(`[data-testid="${parent}"]`)! : container;
          const button = scope.querySelector(`[data-testid="${id}"]`) as HTMLElement;
          assert.ok(button, id); await act(() => button.click());
          assert.deepEqual(calls.filter(c => c.method !== 'factory.snapshot').at(-1), { method, input: { projectRoot: '/project', seat } });
          assert.ok(calls.filter(c => c.method === 'factory.snapshot').length > before, 'action triggers the next snapshot');
        };
        await click('factory-handoff-cancel', 'factory.handoff.cancel', 'lead');
        await click('factory-handoff-now', 'factory.handoff.start', 'lead');
        assert.match(container.querySelector('[data-testid="factory-handoff-lead"]')!.textContent!, /Handing over/);
        assert.equal(container.querySelector('[data-testid="factory-handoff-lead"] [data-testid="factory-handoff-cancel"]'), null);
        await click('factory-handoff-replace-now', 'factory.handoff.replace.now', 'lead', 'factory-handoff-lead');
        await click('factory-handoff-retry', 'factory.handoff.retry', 'peer:gone', 'factory-handoff-peer:gone');
        await click('factory-handoff-replace-now', 'factory.handoff.replace.now', 'peer:gone', 'factory-handoff-peer:gone');
        // The row's Hand off… opens the modal (no RPC yet); its primary then rotates the seat / hands the Peer to a successor.
        const rpcCount = () => calls.filter(c => c.method !== 'factory.snapshot').length;
        const beforeOpen = rpcCount();
        await act(() => (container.querySelector('[data-testid="factory-seat-hand-off-now-supervisor"]') as HTMLElement).click());
        assert.ok(container.querySelector('[data-testid="factory-chip-editor"]'), 'Hand off… opens the seat modal');
        assert.equal(rpcCount(), beforeOpen, 'opening the modal fires nothing');
        await act(() => (container.querySelector('[data-testid="factory-chip-editor-primary"]') as HTMLElement).click());
        assert.deepEqual(calls.filter(c => c.method !== 'factory.snapshot').at(-1), { method: 'factory.handoff.start', input: { projectRoot: '/project', seat: 'supervisor' } });
        assert.equal(container.querySelector('[data-testid="factory-chip-editor"]'), null, 'the modal closes once the handoff starts');
        await act(() => (container.querySelector('[data-testid="factory-seat-hand-off-now-peer-task-1"]') as HTMLElement).click());
        assert.equal(container.querySelector('[data-testid="factory-chip-editor-primary"]')?.textContent, 'Hand off Peer');
        await act(() => (container.querySelector('[data-testid="factory-chip-editor-primary"]') as HTMLElement).click());
        assert.deepEqual(calls.filter(c => c.method !== 'factory.snapshot').at(-1), { method: 'factory.handoff.start', input: { projectRoot: '/project', seat: 'peer:task-1', lane: 'codex/gpt-live:high' } });
        await click('factory-panel-needs-you-action-mark', 'factory.handoff.start', 'supervisor');
        // The Handoff block owns the failed Peer's retry; the matching Needs-you card is deduped away.
        assert.equal(container.querySelector('[data-testid="factory-panel-needs-you-action-failed-peer"]'), null);
        panel.handoffs = [];
        panel.seats.lead.allowedActions = ['view-handover'];
        await act(() => { globalThis.window.dispatchEvent(new globalThis.window.Event('focus')); });
        assert.equal(container.querySelector('[data-testid="factory-handoff-block"]'), null, 'the recent done block has expired');
        await click('factory-seat-view-handover-lead', 'factory.handoff.handover', 'lead');
        const modal = container.querySelector('[data-testid="factory-handover-modal"]');
        assert.ok(modal); assert.match(modal.textContent!, /plugin-built handover/); assert.match(modal.textContent!, /Keep the Owner goals and the held reports/);
      } finally { await act(() => root.unmount()); }
    });
  } finally { g.__factoryClientRpc = prior; }
});


test("04: the Closed toggle expands and collapses the closed Peers; an editor request switches to the tab holding its chip", async () => {
  const { ProjectPanel } = await load("plugin/client/factory/project-panel.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const panel = modelPanelFixture();
  panel.seats.peers.push({ ...panel.seats.peers[0], task: "task-old", title: "Old one", agentId: "peer-old", statusLabel: "closed" });
  await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    try {
      const props = { theme: testTheme, panel, modelView: modelPickerFixture, mobile: true, now: Date.now(), daemonError: null, actions: { ...modelPanelActions, saveSeatModel() {} } };
      await act(() => root.render(createElement(ProjectPanel, props)));
      const toggle = () => container.querySelector('[data-testid="factory-panel-peers-closed-toggle"]') as HTMLElement;
      assert.match(toggle().textContent!, /▸ Closed \(1\)/);
      assert.equal(container.querySelector('[data-testid="factory-panel-seat-peer-task-old"]'), null);
      await act(() => toggle().click());
      assert.match(toggle().textContent!, /▾ Closed \(1\)/);
      assert.ok(container.querySelector('[data-testid="factory-panel-peers-closed"] [data-testid="factory-panel-seat-peer-task-old"]'));
      await act(() => toggle().click());
      assert.equal(container.querySelector('[data-testid="factory-panel-peers-closed"]'), null);
      // A request for the Default worker's editor opens on Models; one for a seat returns to Team.
      await act(() => root.render(createElement(ProjectPanel, { ...props, editorRequest: { sequence: 1, target: "worker" } })));
      assert.ok(container.querySelector('[data-testid="factory-tab-body-models"]'));
      assert.ok(container.querySelector('[data-testid="factory-chip-editor"]'), "the worker editor opens");
    } finally { await act(() => root.unmount()); }
  });
});

test('W12: a vacant failed handoff obeys the server model permission while an ordinary vacancy stays editable', async () => {
  const { ProjectPanel } = await load('plugin/client/factory/project-panel.tsx');
  const { testTheme } = await import('./client-markup.ts');
  const { createElement } = await import('react');
  await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    try {
      const panel = modelPanelFixture();
      panel.seats.lead.vacant = true; panel.seats.lead.agentId = null; panel.seats.lead.allowedActions = [];
      panel.seats.lead.handoff = { state: 'failed' };
      await act(() => root.render(createElement(ProjectPanel, { theme: testTheme, panel, modelView: modelPickerFixture, mobile: false, now: Date.now(), daemonError: null, actions: { ...modelPanelActions, saveSeatModel() {} } })));
      assert.notEqual(container.querySelector('[data-testid="factory-seat-chip-lead"]')?.tagName, 'BUTTON', 'an active recovery must honor switch-model permission');
      panel.seats.lead.handoff = null;
      await act(() => root.render(createElement(ProjectPanel, { theme: testTheme, panel, modelView: modelPickerFixture, mobile: false, now: Date.now(), daemonError: null, actions: { ...modelPanelActions, saveSeatModel() {} } })));
      assert.equal(container.querySelector('[data-testid="factory-seat-chip-lead"]')?.tagName, 'BUTTON');
    } finally { await act(() => root.unmount()); }
  });
});

test('W12: mobile handoffs expose start, force, cancel and read while excluding both retry doors', async () => {
  const { FactoryShell } = await load('plugin/client/factory/shell.tsx');
  const { testTheme } = await import('./client-markup.ts');
  const { createElement } = await import('react');
  const panel = modelPanelFixture();
  const base = { seat: 'lead', reason: 'owner', state: 'scheduled', fromLane: { provider: 'pi', model: 'old' }, toLane: { provider: 'codex', model: 'new' }, startedAt: '', updatedAt: '' };
  panel.handoffs = [{ ...base, allowedActions: ['cancel', 'hand-off-now'] }, { ...base, seat: 'peer:gone', state: 'failed', allowedActions: ['retry', 'replace-now', 'view-handover'] }];
  panel.needsYou = [{ key: 'failed-peer', kind: 'handoff-failed', title: 'Peer failed', detail: null, action: { kind: 'retry-handoff', seat: 'peer:gone', label: 'Try again' } }];
  const view = { ...modelPickerFixture, panel, project: { root: '/project', slug: 'my-app', missingRoot: true }, kpis: { running: 0, needsHuman: 0 }, companionTools: [], corePlugin: {}, vault: {}, skillHub: { projectPacks: [] }, daemonError: null };
  const calls: { method: string; input: unknown }[] = [];
  const g = globalThis as Record<string, any>, prior = g.__factoryClientRpc;
  g.__factoryClientRpc = async (method: string, input: any) => {
    calls.push({ method, input });
    return method === 'factory.snapshot' ? { ok: true, view } : { ok: true, progress: null, text: 'Extracted goals', source: 'extracted' };
  };
  try {
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      try {
        for (const [platform, failedSeat] of [['ios', 'lead'], ['android', 'lead'], ['ios', 'peer:gone'], ['android', 'peer:gone']]) {
          const scheduledSeat = failedSeat === 'lead' ? 'supervisor' : 'lead';
          panel.handoffs = [{ ...base, seat: scheduledSeat, allowedActions: ['cancel', 'hand-off-now'] }, { ...base, seat: failedSeat, state: 'failed', allowedActions: ['retry', 'replace-now', 'view-handover'] }];
          await act(() => root.render(createElement(FactoryShell, { key: `${platform}-${failedSeat}`, theme: testTheme, dir: '/project', layout: { compact: true, platform } })));
          assert.equal(container.querySelector('[data-testid="factory-handoff-retry"]'), null);
          assert.equal(container.querySelector('[data-testid="factory-panel-needs-you-action-failed-peer"]'), null);
          for (const [id, method, seat] of [
            ['factory-handoff-cancel', 'factory.handoff.cancel', scheduledSeat],
            ['factory-handoff-now', 'factory.handoff.start', scheduledSeat],
            ['factory-handoff-replace-now', 'factory.handoff.replace.now', failedSeat],
            ['factory-handoff-view', 'factory.handoff.handover', failedSeat],
          ]) {
            const button = container.querySelector(`[data-testid="${id}"]`) as HTMLElement;
            assert.ok(button); await act(() => button.click());
            assert.deepEqual(calls.filter(c => c.method !== 'factory.snapshot').at(-1), { method, input: { projectRoot: '/project', seat } });
          }
          assert.match(container.querySelector('[data-testid="factory-handover-modal"]')!.textContent!, /Extracted handover.*Extracted goals/);
        }
        assert.equal(calls.some(c => c.method === 'factory.handoff.retry'), false);
      } finally { await act(() => root.unmount()); }
    });
  } finally { g.__factoryClientRpc = prior; }
});

test("W13: pills quick-switch in Project scope, hand off Peers, and respect allowed actions", async () => {
  const { startSeatDirectory } = await load("plugin/client/factory/directory.tsx", "web");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const calls: any[] = [], buttons = new Map<string, any>();
  const base = { slug: "app", workspaceId: "root-ws", role: "lead", provider: "codex", model: "gpt-live", thinking: "high", lane: { provider: "codex", model: "gpt-live", scope: "project" }, context: { label: "Context unknown" }, contextUsedTokens: null, markTokens: 128000, handoffState: null, handoff: null, task: null, allowedActions: ["switch-model", "hand-off-now"], quickSwitchModels: [{ provider: "codex", model: "gpt-next", thinking: "high" }, { provider: "claude", model: "opus" }] };
  const reply = { ok: true, daemonError: null, projects: [{ slug: "app", root: "/project-root", workspaceId: "root-ws", needsYouCount: 0 }], seats: [{ ...base, agentId: "lead" }, { ...base, role: "peer", task: "task-1", agentId: "peer", workspaceId: "worktree-ws" }, { ...base, agentId: "locked", allowedActions: [] }] };
  const stop = startSeatDirectory({ rpc: async (contract: any, input: any) => { if (contract.name === "factory.seats.directory") return reply; calls.push({ method: contract.name, input }); return { ok: true }; }, addHeaderButton: () => ({ update() {}, remove() {} }), addComposerPill: ({ agentId, button }: any) => { buttons.set(agentId, button); return { update() {}, remove() {} }; } });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      try {
        for (const role of ["lead", "peer", "locked"]) {
          await act(() => root.render(createElement(buttons.get(role).behavior.Content, { theme: testTheme, host: { id: "server" }, layout: { platform: "web" }, close() {} })));
          if (role === "locked") {
            assert.equal(container.querySelector('[data-testid="factory-pill-model-0"]'), null);
            assert.equal(container.querySelector('[data-testid="factory-pill-hand-off-now"]'), null);
            continue;
          }
          const first = container.querySelector('[data-testid="factory-pill-model-0"]') as HTMLElement;
          assert.ok(first, "quick choice renders");
          assert.match(first.textContent!, role === "peer" ? /Hand off/ : /Switch/);
          await act(() => first.click());
          assert.deepEqual(calls.at(-1), role === "peer" ? { method: "factory.handoff.start", input: { projectRoot: "/project-root", seat: "peer:task-1", lane: "codex/gpt-next:high" } } : { method: "factory.lanes.set", input: { projectRoot: "/project-root", lane: "lead", value: "codex/gpt-next:high" } });
          const cross = container.querySelector('[data-testid="factory-pill-model-1"]') as HTMLElement;
          assert.match(cross.textContent!, /Hand off/);
          await act(() => cross.click());
          assert.deepEqual(calls.at(-1), role === "peer" ? { method: "factory.handoff.start", input: { projectRoot: "/project-root", seat: "peer:task-1", lane: "claude/opus" } } : { method: "factory.lanes.set", input: { projectRoot: "/project-root", lane: "lead", value: "claude/opus" } });
          await act(() => (container.querySelector('[data-testid="factory-pill-hand-off-now"]') as HTMLElement).click());
          assert.deepEqual(calls.at(-1), { method: "factory.handoff.start", input: { projectRoot: "/project-root", seat: role === "peer" ? "peer:task-1" : "lead" } });
        }
      } finally { await act(() => root.unmount()); }
    });
  } finally { stop(); }
});

test("W13: Other model opens the Project root tab and focuses fresh and already-open Peer editors once", async () => {
  const { default: contribute } = await load("plugin/index.client.tsx", "web");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const panel = modelPanelFixture();
  const view = { ...modelPickerFixture, panel, project: { root: "/project", slug: "app", missingRoot: true }, kpis: { running: 0, needsHuman: 0 }, companionTools: [], corePlugin: {}, vault: {}, daemonError: null };
  const prior = (globalThis as any).__factoryClientRpc;
  (globalThis as any).__factoryClientRpc = async () => ({ ok: true, view });
  let Panel: any, pill: any;
  const opens: any[] = [];
  const off = contribute({
    addWorkspacePanel: ({ Component }: any) => { Panel = Component; return () => {}; }, addSettingsScreen: () => () => {}, addCommandCenterItem: () => () => {},
    rpc: async () => ({ ok: true, daemonError: null, projects: [{ slug: "app", root: "/project", workspaceId: "project-root-workspace", needsYouCount: 0 }], seats: [{ slug: "app", workspaceId: "peer-worktree-workspace", agentId: "peer", role: "peer", task: "task-1", provider: "codex", model: "gpt-live", thinking: "high", lane: { provider: "codex", model: "gpt-live" }, quickSwitchModels: [], allowedActions: ["switch-model"], contextUsedTokens: null, markTokens: 128000, handoffState: null }] }),
    addHeaderButton: () => ({ update() {}, remove() {} }), addComposerPill: ({ button }: any) => { pill = button; return { update() {}, remove() {} }; },
    openPanel: (id: string, options: any) => opens.push({ id, options }),
  });
  const props = { theme: testTheme, host: { id: "server-1" }, workspaceId: "project-root-workspace", layout: { compact: false, platform: "web" } };
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      let root = createRoot(container);
      const popoverContainer = container.ownerDocument.createElement("div");
      const popover = createRoot(popoverContainer);
      try {
        const request = async () => {
          await act(() => popover.render(createElement(pill.behavior.Content, { ...props, close() {} })));
          await act(() => (popoverContainer.querySelector('[data-testid="factory-pill-other-model"]') as HTMLElement).click());
        };
        await request();
        assert.deepEqual(opens.at(-1), { id: "paseo-factory", options: { workspaceId: "project-root-workspace", location: "workspace" } });
        await act(() => root.render(createElement(Panel, props)));
        assert.ok(container.querySelector('[data-testid="factory-chip-editor"]'), "fresh tab opens the requested editor");
        assert.match(container.querySelector('[data-testid="factory-chip-editor"]')!.textContent!, /Peer/);
        await act(() => (container.querySelector('[data-testid="factory-seat-chip-peer-task-1"]') as HTMLElement).click());
        assert.equal(container.querySelector('[data-testid="factory-chip-editor"]'), null);
        await request();
        assert.ok(container.querySelector('[data-testid="factory-chip-editor"]'), "already-open tab sees the next request for the same seat");
        await act(() => (container.querySelector('[data-testid="factory-seat-chip-peer-task-1"]') as HTMLElement).click());
        await act(() => root.render(createElement(Panel, { ...props, revision: 2 })));
        assert.equal(container.querySelector('[data-testid="factory-chip-editor"]'), null, "consumed focus does not reopen on refresh");
        await act(() => root.unmount());
        root = createRoot(container);
        await act(() => root.render(createElement(Panel, props)));
        assert.equal(container.querySelector('[data-testid="factory-chip-editor"]'), null, "consumed request does not reopen a fresh tab later");
      } finally { await act(() => root.unmount()); await act(() => popover.unmount()); }
    });
  } finally { off(); (globalThis as any).__factoryClientRpc = prior; }
});

test("W13: native mobile pills open the owning Project Factory tab directly", async () => {
  for (const platform of ["ios", "android"]) {
    const { startSeatDirectory } = await load("plugin/client/factory/directory.tsx", platform);
    let pill: any;
    const opens: any[] = [];
    const stop = startSeatDirectory({ rpc: async () => ({ ok: true, daemonError: null, projects: [{ slug: "app", root: "/project", workspaceId: "root", needsYouCount: 0 }], seats: [{ slug: "app", workspaceId: "worktree", agentId: "peer", role: "peer", task: "task-1", handoffState: "handing-over" }] }), addHeaderButton: () => ({ update() {}, remove() {} }), addComposerPill: ({ button }: any) => { pill = button; return { update() {}, remove() {} }; }, openPanel: (id: string, options: any) => opens.push({ id, options }) });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(pill.label, "peer · handing off");
      assert.equal(pill.behavior.kind, "action");
      pill.behavior.onPress();
      assert.deepEqual(opens, [{ id: "paseo-factory", options: { workspaceId: "root", location: "workspace" } }]);
    } finally { stop(); }
  }
});

test("W13: the pill bounds quick choices, reports a refused write and never writes without Project scope", async () => {
  const { startSeatDirectory } = await load("plugin/client/factory/directory.tsx", "web");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const buttons = new Map<string, any>();
  const calls: any[] = [];
  const base = { workspaceId: "root", role: "lead", provider: "codex", model: "gpt-live", thinking: "high", lane: { provider: "codex", model: "gpt-live" }, allowedActions: ["switch-model", "hand-off-now"], contextUsedTokens: null, markTokens: 128000, handoffState: "scheduled", quickSwitchModels: Array.from({ length: 8 }, (_, i) => ({ provider: "codex", model: `gpt-${i}` })) };
  const stop = startSeatDirectory({ rpc: async (contract: any, input: any) => { if (contract.name === "factory.seats.directory") return { ok: true, daemonError: null, projects: [{ slug: "app", root: "/project", workspaceId: "root", needsYouCount: 0 }], seats: [{ ...base, slug: "app", agentId: "lead" }, { ...base, slug: "missing-project", agentId: "unknown" }] }; calls.push({ method: contract.name, input }); return { ok: false, error: "Provider unavailable" }; }, addHeaderButton: () => ({ update() {}, remove() {} }), addComposerPill: ({ agentId, button }: any) => { buttons.set(agentId, button); return { update() {}, remove() {} }; } });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      try {
        await act(() => root.render(createElement(buttons.get("lead").behavior.Content, { theme: testTheme, layout: { platform: "web" }, close() { assert.fail("a refused write stays open"); } })));
        assert.equal(container.querySelectorAll('[data-testid^="factory-pill-model-"]').length, 6);
        assert.doesNotMatch(container.textContent!, /Context|Project|Role|Thinking/, "the popover carries no status table");
        assert.match(container.textContent!, /Handing over…/, "an in-flight handoff gets one line");
        await act(() => (container.querySelector('[data-testid="factory-pill-model-0"]') as HTMLElement).click());
        assert.match(container.textContent!, /Provider unavailable/);
        assert.equal((container.querySelector('[data-testid="factory-pill-model-0"]') as HTMLButtonElement).disabled, false, "a refused write can be retried");
        await act(() => root.render(createElement(buttons.get("unknown").behavior.Content, { theme: testTheme, layout: { platform: "web" }, close() {} })));
        assert.equal(container.querySelector('[data-testid="factory-pill-model-0"]'), null);
        assert.equal(container.querySelector('[data-testid="factory-pill-hand-off-now"]'), null);
        assert.equal(calls.length, 1, "no unscoped RPC is ever sent");
      } finally { await act(() => root.unmount()); }
    });
  } finally { stop(); }
});

test('W14: iOS and Android expose exactly the Project model, handoff and adoption writes', async () => {
  const { FactoryShell } = await load('plugin/client/factory/shell.tsx');
  const { testTheme } = await import('./client-markup.ts');
  const { createElement } = await import('react');
  const panel = modelPanelFixture();
  const progress = { reason: 'owner', fromLane: { provider: 'codex', model: 'old' }, toLane: { provider: 'claude', model: 'new' }, startedAt: '', updatedAt: '' };
  panel.handoffs = [
    { ...progress, seat: 'lead', state: 'scheduled', allowedActions: ['cancel', 'hand-off-now'], waitingPeers: 1 },
    { ...progress, seat: 'peer:gone', state: 'failed', allowedActions: ['retry', 'replace-now', 'view-handover'] },
  ];
  panel.seats.supervisorCandidates = [{ agentId: 'candidate', title: 'Owner chat', statusLabel: 'idle', tone: 'normal', model: 'opus' }];
  panel.needsYou = [
    { key: 'prerequisites', kind: 'prerequisites', title: 'Missing tools', detail: null, action: { kind: 'install-prerequisites', label: 'Install' } },
    { key: 'supervisor', kind: 'no-supervisor', title: 'No Supervisor', detail: null, action: { kind: 'start-supervisor', label: 'Start Supervisor' } },
    { key: 'design', kind: 'open-design-broken', title: 'Broken design', detail: null, action: { kind: 'sync-open-design', label: 'Sync' } },
    { key: 'retry', kind: 'handoff-failed', title: 'Failed Peer', detail: null, action: { kind: 'retry-handoff', seat: 'peer:gone', label: 'Try again' } },
  ];
  panel.openDesign = { state: 'linked', projectName: 'Design', syncedAt: null, detail: null };
  const view = { ...modelPickerFixture, panel, project: { root: '/project', slug: 'my-app', missingRoot: false }, kpis: { running: 0, needsHuman: 0 }, companionTools: [], corePlugin: {}, vault: {}, skillHub: { projectPacks: [{ id: 'expo', label: 'Expo', enabled: false }] }, daemonError: null };
  const calls: { method: string; input: any }[] = [];
  const opened: string[] = [];
  const g = globalThis as Record<string, any>, prior = g.__factoryClientRpc;
  g.__factoryClientRpc = async (method: string, input: any) => {
    calls.push({ method, input });
    if (method === 'factory.self.update.status') return { ok: true, current: '0.8.2', latest: '0.9.0', updateAvailable: true, checkedAt: '' };
    return method === 'factory.snapshot' ? { ok: true, view } : { ok: true, agentId: 'candidate', text: 'Owner goals', source: 'substitute' };
  };
  try {
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      try {
        for (const platform of ['ios', 'android']) {
          calls.length = 0;
          await act(() => root.render(createElement(FactoryShell, { key: platform, theme: testTheme, dir: '/project', layout: { compact: true, platform }, navigation: { openAgent: ({ agentId }: any) => opened.push(agentId) } })));
          const click = async (id: string) => {
            const button = container.querySelector(`[data-testid="${id}"]`) as HTMLElement;
            assert.equal(button?.tagName, 'BUTTON', `${platform}: ${id}`);
            await act(() => button.click());
          };
          await click('factory-panel-menu-toggle');
          assert.match(container.querySelector('[data-testid="factory-panel-menu"]')!.textContent!, /Reset, Rotate and Delete on Paseo Desktop/, 'desktop-only Project actions explain where to continue');
          await click('factory-tab-project');
          for (const id of ['factory-handoff-retry', 'factory-panel-needs-you-action-retry', 'factory-profile-chip-menu', 'factory-skill-pack-expo', 'factory-skill-packs-reset', 'factory-skill-packs-manage', 'factory-panel-open-settings', 'factory-panel-menu-reset', 'factory-panel-menu-rotate', 'factory-panel-menu-delete', 'factory-panel-menu-confirm-reset', 'factory-panel-menu-confirm-rotate', 'factory-panel-menu-confirm-delete', 'factory-panel-start-supervisor', 'factory-panel-needs-you-action-prerequisites', 'factory-panel-needs-you-action-supervisor', 'factory-panel-needs-you-action-design', 'factory-open-design-link', 'factory-open-design-sync', 'factory-open-design-studio', 'factory-open-design-change', 'factory-open-design-unlink']) {
            assert.equal(container.querySelector(`[data-testid="${id}"]`), null, `${platform} hides ${id}`);
          }
          assert.ok(container.querySelector('[data-testid="factory-panel-od"]'), 'the design status shows on the Project tab');
          assert.equal(container.querySelector('[data-testid="factory-panel-od"] button'), null, 'design Sync and Studio never mount on mobile');
          await click('factory-tab-team');
          assert.equal(container.querySelector('[data-testid="factory-panel-menu"] button'), null, 'the mobile Project menu has no actions');
          assert.deepEqual([...container.querySelectorAll('button')].map(button => button.getAttribute('data-testid')).sort(), [
            'factory-panel-menu-toggle', 'factory-handoff-cancel', 'factory-handoff-now', 'factory-handoff-replace-now', 'factory-handoff-view',
            'factory-tab-team', 'factory-tab-models', 'factory-tab-project',
            'factory-seat-chip-supervisor', 'factory-seat-chip-lead', 'factory-seat-chip-peer-task-1',
            'factory-panel-open-lead', 'factory-panel-open-peer-task-1', 'factory-seat-hand-off-now-lead', 'factory-seat-hand-off-now-peer-task-1',
            'factory-panel-adopt-supervisor',
          ].sort(), 'every mobile action belongs to the allowed write set or read navigation');
          // Ticket 11: the version is shown, the update is announced for Desktop, and no Update button mounts (the status read is the only self-update call).
          assert.match(container.querySelector('[data-testid="factory-version"]')?.textContent ?? '', /v0\.8\.2/, `${platform} shows the version`);
          assert.match(container.querySelector('[data-testid="factory-update-desktop-hint"]')?.textContent ?? '', /Update from Paseo Desktop/, `${platform} points at Desktop`);
          assert.equal(container.querySelector('[data-testid="factory-update-apply"]'), null, `${platform} hides Update`);
          assert.notEqual(container.querySelector('[data-testid="factory-profile-chip"]')?.tagName, 'BUTTON');
          for (const seat of ['supervisor', 'lead', 'peer-task-1', 'worker']) {
            await click(`factory-tab-${seat === 'worker' ? 'models' : 'team'}`);
            await click(`factory-seat-chip-${seat}`);
            assert.equal(container.querySelector('[data-testid="factory-chip-editor-machine-default"]'), null);
            await click('factory-chip-editor-primary');
          }
          await click('factory-tab-team');
          await click('factory-handoff-cancel');
          await click('factory-handoff-now');
          await click('factory-handoff-replace-now');
          await click('factory-panel-adopt-supervisor');
          await click('factory-handoff-view');
          await click('factory-panel-open-lead');
          assert.ok(calls.some(c => c.method === 'factory.self.update.status'), `${platform} checks the version on mount`);
          assert.equal(calls.some(c => c.method === 'factory.self.update.apply'), false, `${platform} never applies an update`);
          assert.deepEqual(calls.filter(c => c.method !== 'factory.snapshot' && c.method !== 'factory.handoff.handover' && c.method !== 'factory.self.update.status' && c.method !== 'factory.release.settings.read' && c.method !== 'factory.store_release.read'), [
            { method: 'factory.lanes.set', input: { projectRoot: '/project', lane: 'supervisor', value: 'codex/gpt-live:high' } },
            { method: 'factory.handoff.start', input: { projectRoot: '/project', seat: 'lead' } },
            { method: 'factory.handoff.start', input: { projectRoot: '/project', seat: 'peer:task-1', lane: 'codex/gpt-live:high' } },
            { method: 'factory.lanes.set', input: { projectRoot: '/project', lane: 'worker', value: 'codex/gpt-live:high' } },
            { method: 'factory.handoff.cancel', input: { projectRoot: '/project', seat: 'lead' } },
            { method: 'factory.handoff.start', input: { projectRoot: '/project', seat: 'lead' } },
            { method: 'factory.handoff.replace.now', input: { projectRoot: '/project', seat: 'peer:gone' } },
            { method: 'factory.supervisor.adopt', input: { projectRoot: '/project', agentId: 'candidate' } },
          ]);
          assert.deepEqual(opened.slice(-2), ['candidate', 'lead'], 'adoption and read navigation still open chats');
          assert.ok(calls.some(c => c.method === 'factory.handoff.handover'));
        }
      } finally { await act(() => root.unmount()); }
    });
  } finally { g.__factoryClientRpc = prior; }
});

test("05: Hand off… and the model chip open the same modal; its title and primary label say which act confirming fires", async () => {
  const { ProjectPanel } = await load("plugin/client/factory/project-panel.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const rotated: string[] = [];
  const viewed: string[] = [];
  const saved: unknown[] = [];
  const panel = modelPanelFixture();
  panel.seats.peers[0].allowedActions = ["switch-model", "hand-off-now", "view-handover"];
  panel.seats.lead.allowedActions = ["switch-model", "hand-off-now", "view-handover"];
  const actions = { ...modelPanelActions, handoffStart: (seat: string) => { rotated.push(seat); }, viewHandover: (seat: string) => { viewed.push(seat); }, saveSeatModel: (seat: string, value: string) => { saved.push({ seat, value }); } };
  await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    try {
      await act(() => root.render(createElement(ProjectPanel, { theme: testTheme, panel, modelView: modelPickerFixture, mobile: false, now: Date.now(), daemonError: null, actions })));
      const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
      const click = (id: string) => act(() => byId(id)!.click());
      const title = () => container.querySelector("[data-modal-title]")?.getAttribute("data-modal-title");
      const buttons = (label: string) => [...container.querySelectorAll('[data-testid="factory-chip-editor"] button')].find((b) => b.textContent?.startsWith(label)) as HTMLElement;
      assert.equal(byId("factory-seat-hand-off-now-lead")?.textContent, "Hand off…");
      assert.equal(byId("factory-seat-hand-off-now-peer-task-1")?.textContent, "Hand off…");
      // The row button and the chip open one modal for the seat.
      await click("factory-seat-hand-off-now-lead");
      assert.equal(title(), "Hand off Lead");
      assert.deepEqual(rotated, [], "opening fires nothing");
      assert.equal(byId("factory-chip-editor-primary")?.textContent, "Hand off to a fresh session");
      assert.equal(byId("factory-chip-editor")!.textContent!.includes("Starts a fresh Lead session"), false, "the explanation lives behind ⋯, not in the footer");
      await click("lane-picker-more-toggle");
      assert.match(byId("lane-picker-more")!.textContent!, /Starts a fresh Lead session on the same model\. The current session writes a handover first\./);
      assert.match(byId("lane-picker-now")!.textContent!, /^Now: codex · gpt-live · high$/);
      assert.equal(byId("lane-picker-summary")!.textContent, "unchanged · fresh session");
      assert.equal(byId("factory-chip-editor")!.textContent!.includes("EFFECTIVE LANE VALUE"), false);
      // Another model on the same provider switches in place; the footer summary says so.
      await act(() => buttons("GPT next").click());
      assert.equal(byId("factory-chip-editor-primary")?.textContent, "Switch model");
      assert.equal(byId("lane-picker-summary")!.textContent, "same provider · switch in place");
      // View last handover closes the modal and asks for the handover.
      await click("factory-chip-editor-view-handover");
      assert.deepEqual(viewed, ["lead"]);
      assert.equal(byId("factory-chip-editor"), null);
      await click("factory-seat-chip-lead");
      await click("factory-chip-editor-primary");
      assert.deepEqual(rotated, ["lead"], "the chip opens the same modal; unchanged confirms a rotate");
      assert.deepEqual(saved, []);
      await click("factory-seat-hand-off-now-peer-task-1");
      assert.equal(title(), "Hand off Peer · task-1");
      assert.equal(byId("factory-chip-editor-primary")?.textContent, "Hand off Peer");
      await click("lane-picker-more-toggle");
      await click("factory-chip-editor-view-handover");
      assert.deepEqual(viewed, ["lead", "peer:task-1"]);
      // A vacant standing seat only sets its model; so does the Default worker.
      await click("factory-seat-chip-supervisor");
      assert.equal(title(), "Supervisor model");
      assert.equal(byId("factory-chip-editor-primary")?.textContent, "Save Supervisor model");
      assert.equal(byId("factory-chip-editor-view-handover"), null);
      assert.equal(byId("factory-seat-hand-off-now-supervisor"), null, "a vacant seat has no Hand off…");
      await click("factory-chip-editor-primary");
      assert.deepEqual(saved, [{ seat: "supervisor", value: "codex/gpt-live:high" }]);
      await act(() => root.render(createElement(ProjectPanel, { key: "worker", theme: testTheme, panel, modelView: modelPickerFixture, mobile: false, now: Date.now(), daemonError: null, initialUi: { tab: "models" }, actions })));
      await click("factory-seat-chip-worker");
      assert.equal(title(), "Default worker model");
      assert.equal(byId("factory-chip-editor-primary")?.textContent, "Save Default worker");
    } finally { await act(() => root.unmount()); }
  });
});

test("05: a provider whose model list is empty shows the empty state, the warning and the custom ID field directly", async () => {
  const { ProjectPanel } = await load("plugin/client/factory/project-panel.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const modelView = { ...modelPickerFixture, providers: [...modelPickerFixture.providers, { provider: "antigravity", available: true, models: [] }, { provider: "gemini", available: true, models: null }] };
  await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    try {
      await act(() => root.render(createElement(ProjectPanel, { theme: testTheme, panel: modelPanelFixture(), modelView, mobile: false, now: Date.now(), daemonError: null, actions: { ...modelPanelActions, saveSeatModel() {} } })));
      await act(() => (container.querySelector('[data-testid="factory-seat-chip-lead"]') as HTMLElement).click());
      const editor = container.querySelector('[data-testid="factory-chip-editor"]')!;
      for (const provider of ["antigravity", "gemini"]) {
        await act(() => (editor.querySelector('[data-testid="lane-picker-provider-select"]') as HTMLElement).click());
        await act(() => (editor.querySelector(`[data-testid="lane-picker-provider-${provider}"]`) as HTMLElement).click());
        assert.match(editor.textContent!, new RegExp(`Paseo returned no models for ${provider}\\.`));
        assert.ok(editor.querySelector('[data-testid="lane-picker-unverified-provider"]'), "the unreachable-provider warning shows");
        assert.equal(editor.querySelector('[data-testid="lane-picker-custom-toggle"]'), null);
        assert.match(editor.textContent!, /Custom model ID/, "the custom field is shown directly");
      }
      await act(() => (editor.querySelector('[data-testid="lane-picker-provider-select"]') as HTMLElement).click());
      await act(() => (editor.querySelector('[data-testid="lane-picker-provider-codex"]') as HTMLElement).click());
      assert.equal(editor.textContent!.includes("Paseo returned no models"), false, "a provider with models has no empty state");
    } finally { await act(() => root.unmount()); }
  });
});

test("08: All searches every provider; picking a row from another provider switches provider and the primary label", async () => {
  const { ProjectPanel } = await load("plugin/client/factory/project-panel.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const rotated: string[] = [];
  const saved: unknown[] = [];
  const actions = { ...modelPanelActions, handoffStart: (seat: string) => { rotated.push(seat); }, saveSeatModel: (seat: string, value: string) => { saved.push({ seat, value }); } };
  await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    try {
      await act(() => root.render(createElement(ProjectPanel, { theme: testTheme, panel: modelPanelFixture(), modelView: modelPickerFixture, mobile: false, now: Date.now(), daemonError: null, actions })));
      await act(() => (container.querySelector('[data-testid="factory-seat-chip-lead"]') as HTMLElement).click());
      const editor = container.querySelector('[data-testid="factory-chip-editor"]')!;
      const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
      const button = (label: string) => [...editor.querySelectorAll("button")].find((b) => b.textContent?.startsWith(label)) as HTMLElement | undefined;
      const search = editor.querySelector("input") as HTMLInputElement;
      assert.equal(search.placeholder, "Search models across all providers…");
      const type = async (text: string) => {
        const setter = Object.getOwnPropertyDescriptor(search.ownerDocument.defaultView!.HTMLInputElement.prototype, "value")!.set!;
        await act(() => { setter.call(search, text); search.dispatchEvent(new search.ownerDocument.defaultView!.Event("input", { bubbles: true })); });
      };
      // Opens filtered to the current provider: the other provider's model is not listed yet, and typing stays inside it.
      assert.equal(button("Opus"), undefined, "the list starts on the current provider");
      await type("opus");
      assert.equal(button("Opus"), undefined, "a search inside one provider filters inside it");
      assert.match(editor.textContent!, /No models match "opus"/);
      await act(() => byId("lane-picker-provider-select")!.click());
      await act(() => byId("lane-picker-provider-all")!.click());
      assert.ok(button("Opus"), "searching under All finds a model from another provider");
      assert.equal(button("GPT live"), undefined, "the search still filters the rest out");
      await type("");
      assert.ok(button("GPT live") && button("Opus"), "clearing the search lists every provider's models under All");
      assert.match(button("Opus")!.textContent!, /claude$/, "All shows the provider name on the right of each row");
      await act(() => button("Opus")!.click());
      assert.equal(byId("factory-chip-editor-primary")?.textContent, "Hand off to claude", "a row from another provider switches the provider too");
      assert.equal(byId("lane-picker-summary")!.textContent, "codex → claude · new session");
      await act(() => byId("factory-chip-editor-primary")!.click());
      assert.deepEqual(saved, [{ seat: "lead", value: "claude/opus" }]);
      assert.deepEqual(rotated, []);
    } finally { await act(() => root.unmount()); }
  });
});

test("08: while providers load the picker shows a loading block, keeps the current value and never opens the custom field", async () => {
  const { ProjectPanel } = await load("plugin/client/factory/project-panel.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const rotated: string[] = [];
  const modelView = { ...modelPickerFixture, providers: [], providersLoading: true };
  await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    try {
      await act(() => root.render(createElement(ProjectPanel, { theme: testTheme, panel: modelPanelFixture(), modelView, mobile: false, now: Date.now(), daemonError: null, actions: { ...modelPanelActions, handoffStart: (seat: string) => { rotated.push(seat); }, saveSeatModel() {} } })));
      await act(() => (container.querySelector('[data-testid="factory-seat-chip-lead"]') as HTMLElement).click());
      const editor = container.querySelector('[data-testid="factory-chip-editor"]')!;
      assert.match(editor.querySelector('[data-testid="lane-picker-loading"]')!.textContent!, /Loading providers…/);
      assert.equal(editor.textContent!.includes("Custom model ID"), false, "no custom field while the lists have not loaded");
      assert.equal(editor.querySelector('[data-testid="lane-picker-unverified-provider"]'), null);
      assert.equal(editor.textContent!.includes("Paseo returned no models"), false);
      assert.equal(editor.querySelector('[data-testid="lane-picker-custom-toggle"]'), null);
      // The current value stays selected: confirming still rotates the live Lead.
      assert.equal((container.querySelector('[data-testid="factory-chip-editor-primary"]') as HTMLElement).textContent, "Hand off to a fresh session");
      await act(() => (container.querySelector('[data-testid="factory-chip-editor-primary"]') as HTMLElement).click());
      assert.deepEqual(rotated, ["lead"]);
      // Loaded lists replace the block.
      await act(() => root.render(createElement(ProjectPanel, { theme: testTheme, panel: modelPanelFixture(), modelView: modelPickerFixture, mobile: false, now: Date.now(), daemonError: null, actions: { ...modelPanelActions, saveSeatModel() {} } })));
      await act(() => (container.querySelector('[data-testid="factory-seat-chip-lead"]') as HTMLElement).click());
      assert.equal(container.querySelector('[data-testid="lane-picker-loading"]'), null);
    } finally { await act(() => root.unmount()); }
  });
});

test("09: the provider dropdown lists every provider with its count (8 of them), picking one filters and closes, All shows the total", async () => {
  const { ProjectPanel } = await load("plugin/client/factory/project-panel.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const extra = ["gemini", "pi", "antigravity", "copilot", "opencode", "amp"].map((provider, i) => ({ provider, available: true, models: Array.from({ length: i }, (_, n) => ({ id: `${provider}-m${n}`, label: `${provider} model ${n}`, thinkingOptions: [] })) }));
  const modelView = { ...modelPickerFixture, providers: [...modelPickerFixture.providers, ...extra] };
  await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    try {
      await act(() => root.render(createElement(ProjectPanel, { theme: testTheme, panel: modelPanelFixture(), modelView, mobile: false, now: Date.now(), daemonError: null, actions: { ...modelPanelActions, saveSeatModel() {} } })));
      await act(() => (container.querySelector('[data-testid="factory-seat-chip-lead"]') as HTMLElement).click());
      const editor = container.querySelector('[data-testid="factory-chip-editor"]')!;
      const byId = (id: string) => editor.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
      const click = async (id: string) => { const el = byId(id); assert.ok(el, id); await act(() => el!.click()); };
      assert.equal(editor.querySelector('[data-testid="lane-picker-provider-list"]'), null, "closed by default");
      assert.match(byId("lane-picker-provider-select")!.textContent!, /^codex · 2/, "the trigger names the current provider and its count");
      await click("lane-picker-provider-select");
      assert.ok(byId("lane-picker-provider-list"), "the list opens in place");
      const total = modelView.providers.reduce((sum, p) => sum + (p.models?.length ?? 0), 0);
      assert.equal(total, 2 + 1 + 0 + 1 + 2 + 3 + 4 + 5);
      assert.match(byId("lane-picker-provider-all")!.textContent!, new RegExp(`^All providers${total} models$`));
      for (const entry of modelView.providers) {
        const row = byId(`lane-picker-provider-${entry.provider}`);
        assert.ok(row, `${entry.provider} is listed`);
        assert.ok(row!.textContent!.startsWith(entry.provider), "row text starts with the provider name");
        const n = entry.models!.length;
        assert.ok(row!.textContent!.includes(`${n} ${n === 1 ? "model" : "models"}`), `${entry.provider} shows ${n}`);
      }
      assert.match(byId("lane-picker-provider-pi")!.textContent!, /1 model$/, "a single model reads singular");
      assert.match(byId("lane-picker-provider-gemini")!.textContent!, /0 models$/);
      assert.equal(editor.textContent!.includes("GPT live"), false, "the model list is replaced while the dropdown is open");
      await click("lane-picker-provider-claude");
      assert.equal(byId("lane-picker-provider-list"), null, "picking a provider closes the dropdown");
      assert.match(byId("lane-picker-provider-select")!.textContent!, /^claude · 1/);
      assert.ok([...editor.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Opus")), "the list is filtered to the provider");
      assert.equal([...editor.querySelectorAll("button")].some((b) => b.textContent?.startsWith("GPT live")), false);
      assert.equal(byId("factory-chip-editor-primary")?.textContent, "Hand off to claude", "picking a provider moves the selection onto it");
      await click("lane-picker-provider-select");
      await click("lane-picker-provider-select");
      assert.equal(byId("lane-picker-provider-list"), null, "tapping the trigger again closes it");
      await click("lane-picker-provider-select");
      await click("lane-picker-provider-all");
      assert.equal(byId("lane-picker-provider-list"), null);
      assert.match(byId("lane-picker-provider-select")!.textContent!, new RegExp(`^All providers · ${total}`));
      assert.ok([...editor.querySelectorAll("button")].some((b) => b.textContent?.startsWith("GPT live")), "All lists every provider's models");
      // Typing in search closes an open dropdown.
      await click("lane-picker-provider-select");
      const search = editor.querySelector("input") as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(search.ownerDocument.defaultView!.HTMLInputElement.prototype, "value")!.set!;
      await act(() => { setter.call(search, "gpt"); search.dispatchEvent(new search.ownerDocument.defaultView!.Event("input", { bubbles: true })); });
      assert.equal(byId("lane-picker-provider-list"), null, "typing closes the dropdown");
    } finally { await act(() => root.unmount()); }
  });
});

test("10: the pill popover drops the status table, hides the current model, labels provider and verb, and closes from the X", async () => {
  const { startSeatDirectory } = await load("plugin/client/factory/directory.tsx", "web");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const buttons = new Map<string, any>();
  const calls: any[] = [];
  const base = { slug: "app", workspaceId: "root", provider: "github-copilot", model: "gpt-6.1-sol", thinking: "high", lane: { provider: "github-copilot", model: "gpt-6.1-sol", thinking: "high", scope: "project" }, allowedActions: ["switch-model", "hand-off-now"], contextUsedTokens: 121000, markTokens: 128000, handoffState: null, task: null,
    quickSwitchModels: [{ provider: "github-copilot", model: "gpt-6.1-sol", thinking: "high" }, { provider: "antigravity", model: "gemini-4-argon-high", thinking: "high" }, { provider: "github-copilot", model: "gpt-6.1-sol", thinking: "medium" }] };
  const seats = [{ ...base, role: "supervisor", agentId: "sup" }, { ...base, role: "peer", task: "task-9", agentId: "peer", workspaceId: "wt" }, { ...base, role: "lead", agentId: "lead", handoffState: "failed", allowedActions: [], quickSwitchModels: [] }];
  const stop = startSeatDirectory({ rpc: async (contract: any, input: any) => { if (contract.name === "factory.seats.directory") return { ok: true, daemonError: null, projects: [{ slug: "app", root: "/project", workspaceId: "root", needsYouCount: 0 }], seats }; calls.push({ method: contract.name, input }); return { ok: true }; }, addHeaderButton: () => ({ update() {}, remove() {} }), addComposerPill: ({ agentId, button }: any) => { buttons.set(agentId, button); return { update() {}, remove() {} }; } });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      let closed = 0;
      const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
      const render = (agent: string) => act(() => root.render(createElement(buttons.get(agent).behavior.Content, { theme: testTheme, layout: { platform: "web" }, close() { closed++; } })));
      try {
        await render("sup");
        const popover = byId("factory-pill-popover")!;
        assert.match(popover.textContent!, /^Supervisor/, "the title is the capitalised role");
        assert.ok(popover.textContent!.includes("gpt-6.1-sol · high · github-copilot"), "one muted meta line: model · thinking · provider");
        assert.doesNotMatch(popover.textContent!, /Context|121k|Project|app\b|Handoff|Role|Close/, "no Role/Model/Thinking/Context/Project/Handoff rows and no Close button");
        assert.ok(popover.textContent!.includes("RECENT MODELS"));
        // The current model (index 0) is never offered; the original indexes survive for the rest.
        assert.equal(byId("factory-pill-model-0"), null, "the current model is not offered");
        const cross = byId("factory-pill-model-1")!;
        assert.match(cross.textContent!, /gemini-4-argon-high · high/);
        assert.match(cross.textContent!, /antigravity/, "the provider of a quick-switch model is visible");
        assert.match(cross.textContent!, /Hand off$/, "a cross-provider row says Hand off");
        const same = byId("factory-pill-model-2")!;
        assert.match(same.textContent!, /gpt-6\.1-sol · medium/);
        assert.match(same.textContent!, /github-copilot/);
        assert.match(same.textContent!, /Switch$/, "the same provider switches in place");
        assert.equal(byId("factory-pill-hand-off-now")!.textContent, "Hand off to a fresh session");
        assert.equal(byId("factory-pill-other-model")!.textContent, "Other model…");
        await act(() => same.click());
        assert.deepEqual(calls.at(-1), { method: "factory.lanes.set", input: { projectRoot: "/project", lane: "supervisor", value: "github-copilot/gpt-6.1-sol:medium" } });
        assert.equal(closed, 1, "close on success");
        await act(() => byId("factory-pill-close")!.click());
        assert.equal(closed, 2, "the X calls close");

        await render("peer");
        assert.match(byId("factory-pill-popover")!.textContent!, /^Peer · task-9/);
        assert.match(byId("factory-pill-model-2")!.textContent!, /Hand off$/, "a Peer always hands off");

        await render("lead");
        assert.match(byId("factory-pill-popover")!.textContent!, /Handoff failed/);
        assert.equal(container.querySelector('[data-testid^="factory-pill-model-"]'), null);
        assert.doesNotMatch(byId("factory-pill-popover")!.textContent!, /RECENT MODELS/, "no section label without rows");
      } finally { await act(() => root.unmount()); }
    });
  } finally { stop(); }
});

test('Project pack writes accept dynamic IDs, reset explicit selection and navigate to Settings; mobile expands read-only', async () => {
  const { ProjectPanel } = await load('plugin/client/factory/project-panel.tsx');
  const { testTheme } = await import('./client-markup.ts');
  const { createElement } = await import('react');
  const writes: unknown[] = [];
  const packs = [{ id: 'custom-owner', label: 'Owner pack', enabled: false, autoDetected: false, installedCount: 1, skills: ['asc-iap'] }];
  await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    const render = (mobile: boolean, explicit = true) => root.render(createElement(ProjectPanel, { key: String(mobile) + explicit, theme: testTheme, panel: modelPanelFixture(), mobile, now: Date.now(), daemonError: null, initialUi: { tab: 'project' }, skillPacks: packs, skillPacksExplicit: explicit, actions: { ...modelPanelActions, toggleSkillPack: (id: string, enabled: boolean) => writes.push([id, enabled]), resetSkillPacks: () => writes.push('reset'), manageSkillPacks: () => writes.push('settings') } }));
    const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
    try {
      await act(() => render(false));
      assert.ok(byId('factory-skill-packs-reset'));
      await act(() => byId('factory-skill-packs-inactive-toggle')!.click());
      await act(() => byId('factory-skill-pack-custom-owner')!.click());
      await act(() => byId('factory-skill-packs-reset')!.click());
      await act(() => byId('factory-skill-packs-manage')!.click());
      assert.deepEqual(writes, [['custom-owner', true], 'reset', 'settings']);
      await act(() => render(false, false));
      assert.equal(byId('factory-skill-packs-reset'), null);
      await act(() => render(true));
      for (const id of ['factory-skill-pack-custom-owner', 'factory-skill-packs-reset', 'factory-skill-packs-manage']) assert.equal(byId(id), null);
      await act(() => byId('factory-skill-packs-inactive-toggle')!.click());
      assert.equal(byId('factory-skill-pack-custom-owner'), null, 'mobile inactive drawer still exposes zero write switches');
      await act(() => byId('factory-skill-pack-expand-custom-owner')!.click());
      assert.match(byId('factory-skill-pack-skills-custom-owner')!.textContent!, /asc-iap/);
      assert.equal(writes.length, 3);
    } finally { await act(() => root.unmount()); }
  });
});

test('Project profile authoring saves name and description, updates active profile and confirms reset only for changed live seats', async () => {
  const { ProjectPanel } = await load('plugin/client/factory/project-panel.tsx');
  const { testTheme } = await import('./client-markup.ts');
  const { createElement } = await import('react');
  const writes: any[] = [];
  const panel = modelPanelFixture();
  panel.profile = { active: { id: 'fast', name: 'Fast', description: 'Keep description' }, list: [], modified: true };
  const props = { theme: testTheme, panel, modelView: modelPickerFixture, hasProjectLaneOverride: true, machineLanes: { ...modelPickerFixture.lanes, lead: 'pi/opus' }, now: Date.now(), daemonError: null, initialUi: { tab: 'models' }, actions: { ...modelPanelActions, saveProfile: async (input: any) => { writes.push(input); return true; }, resetProjectLanes: () => writes.push('reset') } };
  await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
    const click = (id: string) => act(() => byId(id)!.click());
    const type = async (id: string, value: string) => {
      const input = byId(id) as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(input.ownerDocument.defaultView!.HTMLInputElement.prototype, 'value')!.set!;
      await act(() => { setter.call(input, value); input.dispatchEvent(new input.ownerDocument.defaultView!.Event('input', { bubbles: true })); });
    };
    try {
      await act(() => root.render(createElement(ProjectPanel, { ...props, mobile: false })));
      await click('factory-profile-save');
      assert.ok(byId('factory-profile-save-modal'));
      assert.equal((byId('factory-profile-save-confirm') as HTMLButtonElement).disabled, true);
      await type('factory-profile-name', '  New profile  ');
      await type('factory-profile-description', '  Project settings  ');
      await click('factory-profile-save-confirm');
      assert.deepEqual(writes, [{ name: 'New profile', description: 'Project settings' }]);
      assert.equal(byId('factory-profile-save-modal'), null);
      await click('factory-profile-update');
      assert.deepEqual(writes.at(-1), { id: 'fast', name: 'Fast', description: 'Keep description' });
      await click('factory-lanes-reset-project');
      assert.ok(byId('factory-lanes-reset-confirmation'));
      assert.match(byId('factory-lanes-reset-confirmation')!.textContent!, /Lead.*Handoff/);
      assert.equal(writes.length, 2);
      await click('factory-lanes-reset-cancel');
      assert.equal(byId('factory-lanes-reset-confirmation'), null);
      await click('factory-lanes-reset-project');
      await click('factory-lanes-reset-confirm');
      assert.equal(writes.at(-1), 'reset');
      await act(() => root.render(createElement(ProjectPanel, { ...props, key: 'unchanged', mobile: false, machineLanes: modelPickerFixture.lanes })));
      await click('factory-lanes-reset-project');
      assert.equal(byId('factory-lanes-reset-confirmation'), null);
      assert.equal(writes.length, 4);
      await act(() => root.render(createElement(ProjectPanel, { ...props, key: 'same-provider', mobile: false, machineLanes: { ...modelPickerFixture.lanes, lead: 'claude/another' } })));
      await click('factory-lanes-reset-project');
      assert.match(byId('factory-lanes-reset-confirmation')!.textContent!, /Lead.*Model switch in place/);
      assert.equal(writes.length, 4);
      await act(() => root.render(createElement(ProjectPanel, { ...props, key: 'inherited', mobile: false, hasProjectLaneOverride: false, panel: { ...panel, profile: { ...panel.profile, modified: false } } })));
      assert.equal(byId('factory-profile-update'), null);
      assert.equal(byId('factory-lanes-reset-project'), null);
      await act(() => root.render(createElement(ProjectPanel, { ...props, key: 'mobile', mobile: true })));
      for (const id of ['factory-profile-save', 'factory-profile-update', 'factory-lanes-reset-project', 'factory-profile-save-modal']) assert.equal(byId(id), null);
    } finally { await act(() => root.unmount()); }
  });
});

test('Project Shell scopes dynamic pack and profile writes to the snapshot Project without supplying lane overrides', async () => {
  const { FactoryShell } = await load('plugin/client/factory/shell.tsx');
  const { testTheme } = await import('./client-markup.ts');
  const { createElement } = await import('react');
  const panel = modelPanelFixture();
  panel.profile = { active: { id: 'fast', name: 'Fast', description: 'Reuse me' }, list: [], modified: true };
  const view = { ...modelPickerFixture, machineLanes: modelPickerFixture.lanes, hasProjectLaneOverride: true, panel, project: { root: '/snapshot-project', slug: 'my-app', missingRoot: false }, kpis: { running: 0, needsHuman: 0 }, companionTools: [], corePlugin: {}, vault: {}, skillHub: { skillPacksExplicit: true, projectPacks: [{ id: 'source-owner', label: 'Owner', enabled: false }] }, daemonError: null };
  const calls: { method: string; input: any }[] = [];
  let settings = 0;
  const g = globalThis as Record<string, any>, prior = g.__factoryClientRpc;
  g.__factoryClientRpc = async (method: string, input: any) => {
    if (method === 'factory.snapshot') return { ok: true, view };
    if (method === 'factory.self.update.status') return { ok: true, current: '0.10.3', latest: '0.10.3', updateAvailable: false };
    if (method === 'factory.release.settings.read') return { ok: false, code: 'stub', error: 'stub' };
    if (method === 'factory.store_release.read') return { ok: false, code: 'stub', error: 'stub' };
    if (method === 'factory.onboarding.status') return { ok: true, run: null };
    calls.push({ method, input });
    return { ok: true };
  };
  try {
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement;
      const click = (id: string) => act(() => byId(id).click());
      try {
        await act(() => root.render(createElement(FactoryShell, { theme: testTheme, dir: '/requested-project', layout: { compact: false, platform: 'web' }, openSettings: () => { settings++; } })));
        await click('factory-tab-project');
        await click('factory-skill-packs-inactive-toggle');
        await click('factory-skill-pack-source-owner');
        await click('factory-skill-packs-reset');
        await click('factory-skill-packs-manage');
        await click('factory-tab-models');
        await click('factory-profile-update');
        await click('factory-profile-save');
        const input = byId('factory-profile-name') as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(input.ownerDocument.defaultView!.HTMLInputElement.prototype, 'value')!.set!;
        await act(() => { setter.call(input, 'From Project'); input.dispatchEvent(new input.ownerDocument.defaultView!.Event('input', { bubbles: true })); });
        await click('factory-profile-save-confirm');
        await click('factory-lanes-reset-project');
        assert.deepEqual(calls, [
          { method: 'factory.skills.toggle_pack', input: { projectRoot: '/snapshot-project', pack: 'source-owner', enabled: true } },
          { method: 'factory.skills.pack.reset', input: { projectRoot: '/snapshot-project' } },
          { method: 'factory.profiles.save', input: { id: 'fast', name: 'Fast', description: 'Reuse me', projectRoot: '/snapshot-project' } },
          { method: 'factory.profiles.save', input: { name: 'From Project', projectRoot: '/snapshot-project' } },
          { method: 'factory.lanes.reset', input: { projectRoot: '/snapshot-project' } },
        ]);
        assert.equal(settings, 1);
      } finally { await act(() => root.unmount()); }
    });
  } finally { g.__factoryClientRpc = prior; }
});

test("GitHub & Release card dispatches releaseSettingsWrite on mode/branch clicks, shows dropped-request and failure feedback", async () => {
  const { FactoryShell } = await load("plugin/client/factory/shell.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const view = {
    ...modelPickerFixture,
    machineLanes: modelPickerFixture.lanes,
    hasProjectLaneOverride: false,
    panel: modelPanelFixture(),
    project: { root: "/snapshot-project", slug: "my-app", missingRoot: false },
    kpis: { running: 0, needsHuman: 0 },
    companionTools: [],
    corePlugin: {},
    vault: {},
    skillHub: { skillPacksExplicit: false, projectPacks: [] },
    daemonError: null,
  };
  let releaseState = {
    project: "my-app",
    projectRoot: "/snapshot-project",
    mode: "on-request" as const,
    branch: null as string | null,
    resolvedBranch: "main" as string | null,
    defaultBranch: "main" as string | null,
    branchCandidates: ["main", "release"],
    updatedAt: null,
    pendingRequest: { version: "0.14.0", requestedAt: "2026-11-18T00:00:00Z" } as { version?: string; requestedAt: string } | null,
    origin: { remoteUrl: "git@github.com:acme/my-app.git", slug: "acme/my-app", visibility: "private" as const, defaultBranch: "main" },
    gh: { installed: true, authenticated: true, user: "octocat" },
    lastRelease: null,
  };
  let failNextWrite = false;
  const g = globalThis as Record<string, any>, prior = g.__factoryClientRpc;
  g.__factoryClientRpc = async (method: string, input: any) => {
    if (method === "factory.snapshot") return { ok: true, view };
    if (method === "factory.self.update.status") return { ok: true, current: "0.14.0", latest: "0.14.0", updateAvailable: false };
    if (method === "factory.release.settings.read") return { ok: true, settings: releaseState };
    if (method === "factory.release.settings.write") {
      if (failNextWrite) return { ok: false, code: "seat-cannot-grant", error: "Only the Owner can change Release settings." };
      const droppedByMode =
        input.mode !== undefined &&
        (input.mode !== releaseState.mode || input.mode === "off") &&
        releaseState.pendingRequest !== null;
      const droppedByClear = input.clearPendingRequest === true && releaseState.pendingRequest !== null;
      const dropped = droppedByMode || droppedByClear;
      releaseState = {
        ...releaseState,
        mode: input.mode ?? releaseState.mode,
        branch: input.branch === null ? null : (input.branch ?? releaseState.branch),
        resolvedBranch: input.branch === null ? releaseState.defaultBranch : (input.branch ?? releaseState.resolvedBranch),
        pendingRequest: dropped ? null : releaseState.pendingRequest,
      };
      return { ok: true, settings: releaseState, droppedPendingRequest: dropped };
    }
    return { ok: true };
  };
  try {
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement;
      const click = (id: string) => act(() => byId(id).click());
      try {
        await act(() => root.render(createElement(FactoryShell, { theme: testTheme, dir: "/snapshot-project", layout: { compact: false, platform: "web" } })));
        await click("factory-tab-project");
        assert.ok(byId("factory-panel-github-release"));
        // 1. Switch away from on-request -> drops pending request and shows feedback
        await click("factory-panel-release-mode-auto");
        assert.equal(byId("factory-panel-release-mode-auto").getAttribute("data-selected"), "true");
        assert.match(byId("factory-panel-release-feedback").textContent!, /pending/i);
        // 2. Select Release branch -> updates branch; Use default resets branch to null
        await click("factory-panel-release-branch-option-release");
        assert.equal(byId("factory-panel-release-branch-option-release").getAttribute("data-selected"), "true");
        await click("factory-panel-release-branch-reset");
        assert.equal(byId("factory-panel-release-branch-option-main").getAttribute("data-selected"), "true");
        assert.equal(releaseState.branch, null);
        // 3. Failed write keeps displayed value unchanged and surfaces error feedback
        failNextWrite = true;
        await click("factory-panel-release-mode-off");
        assert.equal(byId("factory-panel-release-mode-auto").getAttribute("data-selected"), "true", "failed write leaves shown mode unchanged");
        assert.match(byId("factory-panel-release-feedback").textContent!, /Only the Owner/);
        // 4. Desktop Clear button clears a pending request in auto mode via clearPendingRequest: true
        failNextWrite = false;
        releaseState = { ...releaseState, pendingRequest: { version: "1.2.0", requestedAt: "2026-12-03T00:00:00Z" } };
        await click("factory-tab-team");
        await click("factory-tab-project");
        assert.ok(byId("factory-panel-release-clear-request"));
        await click("factory-panel-release-clear-request");
        assert.equal(byId("factory-panel-release-clear-request"), null);
        assert.match(byId("factory-panel-release-feedback").textContent!, /cleared/i);
      } finally { await act(() => root.unmount()); }
    });
  } finally { g.__factoryClientRpc = prior; }
});

test("FactoryShell GitHub Publish dispatches githubPublish with Public confirm + sensitive override and transitions into Origin view", async () => {
  const { FactoryShell } = await load("plugin/client/factory/shell.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const view = {
    ...modelPickerFixture,
    machineLanes: modelPickerFixture.lanes,
    hasProjectLaneOverride: false,
    panel: modelPanelFixture(),
    project: { root: "/tmp/cool-widget", slug: "cool-widget", missingRoot: false },
    kpis: { running: 0, needsHuman: 0 },
    companionTools: [],
    corePlugin: {},
    vault: {},
    skillHub: { skillPacksExplicit: false, projectPacks: [] },
    daemonError: null,
  };
  let publishedOrigin: { remoteUrl: string; slug: string; visibility: "public" | "private"; defaultBranch: string } | null = null;
  const publishedCalls: any[] = [];
  const makeReleaseState = () => ({
    project: "cool-widget",
    projectRoot: "/tmp/cool-widget",
    mode: "off" as const,
    branch: null,
    resolvedBranch: publishedOrigin ? "main" : null,
    defaultBranch: publishedOrigin ? "main" : null,
    branchCandidates: ["main"],
    updatedAt: null,
    pendingRequest: null,
    origin: publishedOrigin,
    gh: { installed: true, authenticated: true, user: "octo" },
    lastRelease: null,
  });
  const g = globalThis as Record<string, any>, prior = g.__factoryClientRpc;
  g.__factoryClientRpc = async (method: string, input: any) => {
    if (method === "factory.snapshot") return { ok: true, view };
    if (method === "factory.self.update.status") return { ok: true, current: "0.14.0", latest: "0.14.0", updateAvailable: false };
    if (method === "factory.release.settings.read") return { ok: true, settings: makeReleaseState() };
    if (method === "factory.github.publish.preflight") {
      return {
        ok: true,
        project: "cool-widget",
        projectRoot: "/tmp/cool-widget",
        originPresent: false,
        gh: { installed: true, authenticated: true, user: "octo" },
        owners: ["octo", "acme-org"],
        defaultOwner: "octo",
        defaultName: "cool-widget",
        sensitiveFiles: [".env"],
        hasUncommittedChanges: false,
        commitHistoryNotScannedNote: "Commit history is not scanned for past secrets — only tracked files at HEAD are checked.",
      };
    }
    if (method === "factory.github.publish") {
      publishedCalls.push(input);
      publishedOrigin = {
        remoteUrl: `https://github.com/${input.owner}/${input.name}.git`,
        slug: `${input.owner}/${input.name}`,
        visibility: input.visibility,
        defaultBranch: "main",
      };
      return {
        ok: true,
        slug: publishedOrigin.slug,
        remoteUrl: publishedOrigin.remoteUrl,
        visibility: publishedOrigin.visibility,
        url: `https://github.com/${publishedOrigin.slug}`,
        settings: makeReleaseState(),
      };
    }
    return { ok: true };
  };
  try {
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement;
      const click = (id: string) => act(() => byId(id).click());
      const typeInto = (id: string, val: string) => {
        const input = byId(id) as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(input.ownerDocument.defaultView!.HTMLInputElement.prototype, "value")!.set!;
        return act(() => {
          setter.call(input, val);
          input.dispatchEvent(new input.ownerDocument.defaultView!.Event("input", { bubbles: true }));
        });
      };
      try {
        await act(() => root.render(createElement(FactoryShell, { theme: testTheme, dir: "/tmp/cool-widget", layout: { compact: false, platform: "web" } })));
        await click("factory-tab-project");
        assert.equal(container.querySelector('[data-testid="factory-panel-github-publish"]'), null, "publish modal stays closed until triggered");
        await click("factory-panel-github-publish-open");
        assert.ok(byId("factory-panel-github-publish"));
        await click("factory-panel-github-publish-owner-acme-org");
        await typeInto("factory-panel-github-publish-description", "Demo widget repo");
        await click("factory-panel-github-publish-visibility-public");
        await click("factory-panel-github-publish-sensitive-toggle");
        await typeInto("factory-panel-github-publish-confirm-name", "cool-widget");
        await click("factory-panel-github-publish-submit");
        assert.equal(publishedCalls.length, 1);
        assert.deepEqual(publishedCalls[0], {
          projectRoot: "/tmp/cool-widget",
          owner: "acme-org",
          name: "cool-widget",
          description: "Demo widget repo",
          visibility: "public",
          confirmPublicName: "cool-widget",
          allowSensitiveFiles: true,
        });
        assert.equal(container.querySelector('[data-testid="factory-panel-github-publish"]'), null, "publish modal closes once origin exists");
        assert.equal(container.querySelector('[data-testid="factory-panel-github-publish-open"]'), null, "publish trigger disappears once origin exists");
        assert.match(byId("factory-panel-github-origin").textContent!, /acme-org\/cool-widget/);
        assert.match(byId("factory-panel-release-feedback").textContent!, /Published acme-org\/cool-widget \(public\)\./);
      } finally { await act(() => root.unmount()); }
    });
  } finally { g.__factoryClientRpc = prior; }
});

test("FactoryShell Start Supervisor on a vacant row dispatches factory.supervisor.start without directive and opens the Supervisor chat", async () => {
  const { FactoryShell } = await load("plugin/client/factory/shell.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const view = {
    ...modelPickerFixture,
    machineLanes: modelPickerFixture.lanes,
    hasProjectLaneOverride: false,
    panel: modelPanelFixture(),
    project: { root: "/snapshot-project", slug: "my-app", missingRoot: false },
    kpis: { running: 0, needsHuman: 0 },
    companionTools: [],
    corePlugin: {},
    vault: {},
    skillHub: { skillPacksExplicit: false, projectPacks: [] },
    daemonError: null,
  };
  const startCalls: unknown[] = [];
  const opened: unknown[] = [];
  const g = globalThis as Record<string, any>, prior = g.__factoryClientRpc;
  g.__factoryClientRpc = async (method: string, input: any) => {
    if (method === "factory.snapshot") return { ok: true, view };
    if (method === "factory.self.update.status") return { ok: true, current: "0.14.0", latest: "0.14.0", updateAvailable: false };
    if (method === "factory.supervisor.start") {
      startCalls.push(input);
      return { ok: true, agentId: "agent-sup-new", summary: "Supervisor started." };
    }
    return { ok: true };
  };
  try {
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      try {
        await act(() =>
          root.render(
            createElement(FactoryShell, {
              theme: testTheme,
              dir: "/snapshot-project",
              serverId: "srv-1",
              layout: { compact: false, platform: "web" },
              navigation: { openAgent: (target: unknown) => opened.push(target) },
            }),
          ),
        );
        assert.equal(container.querySelector('[data-testid="factory-panel-directive"]'), null);
        const startButton = container.querySelector('[data-testid="factory-panel-start-supervisor"]') as HTMLButtonElement | null;
        assert.ok(startButton);
        await act(() => startButton.click());
        assert.deepEqual(startCalls, [{ projectRoot: "/snapshot-project" }]);
        assert.deepEqual(opened, [{ agentId: "agent-sup-new", serverId: "srv-1" }]);
      } finally { await act(() => root.unmount()); }
    });
  } finally { g.__factoryClientRpc = prior; }
});

test("FactoryShell reads storeReleaseRead on the Project tab and wires Open Release Lab navigation", async () => {
  const { FactoryShell } = await load("plugin/client/factory/shell.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const view = {
    ...modelPickerFixture,
    machineLanes: modelPickerFixture.lanes,
    hasProjectLaneOverride: false,
    panel: modelPanelFixture(),
    project: { root: "/snapshot-project", slug: "my-app", missingRoot: false },
    kpis: { running: 0, needsHuman: 0 },
    companionTools: [],
    corePlugin: {},
    vault: {},
    skillHub: { skillPacksExplicit: false, projectPacks: [] },
    daemonError: null,
  };
  const storeReadInputs: unknown[] = [];
  let openedLab = 0;
  const g = globalThis as Record<string, any>, prior = g.__factoryClientRpc;
  g.__factoryClientRpc = async (method: string, input: any) => {
    if (method === "factory.snapshot") return { ok: true, view };
    if (method === "factory.self.update.status") return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
    if (method === "factory.release.settings.read") return { ok: false, code: "stub", error: "stub" };
    if (method === "factory.store_release.read") {
      storeReadInputs.push(input);
      return {
        ok: true,
        settings: {
          project: "my-app",
          projectRoot: "/snapshot-project",
          mode: "auto-staging",
          updatedAt: null,
          pendingRequest: null,
          vault: { ascKey: true, appleTeamId: false, gplayJson: true },
          platforms: ["ios", "android"],
          isMobile: true,
          runner: {
            installed: true,
            enabled: true,
            status: "running",
            path: "/paseo/plugins/factory-release-lab/v1",
            binPath: "/paseo/plugins/factory-release-lab/v1/bin/release-lab.mjs",
          },
          lastRun: null,
          activeHole: null,
        },
      };
    }
    return { ok: true };
  };
  try {
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement;
      try {
        await act(() =>
          root.render(
            createElement(FactoryShell, {
              theme: testTheme,
              dir: "/snapshot-project",
              layout: { compact: false, platform: "web" },
              openReleaseLab: () => { openedLab++; },
            }),
          ),
        );
        await act(() => byId("factory-tab-project").click());
        assert.deepEqual(storeReadInputs, [{ projectRoot: "/snapshot-project" }]);
        assert.ok(byId("factory-panel-store-release"));
        assert.match(byId("factory-panel-store-release-mode").textContent!, /auto-staging/);
        assert.ok(byId("factory-panel-store-release-vault-warning"));
        await act(() => (byId("factory-panel-store-release-open-lab") as HTMLButtonElement).click());
        assert.equal(openedLab, 1);
      } finally { await act(() => root.unmount()); }
    });
  } finally { g.__factoryClientRpc = prior; }
});

test("FactoryShell Store Release card switches modes (off -> on-request -> auto-staging), shows in-flight disabled/pending state, refreshes from storeReleaseRead, surfaces write errors, and stays read-only on mobile", async () => {
  const { FactoryShell } = await load("plugin/client/factory/shell.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const view = {
    ...modelPickerFixture,
    machineLanes: modelPickerFixture.lanes,
    hasProjectLaneOverride: false,
    panel: modelPanelFixture(),
    project: { root: "/snapshot-project", slug: "my-app", missingRoot: false },
    kpis: { running: 0, needsHuman: 0 },
    companionTools: [],
    corePlugin: {},
    vault: {},
    skillHub: { skillPacksExplicit: false, projectPacks: [] },
    daemonError: null,
  };
  let storeState = {
    project: "my-app",
    projectRoot: "/snapshot-project",
    mode: "off" as "off" | "on-request" | "auto-staging",
    updatedAt: null as string | null,
    pendingRequest: null as { target: "staging" | "production"; platforms?: ("android" | "ios")[]; requestedAt: string } | null,
    vault: { ascKey: true, appleTeamId: true, gplayJson: true },
    platforms: ["android", "ios"] as ("android" | "ios" | "expo")[],
    isMobile: true,
    runner: {
      installed: true,
      enabled: true,
      status: "running" as const,
      path: "/paseo/plugins/factory-release-lab/v1",
      binPath: "/paseo/plugins/factory-release-lab/v1/bin/release-lab.mjs",
    },
    lastRun: null,
    activeHole: null,
  };
  let readCount = 0;
  const writeCalls: Array<{ projectRoot?: string; mode: string }> = [];
  let deferredWrite: { resolve: (val: unknown) => void; reject: (err: unknown) => void } | null = null;
  let nextWriteFailure: { kind: "refusal"; code: string; error: string } | { kind: "throw"; message: string } | null = null;

  const g = globalThis as Record<string, any>, prior = g.__factoryClientRpc;
  g.__factoryClientRpc = async (method: string, input: any) => {
    if (method === "factory.snapshot") return { ok: true, view };
    if (method === "factory.self.update.status") return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
    if (method === "factory.release.settings.read") return { ok: false, code: "stub", error: "stub" };
    if (method === "factory.store_release.read") {
      readCount++;
      return { ok: true, settings: structuredClone(storeState) };
    }
    if (method === "factory.store_release.write") {
      writeCalls.push(input);
      if (deferredWrite !== null) {
        return new Promise((resolve, reject) => {
          deferredWrite = { resolve, reject };
        });
      }
      if (nextWriteFailure !== null) {
        const failure = nextWriteFailure;
        nextWriteFailure = null;
        if (failure.kind === "throw") throw new Error(failure.message);
        return { ok: false, code: failure.code, error: failure.error };
      }
      const dropped =
        (input.mode !== undefined && (input.mode !== storeState.mode || input.mode === "off") && storeState.pendingRequest !== null) ||
        (input.clearPendingRequest === true && storeState.pendingRequest !== null);
      const nextMode = input.mode ?? storeState.mode;
      storeState = {
        ...storeState,
        mode: nextMode,
        updatedAt: "2026-11-20T18:00:00Z",
        pendingRequest:
          input.clearPendingRequest === true
            ? null
            : nextMode === "on-request"
              ? { target: "staging", platforms: ["ios"], requestedAt: "2026-11-20T18:00:00Z" }
              : dropped
                ? null
                : storeState.pendingRequest,
      };
      return { ok: true, droppedPendingRequest: dropped, settings: structuredClone(storeState) };
    }
    return { ok: true };
  };

  try {
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
      const chip = (mode: string) => byId(`factory-panel-store-release-mode-${mode}`) as HTMLButtonElement;
      const click = (id: string) => act(() => { (byId(id) as HTMLElement).click(); });
      try {
        await act(() => root.render(createElement(FactoryShell, { theme: testTheme, dir: "/snapshot-project", layout: { compact: false, platform: "web" } })));
        await click("factory-tab-project");
        assert.equal(byId("factory-panel-store-release-mode"), null, "healthy mobile project starts collapsed to 2-line summary bar");
        assert.ok(byId("factory-panel-store-release-last"), "summary bar renders Latest run on line 2");
        await click("factory-panel-store-release-toggle");
        assert.equal(chip("off").getAttribute("data-selected"), "true");
        const initialReads = readCount;

        // 1. off -> on-request with deferred in-flight write: chips disabled, pending indicator shown, duplicate clicks ignored
        let pendingResolve!: (val: unknown) => void;
        deferredWrite = { resolve: () => {}, reject: () => {} };
        g.__factoryClientRpc = ((orig) => async (method: string, input: any) => {
          if (method === "factory.store_release.write" && deferredWrite !== null) {
            writeCalls.push(input);
            return new Promise((resolve) => {
              pendingResolve = resolve;
            });
          }
          return orig(method, input);
        })(g.__factoryClientRpc);

        await act(async () => {
          chip("on-request").click();
        });
        assert.equal(chip("off").disabled, true);
        assert.equal(chip("on-request").disabled, true);
        assert.equal(chip("auto-staging").disabled, true);
        assert.match(byId("factory-panel-store-release-pending")?.textContent ?? "", /Saving/i);
        // Attempting another click while in-flight is ignored
        await act(async () => {
          chip("auto-staging").click();
        });
        assert.equal(writeCalls.length, 1);

        deferredWrite = null;
        storeState = {
          ...storeState,
          mode: "on-request",
          updatedAt: "2026-11-20T18:01:00Z",
          pendingRequest: { target: "staging", platforms: ["ios"], requestedAt: "2026-11-20T18:01:00Z" },
        };
        await act(async () => {
          pendingResolve({ ok: true, droppedPendingRequest: false, settings: structuredClone(storeState) });
        });
        assert.equal(chip("on-request").getAttribute("data-selected"), "true");
        assert.equal(chip("on-request").disabled, false);
        assert.equal(byId("factory-panel-store-release-pending"), null);
        assert.ok(readCount > initialReads, "refreshes card state via storeReleaseRead after write");
        assert.match(byId("factory-panel-store-release-feedback")?.textContent ?? "", /Store release mode set to on-request\./);

        // 2. on-request -> auto-staging drops pending request and refreshes from server truth
        const readsBeforeAuto = readCount;
        await click("factory-panel-store-release-mode-auto-staging");
        assert.equal(chip("auto-staging").getAttribute("data-selected"), "true");
        assert.ok(readCount > readsBeforeAuto, "refreshes via storeReleaseRead after auto-staging switch");
        assert.doesNotMatch(byId("factory-panel-store-release-mode")?.textContent ?? "", /Pending request:/);
        assert.match(byId("factory-panel-store-release-feedback")?.textContent ?? "", /auto-staging.*Pending Store release request was dropped/i);

        // 3. seat-cannot-grant refusal keeps displayed mode unchanged and surfaces error feedback
        nextWriteFailure = {
          kind: "refusal",
          code: "seat-cannot-grant",
          error: "Seat lead cannot change Store release settings; Store release mode is Owner-only.",
        };
        await click("factory-panel-store-release-mode-off");
        assert.equal(chip("auto-staging").getAttribute("data-selected"), "true", "refused write leaves mode unchanged");
        assert.match(byId("factory-panel-store-release-feedback")?.textContent ?? "", /seat|Owner-only/i);

        // 4. RPC rejection surfaces thrown error message and re-enables chips
        nextWriteFailure = { kind: "throw", message: "Daemon connection lost" };
        await click("factory-panel-store-release-mode-off");
        assert.equal(chip("auto-staging").getAttribute("data-selected"), "true");
        assert.equal(chip("off").disabled, false);
        assert.match(byId("factory-panel-store-release-feedback")?.textContent ?? "", /Daemon connection lost/);

        // 5. Desktop Clear button clears a pending Store release request in auto-staging via clearPendingRequest: true
        storeState = {
          ...storeState,
          pendingRequest: { target: "staging", platforms: ["android"], requestedAt: "2026-12-03T03:00:00Z" },
        };
        await click("factory-tab-team");
        await click("factory-tab-project");
        await click("factory-panel-store-release-toggle");
        assert.ok(byId("factory-panel-store-release-clear-request"));
        await click("factory-panel-store-release-clear-request");
        assert.equal(byId("factory-panel-store-release-clear-request"), null);
        assert.match(byId("factory-panel-store-release-feedback")?.textContent ?? "", /cleared/i);
      } finally { await act(() => root.unmount()); }
    });

    // 6. Mobile host renders Store Release strictly read-only with zero buttons even with pendingRequest
    storeState = {
      ...storeState,
      pendingRequest: { target: "staging", platforms: ["android"], requestedAt: "2026-12-03T03:00:00Z" },
    };
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      const writesBefore = writeCalls.length;
      try {
        await act(() => root.render(createElement(FactoryShell, { theme: testTheme, dir: "/snapshot-project", layout: { compact: true, platform: "ios" } })));
        await act(() => { (container.querySelector('[data-testid="factory-tab-project"]') as HTMLElement).click(); });
        const card = container.querySelector('[data-testid="factory-panel-store-release"]')!;
        assert.ok(card);
        assert.equal(card.querySelectorAll("button").length, 0, "mobile Store Release card has zero write buttons");
        assert.equal(container.querySelector('[data-testid="factory-panel-store-release-clear-request"]'), null);
        assert.equal(writeCalls.length, writesBefore);
      } finally { await act(() => root.unmount()); }
    });
  } finally { g.__factoryClientRpc = prior; }
});

test("FactoryShell startSupervisor forwards focusHost: true only when navigation.supportsFocusHost === true", async () => {
  const { FactoryShell } = await load("plugin/client/factory/shell.tsx", "web");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const view = {
    ...modelPickerFixture,
    machineLanes: modelPickerFixture.lanes,
    hasProjectLaneOverride: false,
    panel: modelPanelFixture(),
    project: { root: "/snapshot-project", slug: "my-app", missingRoot: false },
    kpis: { running: 0, needsHuman: 0 },
    companionTools: [],
    corePlugin: {},
    vault: {},
    skillHub: { skillPacksExplicit: false, projectPacks: [] },
    daemonError: null,
  };
  const g = globalThis as Record<string, any>, prior = g.__factoryClientRpc;
  g.__factoryClientRpc = async (method: string) => {
    if (method === "factory.snapshot") return { ok: true, view };
    if (method === "factory.self.update.status") return { ok: true, current: "0.17.1", latest: "0.17.1", updateAvailable: false };
    if (method === "factory.supervisor.start") return { ok: true, agentId: "agent-sup-focus", summary: "Supervisor started." };
    return { ok: true };
  };
  try {
    for (const supportsFocusHost of [true, false, undefined] as const) {
      const opened: Array<Record<string, unknown>> = [];
      await mountUnderNativeWindow(async (createRoot, container, act) => {
        const root = createRoot(container);
        try {
          await act(() =>
            root.render(
              createElement(FactoryShell, {
                theme: testTheme,
                dir: "/snapshot-project",
                serverId: "srv-remote",
                layout: { compact: false, platform: "web" },
                navigation: {
                  ...(supportsFocusHost === undefined ? {} : { supportsFocusHost }),
                  openAgent: (target: Record<string, unknown>) => opened.push(target),
                },
              }),
            ),
          );
          const startButton = container.querySelector('[data-testid="factory-panel-start-supervisor"]') as HTMLButtonElement | null;
          assert.ok(startButton);
          await act(() => startButton.click());
          assert.equal(opened.length, 1);
          if (supportsFocusHost === true) {
            assert.deepEqual(opened[0], { agentId: "agent-sup-focus", serverId: "srv-remote", focusHost: true });
          } else {
            assert.deepEqual(opened[0], { agentId: "agent-sup-focus", serverId: "srv-remote" });
            assert.equal("focusHost" in opened[0]!, false, `focusHost omitted when supportsFocusHost=${String(supportsFocusHost)}`);
          }
        } finally { await act(() => root.unmount()); }
      });
    }
  } finally { g.__factoryClientRpc = prior; }
});

test("FactoryShell adoptSupervisor and ProjectPanel openAgent (Supervisor, Lead, Peer, Needs-you) forward focusHost: true only when navigation.supportsFocusHost === true", async () => {
  const { FactoryShell } = await load("plugin/client/factory/shell.tsx", "web");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const panel = modelPanelFixture();
  panel.seats.supervisor = { ...panel.seats.lead, role: "supervisor", vacant: false, agentId: "sup-live" };
  panel.seats.supervisorCandidates = [{ agentId: "candidate-1", title: "Owner chat", statusLabel: "idle", tone: "normal", model: "opus" }];
  panel.needsYou = [
    { key: "waiting-sup", kind: "supervisor-waiting", title: "Supervisor waiting", detail: null, action: { kind: "open-agent", agentId: "sup-needs", label: "Open chat" } },
  ];
  const view = {
    ...modelPickerFixture,
    machineLanes: modelPickerFixture.lanes,
    hasProjectLaneOverride: false,
    panel,
    project: { root: "/snapshot-project", slug: "my-app", missingRoot: false },
    kpis: { running: 0, needsHuman: 0 },
    companionTools: [],
    corePlugin: {},
    vault: {},
    skillHub: { skillPacksExplicit: false, projectPacks: [] },
    daemonError: null,
  };
  const g = globalThis as Record<string, any>, prior = g.__factoryClientRpc;
  g.__factoryClientRpc = async (method: string) => {
    if (method === "factory.snapshot") return { ok: true, view };
    if (method === "factory.self.update.status") return { ok: true, current: "0.17.1", latest: "0.17.1", updateAvailable: false };
    if (method === "factory.supervisor.adopt") return { ok: true, agentId: "candidate-1" };
    return { ok: true };
  };
  try {
    for (const supportsFocusHost of [true, false, undefined] as const) {
      const opened: Array<Record<string, unknown>> = [];
      await mountUnderNativeWindow(async (createRoot, container, act) => {
        const root = createRoot(container);
        try {
          await act(() =>
            root.render(
              createElement(FactoryShell, {
                theme: testTheme,
                dir: "/snapshot-project",
                serverId: "srv-remote",
                layout: { compact: false, platform: "web" },
                navigation: {
                  ...(supportsFocusHost === undefined ? {} : { supportsFocusHost }),
                  openAgent: (target: Record<string, unknown>) => opened.push(target),
                },
              }),
            ),
          );
          for (const testId of [
            "factory-panel-needs-you-action-waiting-sup",
            "factory-panel-open-supervisor",
            "factory-panel-open-lead",
            "factory-panel-open-peer-task-1",
            "factory-panel-adopt-supervisor",
          ]) {
            const btn = container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement | null;
            assert.ok(btn, `expected button ${testId}`);
            await act(() => btn.click());
          }
          const expectedIds = ["sup-needs", "sup-live", "lead", "peer", "candidate-1"];
          assert.equal(opened.length, expectedIds.length);
          for (let i = 0; i < expectedIds.length; i++) {
            const expectedBase = { agentId: expectedIds[i], serverId: "srv-remote" };
            if (supportsFocusHost === true) {
              assert.deepEqual(opened[i], { ...expectedBase, focusHost: true });
            } else {
              assert.deepEqual(opened[i], expectedBase);
              assert.equal("focusHost" in opened[i]!, false, `focusHost omitted for ${expectedIds[i]} when supportsFocusHost=${String(supportsFocusHost)}`);
            }
          }
        } finally { await act(() => root.unmount()); }
      });
    }
  } finally { g.__factoryClientRpc = prior; }
});

test("OpenDesignControl unified mode runs a single status poll in FactoryShell, shows update/unlink controls, and only mounts picker modal when picking", async () => {
  const { FactoryShell } = await load("plugin/client/factory/shell.tsx", "web");
  const { OpenDesignControl } = await load("plugin/client/factory/open-design.tsx", "web");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");

  const panel = modelPanelFixture();
  panel.openDesign = { state: "linked", projectName: "Studio App", syncedAt: new Date().toISOString(), detail: null };
  const view = {
    ...modelPickerFixture,
    machineLanes: modelPickerFixture.lanes,
    hasProjectLaneOverride: false,
    panel,
    project: { root: "/snapshot-project", slug: "my-app", missingRoot: false },
    kpis: { running: 0, needsHuman: 0 },
    companionTools: [],
    corePlugin: {},
    vault: {},
    skillHub: { skillPacksExplicit: false, projectPacks: [] },
    daemonError: null,
  };

  let statusCalls = 0;
  let unlinkCalls = 0;
  let currentLink: any = { projectId: "proj-1", projectName: "Studio App", digest: "d1", sourceUpdatedAt: 100 };
  let updateAvailable = false;

  const g = globalThis as Record<string, any>, prior = g.__factoryClientRpc;
  g.__factoryClientRpc = async (method: string) => {
    if (method === "factory.snapshot") return { ok: true, view };
    if (method === "factory.self.update.status") return { ok: true, current: "0.23.1", latest: "0.23.1", updateAvailable: false };
    if (method === "factory.release.settings.read") return { ok: false, code: "stub", error: "stub" };
    if (method === "factory.store_release.read") return { ok: false, code: "stub", error: "stub" };
    if (method === "factory.open_design.status") {
      statusCalls++;
      return { ok: true, link: currentLink, updateAvailable };
    }
    if (method === "factory.open_design.catalog") return { ok: true, projects: [] };
    if (method === "factory.open_design.unlink") {
      unlinkCalls++;
      currentLink = null;
      return { ok: true };
    }
    return { ok: true };
  };

  try {
    // 1. FactoryShell mounts one unified OpenDesignControl -> exactly 1 status RPC on initial Project tab load
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
      try {
        await act(async () => {
          root.render(createElement(FactoryShell, { theme: testTheme, dir: "/snapshot-project", layout: { compact: false, platform: "web" } }));
          await new Promise<void>((r) => setTimeout(r, 15));
        });
        assert.equal(statusCalls, 0, "Team tab does not mount OpenDesignControl");
        await act(async () => {
          byId("factory-tab-project")!.click();
          await new Promise<void>((r) => setTimeout(r, 15));
        });
        assert.equal(statusCalls, 1, "unified OpenDesignControl fires a single status RPC (no duplicate card+menu poll)");
        assert.ok(byId("factory-open-design-studio"));
        assert.equal(byId("factory-open-design-studio")?.textContent, "Open Design Studio");
        assert.equal(byId("factory-open-design-sync")?.textContent, "Sync");
        assert.ok(byId("factory-open-design-change"));
        assert.ok(byId("factory-open-design-unlink"));
        assert.equal(container.querySelector("[data-modal-title]"), null, "picker modal does not mount when closed");

        await act(async () => {
          byId("factory-open-design-unlink")!.click();
          await new Promise<void>((r) => setTimeout(r, 15));
        });
        assert.equal(unlinkCalls, 1, "1-click Unlink dispatches unlink RPC");
        assert.ok(byId("factory-open-design-link"), "unlinked state shows Link Open Design… button");
      } finally { await act(() => root.unmount()); }
    });

    // 2. Direct OpenDesignControl part="unified" with updateAvailable=true highlights Sync with palette.wait and opens modal only on pick
    currentLink = { projectId: "proj-1", projectName: "Studio App", digest: "d1", sourceUpdatedAt: 100 };
    updateAvailable = true;
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
      try {
        await act(async () => {
          root.render(createElement(OpenDesignControl, { theme: testTheme, root: "/snapshot-project", part: "unified", onChanged() {} }));
          await new Promise<void>((r) => setTimeout(r, 15));
        });
        assert.equal(byId("factory-open-design-sync")?.textContent, "Update available — Sync");
        assert.equal(container.querySelector('[data-modal-title="Import from Open Design"]'), null);
        await act(async () => {
          byId("factory-open-design-change")!.click();
          await new Promise<void>((r) => setTimeout(r, 15));
        });
        assert.ok(container.querySelector('[data-modal-title="Import from Open Design"]'), "picker modal mounts when picking is true");
      } finally { await act(() => root.unmount()); }
    });
  } finally { g.__factoryClientRpc = prior; }
});

test("FactoryShell GitHub Publish modal stays open on error and closes on retry success", async () => {
  const { FactoryShell } = await load("plugin/client/factory/shell.tsx", "web");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");

  const view = {
    ...modelPickerFixture,
    machineLanes: modelPickerFixture.lanes,
    hasProjectLaneOverride: false,
    panel: modelPanelFixture(),
    project: { root: "/tmp/retry-widget", slug: "retry-widget", missingRoot: false },
    kpis: { running: 0, needsHuman: 0 },
    companionTools: [],
    corePlugin: {},
    vault: {},
    skillHub: { skillPacksExplicit: false, projectPacks: [] },
    daemonError: null,
  };
  let origin: { remoteUrl: string; slug: string; visibility: "public" | "private"; defaultBranch: string } | null = null;
  let shouldFail = true;
  const makeSettings = () => ({
    project: "retry-widget",
    projectRoot: "/tmp/retry-widget",
    mode: "off" as const,
    branch: null,
    resolvedBranch: origin ? "main" : null,
    defaultBranch: origin ? "main" : null,
    branchCandidates: ["main"],
    updatedAt: null,
    pendingRequest: null,
    origin,
    gh: { installed: true, authenticated: true, user: "octo" },
    lastRelease: null,
  });

  const g = globalThis as Record<string, any>, prior = g.__factoryClientRpc;
  g.__factoryClientRpc = async (method: string, input: any) => {
    if (method === "factory.snapshot") return { ok: true, view };
    if (method === "factory.self.update.status") return { ok: true, current: "0.23.1", latest: "0.23.1", updateAvailable: false };
    if (method === "factory.release.settings.read") return { ok: true, settings: makeSettings() };
    if (method === "factory.github.publish.preflight") {
      return {
        ok: true, project: "retry-widget", projectRoot: "/tmp/retry-widget", originPresent: false,
        gh: { installed: true, authenticated: true, user: "octo" },
        owners: ["octo"], defaultOwner: "octo", defaultName: "retry-widget",
        sensitiveFiles: [], hasUncommittedChanges: false, commitHistoryNotScannedNote: "",
      };
    }
    if (method === "factory.github.publish") {
      if (shouldFail) return { ok: false, code: "repo-exists", error: "Repository octo/retry-widget already exists." };
      origin = { remoteUrl: "https://github.com/octo/retry-widget.git", slug: `${input.owner}/${input.name}`, visibility: input.visibility, defaultBranch: "main" };
      return { ok: true, slug: origin.slug, remoteUrl: origin.remoteUrl, visibility: origin.visibility, url: `https://github.com/${origin.slug}`, settings: makeSettings() };
    }
    return { ok: true };
  };

  try {
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
      try {
        await act(() => root.render(createElement(FactoryShell, { theme: testTheme, dir: "/tmp/retry-widget", layout: { compact: false, platform: "web" } })));
        await act(() => byId("factory-tab-project")!.click());
        await act(() => byId("factory-panel-github-publish-open")!.click());
        assert.ok(byId("factory-panel-github-publish"));

        await act(() => byId("factory-panel-github-publish-submit")!.click());
        const modalAfterError = byId("factory-panel-github-publish");
        assert.ok(modalAfterError, "modal stays open when publish returns false / error");
        assert.match(modalAfterError.querySelector('[data-testid="factory-panel-release-feedback"]')?.textContent ?? "", /already exists/);

        shouldFail = false;
        await act(() => byId("factory-panel-github-publish-submit")!.click());
        assert.equal(byId("factory-panel-github-publish"), null, "modal closes after retry succeeds");
        assert.match(byId("factory-panel-release-feedback")?.textContent ?? "", /Published octo\/retry-widget \(private\)/);
      } finally { await act(() => root.unmount()); }
    });
  } finally { g.__factoryClientRpc = prior; }
});

test("Wave 3b: iOS and Android render Needs-you Setup Proposal read-only with zero buttons, Desktop hint, and zero setup_proposal RPCs", async () => {
  const { FactoryShell } = await load("plugin/client/factory/shell.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");

  for (const platform of ["ios", "android"] as const) {
    for (const status of ["pending", "applying", "failed"] as const) {
      const panel = modelPanelFixture();
      panel.needsYou = [
        {
          key: "setup-proposal:prop-mobile",
          kind: "setup-proposal",
          title: status === "failed" ? "Setup Proposal failed" : status === "applying" ? "Applying Setup Proposal…" : "Setup Proposal awaiting approval",
          detail: "Enable mobile store staging and GitHub helper MCP.",
          action: { kind: "setup-proposal", label: status === "failed" ? "Retry" : status === "applying" ? "Applying…" : "Approve & Apply" },
          setupProposal: {
            id: "prop-mobile",
            actionsHash: "hash-mobile",
            status,
            reason: "Enable mobile store staging and GitHub helper MCP.",
            actions: [
              { label: "Install factory-release-lab", status: status === "failed" ? "done" : "pending" },
              { label: "Enable GitHub Helper MCP", machineWide: true, status: status === "failed" ? "failed" : "pending", ...(status === "failed" ? { error: "auth error" } : {}) },
            ],
            warnings: ["Missing Vault keys: ASC .p8"],
          },
        },
      ];
      const view = {
        ...modelPickerFixture,
        panel,
        project: { root: "/project", slug: "my-app", missingRoot: false },
        kpis: { running: 0, needsHuman: 1 },
        companionTools: [],
        corePlugin: {},
        vault: {},
        skillHub: { projectPacks: [] },
        daemonError: null,
      };
      const calls: Array<{ method: string; input: unknown }> = [];
      const g = globalThis as Record<string, any>;
      const prior = g.__factoryClientRpc;
      g.__factoryClientRpc = async (method: string, input: unknown) => {
        calls.push({ method, input });
        if (method === "factory.self.update.status") return { ok: true, current: "0.23.1", latest: "0.23.1", updateAvailable: false };
        if (method === "factory.snapshot") return { ok: true, view };
        return { ok: true };
      };
      try {
        await mountUnderNativeWindow(async (createRoot, container, act) => {
          const root = createRoot(container);
          try {
            await act(() => root.render(createElement(FactoryShell, { key: `${platform}-${status}`, theme: testTheme, dir: "/project", layout: { compact: true, platform } })));
            const card = container.querySelector('[data-testid="factory-setup-proposal"]') as HTMLElement | null;
            assert.ok(card, `${platform} (${status}) renders factory-setup-proposal`);
            assert.equal(card.querySelectorAll("button").length, 0, `${platform} (${status}) renders zero buttons inside Setup Proposal`);
            for (const hook of [
              "factory-setup-proposal-approve",
              "factory-setup-proposal-decline",
              "factory-setup-proposal-retry",
              "factory-setup-proposal-dismiss",
            ]) {
              assert.equal(container.querySelector(`[data-testid="${hook}"]`), null, `${platform} (${status}) omits ${hook}`);
            }
            assert.match(card.textContent ?? "", /Approve on Paseo Desktop\./);
            assert.match(card.textContent ?? "", /Enable mobile store staging and GitHub helper MCP\./);
            assert.ok(card.querySelector('[data-testid="factory-setup-proposal-action-0"]'));
            assert.match(card.textContent ?? "", /machine-wide/);
            assert.ok(card.querySelector('[data-testid="factory-setup-proposal-warning"]'));
            assert.equal(calls.some((c) => c.method.startsWith("factory.setup_proposal.")), false, `${platform} (${status}) dispatches zero setup_proposal RPCs`);
          } finally {
            await act(() => root.unmount());
          }
        });
      } finally {
        g.__factoryClientRpc = prior;
      }
    }
  }
});

test("NowRunningSection and StoreReleaseStepper mount cleanly on RN-like mobile window without DOM APIs", async () => {
  const { ProjectPanel } = await load("plugin/client/factory/project-panel.tsx");
  const { createElement } = await import("react");
  const theme = { colors: { surface0: "#fff", surface1: "#f5f5f5", surface2: "#eee", foreground: "#111", foregroundMuted: "#555", accent: "#35a", border: "#ccc", statusSuccess: "#272", statusWarning: "#860", statusDanger: "#a33" } };
  const seatDefaults = { lane: { provider: "pi", model: "glm-5.3", scope: "machine" }, pendingLane: null, markTokens: 128000, allowedActions: ["switch-model"] };
  const now = Date.now();
  const panel = {
    handoffs: [], profile: { active: null, list: [], modified: false }, defaultWorker: null,
    isProject: true,
    name: "goal-partner",
    summary: "Store release running (Ph 3–6 · GH Actions) · nothing needs you",
    needsYou: [],
    activity: {
      kind: "store-release",
      headline: "Staging v1.2.0 (Android, iOS) · Ph 3–6 · GH Actions",
      detail: "Running on GitHub Actions",
      tone: "normal",
      sinceAt: new Date(now - 120_000).toISOString(),
      updatedAt: new Date(now - 30_000).toISOString(),
      storeReleaseRun: {
        id: "rel-rn-1",
        playbook: "stage-release",
        status: "running",
        platforms: ["android", "ios"],
        createdAt: new Date(now - 120_000).toISOString(),
        updatedAt: new Date(now - 30_000).toISOString(),
        completedAt: null,
        error: null,
        failure: null,
        executionTarget: "github-actions",
        versionName: "1.2.0",
        phases: [
          { id: "phase-1-discovery", label: "Discovery", state: "green", startedAt: null, finishedAt: null, durationMs: 3000 },
          { id: "phase-3-e2e-and-screenshots", label: "E2E", state: "waiting-async", startedAt: null, finishedAt: null, durationMs: null },
        ],
      },
      storeReleaseHole: null,
    },
    seats: {
      supervisor: { ...seatDefaults, role: "supervisor", vacant: false, agentId: "sup-1", statusLabel: "idle", tone: "normal", model: "glm-5.3", hint: null, context: null, handoff: null },
      lead: { ...seatDefaults, role: "lead", vacant: false, agentId: "lead-1", statusLabel: "idle", tone: "normal", model: "glm-5.3", hint: null, context: null, handoff: null },
      peers: [],
      supervisorCandidates: [],
    },
    openDesign: null,
    onboarding: null,
  };
  const html = await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    goNative();
    await act(() => root.render(createElement(ProjectPanel, {
      theme, panel, mobile: true, now, daemonError: null,
      actions: { openAgent() {}, installPrerequisites() {}, handoffStart() {}, handoffReplaceNow() {}, handoffCancel() {}, handoffRetry() {}, viewHandover() {}, startSupervisor() {}, syncOpenDesign() {}, adoptSupervisor() {}, busy: false },
    })));
    const markup = container.innerHTML;
    await act(() => root.unmount());
    return markup;
  });
  assert.match(html, /data-testid="factory-panel-now-running"/);
  assert.match(html, /data-testid="factory-panel-now-running-stepper"/);
  assert.match(html, /Discovery/);
});

test("ADR 0080 Wave 5: ProjectHelperMcps mounts cleanly under RN-like nativeWindow on Mobile with zero buttons", async () => {
  const { ProjectPanel } = await load("plugin/client/factory/project-panel.tsx");
  const { createElement } = await import("react");
  const theme = { colors: { surface0: "#fff", surface1: "#f5f5f5", surface2: "#eee", foreground: "#111", foregroundMuted: "#555", accent: "#35a", border: "#ccc", statusSuccess: "#272", statusWarning: "#860", statusDanger: "#a33" } };
  const seatDefaults = { lane: { provider: "pi", model: "glm-5.3", scope: "machine" }, pendingLane: null, markTokens: 128000, allowedActions: ["switch-model"] };
  const panel = {
    handoffs: [], profile: { active: null, list: [], modified: false }, defaultWorker: null,
    isProject: true, name: "demo-app", summary: "Lead idle", needsYou: [],
    seats: {
      supervisor: { ...seatDefaults, role: "supervisor", vacant: false, agentId: "sup-1", statusLabel: "idle", tone: "normal", model: "glm-5.3", hint: null, context: null, handoff: null },
      lead: { ...seatDefaults, role: "lead", vacant: false, agentId: "lead-1", statusLabel: "idle", tone: "normal", model: "glm-5.3", hint: null, context: null, handoff: null },
      peers: [], supervisorCandidates: [],
    },
    openDesign: null, onboarding: null,
  };
  const html = await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    goNative();
    await act(() => root.render(createElement(ProjectPanel, {
      theme, panel, mobile: true, width: 390, now: Date.now(), daemonError: null,
      actions: {
        openAgent() {}, installPrerequisites() {}, handoffStart() {}, handoffReplaceNow() {},
        handoffCancel() {}, handoffRetry() {}, viewHandover() {}, startSupervisor() {},
        syncOpenDesign() {}, adoptSupervisor() {},
        setProjectHelperMcp() {}, resetProjectHelperMcps() {}, approveRepoHelperMcp() {},
        busy: false,
      },
      initialUi: { tab: "project" },
      projectHelperMcpsExplicit: true,
      projectHelperMcps: [
        { name: "exa", transport: "http", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true },
        { name: "repo-db", transport: "stdio", origin: "repo", enabled: false, machineEnabled: false, status: "approval_required", trustState: "approval_required", repoSha256: "a".repeat(64), sourceFile: ".mcp.json", readOnlySafe: false },
      ],
    })));
    const markup = container.innerHTML;
    await act(() => root.unmount());
    return markup;
  });
  const { JSDOM } = (await import(["jsdom"].join(""))) as { JSDOM: new (html: string) => { window: any } };
  const parsedDom = new JSDOM(`<!doctype html><div>${html}</div>`);
  const card = parsedDom.window.document.querySelector('[data-testid="project-helper-mcps-card"]');
  assert.ok(card, "project-helper-mcps-card must render under nativeWindow");
  assert.ok(card.querySelector('[data-testid="project-helper-mcp-row-exa"]'));
  assert.ok(card.querySelector('[data-testid="project-helper-mcp-row-repo-db"]'));
  assert.equal(card.querySelectorAll("button").length, 0);
  parsedDom.window.close();
});

test("ADR 0080 Wave 6: Desktop FactoryShell dispatches factory.helper_mcps.* RPCs, surfaces errors & ignores empty summaries; Mobile keeps zero buttons & zero RPCs", async () => {
  const { FactoryShell: DesktopShell } = await load("plugin/client/factory/shell.tsx", "web");
  const { FactoryShell: MobileShell } = await load("plugin/client/factory/shell.tsx", "ios");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const sha = "a".repeat(64);
  const panel = modelPanelFixture();

  const makeView = (explicit: boolean, supaEnabled: boolean, repoTrusted: boolean) => ({
    ...modelPickerFixture,
    panel,
    project: { root: "/project", slug: "my-app", missingRoot: false },
    kpis: { running: 0, needsHuman: 0 },
    companionTools: [],
    corePlugin: {},
    vault: {},
    skillHub: { projectPacks: [], skillPacksExplicit: false },
    daemonError: null,
    projectHelperMcpsExplicit: explicit,
    projectHelperMcps: [
      { name: "supabase", transport: "http", origin: "stack", enabled: supaEnabled, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: false },
      { name: "local-db", transport: "stdio", origin: "repo", enabled: repoTrusted, machineEnabled: false, status: repoTrusted ? "connected" : "approval_required", trustState: repoTrusted ? "trusted" : "approval_required", repoSha256: sha, sourceFile: ".mcp.json", readOnlySafe: false },
    ],
  });

  const globals = globalThis as Record<string, any>;
  const priorRpc = globals.__factoryClientRpc;
  const priorErrors = globals.__factoryClientErrors;
  const priorToasts = globals.__factoryClientToasts;

  const calls: Array<{ method: string; input: any }> = [];
  const errors: string[] = [];
  const toasts: string[] = [];
  let explicit = false;
  let supaEnabled = false;
  let repoTrusted = false;
  let failMode: "none" | "refuse" | "reject" | "empty-summary" = "none";

  globals.__factoryClientErrors = errors;
  globals.__factoryClientToasts = toasts;
  globals.__factoryClientRpc = async (method: string, input: any) => {
    calls.push({ method, input });
    if (method === "factory.snapshot") return { ok: true, view: makeView(explicit, supaEnabled, repoTrusted) };
    if (method === "factory.self.update.status") return { ok: true, current: "0.17.0", latest: "0.17.0", updateAvailable: false };
    if (method === "factory.helper_mcps.set_project") {
      if (failMode === "reject") throw new Error("Socket closed");
      if (failMode === "refuse") return { ok: false, code: "helper-mcp-machine-disabled", error: "Disabled on machine" };
      explicit = true;
      supaEnabled = input.enabled;
      return failMode === "empty-summary" ? { ok: true, summary: "" } : { ok: true, summary: "Updated supabase" };
    }
    if (method === "factory.helper_mcps.approve_repo") {
      repoTrusted = true;
      return { ok: true, summary: "Approved local-db" };
    }
    if (method === "factory.helper_mcps.reset_project") {
      explicit = false;
      supaEnabled = false;
      return { ok: true, summary: "" };
    }
    return { ok: true };
  };

  try {
    // 1. Desktop flow
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      const click = async (id: string) => {
        const el = container.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;
        assert.ok(el, id);
        await act(() => el.click());
      };
      try {
        await act(() => root.render(createElement(DesktopShell, { theme: testTheme, dir: "/project", layout: { compact: false, platform: "web" } })));
        await click("factory-tab-project");

        await click("project-helper-mcp-toggle-supabase");
        assert.deepEqual(calls.find((c) => c.method === "factory.helper_mcps.set_project")?.input, { projectRoot: "/project", name: "supabase", enabled: true });
        assert.ok(toasts.some((m) => /Updated supabase/.test(m)));

        await click("project-helper-mcp-approve-local-db");
        assert.deepEqual(calls.find((c) => c.method === "factory.helper_mcps.approve_repo")?.input, { projectRoot: "/project", name: "local-db", sha256: sha });
        assert.equal(container.querySelector('[data-testid="project-helper-mcp-approve-local-db"]'), null);

        // Blank summary emits zero extra success toasts
        const toastCountBeforeReset = toasts.length;
        await click("project-helper-mcps-reset-btn");
        assert.deepEqual(calls.find((c) => c.method === "factory.helper_mcps.reset_project")?.input, { projectRoot: "/project" });
        assert.equal(toasts.length, toastCountBeforeReset, "empty summary emits no blank toast");
        assert.equal(container.querySelector('[data-testid="project-helper-mcps-reset-btn"]'), null);

        // Refusal & rejection surface toast.error and clear busy
        failMode = "refuse";
        await click("project-helper-mcp-toggle-supabase");
        assert.ok(errors.some((m) => /Disabled on machine/.test(m)));
        assert.equal((container.querySelector('[data-testid="project-helper-mcp-toggle-supabase"]') as HTMLButtonElement).disabled, false);

        failMode = "reject";
        const snapsBeforeReject = calls.filter((c) => c.method === "factory.snapshot").length;
        await click("project-helper-mcp-toggle-supabase");
        assert.ok(errors.some((m) => /Socket closed/.test(m)));
        assert.equal((container.querySelector('[data-testid="project-helper-mcp-toggle-supabase"]') as HTMLButtonElement).disabled, false);
        assert.ok(calls.filter((c) => c.method === "factory.snapshot").length > snapsBeforeReject);
      } finally {
        await act(() => root.unmount());
      }
    });

    // 2. Mobile under goNative(): zero buttons and zero factory.helper_mcps.* calls
    const findByTestId = (node: Element | null, id: string): HTMLElement | null => {
      if (!node) return null;
      if (node.getAttribute("data-testid") === id) return node as HTMLElement;
      for (const child of Array.from(node.children)) {
        const hit = findByTestId(child, id);
        if (hit) return hit;
      }
      return null;
    };
    for (const platform of ["ios", "android"] as const) {
      calls.length = 0;
      explicit = true;
      repoTrusted = false;
      const { FactoryShell: PlatformShell } = await load("plugin/client/factory/shell.tsx", platform);
      const markup = await mountUnderNativeWindow(async (createRoot, container, act) => {
        const root = createRoot(container);
        goNative();
        try {
          await act(() => root.render(createElement(PlatformShell, { theme: testTheme, dir: "/project", layout: { compact: true, platform } })));
          const projectTab = findByTestId(container, "factory-tab-project");
          assert.ok(projectTab, `${platform} renders Project tab`);
          await act(() => projectTab!.click());
          return container.innerHTML;
        } finally {
          await act(() => root.unmount());
        }
      });
      const { JSDOM } = (await import(["jsdom"].join(""))) as { JSDOM: new (html: string) => { window: any } };
      const parsedDom = new JSDOM(`<!doctype html><div>${markup}</div>`);
      const card = parsedDom.window.document.querySelector('[data-testid="project-helper-mcps-card"]');
      assert.ok(card, `${platform} mounts project-helper-mcps-card`);
      assert.equal(card!.querySelectorAll("button").length, 0, `${platform} renders zero buttons`);
      assert.ok(parsedDom.window.document.querySelector('[data-testid="project-helper-mcps-repo-agy-note"]'), `${platform} shows Repo MCP lazy note read-only`);
      assert.equal(parsedDom.window.document.querySelector('[data-testid="project-helper-mcp-toggle-supabase"]'), null);
      assert.equal(parsedDom.window.document.querySelector('[data-testid="project-helper-mcp-approve-local-db"]'), null);
      assert.equal(parsedDom.window.document.querySelector('[data-testid="project-helper-mcps-reset-btn"]'), null);
      assert.equal(calls.some((c) => c.method.startsWith("factory.helper_mcps.")), false);
      parsedDom.window.close();
    }
    void MobileShell;
  } finally {
    globals.__factoryClientRpc = priorRpc;
    globals.__factoryClientErrors = priorErrors;
    globals.__factoryClientToasts = priorToasts;
  }
});

test("Wave 4 mobile safety: Helper MCP Code Mode / Passthrough badges and unsupported OS sandbox warning render under goNative() with zero buttons", async () => {
  const { ProjectPanel } = await load("plugin/client/factory/project-panel.tsx");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");
  const markup = await mountUnderNativeWindow(async (createRoot, container, act) => {
    const root = createRoot(container);
    goNative();
    try {
      await act(() =>
        root.render(
          createElement(ProjectPanel, {
            theme: testTheme,
            panel: modelPanelFixture(),
            mobile: true,
            now: Date.now(),
            daemonError: null,
            initialUi: { tab: "project" },
            projectHelperMcpsExplicit: false,
            osSandbox: { supported: false, kind: "none", detail: "No OS sandbox available" },
            projectHelperMcps: [
              { name: "supabase", transport: "http", transportMode: "codemode", origin: "stack", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: false, readOnlyAccess: "curated" },
              { name: "open-design", transport: "stdio", transportMode: "passthrough", origin: "universal", enabled: true, machineEnabled: true, status: "connected", trustState: "n/a", readOnlySafe: true, readOnlyAccess: "full" },
            ],
            actions: { ...modelPanelActions },
          }),
        ),
      );
      return container.innerHTML;
    } finally {
      await act(() => root.unmount());
    }
  });
  const { JSDOM } = (await import(["jsdom"].join(""))) as { JSDOM: new (html: string) => { window: any } };
  const parsedDom = new JSDOM(`<!doctype html><div>${markup}</div>`);
  try {
    const card = parsedDom.window.document.querySelector('[data-testid="project-helper-mcps-card"]');
    assert.ok(card, "project-helper-mcps-card renders on mobile");
    assert.equal(card!.querySelectorAll("button").length, 0, "zero <button> elements when badges and sandbox warning render on mobile");
    const warning = parsedDom.window.document.querySelector('[data-testid="project-helper-mcps-sandbox-warning"]');
    assert.ok(warning, "sandbox warning banner renders on mobile");
    assert.match(warning!.textContent ?? "", /No OS sandbox available/);
    assert.equal(parsedDom.window.document.querySelector('[data-testid="project-helper-mcp-mode-supabase"]')?.textContent, "Code Mode");
    assert.equal(parsedDom.window.document.querySelector('[data-testid="project-helper-mcp-mode-open-design"]')?.textContent, "Passthrough");
    assert.equal(parsedDom.window.document.querySelector('[data-testid="project-helper-mcp-readonly-supabase"]')?.textContent, "Read-only tools");
    assert.equal(parsedDom.window.document.querySelector('[data-testid="project-helper-mcp-readonly-open-design"]')?.textContent, "Read-only");
  } finally {
    parsedDom.window.close();
  }
});

test("ADR 0086: SeatDirectoryPopover adapts to Paseo 0.20 raw bounded canvas and directory/command openers prefer workspaceLayout with openPanel fallback", async () => {
  const { startSeatDirectory } = await load("plugin/client/factory/directory.tsx", "web");
  const { default: contribute } = await load("plugin/index.client.tsx", "web");
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");

  const buttons = new Map<string, any>();
  const headers: any[] = [];
  const layoutCalls: Array<{ workspaceId: string; target: unknown; options: unknown }> = [];
  const openPanelCalls: Array<{ id: string; options: unknown }> = [];
  let layoutError: unknown = null;

  const stop = startSeatDirectory({
    rpc: async () => ({
      ok: true,
      daemonError: null,
      projects: [{ slug: "app", root: "/project", workspaceId: "ws-root", needsYouCount: 0 }],
      seats: [
        {
          slug: "app",
          workspaceId: "ws-root",
          agentId: "lead-1",
          role: "lead",
          provider: "codex",
          model: "gpt-5",
          thinking: "high",
          lane: { provider: "codex", model: "gpt-5", thinking: "high" },
          quickSwitchModels: [],
          allowedActions: ["switch-model", "hand-off-now"],
          contextUsedTokens: null,
          markTokens: 128000,
          handoffState: null,
          task: null,
        },
        {
          slug: "app",
          workspaceId: "ws-wt",
          agentId: "peer-1",
          role: "peer",
          provider: "codex",
          model: "gpt-5",
          thinking: "high",
          lane: { provider: "codex", model: "gpt-5", thinking: "high" },
          quickSwitchModels: [],
          allowedActions: ["switch-model", "hand-off-now"],
          contextUsedTokens: null,
          markTokens: 200000,
          handoffState: null,
          task: "t-1",
        },
      ],
    }),
    addHeaderButton: ({ button }: any) => {
      headers.push(button);
      return { update() {}, remove() {} };
    },
    addComposerPill: ({ agentId, button }: any) => {
      buttons.set(agentId, button);
      return { update() {}, remove() {} };
    },
    workspaceLayout: (workspaceId: string) => ({
      open(target: unknown, options: unknown) {
        if (layoutError !== null) throw layoutError;
        layoutCalls.push({ workspaceId, target, options });
        return { tabId: "tab-1", paneId: "pane-1" };
      },
    }),
    openPanel: (id: string, options: unknown) => openPanelCalls.push({ id, options }),
  });

  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const pill = buttons.get("lead-1");
    assert.ok(pill);

    // 1. Popover raw canvas structure + non-web fallback View padding
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      try {
        await act(() => root.render(createElement(pill.behavior.Content, { theme: testTheme, layout: { platform: "web" }, close() {} })));
        const popover = container.querySelector('[data-testid="factory-pill-popover"]') as HTMLElement;
        assert.ok(popover, "popover renders");
        const outerStyle = JSON.parse(popover.getAttribute("data-style") ?? "{}");
        assert.equal(outerStyle.minWidth, 260);
        assert.equal(outerStyle.maxWidth, 340);
        assert.equal(outerStyle.flexShrink, 1);
        assert.equal(outerStyle.overflow, "hidden");
        assert.equal(outerStyle.padding, undefined, "padding moves inside ScrollView content wrapper");

        const scroll = popover.querySelector('[data-scrollview="true"]') as HTMLElement;
        assert.ok(scroll, "popover wraps body in ScrollView");
        assert.equal(JSON.parse(scroll.getAttribute("data-style") ?? "{}").flexShrink, 1);
        const inner = scroll.firstElementChild as HTMLElement;
        const innerStyle = JSON.parse(inner.getAttribute("data-style") ?? "{}");
        assert.equal(typeof innerStyle.padding, "number");
        assert.ok(innerStyle.padding > 0);
        assert.equal(typeof innerStyle.gap, "number");
        assert.ok(innerStyle.gap > 0);

        // Non-web fallback View has padding
        await act(() => root.render(createElement(pill.behavior.Content, { theme: testTheme, layout: { platform: "ios" }, close() {} })));
        const fallbackView = container.firstElementChild as HTMLElement;
        const fallbackStyle = JSON.parse(fallbackView.getAttribute("data-style") ?? "{}");
        assert.equal(typeof fallbackStyle.padding, "number");
        assert.ok(fallbackStyle.padding > 0);
      } finally {
        await act(() => root.unmount());
      }
    });

    // 2. Header button & same-workspace pill prefer workspaceLayout(id).open(..., { placement: { type: "focused" } }),
    //    whereas a cross-workspace Peer worktree pill routes through client.openPanel to switch workspaces
    headers[0].behavior.onPress();
    assert.deepEqual(layoutCalls, [
      { workspaceId: "ws-root", target: { panelId: "paseo-factory" }, options: { placement: { type: "focused" } } },
    ]);
    assert.deepEqual(openPanelCalls, []);

    const peerPill = buttons.get("peer-1");
    assert.ok(peerPill);
    await mountUnderNativeWindow(async (createRoot, container, act) => {
      const root = createRoot(container);
      try {
        // Same-workspace pill ("Other model…") uses workspaceLayout without openPanel
        await act(() => root.render(createElement(pill.behavior.Content, { theme: testTheme, layout: { platform: "web" }, close() {} })));
        await act(() => (container.querySelector('[data-testid="factory-pill-other-model"]') as HTMLElement).click());
        assert.equal(layoutCalls.length, 2, "same-workspace pill uses workspaceLayout");
        assert.equal(openPanelCalls.length, 0, "same-workspace pill does not call openPanel");

        // Cross-workspace Peer worktree pill ("Other model…") uses openPanel without workspaceLayout
        await act(() => root.render(createElement(peerPill.behavior.Content, { theme: testTheme, layout: { platform: "web" }, close() {} })));
        await act(() => (container.querySelector('[data-testid="factory-pill-other-model"]') as HTMLElement).click());
        assert.equal(layoutCalls.length, 2, "cross-workspace Peer pill does not call workspaceLayout");
        assert.deepEqual(openPanelCalls, [
          { id: "paseo-factory", options: { workspaceId: "ws-root", location: "workspace" } },
        ]);
      } finally {
        await act(() => root.unmount());
      }
    });
    openPanelCalls.length = 0;
    layoutCalls.length = 0;

    // 3. PluginWorkspaceUnavailableError falls back to client.openPanel
    const unavailable = new Error("unknown workspace");
    unavailable.name = "PluginWorkspaceUnavailableError";
    layoutError = unavailable;
    headers[0].behavior.onPress();
    assert.deepEqual(openPanelCalls, [
      { id: "paseo-factory", options: { workspaceId: "ws-root", location: "workspace" } },
    ]);

    // 4. Non-PluginWorkspaceUnavailableError errors rethrow
    layoutError = new Error("unexpected boom");
    assert.throws(() => headers[0].behavior.onPress(), /unexpected boom/);
  } finally {
    stop();
  }

  // 5. Command Center factory-open-panel prefers ctx.workspaceLayout and falls back to ctx.openPanel
  const cmdItems: any[] = [];
  const off = contribute({
    addWorkspacePanel: () => () => {},
    addSettingsScreen: () => () => {},
    addCommandCenterItem: (item: any) => {
      cmdItems.push(item);
      return () => {};
    },
    rpc: async () => ({ ok: true, daemonError: null, projects: [], seats: [] }),
    addHeaderButton: () => ({ update() {}, remove() {} }),
    addComposerPill: () => ({ update() {}, remove() {} }),
  } as any);
  try {
    const openCmd = cmdItems.find((item) => item.id === "factory-open-panel");
    assert.ok(openCmd);
    const ctxLayoutCalls: any[] = [];
    const ctxOpenPanelCalls: string[] = [];
    openCmd.onSelect({
      workspace: { id: "ws-cmd" },
      workspaceLayout: {
        open: (target: unknown, options: unknown) => {
          ctxLayoutCalls.push({ target, options });
          return { tabId: "t", paneId: "p" };
        },
      },
      openPanel: (id: string) => ctxOpenPanelCalls.push(id),
    });
    assert.deepEqual(ctxLayoutCalls, [{ target: { panelId: "paseo-factory" }, options: { placement: { type: "focused" } } }]);
    assert.equal(ctxOpenPanelCalls.length, 0);

    const err = new Error("missing");
    err.name = "PluginWorkspaceUnavailableError";
    openCmd.onSelect({
      workspace: { id: "ws-cmd" },
      workspaceLayout: {
        open: () => {
          throw err;
        },
      },
      openPanel: (id: string) => ctxOpenPanelCalls.push(id),
    });
    assert.deepEqual(ctxOpenPanelCalls, ["paseo-factory"]);
  } finally {
    off();
  }

  // 6. Whitespace-only workspaceId ("   ") falls back to openPanel without calling workspaceLayout
  const { openFactoryPanel } = await load("plugin/client/factory/open-panel.ts", "web");
  let wsLayoutCalled = 0;
  let wsFallbackCalled = 0;
  openFactoryPanel({
    workspaceId: "   ",
    workspaceLayout: () => {
      wsLayoutCalled++;
      return { open: () => ({ tabId: "t", paneId: "p" }) };
    },
    openPanel: () => {
      wsFallbackCalled++;
    },
  });
  assert.equal(wsLayoutCalled, 0, "workspace mode skips workspaceLayout for whitespace-only workspaceId");
  assert.equal(wsFallbackCalled, 1, "workspace mode falls back to openPanel for whitespace-only workspaceId");

  let globalLayoutCalled = 0;
  const globalFallbackCalls: Array<{ id: string; options: unknown }> = [];
  const globalNavCalls: unknown[] = [];
  openFactoryPanel({
    mode: "global",
    workspaceId: "   ",
    navigation: {
      openWorkspace: (input: unknown) => globalNavCalls.push(input),
    },
    workspaceLayout: () => {
      globalLayoutCalled++;
      return { open: () => ({ tabId: "t", paneId: "p" }) };
    },
    openPanel: (id: string, options: unknown) => globalFallbackCalls.push({ id, options }),
  });
  assert.equal(globalLayoutCalled, 0, "global mode skips workspaceLayout for whitespace-only workspaceId");
  assert.equal(globalNavCalls.length, 1);
  assert.deepEqual(globalFallbackCalls, [{ id: "paseo-factory", options: { workspaceId: "   ", location: "workspace" } }]);
});

test("ADR 0093 M3 mobile safety: SetupProposal visibility badges (PRIVATE / Verified PRIVATE) and yellow sensitive-file warning render read-only under RN-like window", async () => {
  const { testTheme } = await import("./client-markup.ts");
  const { createElement } = await import("react");

  const cases = [
    {
      name: "publish_github_private with sensitive-file warning",
      action: {
        label: 'Publish Private GitHub repo "owner/my-app"',
        machineWide: false,
        scope: "project-scoped",
        status: "pending",
        visibility: "PRIVATE",
      },
      warnings: [
        "Tracked sensitive file(s) will be pushed to the Private GitHub repo (.env). Review .gitignore or untrack them before approving if unintended.",
      ],
      expectedVisibility: "PRIVATE",
    },
    {
      name: "connect_github_origin with verified PRIVATE",
      action: {
        label: 'Connect Private GitHub origin "owner/my-app"',
        machineWide: false,
        scope: "project-scoped",
        status: "pending",
        visibility: "PRIVATE",
        visibilityVerified: true,
      },
      warnings: [],
      expectedVisibility: "Verified PRIVATE",
    },
  ] as const;

  for (const platform of ["ios", "android"] as const) {
    const { FactoryShell } = await load("plugin/client/factory/shell.tsx", platform);
    for (const tc of cases) {
      const panel = modelPanelFixture();
      panel.needsYou = [
        {
          key: `setup-proposal:prop-${platform}`,
          kind: "setup-proposal",
          title: "Setup Proposal awaiting approval",
          detail: "GitHub setup proposal.",
          action: { kind: "setup-proposal", label: "Approve & Apply" },
          setupProposal: {
            id: `prop-${platform}`,
            actionsHash: "hash-gh-mobile",
            status: "pending",
            reason: "GitHub setup proposal.",
            actions: [tc.action],
            warnings: [...tc.warnings],
          },
        },
      ];
      const view = {
        ...modelPickerFixture,
        panel,
        project: { root: "/project", slug: "my-app", missingRoot: false },
        kpis: { running: 0, needsHuman: 1 },
        companionTools: [],
        corePlugin: {},
        vault: {},
        skillHub: { projectPacks: [] },
        daemonError: null,
      };
      const calls: Array<{ method: string; input: unknown }> = [];
      const g = globalThis as Record<string, any>;
      const prior = g.__factoryClientRpc;
      g.__factoryClientRpc = async (method: string, input: unknown) => {
        calls.push({ method, input });
        if (method === "factory.self.update.status") return { ok: true, current: "0.23.1", latest: "0.23.1", updateAvailable: false };
        if (method === "factory.snapshot") return { ok: true, view };
        return { ok: true };
      };
      let markup = "";
      try {
        markup = await mountUnderNativeWindow(async (createRoot, container, act) => {
          const root = createRoot(container);
          goNative();
          try {
            await act(() =>
              root.render(
                createElement(FactoryShell, {
                  key: `${platform}-${tc.expectedVisibility}`,
                  theme: testTheme,
                  dir: "/project",
                  layout: { compact: true, platform },
                }),
              ),
            );
            return container.innerHTML;
          } finally {
            await act(() => root.unmount());
          }
        });
      } finally {
        g.__factoryClientRpc = prior;
      }

      const { JSDOM } = (await import(["jsdom"].join(""))) as { JSDOM: new (html: string) => { window: any } };
      const parsedDom = new JSDOM(`<!doctype html><div>${markup}</div>`);
      try {
        const card = parsedDom.window.document.querySelector('[data-testid="factory-setup-proposal"]') as HTMLElement | null;
        assert.ok(card, `${platform} (${tc.name}) renders Setup Proposal`);
        assert.equal(card.querySelectorAll("button").length, 0, `${platform} (${tc.name}) renders zero buttons`);
        const visBadge = card.querySelector('[data-testid="factory-setup-proposal-action-0-visibility"]') as HTMLElement | null;
        assert.ok(visBadge, `${platform} (${tc.name}) renders visibility badge`);
        assert.equal(visBadge.textContent, tc.expectedVisibility);
        const badgeStyle = visBadge.getAttribute("data-style") ?? "";
        assert.ok(badgeStyle.includes("#337e58"), `${platform} (${tc.name}) visibility badge uses ok green`);
        const warningEl = card.querySelector('[data-testid="factory-setup-proposal-warning"]') as HTMLElement | null;
        if (tc.warnings.length > 0) {
          assert.ok(warningEl, `${platform} (${tc.name}) renders sensitive-file warning`);
          assert.match(warningEl.textContent ?? "", /Tracked sensitive file\(s\) will be pushed to the Private GitHub repo/);
          const warnStyle = warningEl.getAttribute("data-style") ?? "";
          assert.ok(warnStyle.includes("#8f6802"), `${platform} (${tc.name}) warning uses wait yellow`);
        } else {
          assert.equal(warningEl, null);
        }
        assert.match(card.textContent ?? "", /Approve on Paseo Desktop\./);
        assert.equal(calls.some((c) => c.method.startsWith("factory.setup_proposal.")), false);
      } finally {
        parsedDom.window.close();
      }
    }
  }
});
