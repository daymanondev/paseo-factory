/**
 * Ticket 01 (`store-assets-approval` bridge):
 * - Desktop `StoreReleaseCard` renders Open Asset Studio (`testID="factory-store-release-open-studio"`),
 *   rawShots / candidatesFound / locales summary, `github-actions` auto-commit/push/wakeup note, and no Resume button.
 * - Mobile `StoreReleaseCard` and `NeedsYou` stay strictly read-only (`"Approve in Store Asset Studio on Paseo Desktop."`).
 * - `isSafeStudioUrl` admits `https://` and loopback/RFC1918/Tailscale `http://host:port` URLs, rejecting public `http://` and unsafe schemes.
 * - `ProjectPanel` `NeedsYou` supports primary and secondary `open-asset-studio` actions on Desktop.
 * - `FactoryShell` wires `storeReleaseStudioOpen` RPC -> `openExternalUrl` and suppresses `onOpenAssetStudio` on Mobile.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadClientModule, testTheme } from "./client-markup.ts";
import { repoRoot } from "./helpers.ts";
import type { PanelView, StoreReleaseView } from "../plugin/shared/view.ts";

function makeStoreRelease(overrides: Partial<StoreReleaseView> = {}): StoreReleaseView {
  return {
    project: "demo-mobile",
    projectRoot: "/repo/demo-mobile",
    mode: "on-request",
    updatedAt: "2026-12-14T00:02:00Z",
    pendingRequest: null,
    vault: {
      ascKey: true,
      appleTeamId: true,
      gplayJson: true,
      androidKeystore: "vault",
    },
    platforms: ["android", "ios"],
    isMobile: true,
    runner: {
      installed: true,
      enabled: true,
      status: "running",
      path: "/usr/local/bin/release-lab",
      binPath: "/usr/local/bin/release-lab",
    },
    lastRun: {
      id: "run-studio-1",
      playbook: "staging",
      status: "paused-hole",
      platforms: ["android", "ios"],
      createdAt: "2026-12-14T00:00:00Z",
      updatedAt: "2026-12-14T00:02:00Z",
      completedAt: null,
      error: null,
      failure: null,
      executionTarget: "github-actions",
    },
    activeHole: {
      runId: "run-studio-1",
      phase: "prepare-day0-kit",
      kind: "store-assets-approval",
      pausedAt: "2026-12-14T00:02:00Z",
      executionTarget: "github-actions",
      rawShots: ["home.png", "settings.png"],
      candidatesFound: 5,
      locales: ["en-US", "ja-JP"],
      studioUrl: "http://127.0.0.1:4177/?run=run-studio-1",
      studioCommandHint: "release-lab studio --project /repo --run run-studio-1",
      openStudio: true,
    },
    ...overrides,
  };
}

function makePanel(storeRelease: StoreReleaseView): PanelView {
  const hole = storeRelease.activeHole;
  return {
    usage: null,
    handoffs: [],
    profile: {
      configured: true,
      harness: "pi",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      label: "Pi",
    } as unknown as PanelView["profile"],
    defaultWorker: null,
    isProject: true,
    name: "demo-mobile",
    summary: "Store asset studio paused",
    needsYou: hole
      ? [
          {
            key: "store-release:run-studio-1",
            kind: "store-release-hole",
            title: "Store Asset Studio approval needed",
            detail: "Approve selected icon, screenshots, and localization in Store Asset Studio.",
            at: "2026-12-14T00:02:00Z",
            action: {
              kind: "open-asset-studio",
              label: "Open Asset Studio",
              runId: "run-studio-1",
            },
          },
        ]
      : [],
    seats: null,
    openDesign: null,
    onboarding: null,
    gateQueue: [],
    activity: null,
    product: null,
  } as unknown as PanelView;
}

test("isSafeStudioUrl admits HTTPS and loopback/LAN/Tailscale HTTP URLs while rejecting public HTTP and unsafe schemes", async () => {
  const mod = await loadClientModule("plugin/client/factory/store-release-card.tsx");
  assert.equal(mod.isSafeStudioUrl("http://127.0.0.1:4177/?run=1"), true);
  assert.equal(mod.isSafeStudioUrl("http://localhost:4177/"), true);
  assert.equal(mod.isSafeStudioUrl("http://[::1]:4177/"), true);
  assert.equal(mod.isSafeStudioUrl("http://192.168.1.40:4177/"), true);
  assert.equal(mod.isSafeStudioUrl("http://100.88.1.2:4177/"), true);
  assert.equal(mod.isSafeStudioUrl("https://studio.example/run"), true);
  assert.equal(mod.isSafeStudioUrl("http://8.8.8.8:4177/"), false);
  assert.equal(mod.isSafeStudioUrl("http://evil.example:4177/"), false);
  assert.equal(mod.isSafeStudioUrl("http://127.0.0.1/no-port"), false);
  assert.equal(mod.isSafeStudioUrl("javascript:alert(1)"), false);
  assert.equal(mod.isSafeStudioUrl("file:///etc/passwd"), false);
  assert.equal(mod.isSafeStudioUrl("data:text/html,hi"), false);
  assert.equal(mod.isSafeStudioUrl(""), false);
});

test("StoreReleaseCard Desktop vs Mobile renders store-assets-approval hole parity without a Resume button", async () => {
  const { StoreReleaseCard } = await loadClientModule("plugin/client/factory/store-release-card.tsx");
  const storeRelease = makeStoreRelease();

  const desktopHtml = renderToStaticMarkup(
    createElement(StoreReleaseCard, {
      theme: testTheme,
      storeRelease,
      mobile: false,
      now: Date.parse("2026-12-14T00:03:00Z"),
      wide: true,
      actions: { openAssetStudio: () => {} },
    }),
  );

  assert.match(desktopHtml, /data-testid="factory-store-release-open-studio"/);
  assert.match(desktopHtml, /Open Asset Studio/);
  assert.match(desktopHtml, /Assets: 2 raw shots · 5 candidates · locales: en-US, ja-JP/);
  assert.match(desktopHtml, /Raw shots: home\.png, settings\.png/);
  assert.match(desktopHtml, /data-testid="factory-store-release-studio-gh-note"[^>]*>GitHub Actions: approving in Store Asset Studio auto-commits, pushes, and wakes Supervisor to resume\./i);
  assert.match(desktopHtml, /Resolve in Supervisor chat or Release Lab\./);
  assert.doesNotMatch(desktopHtml, />Resume</);

  const mobileHtml = renderToStaticMarkup(
    createElement(StoreReleaseCard, {
      theme: testTheme,
      storeRelease,
      mobile: true,
      now: Date.parse("2026-12-14T00:03:00Z"),
      wide: false,
      actions: { openAssetStudio: () => {} },
    }),
  );

  assert.match(mobileHtml, /data-testid="factory-store-release-open-studio-mobile-hint"/);
  assert.match(mobileHtml, /Approve in Store Asset Studio on Paseo Desktop\./);
  assert.doesNotMatch(mobileHtml, /data-testid="factory-store-release-open-studio"/);
  assert.doesNotMatch(mobileHtml, />Open Asset Studio</);
  assert.doesNotMatch(mobileHtml, />Resume</);
});

test("StoreReleaseCard refuses unsafe studioUrl when openAssetStudio callback is omitted", async () => {
  const { StoreReleaseCard } = await loadClientModule("plugin/client/factory/store-release-card.tsx");
  const base = makeStoreRelease();
  const unsafe = makeStoreRelease({
    activeHole: {
      ...base.activeHole!,
      studioUrl: "http://evil.example:4177/steal",
    },
  });

  const html = renderToStaticMarkup(
    createElement(StoreReleaseCard, {
      theme: testTheme,
      storeRelease: unsafe,
      mobile: false,
      now: Date.parse("2026-12-14T00:03:00Z"),
      onOpenUrl: () => {},
    }),
  );
  // Button is disabled when handleOpenStudio is undefined (unsafe URL blocked)
  assert.match(html, /<button[^>]*disabled=""[^>]*data-testid="factory-store-release-open-studio"/);
});

test("ProjectPanel NeedsYou renders primary and secondary open-asset-studio on Desktop and read-only hint on Mobile", async () => {
  const { ProjectPanel } = await loadClientModule("plugin/client/factory/project-panel.tsx");
  const storeRelease = makeStoreRelease();
  const noopActions = {
    openSeat: () => {},
    openAgent: () => {},
    startSeat: () => {},
    stopSeat: () => {},
    resetSeat: () => {},
    createSupervisor: () => {},
    clearSupervisor: () => {},
    copyBootstrap: () => {},
    approveGate: () => {},
    rejectGate: () => {},
    openPeerSession: () => {},
    openPeerChanges: () => {},
    openReleaseSettings: () => {},
  };

  // Primary open-asset-studio (no live seat)
  const panelPrimary = makePanel(storeRelease);
  const desktopPrimary = renderToStaticMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: panelPrimary,
      mobile: false,
      now: Date.parse("2026-12-14T00:03:00Z"),
      width: 1000,
      actions: noopActions,
      onOpenAssetStudio: () => {},
    }),
  );
  assert.match(desktopPrimary, /data-testid="factory-panel-needs-you-action-store-release:run-studio-1"/);
  assert.match(desktopPrimary, /Open Asset Studio/);

  // Secondary open-asset-studio beside primary Open Supervisor (live seat)
  const panelSecondary: PanelView = {
    ...panelPrimary,
    needsYou: [
      {
        ...panelPrimary.needsYou[0]!,
        action: { kind: "open-agent", label: "Open Supervisor", agentId: "sup-agent-1" },
        secondaryAction: { kind: "open-asset-studio", label: "Open Asset Studio", runId: "run-studio-1" },
      },
    ],
  };
  const desktopSecondary = renderToStaticMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: panelSecondary,
      mobile: false,
      now: Date.parse("2026-12-14T00:03:00Z"),
      width: 1000,
      actions: noopActions,
      onOpenAssetStudio: () => {},
    }),
  );
  assert.match(desktopSecondary, /data-testid="factory-panel-needs-you-action-store-release:run-studio-1"/);
  assert.match(desktopSecondary, /Open Supervisor/);
  assert.match(desktopSecondary, /data-testid="factory-panel-needs-you-studio-store-release:run-studio-1"/);
  assert.match(desktopSecondary, /Open Asset Studio/);

  // Mobile primary open-asset-studio stays strictly read-only
  const mobilePrimary = renderToStaticMarkup(
    createElement(ProjectPanel, {
      theme: testTheme,
      panel: panelPrimary,
      mobile: true,
      now: Date.parse("2026-12-14T00:03:00Z"),
      width: 390,
      actions: noopActions,
    }),
  );
  assert.match(mobilePrimary, /data-testid="factory-panel-needs-you-hint-store-release:run-studio-1"/);
  assert.match(mobilePrimary, /Approve in Store Asset Studio on Paseo Desktop\./);
  assert.doesNotMatch(mobilePrimary, /data-testid="factory-panel-needs-you-action-store-release:run-studio-1"/);
  assert.doesNotMatch(mobilePrimary, /data-testid="factory-panel-needs-you-studio-store-release:run-studio-1"/);
});

test("FactoryShell wires storeReleaseStudioOpen and storeReleaseAssetsPrep RPCs cleanly and suppresses Desktop controls on Mobile", () => {
  const shell = readFileSync(join(repoRoot, "plugin/client/factory/shell.tsx"), "utf8");
  assert.match(shell, /storeReleaseStudioOpen/);
  assert.match(shell, /useRpc\(storeReleaseStudioOpen\)/);
  assert.match(shell, /storeReleaseAssetsPrep/);
  assert.match(shell, /useRpc\(storeReleaseAssetsPrep\)/);
  assert.match(shell, /const openAssetStudio = async \(runId\?: string, tab\?: "brand" \| "screenshots"\): Promise<void> =>/);
  assert.match(shell, /const prepareStoreAssets = async \(\): Promise<void> =>/);
  assert.match(shell, /openExternalUrl\(reply\.url\)/);
  assert.match(shell, /\{\.\.\.\(mobile \? \{\} : \{ onOpenAssetStudio: openAssetStudio \}\)\}/);
});

test("StoreReleaseCard renders Assets badge and always-visible Desktop Prepare Store Assets + Asset Studio buttons (even when mode is off), while Mobile stays read-only", async () => {
  const { StoreReleaseCard } = await loadClientModule(
    "plugin/client/factory/store-release-card.tsx",
  );
  const now = Date.parse("2026-12-15T10:00:00Z");

  // 1. mode: "off", assetsStatus: "not-set", activeHole: null -> Desktop still shows Prepare Store Assets + Asset Studio
  const offNotSet = makeStoreRelease({ mode: "off", assetsStatus: "not-set", activeHole: null, lastRun: null });
  const offMarkup = renderToStaticMarkup(
    createElement(StoreReleaseCard, {
      theme: testTheme,
      storeRelease: offNotSet,
      mobile: false,
      now,
      actions: { prepareStoreAssets: () => {}, openAssetStudio: () => {} },
      onOpenReleaseLab: () => {},
    }),
  );
  assert.match(offMarkup, /data-testid="factory-panel-store-release-assets-badge"/);
  assert.match(offMarkup, /Assets · Not set/);
  assert.match(offMarkup, /data-testid="factory-panel-store-release-prepare-assets"/);
  assert.match(offMarkup, /Prepare Store Assets/);
  assert.match(offMarkup, /data-testid="factory-panel-store-release-open-studio"/);
  assert.match(offMarkup, /Asset Studio/);

  // 2. assetsStatus: "draft" -> Assets · Draft
  const draftMarkup = renderToStaticMarkup(
    createElement(StoreReleaseCard, {
      theme: testTheme,
      storeRelease: makeStoreRelease({ assetsStatus: "draft", activeHole: null }),
      mobile: false,
      now,
      actions: { prepareStoreAssets: () => {}, openAssetStudio: () => {} },
    }),
  );
  assert.match(draftMarkup, /Assets · Draft/);

  // 3. assetsStatus: "approved" -> Assets · Approved + Refresh Store Assets label
  const approvedMarkup = renderToStaticMarkup(
    createElement(StoreReleaseCard, {
      theme: testTheme,
      storeRelease: makeStoreRelease({ assetsStatus: "approved", activeHole: null }),
      mobile: false,
      now,
      actions: { prepareStoreAssets: () => {}, openAssetStudio: () => {} },
    }),
  );
  assert.match(approvedMarkup, /Assets · Approved/);
  assert.match(approvedMarkup, /Refresh Store Assets/);

  // 4. store-assets-approval Hole renders optional note
  const noteMarkup = renderToStaticMarkup(
    createElement(StoreReleaseCard, {
      theme: testTheme,
      storeRelease: makeStoreRelease({
        activeHole: {
          ...makeStoreRelease().activeHole!,
          recommendedTab: "brand",
          note: "No raw screenshots captured yet — review Brand & Icon first.",
        },
      }),
      mobile: false,
      now,
      actions: { prepareStoreAssets: () => {}, openAssetStudio: () => {} },
    }),
  );
  assert.match(noteMarkup, /data-testid="factory-store-release-studio-note"/);
  assert.match(noteMarkup, /review Brand &amp; Icon first/);

  // 5. Mobile stays strictly read-only (no Prepare Store Assets or Asset Studio buttons)
  const mobileOffMarkup = renderToStaticMarkup(
    createElement(StoreReleaseCard, {
      theme: testTheme,
      storeRelease: offNotSet,
      mobile: true,
      now,
    }),
  );
  assert.match(mobileOffMarkup, /Assets · Not set/);
  assert.doesNotMatch(mobileOffMarkup, /data-testid="factory-panel-store-release-prepare-assets"/);
  assert.doesNotMatch(mobileOffMarkup, /data-testid="factory-panel-store-release-open-studio"/);
});

test("StoreReleaseCard renders Execution target SegmentedControl + Hub caption on Desktop and stays read-only on mobile", async () => {
  const { StoreReleaseCard } = await loadClientModule(
    "plugin/client/factory/store-release-card.tsx",
  );
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const desktopMarkup = renderToStaticMarkup(
    createElement(StoreReleaseCard, {
      theme: testTheme,
      storeRelease: makeStoreRelease({
        executionTarget: "github-actions",
        remoteDispatchRepo: "daymanondev/release-lab-hub",
      }),
      mobile: false,
      now,
      actions: {
        setMode: () => {},
        setExecutionTarget: () => {},
      },
    }),
  );
  assert.match(desktopMarkup, /data-testid="factory-panel-store-release-target-badge"/);
  assert.match(desktopMarkup, /data-testid="factory-panel-store-release-target"/);
  assert.match(desktopMarkup, /data-testid="factory-panel-store-release-target-local"/);
  assert.match(desktopMarkup, /data-testid="factory-panel-store-release-target-github-actions"/);
  assert.match(desktopMarkup, /Remote runner via Hub: daymanondev\/release-lab-hub/);

  const mobileMarkup = renderToStaticMarkup(
    createElement(StoreReleaseCard, {
      theme: testTheme,
      storeRelease: makeStoreRelease({
        executionTarget: "github-actions",
        remoteDispatchRepo: "daymanondev/release-lab-hub",
      }),
      mobile: true,
      now,
      actions: { setExecutionTarget: () => {} },
    }),
  );
  assert.doesNotMatch(mobileMarkup, /data-testid="factory-panel-store-release-target-local"/);
  assert.doesNotMatch(mobileMarkup, /data-testid="factory-panel-store-release-target-github-actions"/);
});
