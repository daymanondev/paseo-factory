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
