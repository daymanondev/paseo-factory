import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadClientModule, testTheme } from "./client-markup.ts";

test("DispositionLanesSection renders all 5 roles, scout cap hint, override badge, and 429 fallback toggle", async () => {
  const mod = await loadClientModule("plugin/client/factory/disposition-lanes.tsx");
  const html = renderToStaticMarkup(
    createElement(mod.DispositionLanesSection, {
      theme: testTheme,
      dispositionLanes: {
        scout: "antigravity/gemini-helium:low",
      },
      fallbackToWorker: false,
      defaultWorkerLane: "codex/gpt-6.2-sol:high",
      modelView: {
        lanes: {
          supervisor: "antigravity/gemini-4-hydrogen:high",
          lead: "antigravity/gemini-4-hydrogen:high",
          worker: "codex/gpt-6.2-sol:high",
          watch: "pi/zcode/glm-5.3-flash",
          freshEyes: "pi/zcode/glm-5.3-flash",
        },
        providers: [],
        providersLoading: false,
      },
      onSetLane: () => true,
      onSetFallback: () => true,
    }),
  );

  assert.match(html, /factory-disposition-lanes/);
  for (const role of ["scout", "designer", "reviewer", "architect", "engineer"]) {
    assert.match(html, new RegExp(`factory-disposition-row-${role}`));
    assert.match(html, new RegExp(`factory-disposition-change-${role}`));
  }
  assert.match(html, /thinking capped at low\/medium/);
  assert.match(html, /antigravity\/gemini-helium:low/);
  assert.match(html, /factory-disposition-clear-scout/);
  assert.match(html, /Inherits Default worker/);
  assert.match(html, /factory-disposition-fallback-toggle/);
  assert.match(html, /Strict isolation/);
});
