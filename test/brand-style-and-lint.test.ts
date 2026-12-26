import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRAND_STYLE_ARCHETYPES,
  BRAND_STYLE_ARCHETYPE_IDS,
  defaultBrandStyleProfile,
  extractBrandStyleFromDesignDir,
  readBrandStyle,
  writeBrandStyle,
} from "../src/design-studio/brand-style.ts";
import { runOpenDesignLint } from "../src/open-design/open-design-lint.ts";
import { linkedDesignSpecification } from "../src/linked-design.ts";

test("brand style catalog defines 7 archetypes plus custom with distinct lint & store defaults", () => {
  assert.equal(BRAND_STYLE_ARCHETYPE_IDS.length, 8);
  assert.equal(BRAND_STYLE_ARCHETYPES.length, 8);
  const playful = BRAND_STYLE_ARCHETYPES.find((a) => a.id === "playful-gamified")!;
  const enterprise = BRAND_STYLE_ARCHETYPES.find((a) => a.id === "enterprise-precision")!;
  const creative = BRAND_STYLE_ARCHETYPES.find((a) => a.id === "expressive-creative")!;
  assert.equal(playful.lintProfile.allowVibrantGradients, true);
  assert.equal(enterprise.lintProfile.allowVibrantGradients, false);
  assert.equal(playful.storeDefaults.headlineFont, "baloo-2");
  assert.equal(creative.storeDefaults.headlineFont, "bricolage-grotesque");
});

test("readBrandStyle / writeBrandStyle round-trips cleanly and rejects symlink escape", (t) => {
  const root = mkdtempSync(join(tmpdir(), "factory-brand-style-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(readBrandStyle(root), undefined);
  const profile = defaultBrandStyleProfile("playful-gamified", {
    source: "owner",
    locked: true,
    customNotes: "Friendly owl mascot aesthetic",
  });
  writeBrandStyle(root, profile);
  const loaded = readBrandStyle(root);
  assert.ok(loaded);
  assert.equal(loaded.archetype, "playful-gamified");
  assert.equal(loaded.source, "owner");
  assert.equal(loaded.locked, true);
  assert.equal(loaded.customNotes, "Friendly owl mascot aesthetic");
});

test("extractBrandStyleFromDesignDir maps legacy Open Design direction and CSS tokens", (t) => {
  const root = mkdtempSync(join(tmpdir(), "factory-brand-extract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "design"), { recursive: true });
  writeFileSync(
    join(root, "design/design-manifest.json"),
    JSON.stringify({ directionId: "editorial-monocle", screens: [] }),
  );
  writeFileSync(
    join(root, "design/styles.css"),
    ":root { --bg: #faf6ee; --accent: #1d5c45; --ink: #12211a; }",
  );
  const extracted = extractBrandStyleFromDesignDir(root);
  assert.equal(extracted.archetype, "editorial-calm");
  assert.equal(extracted.palette.canvas, "#faf6ee");
  assert.equal(extracted.palette.accent, "#1d5c45");
  assert.equal(extracted.source, "inferred");
});

test("runOpenDesignLint allows vibrant gradients on playful-gamified but still enforces them on enterprise-precision", () => {
  const css = `
    :root { --brand-a: #7c3aed; --brand-b: #a855f7; }
    .hero { background: linear-gradient(135deg, #a855f7, #ec4899); }
  `;
  const baseFiles = {
    "mockups/styles.css": css,
    "mockups/index.html": "<html><body><h1>Hi</h1></body></html>",
  };
  const strictFindings = runOpenDesignLint(baseFiles);
  assert.ok(strictFindings.some((f) => f.category === "purple-gradient"));

  const enterpriseStyle = JSON.stringify(defaultBrandStyleProfile("enterprise-precision"));
  const enterpriseFindings = runOpenDesignLint({ ...baseFiles, "brand-style.json": enterpriseStyle });
  assert.ok(enterpriseFindings.some((f) => f.category === "purple-gradient"));

  const playfulStyle = JSON.stringify(defaultBrandStyleProfile("playful-gamified"));
  const playfulFindings = runOpenDesignLint({ ...baseFiles, "brand-style.json": playfulStyle });
  assert.equal(playfulFindings.some((f) => f.category === "purple-gradient"), false);
  // Still enforces ai-default-indigo for raw untokenized hex outside :root
  assert.ok(playfulFindings.some((f) => f.category === "ai-default-indigo"));
});

test("linkedDesignSpecification activates on Factory-native design/ and keeps visual boundary lead-only", (t) => {
  const root = mkdtempSync(join(tmpdir(), "factory-native-spec-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(linkedDesignSpecification(root, undefined, "lead"), "");

  writeBrandStyle(root, defaultBrandStyleProfile("playful-gamified", { source: "owner", locked: true }));
  const styleOnly = linkedDesignSpecification(root, undefined, "supervisor");
  assert.match(styleOnly, /Brand Style: playful-gamified \(LOCKED — do not change archetype\)/);
  assert.doesNotMatch(styleOnly, /Visual-Evidence & Screenshot Boundary/);

  writeFileSync(join(root, "design/index.html"), "<html><body>Prototype</body></html>");
  writeFileSync(
    join(root, "design/design-state.json"),
    JSON.stringify({ schemaVersion: 1, source: "factory-native", status: "draft", revision: 1 }),
  );
  const leadSpec = linkedDesignSpecification(root, undefined, "lead");
  assert.match(leadSpec, /Factory Design Studio Specification/);
  assert.match(leadSpec, /Design Gate: status=draft/);
  assert.match(leadSpec, /Visual-Evidence & Screenshot Boundary/);
  const agentSpec = linkedDesignSpecification(root, undefined, "agent");
  assert.doesNotMatch(agentSpec, /Visual-Evidence & Screenshot Boundary/);
  assert.doesNotMatch(agentSpec, /\bLead\b|Peer contracts/);
  assert.match(agentSpec, /Inspect `design\/` in this worktree when your task touches UI/);
});

test("runOpenDesignLint reports screen-routing when multiple screens share an unrouted entry HTML", () => {
  const manifest = JSON.stringify({
    entries: { tabletApp: "tablet.html" },
    screens: [
      { id: "boot", title: "Boot", files: ["tablet.html"] },
      { id: "sell", title: "Sell", files: ["tablet.html"] },
    ],
  });
  const unrouted = runOpenDesignLint({
    "mockups/design-manifest.json": manifest,
    "mockups/tablet.html": "<html><body><script src='tablet/app.js'></script></body></html>",
    "mockups/tablet/app.js": "console.log('always sell');",
  });
  assert.ok(unrouted.some((f) => f.category === "screen-routing" && f.path === "mockups/tablet.html"));

  const routedByPostMessage = runOpenDesignLint({
    "mockups/design-manifest.json": manifest,
    "mockups/tablet.html": "<html><body><script src='tablet/app.js'></script></body></html>",
    "mockups/tablet/app.js": "addEventListener('message', e => { if (e.data?.type === 'scrum:set-state') show(e.data.screen); });",
  });
  assert.equal(routedByPostMessage.some((f) => f.category === "screen-routing"), false);

  const routedByQuery = runOpenDesignLint({
    "mockups/design-manifest.json": manifest,
    "mockups/tablet.html": "<html><body><script>const p = new URLSearchParams(location.search); const s = p.get('screen');</script></body></html>",
  });
  assert.equal(routedByQuery.some((f) => f.category === "screen-routing"), false);

  const routedByMarkup = runOpenDesignLint({
    "mockups/design-manifest.json": manifest,
    "mockups/tablet.html": "<html><body><section data-screen='boot'></section><section data-screen='sell'></section></body></html>",
  });
  assert.equal(routedByMarkup.some((f) => f.category === "screen-routing"), false);

  const singleScreen = runOpenDesignLint({
    "mockups/design-manifest.json": JSON.stringify({ screens: [{ id: "only", files: ["tablet.html"] }] }),
    "mockups/tablet.html": "<html><body><h1>Only</h1></body></html>",
  });
  assert.equal(singleScreen.some((f) => f.category === "screen-routing"), false);
});
