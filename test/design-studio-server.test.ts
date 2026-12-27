import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { designStudioBundle, designStudioModel } from "../src/open-design/preview-bundle.ts";
import { designStudioHtml } from "../src/open-design/design-studio.ts";
import { previews, serveDesignStudio } from "../src/open-design/preview-server.ts";
import {
  defaultBrandStyleProfile,
  readBrandStyle,
  readDesignState,
  writeBrandStyle,
  writeDesignState,
} from "../src/design-studio/brand-style.ts";
import { commitDesignStudioFilesOnRoot } from "../src/workspace.ts";
import { createFactory } from "../plugin/server/core/factory.ts";
import { createSurfaceHandlers, type SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { resolveProject } from "../src/project.ts";

function initGitRepo(root: string): (...args: string[]) => string {
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(root, "README.md"), "# demo\n");
  git("add", "README.md");
  git("commit", "-qm", "initial");
  return git;
}

test("designStudioBundle works Factory-native without open-design-link.json and handles 0-screen Brand Kit", (t) => {
  const root = mkdtempSync(join(tmpdir(), "factory-ds-bundle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeBrandStyle(root, defaultBrandStyleProfile("bold-social", { source: "owner", locked: true }));
  const bundle = designStudioBundle(root, { canMutate: true });
  assert.equal(bundle.model.source, "factory-native");
  assert.equal(bundle.model.brandStyle?.archetype, "bold-social");
  assert.equal(bundle.model.screens.length, 0);
  assert.equal(bundle.model.canMutate, true);
  assert.match(bundle.studioHtml, /const canMutate=Boolean\(model\.canMutate&&\/\^https\?:\$\/\.test\(location\.protocol\)\)/);
});

test("serveDesignStudio supports brand-style, pins, approve, approved-snapshot, request-changes, discard-draft and fail-closed dirty tree", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "factory-ds-http-"));
  t.after(() => {
    const entry = previews.get(`${root}:studio`);
    entry?.server.close();
    previews.delete(`${root}:studio`);
    rmSync(root, { recursive: true, force: true });
  });
  const git = initGitRepo(root);
  mkdirSync(join(root, "design"), { recursive: true });
  writeFileSync(
    join(root, "design/design-manifest.json"),
    JSON.stringify({ screens: [{ id: "home", title: "Home", surface: "mobile" }] }),
  );
  writeFileSync(
    join(root, "design/index.html"),
    "<html><body><section data-screen='home'><h1>Original Home</h1></section></body></html>",
  );
  writeBrandStyle(root, defaultBrandStyleProfile("tactile-utility"));
  writeDesignState(root, {
    schemaVersion: 1,
    source: "factory-native",
    status: "draft",
    revision: 1,
    adoptionMode: "new",
  });
  const initCommit = commitDesignStudioFilesOnRoot(root, { commitMessage: "feat: initial design" });
  assert.equal(initCommit.ok, true);

  let approvedSha: string | undefined;
  let lastApproval: { commitSha?: string; screenCount: number } | undefined;
  let lastChangeReq: { note: string; pinCount: number } | undefined;
  const started = await serveDesignStudio(root, {
    getApprovedCommit: () => approvedSha,
    onApprove: (info) => {
      approvedSha = info.commitSha;
      lastApproval = { commitSha: info.commitSha, screenCount: info.screenCount };
    },
    onRequestChanges: (info) => {
      lastChangeReq = { note: info.note, pinCount: info.pins.length };
    },
  });
  const parsed = new URL(started.url);
  const token = parsed.searchParams.get("token")!;
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${parsed.origin}${path}?token=${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-studio-token": token },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  // Unauthorized without token
  const unauth = await fetch(`${parsed.origin}/api/state`);
  assert.equal(unauth.status, 403);

  // Save Brand Style
  const styleRes = await post("/api/brand-style", {
    archetype: "playful-gamified",
    locked: true,
    customNotes: "Chunky Duolingo energy",
  });
  assert.equal(styleRes.status, 200);
  assert.equal(readBrandStyle(root)?.archetype, "playful-gamified");
  assert.equal(readBrandStyle(root)?.locked, true);

  // Save coordinate Pin
  const pinRes = await post("/api/pins", {
    pins: [
      {
        id: "pin-1",
        screenId: "home",
        viewport: "mobile",
        state: "populated",
        xPct: 42.5,
        yPct: 61.2,
        note: "Make CTA button chunkier",
        createdAt: new Date().toISOString(),
      },
    ],
  });
  assert.equal(pinRes.status, 200);
  assert.equal(readDesignState(root)?.pins?.length, 1);

  // Fail-closed approve when unrelated file is dirty
  writeFileSync(join(root, "unrelated.txt"), "dirty\n");
  const dirtyApprove = await post("/api/approve", {});
  assert.equal(dirtyApprove.status, 409);
  assert.equal(dirtyApprove.json.code, "unrelated-dirty-files");
  rmSync(join(root, "unrelated.txt"));

  // Clean approve succeeds and records approvedSha
  const approveRes = await post("/api/approve", {});
  assert.equal(approveRes.status, 200);
  assert.ok(approvedSha);
  assert.equal(lastApproval?.screenCount, 1);
  assert.equal(readDesignState(root)?.status, "approved");

  // Feature update draft + Compare snapshot + Request Changes
  writeFileSync(
    join(root, "design/index.html"),
    "<html><body><section data-screen='home'><h1>Updated Home</h1></section><section data-screen='quests'><h1>Quests</h1></section></body></html>",
  );
  writeFileSync(
    join(root, "design/design-manifest.json"),
    JSON.stringify({
      screens: [
        { id: "home", title: "Home", surface: "mobile" },
        { id: "quests", title: "Quests", surface: "mobile" },
      ],
    }),
  );
  const stateRes = await fetch(`${parsed.origin}/api/state?token=${token}`);
  const stateJson = (await stateRes.json()) as { hasApprovedSnapshot: boolean };
  assert.equal(stateJson.hasApprovedSnapshot, true);

  const snapRes = await fetch(`${parsed.origin}/api/approved-snapshot?token=${token}`);
  assert.equal(snapRes.status, 200);
  const snapJson = (await snapRes.json()) as { ok: boolean; approvedCommit: string; studioHtml: string };
  assert.equal(snapJson.ok, true);
  assert.equal(snapJson.approvedCommit, approvedSha);
  const encodedOriginal = Buffer.from("<html><body><section data-screen='home'><h1>Original Home</h1></section></body></html>", "utf8").toString("base64");
  assert.ok(snapJson.studioHtml.includes(encodedOriginal));

  const reqRes = await post("/api/request-changes", {
    note: "Adjust quests badge spacing",
    activeScreen: "quests",
    pins: [
      {
        id: "pin-2",
        screenId: "quests",
        viewport: "mobile",
        state: "populated",
        xPct: 50,
        yPct: 30,
        note: "Increase top gap",
        createdAt: new Date().toISOString(),
      },
    ],
  });
  assert.equal(reqRes.status, 200);
  assert.equal(lastChangeReq?.note, "Adjust quests badge spacing");
  assert.equal(lastChangeReq?.pinCount, 1);

  // Discard Draft restores approved HTML cleanly
  const discardRes = await post("/api/discard-draft", {});
  assert.equal(discardRes.status, 200);
  assert.match(readFileSync(join(root, "design/index.html"), "utf8"), /Original Home/);
  assert.equal(readDesignState(root)?.status, "approved");
  assert.equal(git("status", "--porcelain"), "");
});

test("designStudioAdoptOpenDesign migrates legacy Open Design link cleanly into Factory-native design/", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "factory-ds-adopt-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "repo");
  const state = join(base, "state");
  mkdirSync(join(root, "design"), { recursive: true });
  initGitRepo(root);
  writeFileSync(
    join(root, "design/open-design-link.json"),
    JSON.stringify({
      projectId: "legacy-app",
      projectName: "Legacy App",
      directionId: "modern-minimal",
      sourceUpdatedAt: 1,
      syncedAt: "2026-11-01T00:00:00.000Z",
      digest: "abc123",
      screenCount: 1,
      files: ["index.html"],
    }),
  );
  writeFileSync(join(root, "design/index.html"), "<html><section data-screen='home'>Home</section></html>");
  writeFileSync(join(root, "design/styles.css"), ":root { --bg: #fafafa; --accent: #18181b; }");
  commitDesignStudioFilesOnRoot(root, { commitMessage: "chore: legacy open design" });

  const resolved = resolveProject(root);
  assert.ok(resolved.ok);
  const factory = createFactory({ stateDir: state });
  const surface = createSurfaceHandlers({ factory, stateDir: state, home: base, daemon: {} as SurfaceDaemonApi });

  const adopted = await surface.designStudioAdoptOpenDesign({ projectRoot: root, lockStyle: true });
  assert.equal(adopted.ok, true);
  assert.equal(existsSync(join(root, "design/open-design-link.json")), false);
  assert.equal(readBrandStyle(root)?.archetype, "minimal-modern");
  assert.equal(readBrandStyle(root)?.locked, true);
  assert.equal(readDesignState(root)?.source, "factory-native");
  assert.equal(readDesignState(root)?.adoptionMode, "open-design-adopt");
  assert.equal(readDesignState(root)?.status, "approved");

  const status = await surface.designStudioStatus({ projectRoot: root });
  assert.equal(status.ok, true);
  if (status.ok) {
    assert.equal(status.source, "factory-native");
    assert.equal(status.status, "approved");
    assert.equal(status.openDesignLink, null);
    assert.ok(status.approvedCommit);
  }
});

test("serveDesignStudio serves lightweight HTML + direct static assets + approved files + CORS /healthz + /api/prep", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "factory-ds-static-"));
  t.after(() => {
    const entry = previews.get(`${root}:studio`);
    entry?.server.close();
    previews.delete(`${root}:studio`);
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "design/tablet"), { recursive: true });
  const bigPng = Buffer.alloc(300 * 1024, 0x42);
  writeFileSync(join(root, "design/big.png"), bigPng);
  writeFileSync(join(root, "design/tablet/tokens.css"), ":root { --brand: #087f68; }\n");
  writeFileSync(
    join(root, "design/tablet.html"),
    "<html><body><h1>Tablet v1</h1><link rel='stylesheet' href='tablet/tokens.css'></body></html>",
  );
  writeFileSync(join(root, "design/index.html"), "<html><body><h1>Legacy Mobile</h1></body></html>");
  writeFileSync(join(root, "design/screens.html"), "<html><body><h1>Flow Board</h1></body></html>");
  writeFileSync(
    join(root, "design/design-manifest.json"),
    JSON.stringify({
      entries: { tabletApp: "tablet.html", flowBoard: "screens.html", preservedMobileApp: "index.html" },
      screens: [
        { id: "sell-menu-landscape", title: "Sell", group: "Sales", viewport: "1280x800", files: ["tablet.html"] },
      ],
    }),
  );
  writeBrandStyle(root, defaultBrandStyleProfile("tactile-utility"));
  writeDesignState(root, {
    schemaVersion: 1,
    source: "factory-native",
    status: "draft",
    revision: 1,
    adoptionMode: "new",
  });
  const initCommit = commitDesignStudioFilesOnRoot(root, { commitMessage: "feat: tablet v1" });
  assert.equal(initCommit.ok, true);

  let approvedSha: string | undefined;
  let lastPrep: { mode: string; brief?: string } | undefined;
  const started = await serveDesignStudio(root, {
    getApprovedCommit: () => approvedSha,
    onApprove: (info) => {
      approvedSha = info.commitSha;
    },
    onPrepDesign: (info) => {
      lastPrep = { mode: info.mode, brief: info.brief };
      return { ok: true, message: "Dispatched" };
    },
  });

  const parsed = new URL(started.url);
  const token = parsed.searchParams.get("token")!;

  // Lightweight HTML (< 100 KB, no embedded base64 assets)
  const indexRes = await fetch(started.url);
  assert.equal(indexRes.status, 200);
  const indexHtml = await indexRes.text();
  assert.ok(Buffer.byteLength(indexHtml) < 100 * 1024, `expected lightweight HTML, got ${Buffer.byteLength(indexHtml)}`);
  assert.ok(!indexHtml.includes(bigPng.subarray(0, 64).toString("base64")));

  // CORS /healthz + multi-entry metadata
  const optRes = await fetch(`${parsed.origin}/healthz`, { method: "OPTIONS" });
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get("access-control-allow-origin"), "*");

  const healthRes = await fetch(`${parsed.origin}/healthz?token=${token}`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get("access-control-allow-origin"), "*");
  const model = (await healthRes.json()) as {
    assetBase: string;
    defaultEntry: string;
    entries: string[];
    canPrep: boolean;
    screens: Array<{ id: string; entry?: string; viewport?: string }>;
  };
  assert.ok(model.assetBase?.startsWith("/a/"));
  assert.equal(model.defaultEntry, "tablet.html");
  assert.ok(model.entries.includes("tablet.html") && model.entries.includes("index.html"));
  assert.equal(model.canPrep, true);
  assert.equal(model.screens[0]?.entry, "tablet.html");
  assert.equal(model.screens[0]?.viewport, "1280x800");

  // Direct static asset serving (HTML bridge + CSP, CSS, big binary PNG)
  const tabletRes = await fetch(`${parsed.origin}${model.assetBase}/mockups/tablet.html`);
  assert.equal(tabletRes.status, 200);
  assert.match(tabletRes.headers.get("content-type") ?? "", /text\/html/);
  assert.match(tabletRes.headers.get("content-security-policy") ?? "", /script-src .*\/mockups\//);
  const tabletHtml = await tabletRes.text();
  assert.match(tabletHtml, /Tablet v1/);
  assert.match(tabletHtml, /scrum:set-state/);

  const cssRes = await fetch(`${parsed.origin}${model.assetBase}/mockups/tablet/tokens.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get("content-type") ?? "", /text\/css/);

  const pngRes = await fetch(`${parsed.origin}${model.assetBase}/mockups/big.png`);
  assert.equal(pngRes.status, 200);
  assert.match(pngRes.headers.get("content-type") ?? "", /image\/png/);
  const pngBuf = Buffer.from(await pngRes.arrayBuffer());
  assert.equal(pngBuf.length, bigPng.length);

  // Path traversal rejected
  const trav1 = await fetch(`${parsed.origin}${model.assetBase}/mockups/../README.md`);
  assert.ok(trav1.status === 403 || trav1.status === 404);
  const trav2 = await fetch(`${parsed.origin}${model.assetBase}/mockups/%2e%2e/README.md`);
  assert.ok(trav2.status === 403 || trav2.status === 404);

  // assetToken cannot access studio API or mutations
  const assetToken = model.assetBase.slice("/a/".length);
  const stateWithAsset = await fetch(`${parsed.origin}/api/state?token=${assetToken}`);
  assert.equal(stateWithAsset.status, 403);
  const approveWithAsset = await fetch(`${parsed.origin}/api/approve?token=${assetToken}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-studio-token": assetToken },
    body: "{}",
  });
  assert.equal(approveWithAsset.status, 403);

  // Approve baseline, mutate disk, verify /approved/ serves committed v1
  const approveRes = await fetch(`${parsed.origin}/api/approve?token=${token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-studio-token": token },
    body: "{}",
  });
  assert.equal(approveRes.status, 200);
  assert.ok(approvedSha);

  writeFileSync(join(root, "design/tablet.html"), "<html><body><h1>Tablet v2 Draft</h1></body></html>");
  const curTablet = await (await fetch(`${parsed.origin}${model.assetBase}/mockups/tablet.html`)).text();
  assert.match(curTablet, /Tablet v2 Draft/);
  const oldTablet = await (await fetch(`${parsed.origin}${model.assetBase}/approved/tablet.html`)).text();
  assert.match(oldTablet, /Tablet v1/);

  // POST /api/prep validates mode and invokes onPrepDesign
  const badPrep = await fetch(`${parsed.origin}/api/prep?token=${token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-studio-token": token },
    body: JSON.stringify({ mode: "invalid" }),
  });
  assert.equal(badPrep.status, 400);

  const okPrep = await fetch(`${parsed.origin}/api/prep?token=${token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-studio-token": token },
    body: JSON.stringify({ mode: "feature-update", brief: "Add loyalty card screen" }),
  });
  assert.equal(okPrep.status, 200);
  assert.deepEqual(lastPrep, { mode: "feature-update", brief: "Add loyalty card screen" });
});

test("designStudioModel detects solo-flow, live, and unrouted screenRouting and serves soloScreen bridge", async (t) => {
  const soloRoot = mkdtempSync(join(tmpdir(), "factory-ds-solo-"));
  const liveRoot = mkdtempSync(join(tmpdir(), "factory-ds-live-"));
  const unroutedRoot = mkdtempSync(join(tmpdir(), "factory-ds-unrouted-"));
  t.after(() => {
    const entry = previews.get(`${soloRoot}:studio`);
    entry?.server.close();
    previews.delete(`${soloRoot}:studio`);
    rmSync(soloRoot, { recursive: true, force: true });
    rmSync(liveRoot, { recursive: true, force: true });
    rmSync(unroutedRoot, { recursive: true, force: true });
  });

  // 1) Shared unrouted tablet.html + screens.html => solo-flow
  mkdirSync(join(soloRoot, "design/tablet"), { recursive: true });
  writeFileSync(join(soloRoot, "design/tablet/app.js"), "console.log('no routing here');\n");
  writeFileSync(join(soloRoot, "design/tablet.html"), "<html><body><script src='tablet/app.js'></script></body></html>");
  writeFileSync(join(soloRoot, "design/screens.html"), "<html><body><div data-screen='a'><div class='flow-frame-inner'>A</div></div></body></html>");
  writeFileSync(
    join(soloRoot, "design/design-manifest.json"),
    JSON.stringify({
      entries: { tabletApp: "tablet.html", flowBoard: "screens.html" },
      screens: [
        { id: "a", title: "Screen A", group: "Main", viewport: "1280x800", files: ["tablet.html"] },
        { id: "b", title: "Screen B", group: "Main", viewport: "1280x800", files: ["tablet.html"] },
      ],
    }),
  );
  const soloModel = designStudioModel(soloRoot);
  assert.equal(soloModel.screenRouting, "solo-flow");
  assert.equal(soloModel.screens[0]?.renderMode, "solo-flow");
  assert.equal(soloModel.screens[1]?.renderMode, "solo-flow");

  const started = await serveDesignStudio(soloRoot);
  const parsed = new URL(started.url);
  const soloHtmlRes = await fetch(`${parsed.origin}${soloModel.assetBase ? "" : "/api/state"}${parsed.search}`);
  assert.equal(soloHtmlRes.status, 200);
  const stateJson = (await (await fetch(`${parsed.origin}/api/state${parsed.search}`)).json()) as { assetBase: string };
  const screensRes = await fetch(`${parsed.origin}${stateJson.assetBase}/mockups/screens.html?soloScreen=a`);
  assert.equal(screensRes.status, 200);
  const screensHtml = await screensRes.text();
  assert.match(screensHtml, /route\.soloScreen/);
  assert.match(screensHtml, /factory-solo-root/);
  assert.match(screensHtml, /not found in Flow Board/);

  // 2) Shared entry with local script handling scrum:set-state => live
  mkdirSync(join(liveRoot, "design/app"), { recursive: true });
  writeFileSync(join(liveRoot, "design/app/router.js"), "window.addEventListener('message', e => { if (e.data?.type === 'scrum:set-state') render(e.data.screen); });");
  writeFileSync(join(liveRoot, "design/index.html"), "<html><body><script src='app/router.js'></script></body></html>");
  writeFileSync(
    join(liveRoot, "design/design-manifest.json"),
    JSON.stringify({
      screens: [
        { id: "home", title: "Home", files: ["index.html"] },
        { id: "settings", title: "Settings", files: ["index.html"] },
      ],
    }),
  );
  const liveModel = designStudioModel(liveRoot);
  assert.equal(liveModel.screenRouting, "live");
  assert.equal(liveModel.screens[0]?.renderMode, "live");
  assert.equal(liveModel.screens[1]?.renderMode, "live");

  // 3) Shared unrouted entry without screens.html => unrouted
  mkdirSync(join(unroutedRoot, "design"), { recursive: true });
  writeFileSync(join(unroutedRoot, "design/index.html"), "<html><body><h1>Static app</h1></body></html>");
  writeFileSync(
    join(unroutedRoot, "design/design-manifest.json"),
    JSON.stringify({
      screens: [
        { id: "home", title: "Home", files: ["index.html"] },
        { id: "settings", title: "Settings", files: ["index.html"] },
      ],
    }),
  );
  const unroutedModel = designStudioModel(unroutedRoot);
  assert.equal(unroutedModel.screenRouting, "unrouted");
  assert.equal(unroutedModel.screens[0]?.renderMode, "unrouted");
  assert.equal(unroutedModel.screens[1]?.renderMode, "unrouted");
});

test("designStudioHtml parses cleanly, stays compact, and provides Figma/Claude Design 3-column UI controls", () => {
  const html = designStudioHtml();
  assert.ok(Buffer.byteLength(html) < 100 * 1024, `expected < 100 KB, got ${Buffer.byteLength(html)}`);
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, "expected inline script");
  assert.doesNotThrow(() => new Function(match[1]));
  assert.match(html, /const canMutate=Boolean\(model\.canMutate&&\/\^https\?:\$\/\.test\(location\.protocol\)\)/);
  assert.match(html, /Screens &amp; Flows/);
  assert.match(html, /id="tool-select"/);
  assert.match(html, /id="tool-pan"/);
  assert.match(html, /id="tool-pin"/);
  assert.match(html, /id="zoom-menu"/);
  assert.match(html, /id="sidebar-left"/);
  assert.match(html, /id="sidebar-right"/);
  assert.match(html, /id="pin-popover"/);
  assert.match(html, /id="btn-approve-handoff"/);
  assert.match(html, /id="lead-thread"/);
  assert.match(html, /id="lead-status-pill"/);
  assert.match(html, /Flow Board/);
  assert.doesNotMatch(html, /data-decision|api\/decision|factory:studio-decision|factory:studio-result|X-Scrum-Preview-Token|Waive Gate|Review &amp; Decision/);
});
