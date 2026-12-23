/** Standalone Factory Design Studio chrome (Figma-style Flow Board, Artboard Canvas, Play Prototype, Pin Feedback, Brand Kit). Artifact content enters via JSON and textContent only. */
export function designStudioHtml(): string {
  return String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Factory Design Studio</title>
<style>
:root{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#edf0f5;background:#12151b;color-scheme:dark;--line:#323946;--muted:#9aa5b5;--panel:#1c2129;--panel-2:#252c36;--accent:#7dd3fc;--ok:#34d399;--warn:#fbbf24;--bad:#f87171}
*{box-sizing:border-box}body{margin:0;height:100vh;display:flex;flex-direction:column;overflow:hidden}
::selection{background:#7dd3fc;color:#12151b}
button,select,textarea,input{font:inherit;color:inherit}
button,select,input[type=text]{background:var(--panel-2);border:1px solid #454f60;border-radius:7px;padding:6px 10px}
button,select{cursor:pointer}
button:hover,select:hover{background:#303948}
button[aria-pressed=true],button.primary{background:var(--accent);color:#0f172a;border-color:var(--accent);font-weight:600}
button.approve{background:var(--ok);color:#06281c;border-color:var(--ok);font-weight:650}
button.approve:hover{background:#6ee7b7}
button.danger{background:#472024;border-color:#7f373f;color:#fecaca}
button.danger:hover{background:#5d282e}
button:focus-visible,select:focus-visible,textarea:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button:disabled{opacity:.5;cursor:not-allowed}
header{background:var(--panel);border-bottom:1px solid var(--line);padding:10px 16px;display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.brand-block{display:flex;flex-direction:column;gap:2px;min-width:160px}
h1{font-size:15px;margin:0;font-weight:700;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
h2{font-size:19px;margin:0 0 12px}
h3{font-size:14px;margin:24px 0 10px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.pill{display:inline-flex;align-items:center;gap:5px;border-radius:999px;padding:2px 9px;font-size:11px;font-weight:650;border:1px solid var(--line);background:var(--panel-2);color:#e2e8f0}
.pill.draft{background:#3d2e11;border-color:#926a19;color:#fde68a}
.pill.approved{background:#0e3326;border-color:#1e7a5a;color:#a7f3d0}
.pill.new{background:#0e3326;border-color:#1e7a5a;color:#a7f3d0}
.pill.modified{background:#3d2e11;border-color:#926a19;color:#fde68a}
nav,.toolbar,.header-actions{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
nav button{background:transparent;border-color:transparent;padding:6px 9px;font-size:13px}
.header-actions{margin-left:auto}
.toolbar{padding:8px 16px;background:var(--panel);border-bottom:1px solid var(--line);font-size:13px}
main{flex:1;min-height:0;display:flex;overflow:hidden}
#workspace{flex:1;min-width:0;position:relative;overflow:hidden}
section[hidden]{display:none!important}
#flow{height:100%;overflow:hidden;position:relative;touch-action:none;cursor:grab}
#flow.interact{overflow:auto;touch-action:auto;cursor:default}
#flow-content{width:5200px;height:3600px;position:absolute;transform-origin:0 0}
#flow.interact #flow-content{position:relative;width:100%!important;height:100%!important;min-height:100%;transform:none!important}
#flow-frame{width:100%;height:100%;pointer-events:none}
#flow.interact #flow-frame{pointer-events:auto}
#prototype{height:100%;overflow:auto;padding:18px;display:flex;flex-direction:column;align-items:center;gap:12px}
.proto-bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:center;background:var(--panel);border:1px solid var(--line);padding:8px 12px;border-radius:10px}
#prototype-focus{width:max-content;margin:auto}
#canvas{height:100%;overflow:hidden;position:relative;background-image:radial-gradient(#2d3440 1px,transparent 1px);background-size:24px 24px;touch-action:none;cursor:grab}
#canvas:active{cursor:grabbing}
#board{position:absolute;transform-origin:0 0;display:flex;gap:40px;padding:32px}
.screen-column{display:flex;gap:32px;align-items:flex-start}
figure{margin:0;width:max-content}
figcaption{padding:0 0 10px;font-weight:600;display:flex;align-items:center;gap:8px}
figcaption span.title{flex:1}
figcaption button{font-size:12px;padding:4px 8px}
.device{overflow:hidden;background:#fff;color:#18202d;box-shadow:0 18px 40px #0006;width:max-content}
.phone{padding:8px;background:#101217;border:2px solid #59606c;border-radius:46px}
.phone .device-content{border-radius:36px;overflow:hidden;position:relative}
.status-bar{height:32px;background:#fff;display:flex;align-items:center;justify-content:space-between;padding:0 24px;font-weight:650}
.status-bar svg{width:62px;height:16px}
.home-bar{height:22px;background:#fff;display:flex;align-items:center;justify-content:center}
.home-bar:after{content:"";width:128px;height:5px;background:#111;border-radius:8px}
.browser{border-radius:12px}
.browser-bar{height:38px;display:flex;align-items:center;gap:7px;padding:0 14px;background:#e0e5ec}
.browser-bar i{width:10px;height:10px;background:#8793a5;border-radius:50%}
.browser-bar span{background:#f6f8fa;border-radius:5px;margin-left:24px;padding:2px 32px;color:#4a5568;font-size:12px}
iframe{border:0;display:block;background:white}
#board iframe{pointer-events:none}
#board figure.interacting iframe{pointer-events:auto}
#kit{height:100%;overflow:auto;padding:24px 32px;max-width:1180px;margin:auto}
.archetype-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px}
.archetype-card{border:1px solid var(--line);background:var(--panel);border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:6px;cursor:pointer;text-align:left}
.archetype-card:hover{border-color:#64748b}
.archetype-card.selected{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.swatch-row{display:flex;gap:5px;align-items:center}
.dot{width:16px;height:16px;border-radius:999px;border:1px solid rgba(255,255,255,.2)}
.style-controls{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-top:12px;padding:12px;background:var(--panel);border:1px solid var(--line);border-radius:10px}
.style-controls input[type=text]{flex:1;min-width:220px}
#swatches{display:flex;gap:12px;flex-wrap:wrap}
.swatch{width:140px;background:var(--panel);border-radius:8px;overflow:hidden;border:1px solid var(--line)}
.swatch i{display:block;height:64px}
.swatch span{display:block;padding:8px;font-size:12px}
pre{white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--panel);padding:14px;border-radius:8px;border:1px solid var(--line)}
table{border-collapse:collapse;width:100%}
td,th{padding:8px 10px;border:1px solid var(--line);text-align:left;font-size:13px}
#inspect{height:100%;display:flex;overflow:hidden}
#focus{flex:1;min-width:0;overflow:auto;padding:24px;display:flex;justify-content:center;align-items:flex-start}
.pin-stage{position:relative;display:inline-block}
.pin-overlay{position:absolute;inset:0;z-index:30;cursor:crosshair;background:rgba(125,211,252,.04);display:none}
.pin-overlay.active{display:block}
.pin-marker{position:absolute;z-index:40;width:24px;height:24px;border-radius:999px;background:#ef4444;color:#fff;font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:center;transform:translate(-50%,-50%);box-shadow:0 3px 10px rgba(0,0,0,.45);border:2px solid #fff;cursor:pointer}
.pin-marker.resolved{background:#10b981}
.pin-sidebar{width:340px;max-width:42vw;background:var(--panel);border-left:1px solid var(--line);padding:16px;overflow:auto;display:flex;flex-direction:column;gap:12px}
.pin-item{background:var(--panel-2);border:1px solid var(--line);border-radius:9px;padding:10px;display:flex;flex-direction:column;gap:6px}
.pin-item-head{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:650}
textarea{width:100%;min-height:68px;background:#12151b;border:1px solid #454f60;border-radius:7px;padding:8px;resize:vertical}
#message{padding:0 16px;min-height:0;color:#fde68a;background:var(--panel);font-size:12px}
#message:not(:empty){padding:6px 16px;border-bottom:1px solid var(--line)}
label{display:flex;gap:6px;align-items:center}
.muted,.revision,.hint{font-size:12px;color:var(--muted)}
.token-sample{border-bottom:1px solid var(--line);padding:10px 0}
#zoom{min-width:40px;text-align:center;font-variant-numeric:tabular-nums}
.modal-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.68);z-index:100;display:flex;align-items:center;justify-content:center;padding:24px}
.modal-backdrop[hidden]{display:none!important}
.modal-box{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px;max-width:96vw;max-height:92vh;overflow:auto;display:flex;flex-direction:column;gap:12px;min-width:340px}
.compare-grid{display:flex;gap:24px;flex-wrap:wrap;justify-content:center}
.compare-col{display:flex;flex-direction:column;gap:8px;align-items:center}
@media(max-width:900px){header{gap:8px;padding:10px}#inspect{flex-direction:column}.pin-sidebar{width:100%;max-width:none;border-left:0;border-top:1px solid var(--line);max-height:260px}.hint{display:none}}
</style></head><body>
<header>
  <div class="brand-block">
    <h1><span id="project-title">Factory Design Studio</span><span id="status-badge" class="pill">Loading</span><span id="style-badge" class="pill" hidden></span></h1>
    <div id="revision" class="revision"></div>
  </div>
  <nav aria-label="Workspaces">
    <button data-tab="flow" hidden>Flow Board</button>
    <button data-tab="canvas" aria-pressed="true">Artboard Canvas</button>
    <button data-tab="prototype">▶ Play Prototype</button>
    <button data-tab="inspect">Inspect &amp; Pin <span id="nav-pin-count"></span></button>
    <button data-tab="kit">Brand &amp; Design Kit</button>
  </nav>
  <div class="header-actions">
    <button id="btn-prep" hidden>Prepare / Update Design…</button>
    <button id="btn-play-quick" class="primary">▶ Play</button>
    <button id="btn-request-changes" hidden>Request Changes</button>
    <button id="btn-discard-draft" class="danger" hidden>Discard Draft</button>
    <button id="btn-approve" class="approve" hidden>Approve Design</button>
  </div>
</header>
<div class="toolbar">
  <label>State <select id="state"></select></label>
  <label>Screen <select id="screen"><option value="">All Screens</option></select></label>
  <label>Viewport <select id="viewport"><option value="auto">Auto (By Surface)</option><option value="both">Desktop + Mobile</option><option value="desktop">Desktop 1280×800</option><option value="tablet-landscape">Tablet Landscape 1280×800</option><option value="tablet">Tablet Portrait 820×1180</option><option value="mobile">Mobile 390×844</option></select></label>
  <label id="changed-filter-wrap" hidden><input id="changed-only" type="checkbox">Changed / New Only</label>
  <button id="flow-mode-toggle" hidden aria-pressed="true">Pan &amp; Zoom</button>
  <button id="fit">Fit all</button>
  <button id="actual">100%</button>
  <button id="zoom-out" aria-label="Zoom out">−</button>
  <span id="zoom"></span>
  <button id="zoom-in" aria-label="Zoom in">+</button>
  <span class="hint">Drag to pan · Ctrl/⌘ + Wheel to zoom</span>
  <span id="badge" class="muted" style="margin-left:auto"></span>
</div>
<div id="message" role="status" aria-live="polite"></div>
<main>
  <div id="workspace">
    <section id="canvas" aria-label="Artboard Canvas (Figma Overview)"><div id="board"></div></section>
    <section id="flow" class="interact" hidden aria-label="Story-grouped Flow Board"><div id="flow-content"><iframe id="flow-frame" title="User journeys flow board" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe></div></section>
    <section id="prototype" hidden aria-label="Playable Interactive Prototype">
      <div class="proto-bar">
        <label id="proto-entry-wrap" hidden>Entry <select id="proto-entry"></select></label>
        <label>Device <select id="proto-device"><option value="iphone">Mobile (iPhone)</option><option value="android">Mobile (Android)</option><option value="tablet-landscape">Tablet Landscape (1280×800)</option><option value="tablet">Tablet Portrait (820×1180)</option><option value="desktop">Desktop (1280×800)</option></select></label>
        <button id="proto-restart">↺ Restart</button>
        <button id="proto-hotspots">Hotspot hints</button>
        <button id="proto-open-standalone">Open Standalone Tab</button>
      </div>
      <div id="prototype-focus"></div>
    </section>
    <section id="inspect" hidden>
      <div id="focus"></div>
      <aside class="pin-sidebar">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <strong style="font-size:14px">Pin Comments</strong>
          <button id="btn-drop-pin" aria-pressed="false">Drop Pin</button>
        </div>
        <div class="muted">Toggle "Drop Pin" then click anywhere on the screen to leave coordinates feedback.</div>
        <div id="pin-composer" hidden style="display:flex;flex-direction:column;gap:6px;background:var(--panel-2);padding:10px;border-radius:8px;border:1px solid var(--accent)">
          <div id="pin-composer-meta" class="muted"></div>
          <textarea id="pin-composer-note" placeholder="What should change at this spot?"></textarea>
          <div style="display:flex;gap:6px;justify-content:flex-end">
            <button id="pin-composer-cancel">Cancel</button>
            <button id="pin-composer-save" class="primary">Add Pin</button>
          </div>
        </div>
        <div id="pin-list" style="display:flex;flex-direction:column;gap:8px"></div>
        <div style="margin-top:auto;display:flex;flex-direction:column;gap:6px;padding-top:10px;border-top:1px solid var(--line)">
          <textarea id="general-change-note" placeholder="Optional overall feedback note…"></textarea>
          <button id="btn-sidebar-send" class="primary" hidden>Send Feedback (Request Changes)</button>
        </div>
      </aside>
    </section>
    <section id="kit" hidden>
      <h2>Brand Style &amp; Design System Kit</h2>
      <div id="brand-style-section">
        <p class="muted" style="margin-top:0">Choose a visual personality for both in-app UI and Store Asset Studio. Lock it when you want agents to follow this archetype strictly.</p>
        <div id="archetype-grid" class="archetype-grid"></div>
        <div class="style-controls">
          <label><input id="style-lock" type="checkbox">Lock Brand Style</label>
          <input id="style-notes" type="text" placeholder="Optional custom notes (mascot, palette tweaks, tone…)">
          <button id="btn-save-style" class="primary" hidden>Save Brand Style</button>
        </div>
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
  </div>
</main>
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
    <label style="flex-direction:column;align-items:stretch;gap:4px">
      <span>Mode</span>
      <select id="prep-mode">
        <option value="new">New App/Web Design (0 → 1)</option>
        <option value="feature-update">Feature Update Preview</option>
        <option value="adopt-incremental">Adopt Existing App (Incremental)</option>
        <option value="adopt-full">Adopt Full Baseline</option>
      </select>
    </label>
    <label style="flex-direction:column;align-items:stretch;gap:4px">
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
let model, zoom=.85, x=0, y=0, space=false, drag=null, focusedScreen='', focusedViewport='mobile', activeTab='canvas';
let dropPinMode=false, pendingPin=null, pins=[], selectedArchetype='', changedMap=new Map(), protoDevice='', selectedEntry='', flowInteract=true;
const sizes={desktop:[1280,800],'tablet-landscape':[1280,800],tablet:[820,1180],mobile:[390,844]};
const text=(tag,content)=>{const el=document.createElement(tag);el.textContent=content;return el};
const message=s=>$('message').textContent=s;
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
function parseVp(vp){const m=/^(\d+)\s*x\s*(\d+)$/i.exec(String(vp||''));return m?[Number(m[1]),Number(m[2])]:null}
function screenEntry(s){return (s&&s.entry)||model.defaultEntry||selectedEntry||'index.html'}
function frameSize(s,viewport){
  const parsed=parseVp(s&&s.viewport);
  if(viewport==='tablet-landscape')return [1280,800];
  if(viewport==='tablet')return parsed&&parsed[1]>parsed[0]?parsed:sizes.tablet;
  if(viewport==='desktop')return parsed&&parsed[0]>=parsed[1]&&parsed[0]>=1000?parsed:sizes.desktop;
  return sizes[viewport]||sizes.mobile;
}
function defaultDeviceForScreen(s){
  const parsed=parseVp(s&&s.viewport);
  if(parsed){if(parsed[0]>=1000&&parsed[0]>=parsed[1])return 'tablet-landscape';if(parsed[1]>parsed[0]&&parsed[0]>=600)return 'tablet'}
  if(s&&s.surface==='desktop')return 'desktop';
  return 'iphone';
}
function refreshHeader(){
  $('project-title').textContent=model.projectName||model.runId||'Factory Design Studio';
  const changedCount=[...changedMap.values()].filter(v=>v==='new'||v==='modified').length;
  const st=$('status-badge');
  st.className='pill '+(model.status==='draft'?'draft':model.status==='approved'?'approved':'');
  st.textContent=model.status==='draft'?(changedCount?'Draft · '+changedCount+' changed':'Draft · Pending Approval'):model.status==='approved'?'Approved':model.source==='open-design-link'?'Open Design Link':'No Screens Yet';
  const sb=$('style-badge');
  if(model.brandStyle){
    const spec=(model.archetypes||[]).find(a=>a.id===model.brandStyle.archetype);
    sb.hidden=false;
    sb.textContent=(spec?spec.label:model.brandStyle.archetype)+(model.brandStyle.locked?' 🔒':'');
  } else sb.hidden=true;
  $('revision').textContent=(model.source==='factory-native'?'Factory-native':'External link')+' · r'+(model.revision||0)+' · '+(model.design?.digest||'').slice(0,10);
  $('badge').textContent=model.screens.length+' screen'+(model.screens.length===1?'':'s');
  $('btn-prep').hidden=!(canMutate&&model.canPrep!==false);
  $('btn-approve').hidden=!canMutate||model.screens.length===0;
  $('btn-request-changes').hidden=!canMutate;
  $('btn-request-changes').textContent=pins.length?'Request Changes ('+pins.length+')':'Request Changes';
  $('btn-discard-draft').hidden=!(canMutate&&model.status==='draft'&&model.hasApprovedSnapshot);
  $('btn-save-style').hidden=!canMutate;
  $('btn-sidebar-send').hidden=!canMutate;
  $('nav-pin-count').textContent=pins.length?'('+pins.length+')':'';
  $('changed-filter-wrap').hidden=changedCount===0;
}
refreshHeader();
model.states.forEach(s=>{const o=text('option',s);o.value=s;$('state').append(o)});$('state').value='populated';
model.screens.forEach(s=>{const tag=changedMap.get(s.id);const o=text('option',(s.title||s.id)+(tag==='new'?' [NEW]':tag==='modified'?' [MODIFIED]':''));o.value=s.id;$('screen').append(o)});
const entryList=Array.isArray(model.entries)?model.entries:[];
if(entryList.length>1){
  $('proto-entry-wrap').hidden=false;
  entryList.forEach(en=>{const o=text('option',en);o.value=en;$('proto-entry').append(o)});
  $('proto-entry').value=selectedEntry;
}
const viewports=s=>{
  const v=$('viewport').value;
  if(v!=='auto')return v==='both'?['mobile','desktop']:[v];
  const parsed=parseVp(s&&s.viewport);
  if(parsed){
    if(parsed[0]>=1000&&parsed[0]>=parsed[1])return ['tablet-landscape'];
    if(parsed[1]>parsed[0]&&parsed[0]>=600)return ['tablet'];
  }
  return s.surface==='mobile'?['mobile']:s.surface==='desktop'?['desktop']:['mobile','desktop'];
};
function frame(screen,viewport,srcOverride,screenObj){
  const f=document.createElement('iframe');const [w,h]=frameSize(screenObj,viewport);f.width=w;f.height=h;f.title=screen+' '+viewport;f.sandbox='allow-scripts';f.referrerPolicy='no-referrer';
  f.src=srcOverride||mockupUrl(screenEntry(screenObj),{screen,state:$('state').value,viewport});
  f.addEventListener('load',()=>{try{f.contentWindow.postMessage({type:'scrum:set-state',screen,state:$('state').value,viewport},'*')}catch{}});
  return f;
}
function device(content,viewport){
  const d=text('div','');d.className='device '+(viewport==='mobile'?'phone':'browser');const inner=text('div','');inner.className='device-content';
  if(viewport==='mobile'){
    const status=text('div','9:41');status.className='status-bar';
    const icons=document.createElementNS('http://www.w3.org/2000/svg','svg');icons.setAttribute('viewBox','0 0 62 16');icons.setAttribute('aria-label','Signal, Wi-Fi and battery');
    for(const [tag,attrs] of [['path',{d:'M1 12V10 M5 12V7 M9 12V4 M13 12V1 M20 5Q27 -1 34 5 M23 8Q27 4 31 8 M26 11h2',fill:'none',stroke:'currentColor','stroke-width':'2'}],['rect',{x:'40',y:'3',width:'18',height:'10',rx:'2',fill:'none',stroke:'currentColor'}],['rect',{x:'42',y:'5',width:'13',height:'6',fill:'currentColor'}],['path',{d:'M60 6v4',stroke:'currentColor','stroke-width':'2'}]]){const el=document.createElementNS(icons.namespaceURI,tag);Object.entries(attrs).forEach(([k,v])=>el.setAttribute(k,v));icons.append(el)}
    status.append(icons);inner.append(status);
  } else {
    const bar=text('div','');bar.className='browser-bar';for(let i=0;i<3;i++)bar.append(text('i',''));bar.append(text('span','Product preview'));inner.append(bar);
  }
  inner.append(content);if(viewport==='mobile'){const home=text('div','');home.className='home-bar';inner.append(home)}d.append(inner);return d;
}
function drawBoard(){
  $('board').replaceChildren();
  const onlyChanged=$('changed-only').checked;
  const list=model.screens.filter(s=>(!$('screen').value||s.id===$('screen').value)&&(!onlyChanged||['new','modified'].includes(changedMap.get(s.id))));
  if(!list.length){$('board').append(text('div','No screens match the current filter.'));return}
  list.forEach(s=>{
    const col=text('div','');col.className='screen-column';const ch=changedMap.get(s.id);
    viewports(s).forEach(v=>{
      const figure=document.createElement('figure'),caption=text('figcaption','');
      const [fw,fh]=frameSize(s,v);
      const title=text('span',(s.title||s.id)+' · '+v+' '+fw+'×'+fh);title.className='title';caption.append(title);
      if(ch==='new'||ch==='modified'){const b=text('span',ch==='new'?'NEW':'MODIFIED');b.className='pill '+ch;caption.append(b)}
      const playBtn=text('button','▶ Play');playBtn.onclick=()=>{focusedScreen=s.id;focusedViewport=v;selectedEntry=screenEntry(s);if(entryList.length>1)$('proto-entry').value=selectedEntry;protoDevice=defaultDeviceForScreen(s);drawPrototype();selectTab('prototype')};
      const pinBtn=text('button','Pin');pinBtn.onclick=()=>{focusedScreen=s.id;focusedViewport=v;dropPinMode=true;updatePinUi();drawFocus();selectTab('inspect')};
      caption.append(playBtn,pinBtn);
      if(model.hasApprovedSnapshot&&(ch==='modified'||!onlyChanged)){
        const cmp=text('button','Compare');cmp.onclick=()=>openCompare(s.id,v);caption.append(cmp);
      }
      figure.append(caption);figure.append(device(frame(s.id,v,undefined,s),v));col.append(figure);
    });
    $('board').append(col);
  });
  transform();
}
function drawFocus(){
  const s=model.screens.find(s=>s.id===focusedScreen)||model.screens[0];if(!s){$('focus').replaceChildren(text('div','No screens to inspect yet.'));return}
  focusedScreen=s.id;
  const stage=text('div','');stage.className='pin-stage';
  const f=frame(focusedScreen,focusedViewport,undefined,s);
  stage.append(device(f,focusedViewport));
  const overlay=text('div','');overlay.className='pin-overlay'+(dropPinMode?' active':'');
  overlay.onclick=e=>{
    if(!dropPinMode)return;
    const rect=overlay.getBoundingClientRect();
    pendingPin={screenId:focusedScreen,viewport:focusedViewport,state:$('state').value,xPct:Number((((e.clientX-rect.left)/rect.width)*100).toFixed(2)),yPct:Number((((e.clientY-rect.top)/rect.height)*100).toFixed(2))};
    $('pin-composer').hidden=false;
    $('pin-composer-meta').textContent=pendingPin.screenId+' · '+pendingPin.viewport+' · '+pendingPin.state+' @ ('+pendingPin.xPct+'%, '+pendingPin.yPct+'%)';
    $('pin-composer-note').value='';$('pin-composer-note').focus();
  };
  stage.append(overlay);
  pins.filter(p=>p.screenId===focusedScreen).forEach((p,idx)=>{
    const marker=text('button',String(pins.indexOf(p)+1));marker.className='pin-marker'+(p.resolved?' resolved':'');
    marker.style.left=p.xPct+'%';marker.style.top=p.yPct+'%';marker.title=p.note;
    marker.onclick=e=>{e.stopPropagation();message('Pin #'+(pins.indexOf(p)+1)+': '+p.note)};
    stage.append(marker);
  });
  $('focus').replaceChildren(stage);
  renderPinList();
}
function renderPinList(){
  $('pin-list').replaceChildren();
  if(!pins.length){$('pin-list').append(text('div','No pins yet.'));return}
  pins.forEach((p,i)=>{
    const item=text('div','');item.className='pin-item';
    const head=text('div','');head.className='pin-item-head';
    head.append(text('span','#'+(i+1)+' '+p.screenId+' ('+p.xPct+'%, '+p.yPct+'%)'));
    const body=text('div',p.note);body.style.fontSize='13px';
    const actions=text('div','');actions.style.cssText='display:flex;gap:6px;flex-wrap:wrap';
    const jump=text('button','Jump');jump.onclick=()=>{focusedScreen=p.screenId;focusedViewport=p.viewport;$('state').value=p.state;drawFocus()};
    const del=text('button','Delete');del.onclick=async()=>{pins.splice(i,1);await persistPins();drawFocus();refreshHeader()};
    actions.append(jump,del);item.append(head,body,actions);$('pin-list').append(item);
  });
}
function updatePinUi(){$('btn-drop-pin').setAttribute('aria-pressed',String(dropPinMode));document.querySelectorAll('.pin-overlay').forEach(el=>el.classList.toggle('active',dropPinMode))}
async function persistPins(){
  refreshHeader();
  if(!canMutate)return;
  try{await apiPost('/api/pins',{pins});message('Pins saved.')}catch(e){message(e.message)}
}
function drawPrototype(){
  const s=model.screens.find(s=>s.id===focusedScreen)||model.screens[0];if(!s){$('prototype-focus').replaceChildren(text('div','No interactive prototype screens yet.'));return}
  const dev=protoDevice||defaultDeviceForScreen(s);
  protoDevice=dev;
  $('proto-device').value=dev;
  const vp=dev==='desktop'?'desktop':dev==='tablet-landscape'?'tablet-landscape':dev==='tablet'?'tablet':'mobile';
  const activeEntry=selectedEntry||screenEntry(s);
  if(entryList.length>1)$('proto-entry').value=activeEntry;
  const [fw,fh]=frameSize(s,vp);
  const f=document.createElement('iframe');f.width=fw;f.height=fh;f.title='Interactive Prototype';f.sandbox='allow-scripts';f.referrerPolicy='no-referrer';
  f.src=mockupUrl(activeEntry,{screen:s.id,state:$('state').value,viewport:vp,frame:vp==='mobile'?dev:undefined});
  f.addEventListener('load',()=>{try{f.contentWindow.postMessage({type:'scrum:set-state',screen:s.id,state:$('state').value,viewport:vp},'*')}catch{}});
  if(vp==='mobile'&&model.frames?.length){
    f.width=dev==='android'?440:430;f.height=900;
    $('prototype-focus').replaceChildren(f);
  } else $('prototype-focus').replaceChildren(device(f,vp));
}
async function openCompare(screenId,vp){
  const s=model.screens.find(item=>item.id===screenId);
  const [fw,fh]=frameSize(s,vp);
  $('compare-title').textContent='Compare vs Approved · '+screenId;
  $('compare-before').replaceChildren(text('div','Loading approved snapshot…'));
  $('compare-after').replaceChildren(device(frame(screenId,vp,undefined,s),vp));
  $('compare-modal').hidden=false;
  if(model.assetBase&&!window.__factoryBundle){
    const f=document.createElement('iframe');f.width=fw;f.height=fh;f.sandbox='allow-scripts';f.referrerPolicy='no-referrer';
    f.src=mockupUrl(screenEntry(s),{screen:screenId,state:$('state').value,viewport:vp},true);
    $('compare-before').replaceChildren(device(f,vp));
    return;
  }
  try{
    const r=await fetch(apiUrl('/api/approved-snapshot'));
    const d=await r.json();
    if(!r.ok||!d.ok||!d.studioHtml){$('compare-before').replaceChildren(text('div','No approved snapshot available.'));return}
    const f=document.createElement('iframe');f.width=fw;f.height=fh;f.sandbox='allow-scripts';f.referrerPolicy='no-referrer';
    f.srcdoc=d.studioHtml;
    $('compare-before').replaceChildren(device(f,vp));
  }catch(e){$('compare-before').replaceChildren(text('div',e.message))}
}
function renderBrandKit(){
  const grid=$('archetype-grid');grid.replaceChildren();
  (model.archetypes||[]).forEach(spec=>{
    const card=document.createElement('button');card.type='button';card.className='archetype-card'+(selectedArchetype===spec.id?' selected':'');
    const title=text('strong',spec.label);
    const ex=text('span',spec.examples);ex.className='muted';
    const sum=text('span',spec.summary);sum.style.fontSize='12px';
    const dots=text('div','');dots.className='swatch-row';
    [spec.palette.canvas,spec.palette.accent,spec.palette.secondaryAccent||spec.palette.primaryInk].forEach(c=>{const dot=text('i','');dot.className='dot';dot.style.backgroundColor=c;dots.append(dot)});
    card.append(dots,title,ex,sum);
    card.onclick=()=>{selectedArchetype=spec.id;renderBrandKit()};
    grid.append(card);
  });
  $('style-lock').checked=Boolean(model.brandStyle?.locked);
  $('style-notes').value=model.brandStyle?.customNotes||'';
}
renderBrandKit();
function switchState(){document.querySelectorAll('iframe').forEach(f=>{try{const u=new URL(f.src);f.contentWindow.postMessage({type:'scrum:set-state',screen:u.searchParams.get('screen'),state:$('state').value,viewport:u.searchParams.get('viewport')},'*')}catch{}})}
function transform(){if(activeTab==='flow'&&flowInteract){$('zoom').textContent='100%';return}(activeTab==='flow'?$('flow-content'):$('board')).style.transform='translate('+x+'px,'+y+'px) scale('+zoom+')';$('zoom').textContent=Math.round(zoom*100)+'%'}
function scale(value){const old=zoom;zoom=Math.max(.08,Math.min(2,value));const c=$(activeTab==='flow'?'flow':'canvas').getBoundingClientRect();x=c.width/2-(c.width/2-x)*zoom/old;y=c.height/2-(c.height/2-y)*zoom/old;transform()}
function fit(readable=true){if(activeTab==='flow'&&flowInteract){transform();return}const b=$(activeTab==='flow'?'flow-content':'board'),w=Math.max(1,b.scrollWidth),h=Math.max(1,b.scrollHeight),c=$(activeTab==='flow'?'flow':'canvas');zoom=Math.min((c.clientWidth-24)/w,(c.clientHeight-24)/h,1);zoom=Math.max(readable?.75:.08,zoom);x=12;y=12;transform()}
$('fit').onclick=()=>fit(false);$('actual').onclick=()=>scale(1);$('zoom-in').onclick=()=>scale(zoom*1.2);$('zoom-out').onclick=()=>scale(zoom/1.2);
$('workspace').addEventListener('wheel',e=>{if(!['canvas','flow'].includes(activeTab)||(activeTab==='flow'&&flowInteract))return;if(e.ctrlKey||e.metaKey){e.preventDefault();scale(zoom*Math.exp(-e.deltaY*.004))}else{e.preventDefault();x-=e.deltaX;y-=e.deltaY;transform()}},{passive:false});
document.addEventListener('keydown',e=>{if(e.code==='Space'&&!/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)){e.preventDefault();space=true;document.querySelectorAll('#board iframe').forEach(f=>f.style.pointerEvents='none')}});
document.addEventListener('keyup',e=>{if(e.code==='Space'){space=false;document.querySelectorAll('#board iframe').forEach(f=>f.style.pointerEvents='')}});
window.addEventListener('blur',()=>{space=false;drag=null;document.querySelectorAll('#board iframe').forEach(f=>f.style.pointerEvents='')});
$('workspace').onpointerdown=e=>{if(['canvas','flow'].includes(activeTab)&&!(activeTab==='flow'&&flowInteract)&&(space||e.button===0||e.button===1)&&!e.target.closest('button,select,input,a')){drag=[e.clientX,e.clientY,x,y];$('workspace').setPointerCapture(e.pointerId)}};
$('workspace').onpointermove=e=>{if(drag){x=drag[2]+e.clientX-drag[0];y=drag[3]+e.clientY-drag[1];transform()}};$('workspace').onpointerup=()=>drag=null;$('workspace').onpointercancel=()=>drag=null;
function syncFlowModeUi(){$('flow').classList.toggle('interact',flowInteract);$('flow-mode-toggle').textContent=flowInteract?'Pan & Zoom':'Interact';$('flow-mode-toggle').setAttribute('aria-pressed',String(!flowInteract));transform()}
$('flow-mode-toggle').onclick=()=>{flowInteract=!flowInteract;syncFlowModeUi();if(!flowInteract)requestAnimationFrame(()=>fit(false))};
function filtersChanged(){const s=model.screens.find(s=>s.id===$('screen').value)||model.screens.find(s=>s.id===focusedScreen)||model.screens[0];if(s){focusedScreen=s.id;focusedViewport=viewports(s)[0];selectedEntry=screenEntry(s)}drawBoard();drawFocus();drawPrototype();requestAnimationFrame(()=>fit())}
$('state').onchange=switchState;$('screen').onchange=filtersChanged;$('viewport').onchange=filtersChanged;$('changed-only').onchange=drawBoard;
$('proto-entry').onchange=()=>{selectedEntry=$('proto-entry').value;drawPrototype()};
$('proto-device').onchange=()=>{protoDevice=$('proto-device').value;drawPrototype()};
$('proto-restart').onclick=()=>drawPrototype();
$('proto-hotspots').onclick=()=>{document.querySelectorAll('#prototype iframe').forEach(f=>{try{f.contentWindow.postMessage({type:'factory:hotspot-flash'},'*')}catch{}})};
$('proto-open-standalone').onclick=()=>{const s=model.screens.find(item=>item.id===focusedScreen)||model.screens[0];const target=mockupUrl(selectedEntry||screenEntry(s),{screen:s?s.id:undefined,state:$('state').value});window.open(target,'_blank','noopener')};
$('btn-play-quick').onclick=()=>selectTab('prototype');
$('btn-prep').onclick=()=>{$('prep-mode').value=model.screens.length?'feature-update':'new';$('prep-brief').value='';$('prep-modal').hidden=false;$('prep-brief').focus()};
$('prep-close').onclick=()=>$('prep-modal').hidden=true;
$('prep-cancel').onclick=()=>$('prep-modal').hidden=true;
$('prep-submit').onclick=async()=>{try{const d=await apiPost('/api/prep',{mode:$('prep-mode').value,brief:$('prep-brief').value.trim(),archetype:model.brandStyle?.archetype,lockStyle:model.brandStyle?.locked});$('prep-modal').hidden=true;message(d.message||'Design wave dispatched to Supervisor.')}catch(e){message(e.message)}};
$('btn-drop-pin').onclick=()=>{dropPinMode=!dropPinMode;updatePinUi()};
$('pin-composer-cancel').onclick=()=>{pendingPin=null;$('pin-composer').hidden=true};
$('pin-composer-save').onclick=async()=>{const note=$('pin-composer-note').value.trim();if(!note||!pendingPin)return;pins.push({id:'pin-'+Date.now()+'-'+Math.random().toString(36).slice(2,6),...pendingPin,note,createdAt:new Date().toISOString()});pendingPin=null;$('pin-composer').hidden=true;dropPinMode=false;updatePinUi();await persistPins();drawFocus()};
$('btn-save-style').onclick=async()=>{try{const d=await apiPost('/api/brand-style',{archetype:selectedArchetype,locked:$('style-lock').checked,customNotes:$('style-notes').value});model.brandStyle=d.brandStyle;refreshHeader();$('brand-json').textContent=JSON.stringify(d.brandStyle,null,2);message('Brand style saved'+(d.commitSha?' ('+d.commitSha.slice(0,7)+')':'')+'.')}catch(e){message(e.message)}};
$('btn-approve').onclick=async()=>{try{const d=await apiPost('/api/approve',{});model.status='approved';model.hasApprovedSnapshot=true;model.approvedCommit=d.commitSha||model.approvedCommit;pins=[];refreshHeader();drawBoard();drawFocus();message('Design approved and committed'+(d.commitSha?' ('+d.commitSha.slice(0,7)+')':'')+'. Supervisor notified.')}catch(e){message(e.message)}};
const openChanges=()=>{ $('changes-summary').textContent=pins.length+' pin comment(s) will be sent with this request.';$('changes-note').value=$('general-change-note').value;$('changes-modal').hidden=false};
$('btn-request-changes').onclick=openChanges;
$('btn-sidebar-send').onclick=openChanges;
$('changes-close').onclick=()=>$('changes-modal').hidden=true;
$('changes-cancel').onclick=()=>$('changes-modal').hidden=true;
$('changes-submit').onclick=async()=>{try{const note=$('changes-note').value.trim();await apiPost('/api/request-changes',{pins,note,activeScreen:focusedScreen});$('changes-modal').hidden=true;model.status='draft';refreshHeader();message('Change request sent to Supervisor ('+pins.length+' pin(s)).')}catch(e){message(e.message)}};
$('btn-discard-draft').onclick=async()=>{try{const d=await apiPost('/api/discard-draft',{});message('Draft discarded; restored '+String(d.restoredCommit||'').slice(0,7)+'. Reloading…');setTimeout(()=>location.reload(),600)}catch(e){message(e.message)}};
$('compare-close').onclick=()=>$('compare-modal').hidden=true;
function selectTab(tab){['flow','canvas','prototype','kit','inspect'].forEach(id=>$(id).hidden=id!==tab);activeTab=tab;document.querySelectorAll('[data-tab]').forEach(n=>n.setAttribute('aria-pressed',String(n.dataset.tab===tab)));$('flow-mode-toggle').hidden=!(tab==='flow'&&model.flowBoard);if(tab==='flow')syncFlowModeUi();if(tab==='canvas'||(tab==='flow'&&!flowInteract))requestAnimationFrame(()=>fit())}
window.addEventListener('message',e=>{if(e.source!==$('flow-frame').contentWindow||e.data?.type!=='scrum:flow-size')return;const {width,height}=e.data;if(!Number.isFinite(width)||!Number.isFinite(height))return;$('flow-content').style.width=Math.max(640,Math.min(200000,width))+'px';$('flow-content').style.height=Math.max(480,Math.min(200000,height))+'px'});
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>selectTab(b.dataset.tab));
new ResizeObserver(()=>{if(!$('canvas').hidden)fit()}).observe($('canvas'));
model.tokens.colors.forEach(color=>{const c=document.createElement('div');c.className='swatch';const i=document.createElement('i');i.style.backgroundColor=color;c.append(i,text('span',(model.tokens.colorNames?.[color]?model.tokens.colorNames[color]+' · ':'')+color));$('swatches').append(c)});
model.tokens.typography.forEach(line=>{const p=text('div',line);p.className='token-sample';$('typography').append(p)});
[...model.tokens.spacing,...model.tokens.radius].forEach(line=>{const row=text('div',line);row.className='token-sample';$('spacing').append(row)});
$('components').textContent=model.tokens.components.join('\n');
$('brand-json').textContent=model.documents.brandStyle||'';
$('design').textContent=model.documents.design||'';
$('experience').textContent=model.documents.experience||'';
$('context').textContent=model.documents.context||'';
const head=document.createElement('tr');['Screen',...model.states].forEach(s=>head.append(text('th',s)));$('matrix').append(head);
model.screens.forEach(s=>{const tr=document.createElement('tr');tr.append(text('th',s.id));model.states.forEach(state=>{const c=(model.evidence?.states||[]).find(c=>(c.screen===s.id||(model.flowBoard&&state!=='populated'))&&c.state===state);tr.append(text('td',c&&c.keyboard&&c.passed?'Verified':'—'))});$('matrix').append(tr)});
if(model.screens.length){focusedScreen=model.screens[0].id;focusedViewport=viewports(model.screens[0])[0];selectedEntry=screenEntry(model.screens[0]);if(entryList.length>1)$('proto-entry').value=selectedEntry;protoDevice=defaultDeviceForScreen(model.screens[0])}
drawBoard();drawFocus();drawPrototype();
const flowTab=document.querySelector('[data-tab=flow]');flowTab.hidden=!model.flowBoard;
if(model.screens.length===0){selectTab('kit')}else if(model.flowBoard){$('flow-frame').src=mockupUrl('screens.html');selectTab('flow')}else{selectTab('canvas');requestAnimationFrame(()=>fit())}
})();
</script></body></html>`;
}
