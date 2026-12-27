/** Standalone Factory Design Studio chrome (Figma UI3 + Claude Design 3-column Canvas, Prototype, Design Kit, optional Flow Board). Artifact content enters via JSON and textContent only. */
export function designStudioHtml(): string {
  return String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Factory Design Studio</title>
<style>
:root{font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;color:#eef2f7;background:#0e1116;color-scheme:dark;--bg:#0e1116;--panel:#151a22;--panel-2:#1d2430;--panel-3:#262f3e;--line:#2a3342;--line-2:#394457;--text:#eef2f7;--muted:#8d9ab0;--accent:#38bdf8;--accent-bg:rgba(56,189,248,.14);--ok:#34d399;--warn:#fbbf24;--bad:#f87171;--shadow:0 16px 40px rgba(0,0,0,.5)}
*{box-sizing:border-box}
body{margin:0;height:100vh;display:flex;flex-direction:column;overflow:hidden;background:var(--bg);color:var(--text)}
::selection{background:var(--accent);color:#06121b}
button,select,textarea,input{font:inherit;color:inherit}
button,select,input[type=text],input[type=search]{background:var(--panel-2);border:1px solid var(--line-2);border-radius:7px;padding:5px 9px}
button,select{cursor:pointer}
button:hover,select:hover{background:var(--panel-3)}
button:focus-visible,select:focus-visible,textarea:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
button:disabled{opacity:.48;cursor:not-allowed}
button.ghost{background:transparent;border-color:transparent}
button.ghost:hover{background:var(--panel-2)}
button.primary{background:var(--accent);color:#06141f;border-color:var(--accent);font-weight:650}
button.primary:hover{background:#7dd3fc}
button.approve{background:var(--ok);color:#052418;border-color:var(--ok);font-weight:650}
button.approve:hover{background:#6ee7b7}
button.danger{background:#3a1b1f;border-color:#6d2b33;color:#fecaca}
button.danger:hover{background:#4d2228}
button.icon-btn{width:28px;height:28px;padding:0;display:inline-flex;align-items:center;justify-content:center;font-size:13px}
button[aria-pressed=true]{background:var(--accent-bg);border-color:var(--accent);color:#bae6fd;font-weight:600}
[hidden]{display:none!important}
.pill{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:650;border:1px solid var(--line-2);background:var(--panel-2);color:#d7e0eb;white-space:nowrap}
.pill.draft{background:#3a2b10;border-color:#8a6318;color:#fde68a}
.pill.approved,.pill.new{background:#0b3124;border-color:#1c7455;color:#a7f3d0}
.pill.modified{background:#3a2b10;border-color:#8a6318;color:#fde68a}
.pill.static{background:#1b2638;border-color:#36507a;color:#93c5fd}
.pill.pin{background:#44181d;border-color:#9e2a35;color:#fecaca}

/* Top Bar (48px) */
header.topbar{height:48px;flex:none;background:var(--panel);border-bottom:1px solid var(--line);padding:0 12px;display:flex;align-items:center;gap:10px;z-index:40}
.tb-left,.tb-right{display:flex;align-items:center;gap:8px;min-width:0}
.tb-left{flex:1 1 0;overflow:hidden}
.tb-right{flex:1 1 0;justify-content:flex-end}
.tb-title{font-size:13px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:220px}
.tb-meta{font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.seg{display:inline-flex;align-items:center;gap:2px;background:#0d1016;border:1px solid var(--line);border-radius:9px;padding:2px;flex:none}
.seg button{background:transparent;border:0;border-radius:7px;padding:4px 11px;font-size:12px;font-weight:550;color:var(--muted);white-space:nowrap}
.seg button:hover{color:var(--text);background:rgba(255,255,255,.04)}
.seg button[aria-pressed=true]{background:var(--panel-3);color:var(--text);font-weight:650}

/* Message & Warning Banners */
#message{padding:0 12px;font-size:12px;color:#fde68a;background:#201b10;border-bottom:0 solid var(--line);flex:none}
#message:not(:empty){padding:5px 12px;border-bottom-width:1px}
#routing-warning{padding:6px 12px;font-size:12px;color:#fecaca;background:#2d1519;border-bottom:1px solid #6b2931;display:flex;align-items:center;gap:8px;flex:none}

/* Main 3-Column Shell */
main.studio-shell{flex:1;min-height:0;display:flex;overflow:hidden;position:relative}
aside.sidebar-left{width:252px;flex:none;background:var(--panel);border-right:1px solid var(--line);display:flex;flex-direction:column;min-height:0;z-index:20}
aside.sidebar-right{width:312px;flex:none;background:var(--panel);border-left:1px solid var(--line);display:flex;flex-direction:column;min-height:0;z-index:20}
.side-head{padding:10px 10px 8px;border-bottom:1px solid var(--line);display:flex;flex-direction:column;gap:7px;flex:none}
.side-title-row{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
.side-scroll{flex:1;min-height:0;overflow:auto;padding:8px}
.search-input{width:100%;font-size:12px;padding:5px 8px;background:#0e1218;border-color:var(--line)}
.filter-chip{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--muted);cursor:pointer;user-select:none}
.nav-group{margin-bottom:8px}
.nav-group-head{width:100%;display:flex;align-items:center;gap:5px;padding:5px 6px;border:0;border-radius:6px;background:transparent;color:#c9d4e3;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;text-align:left}
.nav-group-head:hover{background:var(--panel-2)}
.nav-group-head .chev{width:12px;display:inline-block;text-align:center;color:var(--muted)}
.nav-group-head .name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nav-group-items{display:flex;flex-direction:column;gap:2px;margin-top:2px;padding-left:6px}
.nav-screen{width:100%;display:flex;align-items:center;gap:6px;padding:6px 8px;border:1px solid transparent;border-radius:7px;background:transparent;text-align:left;color:#dce5f0}
.nav-screen:hover{background:var(--panel-2)}
.nav-screen.selected{background:var(--accent-bg);border-color:rgba(56,189,248,.55);color:#fff}
.nav-screen-info{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.nav-screen-title{font-size:12px;font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nav-screen-sub{font-size:10.5px;color:var(--muted);display:flex;align-items:center;gap:5px}

/* Center Workspace */
#workspace{flex:1;min-width:0;position:relative;overflow:hidden;background:var(--bg)}
#canvas{height:100%;width:100%;overflow:hidden;position:relative;background-color:#0e1116;background-image:radial-gradient(#232b38 1px,transparent 1px);background-size:22px 22px;touch-action:none;cursor:default}
#canvas.tool-pan,#canvas.space-pan{cursor:grab}
#canvas.dragging{cursor:grabbing}
#canvas.tool-pin{cursor:crosshair}
#board{position:absolute;transform-origin:0 0;display:flex;flex-direction:column;gap:64px;padding:56px 56px 140px;width:max-content}
#board.multi-col{display:grid;grid-template-columns:repeat(2,max-content);align-items:start;gap:56px}

/* Figma-style Sections */
section.canvas-section{border:1px solid rgba(148,163,184,.2);background:rgba(21,26,34,.56);border-radius:18px;padding:24px 28px 28px;width:max-content}
.section-head{display:flex;align-items:center;gap:10px;margin-bottom:20px;cursor:pointer;user-select:none}
.section-head h2{margin:0;font-size:20px;font-weight:700;letter-spacing:-.01em;color:#e6edf6}
.section-grid{display:grid;gap:36px 32px;align-items:start}
.section-grid.cols-wide{grid-template-columns:repeat(2,max-content)}
.section-grid.cols-narrow{grid-template-columns:repeat(4,max-content)}
.section-grid.cols-1{grid-template-columns:max-content}
.section-grid.cols-2{grid-template-columns:repeat(2,max-content)}
.section-grid.cols-3{grid-template-columns:repeat(3,max-content)}
.section-grid.cols-4{grid-template-columns:repeat(4,max-content)}

/* Artboard Cards */
figure.artboard{margin:0;width:max-content;display:flex;flex-direction:column;gap:8px}
figcaption.ab-head{display:flex;align-items:center;gap:8px;padding:4px 6px;border-radius:8px;min-height:30px;max-width:100%}
figcaption.ab-head:hover{background:rgba(255,255,255,.04)}
.ab-title{font-size:13px;font-weight:650;color:#dce5f0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:420px}
.ab-vp{font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.ab-actions{margin-left:auto;display:flex;align-items:center;gap:4px;opacity:.72;transition:opacity .12s}
figure.artboard:hover .ab-actions,figure.artboard.selected .ab-actions{opacity:1}
.ab-actions button{font-size:11px;padding:2px 7px;border-radius:6px;background:var(--panel-2);border:1px solid var(--line-2)}
.ab-frame-wrap{position:relative;border-radius:14px;outline:2px solid transparent;outline-offset:4px;transition:outline-color .12s}
figure.artboard.selected .ab-frame-wrap{outline-color:var(--accent)}
figure.artboard.selected .ab-title{color:#7dd3fc}

/* Device Chrome */
.device{overflow:hidden;background:#fff;color:#18202d;box-shadow:0 20px 50px rgba(0,0,0,.55);width:max-content}
.phone{padding:8px;background:#0e1015;border:2px solid #4d5563;border-radius:46px}
.phone .device-content{border-radius:36px;overflow:hidden;position:relative}
.status-bar{height:30px;background:#fff;display:flex;align-items:center;justify-content:space-between;padding:0 22px;font-weight:650;font-size:12px}
.status-bar svg{width:58px;height:14px}
.home-bar{height:20px;background:#fff;display:flex;align-items:center;justify-content:center}
.home-bar:after{content:"";width:124px;height:4px;background:#111;border-radius:8px}
.browser{border-radius:12px;border:1px solid rgba(255,255,255,.12)}
.browser-bar{height:32px;display:flex;align-items:center;gap:6px;padding:0 12px;background:#dfe5ed}
.browser-bar i{width:9px;height:9px;background:#8d99ab;border-radius:50%}
.browser-bar span{background:#f5f7fa;border-radius:5px;margin-left:14px;padding:1px 18px;color:#4a5568;font-size:11px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
iframe{border:0;display:block;background:#fff}
#board iframe{pointer-events:none}

/* Inline Pin Stage & Markers */
.pin-stage{position:relative;display:inline-block}
.pin-overlay{position:absolute;inset:0;z-index:12;cursor:default;background:transparent}
#canvas.tool-pin .pin-overlay{cursor:crosshair;background:rgba(56,189,248,.05)}
.pin-marker{position:absolute;z-index:18;min-width:28px;height:28px;padding:0 6px;border-radius:999px;background:#ef4444;color:#fff;font-size:12px;font-weight:750;display:flex;align-items:center;justify-content:center;transform:translate(-50%,-50%) scale(var(--pin-inv,1));box-shadow:0 4px 12px rgba(0,0,0,.55);border:2px solid #fff;cursor:pointer}
.pin-marker:hover{background:#dc2626}
.pin-marker.resolved{background:#10b981}
.pin-marker.pulse{box-shadow:0 0 0 6px rgba(56,189,248,.5),0 4px 14px rgba(0,0,0,.6)}

/* Inline Pin Popover */
#pin-popover{position:fixed;z-index:80;width:276px;background:var(--panel);border:1px solid var(--accent);border-radius:11px;padding:10px;box-shadow:var(--shadow);display:flex;flex-direction:column;gap:8px}
#pin-popover textarea{min-height:66px;width:100%;background:#0e1218;border:1px solid var(--line-2);border-radius:7px;padding:7px;font-size:12px;resize:vertical}
.popover-meta{font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* Floating Bottom Dock (Figma UI3 style) */
.dock{position:absolute;left:50%;bottom:16px;transform:translateX(-50%);z-index:30;display:flex;align-items:center;gap:6px;padding:6px 8px;background:rgba(21,26,34,.94);backdrop-filter:blur(12px);border:1px solid var(--line-2);border-radius:13px;box-shadow:var(--shadow);max-width:calc(100% - 24px);flex-wrap:wrap;justify-content:center}
.dock-sep{width:1px;height:20px;background:var(--line);margin:0 2px}
.dock select{font-size:12px;padding:4px 7px;background:var(--panel-2);border-color:var(--line);border-radius:7px}
.dock button.tool{padding:5px 9px;font-size:12px;display:inline-flex;align-items:center;gap:4px;border-radius:7px}
.zoom-wrap{position:relative;display:inline-flex;align-items:center;gap:2px}
#zoom-btn{min-width:52px;font-variant-numeric:tabular-nums;font-size:12px;padding:4px 6px}
#zoom-menu{position:absolute;bottom:38px;right:0;min-width:168px;background:var(--panel);border:1px solid var(--line-2);border-radius:10px;padding:4px;box-shadow:var(--shadow);display:flex;flex-direction:column;gap:2px;z-index:50}
#zoom-menu button{display:flex;align-items:center;justify-content:space-between;background:transparent;border:0;border-radius:6px;padding:6px 8px;font-size:12px;text-align:left}
#zoom-menu button:hover{background:var(--panel-2)}
#zoom-menu kbd{font-size:10px;color:var(--muted);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}

/* Right Panel Tabs & Cards */
.rpanel-tabs{display:flex;border-bottom:1px solid var(--line);padding:6px 8px 0;gap:4px;flex:none}
.rpanel-tabs button{flex:1;background:transparent;border:0;border-bottom:2px solid transparent;border-radius:0;padding:6px 4px 8px;font-size:12px;font-weight:600;color:var(--muted)}
.rpanel-tabs button[aria-pressed=true]{background:transparent;color:var(--text);border-bottom-color:var(--accent)}
.rpanel-pane{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.lead-head{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:7px 10px;border-bottom:1px solid var(--line);flex:none}
.lead-thread{display:flex;flex-direction:column;gap:6px;padding:8px 10px;max-height:220px;overflow:auto;border-bottom:1px solid var(--line);flex:none}
.lead-msg{padding:6px 8px;border-radius:7px;font-size:11.5px;line-height:1.38;white-space:pre-wrap;word-break:break-word}
.lead-msg.owner{background:#1b2838;border:1px solid #2b435d;align-self:flex-end;max-width:94%}
.lead-msg.lead{background:var(--panel-2);border:1px solid var(--line);align-self:flex-start;max-width:96%}
.lead-msg.system{background:transparent;color:var(--muted);font-size:10.5px;padding:2px 4px;border-left:2px solid var(--line-2)}
.lead-msg-meta{font-size:10px;color:var(--muted);margin-bottom:2px;display:flex;gap:6px;align-items:center}
.pin-scope{display:flex;gap:4px;padding:8px 10px 4px;flex:none}
.pin-scope button{flex:1;font-size:11px;padding:4px 6px}
.pin-card{background:var(--panel-2);border:1px solid var(--line);border-radius:9px;padding:9px;display:flex;flex-direction:column;gap:5px;cursor:pointer}
.pin-card:hover{border-color:var(--line-2)}
.pin-card.active{border-color:var(--accent);background:rgba(56,189,248,.07)}
.pin-card-head{display:flex;align-items:center;gap:6px;font-size:11px;font-weight:650}
.pin-num{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:999px;background:#ef4444;color:#fff;font-size:10.5px;flex:none}
.pin-card-note{font-size:12.5px;color:#e6edf6;white-space:pre-wrap;word-break:break-word}
.pin-card-actions{display:flex;gap:5px;margin-top:2px}
.pin-card-actions button{font-size:11px;padding:2px 7px}
.feedback-composer{border-top:1px solid var(--line);padding:10px;background:var(--panel);display:flex;flex-direction:column;gap:7px;flex:none}
.feedback-composer textarea{width:100%;min-height:66px;background:#0e1218;border:1px solid var(--line-2);border-radius:8px;padding:8px;font-size:12px;resize:vertical}
.inspect-kv{display:grid;grid-template-columns:84px 1fr;gap:6px 8px;font-size:12px;padding:10px;background:var(--panel-2);border:1px solid var(--line);border-radius:9px}
.inspect-kv dt{color:var(--muted)}
.inspect-kv dd{margin:0;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}
.inspect-actions{display:flex;flex-direction:column;gap:6px;margin-top:10px}
.brand-mini{margin-top:12px;padding:10px;background:var(--panel-2);border:1px solid var(--line);border-radius:9px;display:flex;flex-direction:column;gap:6px}
.swatch-row{display:flex;gap:5px;align-items:center}
.dot{width:15px;height:15px;border-radius:999px;border:1px solid rgba(255,255,255,.22)}

/* Prototype, Flow Board, Design Kit */
#prototype{height:100%;overflow:hidden;padding:12px 16px 14px;display:flex;flex-direction:column;align-items:center;gap:10px}
#prototype.proto-actual{overflow:auto}
.proto-bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:center;background:var(--panel);border:1px solid var(--line);padding:8px 12px;border-radius:10px;flex:none}
.proto-stage{flex:1;min-height:0;width:100%;display:flex;align-items:center;justify-content:center;overflow:hidden;position:relative}
#prototype.proto-actual .proto-stage{overflow:visible;display:block;flex:none}
#prototype-focus{width:max-content;transform-origin:center center;flex:none}
#prototype.proto-actual #prototype-focus{margin:0 auto;transform:none!important}
#flow{height:100%;overflow:hidden;position:relative;touch-action:none;cursor:grab}
#flow.interact{overflow:auto;touch-action:auto;cursor:default}
#flow-bar{position:absolute;top:12px;right:14px;z-index:20;display:flex;gap:6px;background:rgba(21,26,34,.92);border:1px solid var(--line-2);border-radius:9px;padding:5px 7px;box-shadow:var(--shadow)}
#flow-content{width:100%;height:100%;position:relative;transform-origin:0 0}
#flow:not(.interact) #flow-content{position:absolute;width:4800px;height:3200px}
#flow-frame{width:100%;height:100%;pointer-events:none}
#flow.interact #flow-frame{pointer-events:auto}
#kit{height:100%;overflow:auto;padding:24px 32px;max-width:1180px;margin:auto}
#kit h2{margin:0 0 8px;font-size:19px}
#kit h3{font-size:12px;margin:22px 0 10px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
.archetype-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px}
.archetype-card{border:1px solid var(--line);background:var(--panel);border-radius:11px;padding:11px;display:flex;flex-direction:column;gap:5px;cursor:pointer;text-align:left}
.archetype-card:hover{border-color:#64748b}
.archetype-card.selected{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.style-controls{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:12px;padding:11px;background:var(--panel);border:1px solid var(--line);border-radius:10px}
.style-controls input[type=text]{flex:1;min-width:220px}
#swatches{display:flex;gap:10px;flex-wrap:wrap}
.swatch{width:136px;background:var(--panel);border-radius:8px;overflow:hidden;border:1px solid var(--line)}
.swatch i{display:block;height:56px}
.swatch span{display:block;padding:7px;font-size:11.5px}
.token-sample{border-bottom:1px solid var(--line);padding:8px 0;font-size:12.5px}
pre{white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--panel);padding:12px;border-radius:8px;border:1px solid var(--line)}
table{border-collapse:collapse;width:100%}
td,th{padding:7px 9px;border:1px solid var(--line);text-align:left;font-size:12px}
.muted{font-size:11.5px;color:var(--muted)}

/* Modals */
.modal-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.72);z-index:100;display:flex;align-items:center;justify-content:center;padding:24px}
.modal-box{background:var(--panel);border:1px solid var(--line-2);border-radius:13px;padding:16px;max-width:96vw;max-height:92vh;overflow:auto;display:flex;flex-direction:column;gap:12px;min-width:340px;box-shadow:var(--shadow)}
.compare-grid{display:flex;gap:22px;flex-wrap:wrap;justify-content:center}
.compare-col{display:flex;flex-direction:column;gap:8px;align-items:center}
.modal-box textarea{width:100%;min-height:76px;background:#0e1218;border:1px solid var(--line-2);border-radius:8px;padding:8px}
@media(max-width:1020px){aside.sidebar-left{position:absolute;left:0;top:0;bottom:0;box-shadow:var(--shadow)}aside.sidebar-right{position:absolute;right:0;top:0;bottom:0;box-shadow:var(--shadow)}.tb-meta{display:none}}
</style></head><body>
<header class="topbar">
  <div class="tb-left">
    <button id="btn-toggle-left" class="icon-btn ghost" title="Toggle screens panel ([)" aria-label="Toggle screens panel">◧</button>
    <span id="project-title" class="tb-title">Factory Design Studio</span>
    <span id="status-badge" class="pill">Loading</span>
    <span id="style-badge" class="pill" hidden></span>
    <span id="revision" class="tb-meta"></span>
  </div>
  <nav class="seg" aria-label="Workspace modes">
    <button data-tab="canvas" aria-pressed="true">Canvas</button>
    <button data-tab="prototype">▶ Prototype</button>
    <button data-tab="kit">Design Kit</button>
    <button data-tab="flow" id="nav-flow-btn" hidden>Flow Board</button>
  </nav>
  <div class="tb-right">
    <button id="btn-prep" hidden>Prepare / Update…</button>
    <button id="btn-discard-draft" class="danger" hidden>Discard Draft</button>
    <button id="btn-approve" hidden title="Lock approved snapshot without waking Supervisor">Approve</button>
    <button id="btn-approve-handoff" class="approve" hidden title="Approve and notify Supervisor to begin implementation">Approve &amp; Implement</button>
    <button id="btn-toggle-right" class="icon-btn ghost" title="Toggle feedback panel (])" aria-label="Toggle feedback panel">◨</button>
  </div>
</header>
<div id="message" role="status" aria-live="polite"></div>
<div id="routing-warning" hidden>
  <strong>⚠ Shared entry lacks screen routing:</strong>
  <span>Multiple screens point to the same HTML file without ?screen= or scrum:set-state handling, so artboards may look identical. Add screen routing or run Prepare / Update Design.</span>
</div>
<main class="studio-shell">
  <aside id="sidebar-left" class="sidebar-left" aria-label="Screens and flows">
    <div class="side-head">
      <div class="side-title-row">
        <span>Screens &amp; Flows</span>
        <span id="screen-count" class="pill">0</span>
      </div>
      <input id="screen-search" class="search-input" type="search" placeholder="Filter screens…">
      <label id="changed-filter-wrap" class="filter-chip" hidden><input id="changed-only" type="checkbox">Changed / New only</label>
    </div>
    <div id="screen-tree" class="side-scroll"></div>
  </aside>

  <div id="workspace">
    <section id="canvas" aria-label="Design Canvas">
      <div id="board"></div>
      <div class="dock" role="toolbar" aria-label="Canvas tools">
        <button id="tool-select" class="tool" aria-pressed="true" title="Select (V)">Select <span class="muted">V</span></button>
        <button id="tool-pan" class="tool" aria-pressed="false" title="Pan (H)">Pan <span class="muted">H</span></button>
        <button id="tool-pin" class="tool" aria-pressed="false" title="Pin Comment (C)">Pin <span class="muted">C</span></button>
        <span class="dock-sep"></span>
        <select id="state" aria-label="Screen state"></select>
        <select id="viewport" aria-label="Viewport mode">
          <option value="auto">Auto</option>
          <option value="both">Desktop + Mobile</option>
          <option value="desktop">Desktop 1280×800</option>
          <option value="tablet-landscape">Tablet L 1280×800</option>
          <option value="tablet">Tablet P 820×1180</option>
          <option value="mobile">Mobile 390×844</option>
        </select>
        <span class="dock-sep"></span>
        <button id="zoom-out" class="icon-btn ghost" aria-label="Zoom out">−</button>
        <div class="zoom-wrap">
          <button id="zoom-btn" aria-haspopup="menu" aria-expanded="false">100%</button>
          <div id="zoom-menu" role="menu" hidden>
            <button data-zoom-action="fit-all"><span>Fit all</span><kbd>⇧1</kbd></button>
            <button data-zoom-action="fit-selected"><span>Fit selected</span><kbd>⇧2</kbd></button>
            <button data-zoom-action="actual"><span>Zoom to 100%</span><kbd>⌘0</kbd></button>
            <button data-zoom-action="half"><span>Zoom to 50%</span><kbd></kbd></button>
          </div>
        </div>
        <button id="zoom-in" class="icon-btn ghost" aria-label="Zoom in">+</button>
      </div>
    </section>

    <section id="prototype" hidden aria-label="Playable Interactive Prototype">
      <div class="proto-bar">
        <label id="proto-entry-wrap" hidden>Entry <select id="proto-entry"></select></label>
        <label>Device <select id="proto-device"><option value="iphone">Mobile (iPhone)</option><option value="android">Mobile (Android)</option><option value="tablet-landscape">Tablet Landscape (1280×800)</option><option value="tablet">Tablet Portrait (820×1180)</option><option value="desktop">Desktop (1280×800)</option></select></label>
        <button id="proto-restart">↺ Restart</button>
        <button id="proto-fit" aria-pressed="true" title="Toggle fit to viewport vs 100%">Fit</button>
        <button id="proto-hotspots">Hotspots</button>
        <button id="proto-open-standalone">Open Standalone</button>
      </div>
      <div id="proto-stage" class="proto-stage"><div id="prototype-focus"></div></div>
    </section>

    <section id="kit" hidden aria-label="Brand Style and Design Kit">
      <h2>Brand Style &amp; Design System Kit</h2>
      <p class="muted" style="margin:0 0 14px">Choose a visual personality for both in-app UI and Store Asset Studio. Lock it when you want agents to follow this archetype strictly.</p>
      <div id="archetype-grid" class="archetype-grid"></div>
      <div class="style-controls">
        <label style="display:flex;gap:6px;align-items:center"><input id="style-lock" type="checkbox">Lock Brand Style</label>
        <input id="style-notes" type="text" placeholder="Optional custom notes (mascot, palette tweaks, tone…)">
        <button id="btn-save-style" class="primary" hidden>Save Brand Style</button>
      </div>
      <h3>Palette</h3><div id="swatches"></div>
      <h3>Typography</h3><div id="typography"></div>
      <h3>Spacing &amp; radius</h3><div id="spacing"></div>
      <h3>Component inventory</h3><pre id="components"></pre>
      <h3>Core Screens &amp; System States</h3><table id="matrix"></table>
      <details><summary>brand-style.json</summary><pre id="brand-json"></pre></details>
      <details><summary>DESIGN.md</summary><pre id="design"></pre></details>
      <details><summary>EXPERIENCE.md</summary><pre id="experience"></pre></details>
      <details><summary>design-manifest.json</summary><pre id="context"></pre></details>
    </section>

    <section id="flow" class="interact" hidden aria-label="Raw Flow Board">
      <div id="flow-bar">
        <button id="flow-mode-toggle" aria-pressed="false">Pan &amp; Zoom</button>
        <button id="flow-fit">Fit</button>
      </div>
      <div id="flow-content"><iframe id="flow-frame" title="User journeys flow board" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe></div>
    </section>
  </div>

  <aside id="sidebar-right" class="sidebar-right" aria-label="Feedback and Inspector">
    <div class="rpanel-tabs">
      <button id="rtab-feedback" aria-pressed="true">Design Lead <span id="nav-pin-count"></span></button>
      <button id="rtab-inspect" aria-pressed="false">Inspect</button>
    </div>
    <div id="rpane-feedback" class="rpanel-pane">
      <div class="lead-head">
        <span id="lead-status-pill" class="pill">Idle</span>
        <button id="btn-lead-stop" class="danger" hidden style="padding:2px 7px;font-size:11px">Stop</button>
      </div>
      <div id="lead-thread" class="lead-thread"></div>
      <div class="pin-scope">
        <button id="pin-scope-all" aria-pressed="true">All screens</button>
        <button id="pin-scope-sel" aria-pressed="false">This screen</button>
      </div>
      <div id="pin-list" class="side-scroll" style="display:flex;flex-direction:column;gap:7px"></div>
      <div class="feedback-composer">
        <textarea id="general-change-note" placeholder="Chat with Design Lead or describe pin changes… (⌘+Enter)"></textarea>
        <button id="btn-request-changes" class="primary" hidden>Send to Design Lead</button>
      </div>
    </div>
    <div id="rpane-inspect" class="rpanel-pane" hidden>
      <div id="inspect-body" class="side-scroll"></div>
    </div>
  </aside>
</main>

<div id="pin-popover" hidden>
  <div id="pin-popover-meta" class="popover-meta"></div>
  <textarea id="pin-popover-note" placeholder="What should change here? (⌘+Enter to save)"></textarea>
  <div style="display:flex;gap:6px;justify-content:flex-end">
    <button id="pin-popover-cancel">Cancel</button>
    <button id="pin-popover-save" class="primary">Add Pin</button>
  </div>
</div>

<div id="compare-modal" class="modal-backdrop" hidden>
  <div class="modal-box">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
      <strong id="compare-title">Compare vs Approved</strong>
      <button id="compare-close">Close</button>
    </div>
    <div class="compare-grid">
      <div class="compare-col"><span class="pill approved">Before (Approved)</span><div id="compare-before"></div></div>
      <div class="compare-col"><span class="pill draft">After (Current Draft)</span><div id="compare-after"></div></div>
    </div>
  </div>
</div>

<div id="changes-modal" class="modal-backdrop" hidden>
  <div class="modal-box" style="width:460px">
    <div style="display:flex;align-items:center;justify-content:space-between">
      <strong>Request Changes</strong>
      <button id="changes-close">Close</button>
    </div>
    <div id="changes-summary" class="muted"></div>
    <textarea id="changes-note" placeholder="Summarize what the designer should revise…"></textarea>
    <div style="display:flex;gap:8px;justify-content:flex-end">
      <button id="changes-cancel">Cancel</button>
      <button id="changes-submit" class="primary">Send to Supervisor</button>
    </div>
  </div>
</div>

<div id="prep-modal" class="modal-backdrop" hidden>
  <div class="modal-box" style="width:500px">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
      <strong>Prepare / Update Design</strong>
      <button id="prep-close">Close</button>
    </div>
    <div class="muted">Dispatch Supervisor → Lead → designer + reviewer to build or update your previewable prototype before coding.</div>
    <label style="display:flex;flex-direction:column;gap:4px">
      <span>Mode</span>
      <select id="prep-mode">
        <option value="new">New App/Web Design (0 → 1)</option>
        <option value="feature-update">Feature Update Preview</option>
        <option value="adopt-incremental">Adopt Existing App (Incremental)</option>
        <option value="adopt-full">Adopt Full Baseline</option>
      </select>
    </label>
    <label style="display:flex;flex-direction:column;gap:4px">
      <span>Design brief</span>
      <textarea id="prep-brief" placeholder="Describe the app, redesign, or new feature to preview…"></textarea>
    </label>
    <div style="display:flex;gap:8px;justify-content:flex-end">
      <button id="prep-cancel">Cancel</button>
      <button id="prep-submit" class="primary">Start Design Wave</button>
    </div>
  </div>
</div>

<script>
(async()=>{
'use strict';
const $=id=>document.getElementById(id), token=new URLSearchParams(location.search).get('token');
const endpoint=(path,params={})=>{if(window.__factoryBundle)return window.__factoryBundle.endpoint(path,params);const u=new URL(path,location.href);if(token)u.searchParams.set('token',token);Object.entries(params).forEach(([k,v])=>u.searchParams.set(k,v));return u.href};
const apiUrl=(path,params={})=>{const u=new URL(path,location.href);if(token)u.searchParams.set('token',token);Object.entries(params).forEach(([k,v])=>u.searchParams.set(k,v));return u.href};
const apiPost=async(path,body)=>{const headers={'Content-Type':'application/json'};if(token)headers['x-studio-token']=token;const r=await fetch(apiUrl(path),{method:'POST',headers,body:JSON.stringify(body)});const d=await r.json().catch(()=>({ok:false,message:'Invalid response'}));if(!r.ok||d.ok===false)throw Error(d.message||('Request failed: '+r.status));return d};
const mk=(tag,cls,content)=>{const el=document.createElement(tag);if(cls)el.className=cls;if(content!==undefined)el.textContent=content;return el};
const message=s=>{$('message').textContent=s};
const sizes={desktop:[1280,800],'tablet-landscape':[1280,800],tablet:[820,1180],mobile:[390,844]};
let model,zoom=.5,x=0,y=0,activeTab='canvas',tool='select',space=false,drag=null,animId=0;
let focusedScreen='',focusedViewport='mobile',selectedEntry='',protoDevice='',protoFit=true,selectedArchetype='';
let pins=[],pendingPin=null,activePinId='',pinScope='all',changedMap=new Map(),collapsedGroups=new Set(),searchQuery='',flowInteract=true,flowLoaded=false,leftOpen=true,rightOpen=true,rightTab='feedback';
try{const r=await fetch(endpoint('/api/state'));if(!r.ok)throw Error('Preview session unavailable');model=await r.json()}catch(e){message(e.message);return}
const mockupUrl=(entryPath,params={},approved=false)=>{
  const clean=String(entryPath||model.defaultEntry||'index.html').replace(/^\/+/,'');
  if(window.__factoryBundle)return window.__factoryBundle.endpoint(clean==='screens.html'?'/mockups/screens.html':'/mockup',params);
  if(model.assetBase){
    const u=new URL(model.assetBase+'/'+(approved?'approved':'mockups')+'/'+clean,location.href);
    Object.entries(params).forEach(([k,v])=>{if(v!==undefined&&v!==null&&v!=='')u.searchParams.set(k,String(v))});
    return u.href;
  }
  return endpoint('/mockups/'+clean,params);
};
pins=Array.isArray(model.pins)?[...model.pins]:[];
changedMap=new Map((model.changedScreens||[]).map(c=>[c.id,c.change]));
selectedArchetype=model.brandStyle?.archetype||'tactile-utility';
selectedEntry=model.defaultEntry||(model.entries&&model.entries[0])||'index.html';
const canMutate=Boolean(model.canMutate&&/^https?:$/.test(location.protocol));
const entryList=Array.isArray(model.entries)?model.entries:[];

function parseVp(vp){const m=/^(\d+)\s*x\s*(\d+)$/i.exec(String(vp||''));return m?[Number(m[1]),Number(m[2])]:null}
function screenEntry(s){return (s&&s.entry)||model.defaultEntry||selectedEntry||'index.html'}
function frameSize(s,vp){
  const parsed=parseVp(s&&s.viewport);
  if(vp==='tablet-landscape')return [1280,800];
  if(vp==='tablet')return parsed&&parsed[1]>parsed[0]?parsed:sizes.tablet;
  if(vp==='desktop')return parsed&&parsed[0]>=parsed[1]&&parsed[0]>=1000?parsed:sizes.desktop;
  return sizes[vp]||sizes.mobile;
}
function defaultDeviceForScreen(s){
  const parsed=parseVp(s&&s.viewport);
  if(parsed){if(parsed[0]>=1000&&parsed[0]>=parsed[1])return 'tablet-landscape';if(parsed[1]>parsed[0]&&parsed[0]>=600)return 'tablet'}
  if(s&&s.surface==='desktop')return 'desktop';
  return 'iphone';
}
function viewports(s){
  const v=$('viewport').value;
  if(v!=='auto')return v==='both'?['mobile','desktop']:[v];
  const parsed=parseVp(s&&s.viewport);
  if(parsed){if(parsed[0]>=1000&&parsed[0]>=parsed[1])return ['tablet-landscape'];if(parsed[1]>parsed[0]&&parsed[0]>=600)return ['tablet']}
  return s.surface==='mobile'?['mobile']:s.surface==='desktop'?['desktop']:['mobile','desktop'];
}
function visibleScreens(){
  const onlyCh=$('changed-only').checked;
  const q=searchQuery.trim().toLowerCase();
  return model.screens.filter(s=>{
    if(onlyCh&&!['new','modified'].includes(changedMap.get(s.id)))return false;
    if(q){const hay=(s.id+' '+(s.title||'')+' '+(s.group||'')).toLowerCase();if(!hay.includes(q))return false}
    return true;
  });
}
function groupedScreens(list){
  const map=new Map();
  list.forEach(s=>{const g=(s.group&&String(s.group).trim())||'Screens';if(!map.has(g))map.set(g,[]);map.get(g).push(s)});
  return [...map.entries()];
}
function pinCountFor(screenId){return pins.filter(p=>p.screenId===screenId).length}

function refreshHeader(){
  $('project-title').textContent=model.projectName||model.runId||'Factory Design Studio';
  const changedCount=[...changedMap.values()].filter(v=>v==='new'||v==='modified').length;
  const st=$('status-badge');
  st.className='pill '+(model.status==='draft'?'draft':model.status==='approved'?'approved':'');
  st.textContent=model.status==='draft'?(changedCount?'Draft · '+changedCount+' changed':'Draft'):model.status==='approved'?'Approved':model.source==='open-design-link'?'Linked':'No Screens';
  const sb=$('style-badge');
  if(model.brandStyle){
    const spec=(model.archetypes||[]).find(a=>a.id===model.brandStyle.archetype);
    sb.hidden=false;
    sb.textContent=(spec?spec.label:model.brandStyle.archetype)+(model.brandStyle.locked?' 🔒':'');
  }else sb.hidden=true;
  $('revision').textContent='r'+(model.revision||0)+(model.design?.digest?' · '+String(model.design.digest).slice(0,7):'');
  $('screen-count').textContent=String(model.screens.length);
  $('nav-flow-btn').hidden=!model.flowBoard;
  $('routing-warning').hidden=model.screenRouting!=='unrouted';
  $('btn-prep').hidden=!(canMutate&&model.canPrep!==false);
  $('btn-approve').hidden=!canMutate||model.screens.length===0;
  $('btn-approve-handoff').hidden=!canMutate||model.screens.length===0;
  $('btn-request-changes').hidden=!canMutate;
  $('btn-request-changes').textContent=pins.length?'Send to Design Lead ('+pins.length+' pin)':'Send to Design Lead';
  $('btn-discard-draft').hidden=!(canMutate&&model.status==='draft'&&model.hasApprovedSnapshot);
  $('btn-save-style').hidden=!canMutate;
  $('nav-pin-count').textContent=pins.length?'('+pins.length+')':'';
  $('changed-filter-wrap').hidden=changedCount===0;
  renderLeadPanel();
}
let leadPollTimer=0;
function renderLeadPanel(){
  const dl=model.designLead||null;
  const pill=$('lead-status-pill');const stopBtn=$('btn-lead-stop');const thread=$('lead-thread');
  if(!pill||!thread)return;
  const st=dl?.status||'idle';
  if(st==='running_peer'&&dl?.activePeer){
    pill.textContent=dl.activePeer.disposition+': '+dl.activePeer.task+'…';pill.className='pill draft';
  }else if(st==='running_lead'){pill.textContent='Design Lead thinking…';pill.className='pill draft'}
  else if(st==='handing_over'){pill.textContent='Rotating session…';pill.className='pill draft'}
  else{pill.textContent='Design Lead · Idle';pill.className='pill approved'}
  if(stopBtn)stopBtn.hidden=!(canMutate&&st!=='idle');
  thread.replaceChildren();
  const msgs=Array.isArray(dl?.messages)?dl.messages:[];
  if(!msgs.length){thread.append(mk('div','muted','Direct chat with Design Lead — Supervisor and Engineering Lead stay clean.'));}
  else{
    msgs.slice(-20).forEach(m=>{
      const box=mk('div','lead-msg '+(m.role||'system'));
      const who=m.role==='owner'?'You':m.role==='lead'?'Design Lead':'Gate';
      const meta=[who,m.pinCount?m.pinCount+' pin':'',m.commitSha?String(m.commitSha).slice(0,7):''].filter(Boolean).join(' · ');
      box.append(mk('div','lead-msg-meta',meta),mk('div','',m.text||''));
      thread.append(box);
    });
    thread.scrollTop=thread.scrollHeight;
  }
  if(st!=='idle'&&canMutate)ensureLeadPoll();
  else if(leadPollTimer){clearInterval(leadPollTimer);leadPollTimer=0}
}
function ensureLeadPoll(){
  if(leadPollTimer||!canMutate)return;
  leadPollTimer=setInterval(async()=>{
    try{
      const prevRev=model.revision||0;
      const r=await fetch(endpoint('/api/design-lead'));if(!r.ok)return;
      const d=await r.json();
      model.designLead=d.designLead||null;
      renderLeadPanel();
      if(Number(d.revision||0)>prevRev){
        const s=await fetch(endpoint('/api/state'));
        if(s.ok){
          model=await s.json();
          pins=Array.isArray(model.pins)?[...model.pins]:[];
          changedMap=new Map((model.changedScreens||[]).map(c=>[c.id,c.change]));
          refreshHeader();drawBoard();if(activeTab==='prototype')drawPrototype();renderScreenTree();renderPins();renderInspect();
          message('Design updated by Design Lead (r'+(model.revision||0)+').');
        }
      }
    }catch{}
  },2000);
}

function makeFrame(screenObj,viewport,srcOverride){
  const f=document.createElement('iframe');
  const [w,h]=frameSize(screenObj,viewport);
  f.width=w;f.height=h;f.title=(screenObj.id||'screen')+' '+viewport;f.sandbox='allow-scripts';f.referrerPolicy='no-referrer';
  const isSolo=!srcOverride&&screenObj.renderMode==='solo-flow';
  f.src=srcOverride||(isSolo?mockupUrl('screens.html',{soloScreen:screenObj.id,viewport}):mockupUrl(screenEntry(screenObj),{screen:screenObj.id,state:$('state').value,viewport}));
  if(!isSolo){f.addEventListener('load',()=>{try{f.contentWindow.postMessage({type:'scrum:set-state',screen:screenObj.id,state:$('state').value,viewport},'*')}catch{}})}
  return f;
}
function deviceChrome(content,viewport,labelText){
  const d=mk('div','device '+(viewport==='mobile'?'phone':'browser'));
  const inner=mk('div','device-content');
  if(viewport==='mobile'){
    const status=mk('div','status-bar','9:41');
    const icons=document.createElementNS('http://www.w3.org/2000/svg','svg');
    icons.setAttribute('viewBox','0 0 62 16');
    for(const [tag,attrs] of [['path',{d:'M1 12V10 M5 12V7 M9 12V4 M13 12V1 M20 5Q27 -1 34 5 M23 8Q27 4 31 8 M26 11h2',fill:'none',stroke:'currentColor','stroke-width':'2'}],['rect',{x:'40',y:'3',width:'18',height:'10',rx:'2',fill:'none',stroke:'currentColor'}],['rect',{x:'42',y:'5',width:'13',height:'6',fill:'currentColor'}],['path',{d:'M60 6v4',stroke:'currentColor','stroke-width':'2'}]]){
      const el=document.createElementNS(icons.namespaceURI,tag);Object.entries(attrs).forEach(([k,v])=>el.setAttribute(k,v));icons.append(el);
    }
    status.append(icons);inner.append(status,content,mk('div','home-bar'));
  }else{
    const bar=mk('div','browser-bar');for(let i=0;i<3;i++)bar.append(mk('i'));bar.append(mk('span','',labelText||'Preview'));inner.append(bar,content);
  }
  d.append(inner);return d;
}

function renderScreenTree(){
  const tree=$('screen-tree');tree.replaceChildren();
  const list=visibleScreens();
  if(!list.length){tree.append(mk('div','muted','No matching screens.'));return}
  groupedScreens(list).forEach(([gName,items])=>{
    const wrap=mk('div','nav-group');
    const collapsed=collapsedGroups.has(gName);
    const head=mk('button','nav-group-head');head.type='button';
    head.append(mk('span','chev',collapsed?'▸':'▾'),mk('span','name',gName),mk('span','pill',String(items.length)));
    head.onclick=()=>{
      if(collapsedGroups.has(gName))collapsedGroups.delete(gName);
      selectTab('canvas');
      const sec=[...document.querySelectorAll('.canvas-section')].find(el=>el.dataset.group===gName);
      if(sec)fitElement(sec,true);
      renderScreenTree();
    };
    const chev=head.querySelector('.chev');
    chev.onclick=e=>{e.stopPropagation();if(collapsedGroups.has(gName))collapsedGroups.delete(gName);else collapsedGroups.add(gName);renderScreenTree()};
    wrap.append(head);
    if(!collapsed){
      const kids=mk('div','nav-group-items');
      items.forEach(s=>{
        const btn=mk('button','nav-screen'+(s.id===focusedScreen?' selected':''));btn.type='button';
        const info=mk('div','nav-screen-info');
        info.append(mk('span','nav-screen-title',s.title||s.id));
        const sub=mk('span','nav-screen-sub');
        const vp=viewports(s)[0];const [fw,fh]=frameSize(s,vp);
        sub.append(mk('span','',fw+'×'+fh));
        const ch=changedMap.get(s.id);
        if(ch==='new')sub.append(mk('span','pill new','NEW'));
        else if(ch==='modified')sub.append(mk('span','pill modified','MOD'));
        if(s.renderMode==='solo-flow')sub.append(mk('span','pill static','Static'));
        info.append(sub);
        btn.append(info);
        const pc=pinCountFor(s.id);
        if(pc>0)btn.append(mk('span','pill pin',String(pc)));
        btn.onclick=()=>{
          selectScreen(s.id,vp);
          selectTab('canvas');
          const ab=[...document.querySelectorAll('figure.artboard')].find(el=>el.dataset.screenId===s.id);
          if(ab)fitElement(ab,true);
        };
        kids.append(btn);
      });
      wrap.append(kids);
    }
    tree.append(wrap);
  });
}

function renderPinMarkersForStage(stage,screenId,vp){
  stage.querySelectorAll('.pin-marker').forEach(el=>el.remove());
  pins.forEach((p,idx)=>{
    if(p.screenId!==screenId||p.viewport!==vp)return;
    const m=mk('button','pin-marker'+(p.resolved?' resolved':'')+(p.id===activePinId?' pulse':''),String(idx+1));
    m.type='button';m.style.left=p.xPct+'%';m.style.top=p.yPct+'%';m.title=p.note;
    m.onclick=e=>{
      e.stopPropagation();activePinId=p.id;selectScreen(p.screenId,p.viewport);
      if(!rightOpen){rightOpen=true;syncPanels()}
      setRightTab('feedback');renderPins();updateSelectionUi();
    };
    stage.append(m);
  });
}

function drawBoard(){
  const board=$('board');board.replaceChildren();
  const list=visibleScreens();
  if(!list.length){board.classList.remove('multi-col');board.append(mk('div','muted','No screens match the current filter.'));return}
  const groups=groupedScreens(list);
  board.classList.toggle('multi-col',groups.length>=3);
  groups.forEach(([gName,items])=>{
    const sec=mk('section','canvas-section');sec.dataset.group=gName;
    const head=mk('div','section-head');
    head.append(mk('h2','',gName),mk('span','pill',items.length+' screen'+(items.length===1?'':'s')));
    head.onclick=()=>fitElement(sec,true);
    sec.append(head);

    const hasWide=items.some(s=>viewports(s).some(v=>frameSize(s,v)[0]>=760));
    const totalCards=items.reduce((n,s)=>n+viewports(s).length,0);
    const cols=hasWide?(totalCards===1?1:2):Math.min(4,Math.max(1,totalCards));
    const grid=mk('div','section-grid cols-'+cols);

    items.forEach(s=>{
      const ch=changedMap.get(s.id);
      viewports(s).forEach(v=>{
        const [fw,fh]=frameSize(s,v);
        const fig=document.createElement('figure');fig.className='artboard'+(s.id===focusedScreen&&v===focusedViewport?' selected':'');
        fig.dataset.screenId=s.id;fig.dataset.viewport=v;
        const cap=mk('figcaption','ab-head');
        const title=mk('span','ab-title',s.title||s.id);
        const vpTag=mk('span','ab-vp',fw+'×'+fh);
        cap.append(title,vpTag);
        if(ch==='new')cap.append(mk('span','pill new','NEW'));
        else if(ch==='modified')cap.append(mk('span','pill modified','MOD'));
        if(s.renderMode==='solo-flow')cap.append(mk('span','pill static','Static'));
        const pc=pinCountFor(s.id);
        if(pc>0)cap.append(mk('span','pill pin',pc+' pin'+(pc===1?'':'s')));

        const acts=mk('div','ab-actions');
        const playBtn=mk('button','','▶ Play');playBtn.type='button';
        playBtn.onclick=e=>{e.stopPropagation();openPrototypeFor(s,v)};
        acts.append(playBtn);
        if(model.hasApprovedSnapshot){
          const cmpBtn=mk('button','','Compare');cmpBtn.type='button';
          cmpBtn.onclick=e=>{e.stopPropagation();openCompare(s.id,v)};
          acts.append(cmpBtn);
        }
        const focusBtn=mk('button','','Focus');focusBtn.type='button';
        focusBtn.onclick=e=>{e.stopPropagation();selectScreen(s.id,v);fitElement(fig,true)};
        acts.append(focusBtn);
        cap.append(acts);
        cap.onclick=e=>{if(e.target.closest('button'))return;selectScreen(s.id,v)};
        cap.ondblclick=e=>{if(e.target.closest('button'))return;selectScreen(s.id,v);fitElement(fig,true)};
        fig.append(cap);

        const wrap=mk('div','ab-frame-wrap');
        const stage=mk('div','pin-stage');
        stage.dataset.screenId=s.id;stage.dataset.viewport=v;
        stage.append(deviceChrome(makeFrame(s,v),v,s.title||s.id));
        const overlay=mk('div','pin-overlay');
        overlay.onclick=e=>{
          e.stopPropagation();
          if(tool==='pin'){
            const rect=overlay.getBoundingClientRect();
            const xPct=Number((((e.clientX-rect.left)/Math.max(1,rect.width))*100).toFixed(2));
            const yPct=Number((((e.clientY-rect.top)/Math.max(1,rect.height))*100).toFixed(2));
            selectScreen(s.id,v);
            openPinPopover({screenId:s.id,viewport:v,state:$('state').value,xPct,yPct},e.clientX,e.clientY);
          }else{
            selectScreen(s.id,v);
          }
        };
        overlay.ondblclick=e=>{if(tool!=='pin'){e.stopPropagation();selectScreen(s.id,v);fitElement(fig,true)}};
        stage.append(overlay);
        renderPinMarkersForStage(stage,s.id,v);
        wrap.append(stage);
        fig.append(wrap);
        grid.append(fig);
      });
    });
    sec.append(grid);
    board.append(sec);
  });
  applyTransform();
}

function updateSelectionUi(){
  document.querySelectorAll('figure.artboard').forEach(el=>{
    el.classList.toggle('selected',el.dataset.screenId===focusedScreen&&el.dataset.viewport===focusedViewport);
  });
  document.querySelectorAll('.pin-stage').forEach(stage=>{
    renderPinMarkersForStage(stage,stage.dataset.screenId,stage.dataset.viewport);
  });
  renderScreenTree();
  renderInspect();
  if(pinScope==='selected')renderPins();
}
function selectScreen(id,vp){
  const s=model.screens.find(item=>item.id===id);if(!s)return;
  focusedScreen=s.id;focusedViewport=vp||viewports(s)[0];selectedEntry=screenEntry(s);
  if(entryList.length>1)$('proto-entry').value=selectedEntry;
  updateSelectionUi();
}
function openPrototypeFor(s,v){
  focusedScreen=s.id;focusedViewport=v;selectedEntry=screenEntry(s);
  if(entryList.length>1)$('proto-entry').value=selectedEntry;
  protoDevice=defaultDeviceForScreen(s);
  drawPrototype();selectTab('prototype');
}

function openPinPopover(pinData,clientX,clientY){
  pendingPin=pinData;
  const pop=$('pin-popover');
  $('pin-popover-meta').textContent=pinData.screenId+' · '+pinData.viewport+' @ ('+pinData.xPct+'%, '+pinData.yPct+'%)';
  $('pin-popover-note').value='';
  pop.hidden=false;
  const px=Math.min(Math.max(12,clientX+12),window.innerWidth-292);
  const py=Math.min(Math.max(58,clientY+12),window.innerHeight-180);
  pop.style.left=px+'px';pop.style.top=py+'px';
  $('pin-popover-note').focus();
}
function closePinPopover(){pendingPin=null;$('pin-popover').hidden=true}
async function savePendingPin(){
  const note=$('pin-popover-note').value.trim();
  if(!note||!pendingPin)return;
  const newPin={id:'pin-'+Date.now()+'-'+Math.random().toString(36).slice(2,6),...pendingPin,note,createdAt:new Date().toISOString()};
  pins.push(newPin);activePinId=newPin.id;
  closePinPopover();setTool('select');
  if(!rightOpen){rightOpen=true;syncPanels()}
  setRightTab('feedback');
  await persistPins();updateSelectionUi();renderPins();
}
async function persistPins(){
  refreshHeader();
  if(!canMutate)return;
  try{await apiPost('/api/pins',{pins});message('Pins saved.')}catch(e){message(e.message)}
}

function renderPins(){
  const list=$('pin-list');list.replaceChildren();
  const shown=pinScope==='selected'?pins.filter(p=>p.screenId===focusedScreen):pins;
  if(!shown.length){list.append(mk('div','muted',pinScope==='selected'?'No pins on this screen. Press C to drop one.':'No pin comments yet. Press C then click any artboard to pin feedback.'));return}
  shown.forEach(p=>{
    const idx=pins.indexOf(p);
    const card=mk('div','pin-card'+(p.id===activePinId?' active':''));
    const head=mk('div','pin-card-head');
    head.append(mk('span','pin-num',String(idx+1)),mk('span','',p.screenId+' · '+p.xPct+'%, '+p.yPct+'%'));
    card.append(head,mk('div','pin-card-note',p.note));
    const acts=mk('div','pin-card-actions');
    const jump=mk('button','','Jump');jump.type='button';
    jump.onclick=e=>{
      e.stopPropagation();activePinId=p.id;selectScreen(p.screenId,p.viewport);selectTab('canvas');
      const ab=[...document.querySelectorAll('figure.artboard')].find(el=>el.dataset.screenId===p.screenId&&el.dataset.viewport===p.viewport);
      if(ab)fitElement(ab,true);
      updateSelectionUi();renderPins();
    };
    const del=mk('button','','Delete');del.type='button';
    del.onclick=async e=>{
      e.stopPropagation();pins.splice(idx,1);if(activePinId===p.id)activePinId='';
      await persistPins();updateSelectionUi();renderPins();
    };
    acts.append(jump,del);card.append(acts);
    card.onclick=()=>jump.click();
    list.append(card);
  });
}

function renderInspect(){
  const body=$('inspect-body');body.replaceChildren();
  const s=model.screens.find(item=>item.id===focusedScreen)||model.screens[0];
  if(!s){body.append(mk('div','muted','No screen selected.'));return}
  const vp=focusedViewport||viewports(s)[0];const [fw,fh]=frameSize(s,vp);
  const kv=mk('dl','inspect-kv');
  const add=(k,v)=>{kv.append(mk('dt','',k),mk('dd','',v))};
  add('ID',s.id);
  add('Title',s.title||s.id);
  add('Group',(s.group||'Screens'));
  add('Viewport',fw+'×'+fh+' ('+vp+')');
  add('Entry',screenEntry(s));
  add('Mode',s.renderMode==='solo-flow'?'Static Flow Board card':'Live interactive');
  body.append(kv);

  const acts=mk('div','inspect-actions');
  const play=mk('button','primary','▶ Play from here');play.type='button';play.onclick=()=>openPrototypeFor(s,vp);acts.append(play);
  const pinBtn=mk('button','','Drop Pin on Screen (C)');pinBtn.type='button';pinBtn.onclick=()=>{selectTab('canvas');setTool('pin')};acts.append(pinBtn);
  const focusBtn=mk('button','','Fit Selected (⇧2)');focusBtn.type='button';focusBtn.onclick=()=>{selectTab('canvas');const ab=[...document.querySelectorAll('figure.artboard')].find(el=>el.dataset.screenId===s.id);if(ab)fitElement(ab,true)};acts.append(focusBtn);
  if(model.hasApprovedSnapshot){
    const cmp=mk('button','','Compare vs Approved');cmp.type='button';cmp.onclick=()=>openCompare(s.id,vp);acts.append(cmp);
  }
  body.append(acts);

  if(model.brandStyle){
    const bm=mk('div','brand-mini');
    const spec=(model.archetypes||[]).find(a=>a.id===model.brandStyle.archetype);
    bm.append(mk('strong','', 'Brand Style: '+(spec?spec.label:model.brandStyle.archetype)+(model.brandStyle.locked?' 🔒':'')));
    if(model.brandStyle.palette){
      const dots=mk('div','swatch-row');
      [model.brandStyle.palette.canvas,model.brandStyle.palette.accent,model.brandStyle.palette.secondaryAccent||model.brandStyle.palette.primaryInk].filter(Boolean).forEach(c=>{const d=mk('i','dot');d.style.backgroundColor=c;dots.append(d)});
      bm.append(dots);
    }
    const openKit=mk('button','','Open Design Kit');openKit.type='button';openKit.onclick=()=>selectTab('kit');bm.append(openKit);
    body.append(bm);
  }
}

function fitPrototype(){
  const proto=$('prototype'),stage=$('proto-stage'),focus=$('prototype-focus'),btn=$('proto-fit');
  if(!proto||!stage||!focus||!btn)return;
  btn.setAttribute('aria-pressed',String(protoFit));
  proto.classList.toggle('proto-actual',!protoFit);
  if(!protoFit){focus.style.transform='';btn.textContent='100%';return}
  const w=focus.offsetWidth,h=focus.offsetHeight;
  if(!w||!h){btn.textContent='Fit';return}
  const sw=Math.max(120,stage.clientWidth-20),sh=Math.max(120,stage.clientHeight-12);
  const scale=Math.max(0.2,Math.min(1,sw/w,sh/h));
  focus.style.transform='scale('+scale.toFixed(4)+')';
  btn.textContent='Fit · '+Math.round(scale*100)+'%';
}

function drawPrototype(){
  const s=model.screens.find(item=>item.id===focusedScreen)||model.screens[0];
  if(!s){$('prototype-focus').replaceChildren(mk('div','muted','No interactive prototype screens yet.'));return}
  const dev=protoDevice||defaultDeviceForScreen(s);protoDevice=dev;$('proto-device').value=dev;
  const vp=dev==='desktop'?'desktop':dev==='tablet-landscape'?'tablet-landscape':dev==='tablet'?'tablet':'mobile';
  const activeEntry=selectedEntry||screenEntry(s);
  if(entryList.length>1)$('proto-entry').value=activeEntry;
  const [fw,fh]=frameSize(s,vp);
  const f=document.createElement('iframe');f.width=fw;f.height=fh;f.title='Interactive Prototype';f.sandbox='allow-scripts';f.referrerPolicy='no-referrer';
  f.src=mockupUrl(activeEntry,{screen:s.id,state:$('state').value,viewport:vp,frame:vp==='mobile'?dev:undefined});
  f.addEventListener('load',()=>{try{f.contentWindow.postMessage({type:'scrum:set-state',screen:s.id,state:$('state').value,viewport:vp},'*')}catch{}});
  $('prototype-focus').replaceChildren(deviceChrome(f,vp,s.title||s.id));
  requestAnimationFrame(fitPrototype);
}

async function openCompare(screenId,vp){
  const s=model.screens.find(item=>item.id===screenId);if(!s)return;
  const [fw,fh]=frameSize(s,vp);
  $('compare-title').textContent='Compare vs Approved · '+screenId;
  $('compare-before').replaceChildren(mk('div','muted','Loading approved snapshot…'));
  $('compare-after').replaceChildren(deviceChrome(makeFrame(s,vp),vp,'After'));
  $('compare-modal').hidden=false;
  if(model.assetBase&&!window.__factoryBundle){
    const f=document.createElement('iframe');f.width=fw;f.height=fh;f.sandbox='allow-scripts';f.referrerPolicy='no-referrer';
    f.src=s.renderMode==='solo-flow'?mockupUrl('screens.html',{soloScreen:screenId,viewport:vp},true):mockupUrl(screenEntry(s),{screen:screenId,state:$('state').value,viewport:vp},true);
    $('compare-before').replaceChildren(deviceChrome(f,vp,'Before'));return;
  }
  try{
    const r=await fetch(apiUrl('/api/approved-snapshot'));const d=await r.json();
    if(!r.ok||!d.ok||!d.studioHtml){$('compare-before').replaceChildren(mk('div','muted','No approved snapshot available.'));return}
    const f=document.createElement('iframe');f.width=fw;f.height=fh;f.sandbox='allow-scripts';f.referrerPolicy='no-referrer';f.srcdoc=d.studioHtml;
    $('compare-before').replaceChildren(deviceChrome(f,vp,'Before'));
  }catch(e){$('compare-before').replaceChildren(mk('div','muted',e.message))}
}

function renderBrandKit(){
  const grid=$('archetype-grid');grid.replaceChildren();
  (model.archetypes||[]).forEach(spec=>{
    const card=mk('button','archetype-card'+(selectedArchetype===spec.id?' selected':''));card.type='button';
    const dots=mk('div','swatch-row');
    [spec.palette.canvas,spec.palette.accent,spec.palette.secondaryAccent||spec.palette.primaryInk].forEach(c=>{const d=mk('i','dot');d.style.backgroundColor=c;dots.append(d)});
    card.append(dots,mk('strong','',spec.label),mk('span','muted',spec.examples),mk('span','',spec.summary));
    card.onclick=()=>{selectedArchetype=spec.id;renderBrandKit()};
    grid.append(card);
  });
  $('style-lock').checked=Boolean(model.brandStyle?.locked);
  $('style-notes').value=model.brandStyle?.customNotes||'';
}

/* Pan & Zoom Engine */
function cancelAnim(){if(animId){cancelAnimationFrame(animId);animId=0}}
function applyTransform(){
  if(activeTab==='flow'){
    if(flowInteract){$('zoom-btn').textContent='100%';return}
    $('flow-content').style.transform='translate('+x+'px,'+y+'px) scale('+zoom+')';
  }else{
    const board=$('board');
    board.style.transform='translate('+x+'px,'+y+'px) scale('+zoom+')';
    board.style.setProperty('--pin-inv',String(Math.min(2.4,Math.max(0.9,1/zoom))));
  }
  $('zoom-btn').textContent=Math.round(zoom*100)+'%';
}
function animateTo(tx,ty,tz){
  cancelAnim();
  const sx=x,sy=y,sz=zoom,start=performance.now(),dur=200;
  const step=now=>{
    const t=Math.min(1,(now-start)/dur),e=1-Math.pow(1-t,3);
    x=sx+(tx-sx)*e;y=sy+(ty-sy)*e;zoom=sz+(tz-sz)*e;applyTransform();
    if(t<1)animId=requestAnimationFrame(step);else animId=0;
  };
  animId=requestAnimationFrame(step);
}
function zoomAt(nextZoom,clientX,clientY){
  cancelAnim();
  const host=$(activeTab==='flow'?'flow':'canvas'),rect=host.getBoundingClientRect();
  const old=zoom;zoom=Math.max(.06,Math.min(2.5,nextZoom));
  const px=(clientX!==undefined?clientX:rect.left+rect.width/2)-rect.left;
  const py=(clientY!==undefined?clientY:rect.top+rect.height/2)-rect.top;
  x=px-(px-x)*zoom/old;y=py-(py-y)*zoom/old;applyTransform();
}
function rectInBoard(el){
  const br=$('board').getBoundingClientRect(),er=el.getBoundingClientRect();
  return {x:(er.left-br.left)/zoom,y:(er.top-br.top)/zoom,w:er.width/zoom,h:er.height/zoom};
}
function fitAll(smooth=false){
  if(activeTab==='flow'){
    if(flowInteract)return;
    const fc=$('flow-content'),c=$('flow');
    const tz=Math.max(.08,Math.min(1,Math.min((c.clientWidth-32)/Math.max(1,fc.scrollWidth),(c.clientHeight-32)/Math.max(1,fc.scrollHeight))));
    const tx=(c.clientWidth-fc.scrollWidth*tz)/2,ty=16;
    smooth?animateTo(tx,ty,tz):(cancelAnim(),x=tx,y=ty,zoom=tz,applyTransform());return;
  }
  const board=$('board'),c=$('canvas');
  const bw=Math.max(1,board.scrollWidth),bh=Math.max(1,board.scrollHeight);
  const availW=Math.max(120,c.clientWidth-40),availH=Math.max(120,c.clientHeight-118);
  const tz=Math.max(.06,Math.min(1,Math.min(availW/bw,availH/bh)));
  const tx=(c.clientWidth-bw*tz)/2,ty=Math.max(16,(c.clientHeight-78-bh*tz)/2);
  smooth?animateTo(tx,ty,tz):(cancelAnim(),x=tx,y=ty,zoom=tz,applyTransform());
}
function fitElement(el,smooth=true){
  if(!el||activeTab!=='canvas')return;
  const r=rectInBoard(el),c=$('canvas');
  const availW=Math.max(120,c.clientWidth-64),availH=Math.max(120,c.clientHeight-120);
  const tz=Math.max(.1,Math.min(1.15,Math.min(availW/Math.max(1,r.w),availH/Math.max(1,r.h))));
  const tx=c.clientWidth/2-(r.x+r.w/2)*tz;
  const ty=(c.clientHeight-56)/2-(r.y+r.h/2)*tz;
  smooth?animateTo(tx,ty,tz):(cancelAnim(),x=tx,y=ty,zoom=tz,applyTransform());
}
function setTool(next){
  tool=next;
  ['select','pan','pin'].forEach(id=>$('tool-'+id).setAttribute('aria-pressed',String(id===next)));
  $('canvas').classList.toggle('tool-pan',next==='pan');
  $('canvas').classList.toggle('tool-pin',next==='pin');
  if(next!=='pin')closePinPopover();
}
function setRightTab(next){
  rightTab=next;
  $('rtab-feedback').setAttribute('aria-pressed',String(next==='feedback'));
  $('rtab-inspect').setAttribute('aria-pressed',String(next==='inspect'));
  $('rpane-feedback').hidden=next!=='feedback';
  $('rpane-inspect').hidden=next!=='inspect';
}
function syncPanels(){
  $('sidebar-left').hidden=!leftOpen||activeTab!=='canvas';
  $('sidebar-right').hidden=!rightOpen||activeTab==='kit';
  if(activeTab==='prototype')requestAnimationFrame(fitPrototype);
}
function syncFlowModeUi(){
  $('flow').classList.toggle('interact',flowInteract);
  $('flow-mode-toggle').textContent=flowInteract?'Pan & Zoom':'Interact';
  $('flow-mode-toggle').setAttribute('aria-pressed',String(!flowInteract));
  if(!flowInteract)requestAnimationFrame(()=>fitAll(false));
  else applyTransform();
}
function selectTab(tab){
  ['canvas','prototype','kit','flow'].forEach(id=>$(id).hidden=id!==tab);
  activeTab=tab;
  document.querySelectorAll('[data-tab]').forEach(n=>n.setAttribute('aria-pressed',String(n.dataset.tab===tab)));
  syncPanels();
  if(tab==='flow'){if(!flowLoaded&&model.flowBoard){$('flow-frame').src=mockupUrl('screens.html');flowLoaded=true}syncFlowModeUi()}
  if(tab==='canvas')applyTransform();
  if(tab==='prototype'){drawPrototype();requestAnimationFrame(fitPrototype)}
}

/* Events */
$('workspace').addEventListener('wheel',e=>{
  if(activeTab!=='canvas'&&!(activeTab==='flow'&&!flowInteract))return;
  if(e.ctrlKey||e.metaKey){e.preventDefault();zoomAt(zoom*Math.exp(-e.deltaY*.0045),e.clientX,e.clientY)}
  else{e.preventDefault();cancelAnim();x-=e.deltaX;y-=e.deltaY;applyTransform()}
},{passive:false});
$('workspace').addEventListener('pointerdown',e=>{
  if(activeTab!=='canvas'&&!(activeTab==='flow'&&!flowInteract))return;
  if(e.target.closest('.dock,#flow-bar,#zoom-menu,button,select,input,textarea'))return;
  const isBg=!e.target.closest('.pin-stage,.ab-head');
  const canPan=space||e.button===1||tool==='pan'||(activeTab==='canvas'&&tool==='select'&&isBg)||(activeTab==='flow'&&!flowInteract);
  if(!canPan)return;
  cancelAnim();drag=[e.clientX,e.clientY,x,y];
  $('canvas').classList.add('dragging');
  $('workspace').setPointerCapture(e.pointerId);
});
$('workspace').addEventListener('pointermove',e=>{if(!drag)return;x=drag[2]+e.clientX-drag[0];y=drag[3]+e.clientY-drag[1];applyTransform()});
const endDrag=()=>{drag=null;$('canvas').classList.remove('dragging')};
$('workspace').addEventListener('pointerup',endDrag);$('workspace').addEventListener('pointercancel',endDrag);

document.addEventListener('keydown',e=>{
  const typing=/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName||'');
  if(e.code==='Escape'){closePinPopover();$('zoom-menu').hidden=true;$('compare-modal').hidden=true;$('changes-modal').hidden=true;$('prep-modal').hidden=true;if(!typing&&tool!=='select')setTool('select');return}
  if(typing)return;
  if(e.code==='Space'&&activeTab==='canvas'){e.preventDefault();space=true;$('canvas').classList.add('space-pan');return}
  if(e.key==='v'||e.key==='V'){setTool('select');return}
  if(e.key==='h'||e.key==='H'){setTool('pan');return}
  if(e.key==='c'||e.key==='C'){selectTab('canvas');setTool('pin');return}
  if(e.key==='p'||e.key==='P'){selectTab('prototype');return}
  if(e.key==='['){leftOpen=!leftOpen;syncPanels();return}
  if(e.key===']'){rightOpen=!rightOpen;syncPanels();return}
  if(e.shiftKey&&(e.key==='!'||e.code==='Digit1')){e.preventDefault();selectTab('canvas');fitAll(true);return}
  if(e.shiftKey&&(e.key==='@'||e.code==='Digit2')){e.preventDefault();const ab=[...document.querySelectorAll('figure.artboard')].find(el=>el.dataset.screenId===focusedScreen);if(ab)fitElement(ab,true);return}
  if(e.key==='0'&&(e.metaKey||e.ctrlKey||!e.shiftKey)){e.preventDefault();zoomAt(1);return}
  if(e.key==='+'||e.key==='='){zoomAt(zoom*1.2);return}
  if(e.key==='-'){zoomAt(zoom/1.2);return}
});
document.addEventListener('keyup',e=>{if(e.code==='Space'){space=false;$('canvas').classList.remove('space-pan')}});
window.addEventListener('blur',()=>{space=false;endDrag();$('canvas').classList.remove('space-pan')});
document.addEventListener('click',e=>{if(!e.target.closest('.zoom-wrap'))$('zoom-menu').hidden=true});

$('btn-toggle-left').onclick=()=>{leftOpen=!leftOpen;syncPanels()};
$('btn-toggle-right').onclick=()=>{rightOpen=!rightOpen;syncPanels()};
$('tool-select').onclick=()=>setTool('select');
$('tool-pan').onclick=()=>setTool('pan');
$('tool-pin').onclick=()=>setTool('pin');
$('zoom-in').onclick=()=>zoomAt(zoom*1.25);
$('zoom-out').onclick=()=>zoomAt(zoom/1.25);
$('zoom-btn').onclick=()=>{const m=$('zoom-menu');m.hidden=!m.hidden;$('zoom-btn').setAttribute('aria-expanded',String(!m.hidden))};
$('zoom-menu').onclick=e=>{
  const b=e.target.closest('[data-zoom-action]');if(!b)return;$('zoom-menu').hidden=true;
  const act=b.dataset.zoomAction;
  if(act==='fit-all')fitAll(true);
  else if(act==='fit-selected'){const ab=[...document.querySelectorAll('figure.artboard')].find(el=>el.dataset.screenId===focusedScreen);if(ab)fitElement(ab,true)}
  else if(act==='actual')zoomAt(1);
  else if(act==='half')zoomAt(.5);
};
$('state').onchange=()=>{
  document.querySelectorAll('iframe').forEach(f=>{try{const u=new URL(f.src);if(u.searchParams.has('soloScreen'))return;f.contentWindow.postMessage({type:'scrum:set-state',screen:u.searchParams.get('screen'),state:$('state').value,viewport:u.searchParams.get('viewport')},'*')}catch{}});
};
$('viewport').onchange=()=>{const s=model.screens.find(item=>item.id===focusedScreen)||model.screens[0];if(s)focusedViewport=viewports(s)[0];drawBoard();renderScreenTree();renderInspect();requestAnimationFrame(()=>fitAll(false))};
$('screen-search').oninput=e=>{searchQuery=e.target.value;renderScreenTree();drawBoard();requestAnimationFrame(()=>fitAll(false))};
$('changed-only').onchange=()=>{renderScreenTree();drawBoard();requestAnimationFrame(()=>fitAll(false))};
$('rtab-feedback').onclick=()=>setRightTab('feedback');
$('rtab-inspect').onclick=()=>setRightTab('inspect');
$('pin-scope-all').onclick=()=>{pinScope='all';$('pin-scope-all').setAttribute('aria-pressed','true');$('pin-scope-sel').setAttribute('aria-pressed','false');renderPins()};
$('pin-scope-sel').onclick=()=>{pinScope='selected';$('pin-scope-all').setAttribute('aria-pressed','false');$('pin-scope-sel').setAttribute('aria-pressed','true');renderPins()};
$('pin-popover-cancel').onclick=closePinPopover;
$('pin-popover-save').onclick=savePendingPin;
$('pin-popover-note').addEventListener('keydown',e=>{if((e.metaKey||e.ctrlKey)&&e.key==='Enter'){e.preventDefault();savePendingPin()}});
$('flow-mode-toggle').onclick=()=>{flowInteract=!flowInteract;syncFlowModeUi()};
$('flow-fit').onclick=()=>{flowInteract=false;syncFlowModeUi()};
$('proto-entry').onchange=()=>{selectedEntry=$('proto-entry').value;drawPrototype()};
$('proto-device').onchange=()=>{protoDevice=$('proto-device').value;drawPrototype()};
$('proto-restart').onclick=drawPrototype;
$('proto-fit').onclick=()=>{protoFit=!protoFit;fitPrototype()};
window.addEventListener('resize',()=>{if(activeTab==='prototype')fitPrototype()});
$('proto-hotspots').onclick=()=>{document.querySelectorAll('#prototype iframe').forEach(f=>{try{f.contentWindow.postMessage({type:'factory:hotspot-flash'},'*')}catch{}})};
$('proto-open-standalone').onclick=()=>{const s=model.screens.find(item=>item.id===focusedScreen)||model.screens[0];window.open(mockupUrl(selectedEntry||screenEntry(s),{screen:s?s.id:undefined,state:$('state').value}),'_blank','noopener')};
$('btn-prep').onclick=()=>{$('prep-mode').value=model.screens.length?'feature-update':'new';$('prep-brief').value='';$('prep-modal').hidden=false;$('prep-brief').focus()};
$('prep-close').onclick=()=>$('prep-modal').hidden=true;$('prep-cancel').onclick=()=>$('prep-modal').hidden=true;
$('prep-submit').onclick=async()=>{try{const d=await apiPost('/api/prep',{mode:$('prep-mode').value,brief:$('prep-brief').value.trim(),archetype:model.brandStyle?.archetype,lockStyle:model.brandStyle?.locked});$('prep-modal').hidden=true;message(d.message||'Dispatched to Design Lead.');ensureLeadPoll();if(d.designLead){model.designLead=d.designLead;renderLeadPanel()}}catch(e){message(e.message)}};
$('btn-save-style').onclick=async()=>{try{const d=await apiPost('/api/brand-style',{archetype:selectedArchetype,locked:$('style-lock').checked,customNotes:$('style-notes').value});model.brandStyle=d.brandStyle;refreshHeader();renderInspect();$('brand-json').textContent=JSON.stringify(d.brandStyle,null,2);message('Brand style saved'+(d.commitSha?' ('+d.commitSha.slice(0,7)+')':'')+'.')}catch(e){message(e.message)}};
async function approveDesign(notifySupervisor){
  const d=await apiPost('/api/approve',{notifySupervisor});
  model.status='approved';model.hasApprovedSnapshot=true;model.approvedCommit=d.commitSha||model.approvedCommit;
  pins=[];activePinId='';refreshHeader();drawBoard();renderPins();renderScreenTree();renderInspect();
  message((notifySupervisor?'Approved & sent to Supervisor':'Design approved quietly')+(d.commitSha?' ('+d.commitSha.slice(0,7)+')':'')+'.');
}
$('btn-approve').onclick=async()=>{try{await approveDesign(false)}catch(e){message(e.message)}};
$('btn-approve-handoff').onclick=async()=>{try{await approveDesign(true)}catch(e){message(e.message)}};
$('btn-lead-stop').onclick=async()=>{try{const d=await apiPost('/api/design-lead/cancel',{});model.designLead=d.designLead||model.designLead;renderLeadPanel();message(d.message||'Cancelled.')}catch(e){message(e.message)}};
async function sendChangeRequest(note){
  const d=await apiPost('/api/design-lead/chat',{pins,message:note,activeScreen:focusedScreen});
  $('changes-modal').hidden=true;$('general-change-note').value='';
  if(d.designLead)model.designLead=d.designLead;
  refreshHeader();ensureLeadPoll();
  message(d.message||'Sent to Design Lead ('+pins.length+' pin(s)).');
}
$('general-change-note').addEventListener('keydown',e=>{if((e.metaKey||e.ctrlKey)&&e.key==='Enter'){e.preventDefault();$('btn-request-changes').click()}});
$('btn-request-changes').onclick=async()=>{
  const note=$('general-change-note').value.trim();
  if(!pins.length&&!note){$('changes-summary').textContent='Type a message for Design Lead or drop pins first.';$('changes-note').value='';$('changes-modal').hidden=false;$('changes-note').focus();return}
  try{await sendChangeRequest(note)}catch(e){message(e.message)}
};
$('changes-close').onclick=()=>$('changes-modal').hidden=true;$('changes-cancel').onclick=()=>$('changes-modal').hidden=true;
$('changes-submit').onclick=async()=>{try{await sendChangeRequest($('changes-note').value.trim())}catch(e){message(e.message)}};
$('btn-discard-draft').onclick=async()=>{try{const d=await apiPost('/api/discard-draft',{});message('Draft discarded; restored '+String(d.restoredCommit||'').slice(0,7)+'. Reloading…');setTimeout(()=>location.reload(),600)}catch(e){message(e.message)}};
$('compare-close').onclick=()=>$('compare-modal').hidden=true;
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>selectTab(b.dataset.tab));
window.addEventListener('message',e=>{if(e.source!==$('flow-frame').contentWindow||e.data?.type!=='scrum:flow-size')return;const {width,height}=e.data;if(!Number.isFinite(width)||!Number.isFinite(height))return;$('flow-content').style.width=Math.max(640,Math.min(200000,width))+'px';$('flow-content').style.height=Math.max(480,Math.min(200000,height))+'px'});

/* Populate Static Data & Initial Render */
model.states.forEach(s=>{const o=mk('option','',s);o.value=s;$('state').append(o)});$('state').value='populated';
if(entryList.length>1){$('proto-entry-wrap').hidden=false;entryList.forEach(en=>{const o=mk('option','',en);o.value=en;$('proto-entry').append(o)});$('proto-entry').value=selectedEntry}
model.tokens.colors.forEach(color=>{const c=mk('div','swatch');const i=mk('i');i.style.backgroundColor=color;c.append(i,mk('span','',(model.tokens.colorNames?.[color]?model.tokens.colorNames[color]+' · ':'')+color));$('swatches').append(c)});
model.tokens.typography.forEach(line=>$('typography').append(mk('div','token-sample',line)));
[...model.tokens.spacing,...model.tokens.radius].forEach(line=>$('spacing').append(mk('div','token-sample',line)));
$('components').textContent=model.tokens.components.join('\n');
$('brand-json').textContent=model.documents.brandStyle||'';
$('design').textContent=model.documents.design||'';
$('experience').textContent=model.documents.experience||'';
$('context').textContent=model.documents.context||'';
const mh=document.createElement('tr');['Screen',...model.states].forEach(s=>mh.append(mk('th','',s)));$('matrix').append(mh);
model.screens.forEach(s=>{const tr=document.createElement('tr');tr.append(mk('th','',s.id));model.states.forEach(st=>{const c=(model.evidence?.states||[]).find(e=>(e.screen===s.id||(model.flowBoard&&st!=='populated'))&&e.state===st);tr.append(mk('td','',c&&c.keyboard&&c.passed?'Verified':'—'))});$('matrix').append(tr)});
if(model.screens.length){focusedScreen=model.screens[0].id;focusedViewport=viewports(model.screens[0])[0];selectedEntry=screenEntry(model.screens[0]);if(entryList.length>1)$('proto-entry').value=selectedEntry;protoDevice=defaultDeviceForScreen(model.screens[0])}
refreshHeader();renderBrandKit();renderScreenTree();renderPins();renderInspect();drawBoard();
if(model.screens.length===0){selectTab('kit')}else{selectTab('canvas');requestAnimationFrame(()=>fitAll(false))}
})();
</script></body></html>`;
}
