/** Token-bound Factory Design Studio server (loopback + Tailscale/LAN host IPs). */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { networkInterfaces } from 'node:os';
import { FactoryError } from '../errors.ts';
import { commitDesignStudioFilesOnRoot } from '../workspace.ts';
import {
  assertContainedDesignFile,
  computeDesignBundleDigest,
  defaultBrandStyleProfile,
  DESIGN_STATE_REL_PATH,
  DESIGN_STYLE_REL_PATH,
  discardDesignDraftToApproved,
  isBrandStyleArchetypeId,
  parseDesignPinComment,
  readApprovedDesignFilesFromGit,
  readBrandStyle,
  readDesignState,
  writeBrandStyle,
  writeDesignState,
  type BrandStyleArchetypeId,
  type BrandStyleProfile,
  type DesignPinComment,
} from '../design-studio/brand-style.ts';
import type { DesignLeadPublicView } from '../design-lead.ts';
import { designStudioHtml } from './design-studio.ts';
import { approvedSnapshotBundle, designStudioModel, linkedPreviewBundle } from './preview-bundle.ts';

export const previews = new Map<string, { server: Server; url: string; urls: string[]; fingerprint: string }>();
export const PREVIEW_IDLE_TIMEOUT_MS = 24 * 60 * 60_000;
const MAX_JSON_BODY_BYTES = 256 * 1024;
const VALID_PREP_MODES = new Set(['new', 'adopt-incremental', 'adopt-full', 'feature-update']);

export type DesignStudioPrepMode = 'new' | 'adopt-incremental' | 'adopt-full' | 'feature-update';

export interface DesignStudioServerHooks {
  getApprovedCommit?: () => string | undefined;
  getDesignLeadStatus?: () => DesignLeadPublicView | null;
  onBrandStyleSaved?: (info: { profile: BrandStyleProfile; commitSha?: string }) => void | Promise<void>;
  onApprove?: (info: { digest: string; commitSha?: string; screenCount: number; archetype?: string; notifySupervisor?: boolean }) => void | Promise<void>;
  onRequestChanges?: (info: { pins: DesignPinComment[]; note: string; activeScreen?: string; commitSha?: string }) => void | Promise<void>;
  onSendDesignLeadMessage?: (info: { message: string; pins: DesignPinComment[]; activeScreen?: string }) => Promise<{ ok: boolean; message?: string; designLead?: DesignLeadPublicView }> | { ok: boolean; message?: string; designLead?: DesignLeadPublicView };
  onCancelDesignLead?: () => Promise<{ ok: boolean; message?: string }> | { ok: boolean; message?: string };
  onDiscardDraft?: (info: { restoredCommit: string; commitSha?: string }) => void | Promise<void>;
  onPrepDesign?: (info: {
    mode: DesignStudioPrepMode;
    brief?: string;
    archetype?: BrandStyleArchetypeId;
    lockStyle?: boolean;
  }) => Promise<{ ok: true; message?: string } | { ok: false; message: string }> | { ok: true; message?: string } | { ok: false; message: string };
}

function mimeForRelPath(relPath: string): string {
  const ext = relPath.split('.').pop()?.toLowerCase() ?? '';
  return (
    ({
      html: 'text/html; charset=utf-8',
      htm: 'text/html; charset=utf-8',
      css: 'text/css; charset=utf-8',
      js: 'text/javascript; charset=utf-8',
      mjs: 'text/javascript; charset=utf-8',
      svg: 'image/svg+xml',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      gif: 'image/gif',
      ico: 'image/x-icon',
      json: 'application/json; charset=utf-8',
      woff: 'font/woff',
      woff2: 'font/woff2',
      ttf: 'font/ttf',
    } as Record<string, string>)[ext] ?? 'application/octet-stream'
  );
}

function safeDecodeRelPath(rawSuffix: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSuffix);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes('\0') || decoded.startsWith('/') || decoded.includes('\\')) return null;
  const parts = decoded.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  return decoded;
}

function injectHttpMockupBridge(html: string): string {
  const bridge =
    `<script>(()=>{const route=Object.fromEntries(new URLSearchParams(location.search));` +
    `let isolated=false;function show(){document.documentElement.style.visibility="visible"}` +
    `function mountSolo(finalPass){if(isolated||!route.soloScreen)return;const target=String(route.soloScreen);let matched=null;` +
    `const all=document.querySelectorAll("[data-screen]");for(let i=0;i<all.length;i++){if(all[i].getAttribute("data-screen")===target){matched=all[i];break}}` +
    `if(matched){const node=matched.querySelector(".flow-frame-inner, .artboard-frame, .screen-frame")||matched;` +
    `const wrap=document.createElement("div");wrap.id="factory-solo-root";wrap.style.cssText="position:relative;width:100%;height:100%;min-height:100%;margin:0;padding:0;overflow:auto;";` +
    `node.style.transform="none";node.style.width="100%";node.style.height="100%";node.style.pointerEvents="auto";` +
    `wrap.appendChild(node);document.body.innerHTML="";document.body.appendChild(wrap);document.body.className="";` +
    `document.documentElement.style.cssText="width:100%;height:100%;margin:0;padding:0;overflow:hidden;";` +
    `document.body.style.cssText="width:100%;height:100%;margin:0;padding:0;overflow:auto;background:var(--bg-canvas,#fff);";` +
    `isolated=true;show();return}` +
    `if(finalPass&&document.body){const box=document.createElement("div");` +
    `box.style.cssText="min-height:100vh;display:flex;align-items:center;justify-content:center;font:14px/1.5 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#334155;background:#f8fafc;padding:24px;text-align:center;";` +
    `box.textContent='Screen "'+target+'" not found in Flow Board';document.body.innerHTML="";document.body.appendChild(box);` +
    `document.body.className="";document.body.style.cssText="margin:0;padding:0;";isolated=true;show()}}` +
    `if(route.soloScreen){document.documentElement.style.visibility="hidden";setTimeout(show,350);mountSolo(false)}` +
    `function apply(){Object.assign(document.documentElement.dataset,route);dispatchEvent(new MessageEvent("message",{data:{type:"scrum:set-state",...route}}));if(route.soloScreen)mountSolo(false)}` +
    `if(document.readyState==="loading"){addEventListener("DOMContentLoaded",apply)}else{apply()}` +
    `addEventListener("load",()=>{apply();if(route.soloScreen)requestAnimationFrame(()=>mountSolo(true))});` +
    `addEventListener("message",e=>{if(e.source!==parent)return;if(e.data?.type==="scrum:set-state")Object.assign(document.documentElement.dataset,e.data);` +
    `if(e.data?.type==="factory:hotspot-flash"){const els=document.querySelectorAll("a[href],button,[data-screen],[role=button]");` +
    `els.forEach(el=>{el.style.outline="2px solid #38bdf8";el.style.outlineOffset="2px";setTimeout(()=>{el.style.outline="";el.style.outlineOffset=""},650)})}});` +
    `})();</script>`;
  const closeIdx = html.toLowerCase().lastIndexOf('</body>');
  if (closeIdx >= 0) return html.slice(0, closeIdx) + bridge + html.slice(closeIdx);
  return html + bridge;
}

function sendStaticAsset(
  response: ServerResponse,
  method: string,
  relPath: string,
  rawBytes: Buffer,
  cspPrefix: string,
): void {
  const contentType = mimeForRelPath(relPath);
  const isHtml = contentType.startsWith('text/html');
  const body = isHtml ? Buffer.from(injectHttpMockupBridge(rawBytes.toString('utf8')), 'utf8') : rawBytes;
  const headers: Record<string, string | number> = {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (isHtml) {
    headers['Content-Security-Policy'] =
      `default-src 'none'; script-src ${cspPrefix} 'unsafe-inline' data: blob:; style-src ${cspPrefix} 'unsafe-inline' data: blob:; img-src ${cspPrefix} data: blob:; font-src ${cspPrefix} data: blob:; frame-src ${cspPrefix} data: blob:; connect-src 'none'; form-action 'none';`;
  }
  response.writeHead(200, headers);
  response.end(method === 'HEAD' ? undefined : body);
}

export function listReachableHostIps(): string[] {
  const tailscale: string[] = [];
  const lan: string[] = [];
  const other: string[] = [];
  try {
    const nets = networkInterfaces();
    for (const entries of Object.values(nets)) {
      for (const net of entries ?? []) {
        if (net.internal || net.family !== 'IPv4' || !net.address) continue;
        if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(net.address)) {
          tailscale.push(net.address);
        } else if (
          /^192\.168\./.test(net.address) ||
          /^10\./.test(net.address) ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(net.address)
        ) {
          lan.push(net.address);
        } else {
          other.push(net.address);
        }
      }
    }
  } catch {
    // ignore interface enumeration errors
  }
  return [...new Set([...tailscale, ...lan, ...other])];
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  response.end(JSON.stringify(payload));
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new FactoryError('payload-too-large', 'Request body exceeds 256 KB');
    }
    chunks.push(buf);
  }
  if (total === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FactoryError('invalid-json', 'Expected a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function mtimeOrZero(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function currentFingerprint(root: string, approvedCommit?: string): string {
  const digest = computeDesignBundleDigest(root);
  const styleM = mtimeOrZero(join(root, DESIGN_STYLE_REL_PATH));
  const stateM = mtimeOrZero(join(root, DESIGN_STATE_REL_PATH));
  return `${digest}:${styleM}:${stateM}:${approvedCommit ?? ''}`;
}

/**
 * Start (or reuse) the token-bound interactive Factory Design Studio server.
 * Supports live reload on disk changes, Brand Style editing, Pin comments,
 * Approved Snapshot comparison, Approve, Request Changes, and Discard Draft.
 */
export async function serveDesignStudio(
  root: string,
  hooks?: DesignStudioServerHooks,
): Promise<{ url: string; urls: string[] }> {
  const key = `${root}:studio`;
  const existing = previews.get(key);
  if (existing && !hooks) {
    return { url: existing.url, urls: existing.urls };
  }
  existing?.server.close();
  previews.delete(key);

  const token = randomBytes(32).toString('hex');
  const assetToken = randomBytes(24).toString('hex');
  const assetBase = `/a/${assetToken}`;
  const mockupsPrefix = `${assetBase}/mockups/`;
  const approvedPrefix = `${assetBase}/approved/`;
  const port = process.env.PASEO_FACTORY_PREVIEW_PORT ? Number(process.env.PASEO_FACTORY_PREVIEW_PORT) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new FactoryError('invalid-preview-port', 'port must be 0..65535');
  }
  const hosts = new Set<string>();
  let expiry: ReturnType<typeof setTimeout>;
  let cachedFp = '';
  let cachedModel = designStudioModel(root, {
    approvedCommitOverride: hooks?.getApprovedCommit?.(),
    canMutate: true,
    canPrep: Boolean(hooks?.onPrepDesign),
    assetBase,
  });
  let cachedApprovedCommit = '';
  let cachedApprovedFiles = new Map<string, Buffer>();

  const getModel = () => {
    const approvedCommit = hooks?.getApprovedCommit?.();
    const fp = currentFingerprint(root, approvedCommit);
    if (fp !== cachedFp) {
      cachedModel = designStudioModel(root, {
        approvedCommitOverride: approvedCommit,
        canMutate: true,
        canPrep: Boolean(hooks?.onPrepDesign),
        assetBase,
      });
      cachedFp = fp;
    }
    return cachedModel;
  };
  cachedFp = currentFingerprint(root, hooks?.getApprovedCommit?.());

  const getApprovedFile = (approvedCommit: string, relPath: string): Buffer | undefined => {
    if (approvedCommit !== cachedApprovedCommit) {
      const entries = readApprovedDesignFilesFromGit(root, approvedCommit);
      const next = new Map<string, Buffer>();
      if (entries) {
        for (const item of entries) next.set(item.path, Buffer.from(item.contentBase64, 'base64'));
      }
      cachedApprovedCommit = approvedCommit;
      cachedApprovedFiles = next;
    }
    return cachedApprovedFiles.get(relPath);
  };

  const server = createServer(async (request, response) => {
    const hostHeader = request.headers.host ?? '';
    if (!hosts.has(hostHeader)) {
      response.writeHead(403);
      response.end();
      return;
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const method = request.method ?? 'GET';

    if (method === 'OPTIONS' && url.pathname === '/healthz') {
      response.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'x-studio-token',
        'Cache-Control': 'no-store',
      });
      response.end();
      return;
    }

    if (method === 'GET' || method === 'HEAD') {
      if (url.pathname.startsWith(mockupsPrefix)) {
        refresh();
        const relPath = safeDecodeRelPath(url.pathname.slice(mockupsPrefix.length));
        if (!relPath) {
          response.writeHead(403);
          response.end();
          return;
        }
        try {
          const full = assertContainedDesignFile(root, join('design', relPath));
          if (!existsSync(full)) {
            response.writeHead(404);
            response.end('Not found');
            return;
          }
          const st = lstatSync(full);
          if (st.isSymbolicLink() || !st.isFile()) {
            response.writeHead(403);
            response.end();
            return;
          }
          const canonicalDesign = realpathSync(join(root, 'design'));
          const canonicalFile = realpathSync(full);
          if (canonicalFile !== canonicalDesign && !canonicalFile.startsWith(canonicalDesign + sep)) {
            response.writeHead(403);
            response.end();
            return;
          }
          const rawBytes = readFileSync(canonicalFile);
          sendStaticAsset(response, method, relPath, rawBytes, `http://${hostHeader}${mockupsPrefix}`);
        } catch {
          response.writeHead(403);
          response.end();
        }
        return;
      }

      if (url.pathname.startsWith(approvedPrefix)) {
        refresh();
        const relPath = safeDecodeRelPath(url.pathname.slice(approvedPrefix.length));
        if (!relPath) {
          response.writeHead(403);
          response.end();
          return;
        }
        const approvedCommit = hooks?.getApprovedCommit?.() ?? readDesignState(root)?.approvedCommit;
        if (!approvedCommit) {
          response.writeHead(404);
          response.end('No approved snapshot recorded yet.');
          return;
        }
        const rawBytes = getApprovedFile(approvedCommit, relPath);
        if (!rawBytes) {
          response.writeHead(404);
          response.end('Not found');
          return;
        }
        sendStaticAsset(response, method, relPath, rawBytes, `http://${hostHeader}${approvedPrefix}`);
        return;
      }
    }

    const reqToken = url.searchParams.get('token') ?? String(request.headers['x-studio-token'] ?? '');
    if (reqToken !== token) {
      response.writeHead(403);
      response.end();
      return;
    }
    refresh();

    try {
      if (method === 'GET' || method === 'HEAD') {
        if (url.pathname === '/healthz' || url.pathname === '/api/state') {
          const model = {
            ...getModel(),
            ...(url.pathname === '/api/state' && hooks?.getDesignLeadStatus
              ? { designLead: hooks.getDesignLeadStatus() }
              : {}),
          };
          const headers: Record<string, string> = {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          };
          if (url.pathname === '/healthz') {
            headers['Access-Control-Allow-Origin'] = '*';
          }
          response.writeHead(200, headers);
          response.end(method === 'HEAD' ? undefined : JSON.stringify(model));
          return;
        }
        if (url.pathname === '/api/design-lead') {
          const state = readDesignState(root);
          sendJson(response, 200, {
            ok: true,
            designLead: hooks?.getDesignLeadStatus?.() ?? null,
            revision: state?.revision ?? 0,
            status: state?.status ?? 'not-set',
          });
          return;
        }
        if (url.pathname === '/api/approved-snapshot') {
          const state = readDesignState(root);
          const approvedCommit = hooks?.getApprovedCommit?.() ?? state?.approvedCommit;
          if (!approvedCommit) {
            sendJson(response, 404, { ok: false, message: 'No approved snapshot recorded yet.' });
            return;
          }
          const snap = approvedSnapshotBundle(root, approvedCommit);
          if (!snap) {
            sendJson(response, 404, { ok: false, message: `Snapshot unavailable for commit ${approvedCommit}.` });
            return;
          }
          sendJson(response, 200, { ok: true, approvedCommit, studioHtml: snap.studioHtml });
          return;
        }
        if (url.pathname === '/') {
          response.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          });
          response.end(method === 'HEAD' ? undefined : designStudioHtml());
          return;
        }
        response.writeHead(404);
        response.end('Not found');
        return;
      }

      if (method !== 'POST') {
        response.writeHead(405);
        response.end();
        return;
      }

      const body = await readJsonBody(request);

      if (url.pathname === '/api/brand-style') {
        if (!isBrandStyleArchetypeId(body.archetype)) {
          sendJson(response, 400, { ok: false, message: 'Invalid brand style archetype.' });
          return;
        }
        const prev = readBrandStyle(root);
        const profile = defaultBrandStyleProfile(body.archetype, {
          source: 'owner',
          locked: body.locked === true,
          palette: (body.palette as BrandStyleProfile['palette'] | undefined) ?? (prev?.archetype === body.archetype ? prev.palette : undefined),
          typography: (body.typography as BrandStyleProfile['typography'] | undefined) ?? (prev?.archetype === body.archetype ? prev.typography : undefined),
          customNotes: typeof body.customNotes === 'string' ? body.customNotes : prev?.customNotes,
        });
        writeBrandStyle(root, profile);
        const commit = commitDesignStudioFilesOnRoot(root, {
          commitMessage: 'chore(design): update brand style profile',
        });
        cachedFp = '';
        if (!commit.ok) {
          sendJson(response, 409, {
            ok: false,
            code: commit.reason,
            message: commit.message,
            blockedPaths: commit.blockedPaths ?? [],
            brandStyle: profile,
          });
          return;
        }
        const sha = commit.committed ? commit.commitSha : commit.headSha;
        await hooks?.onBrandStyleSaved?.({
          profile,
          ...(sha ? { commitSha: sha } : {}),
        });
        sendJson(response, 200, {
          ok: true,
          brandStyle: profile,
          ...(sha ? { commitSha: sha } : {}),
        });
        return;
      }

      if (url.pathname === '/api/pins') {
        const rawPins = Array.isArray(body.pins) ? body.pins : [];
        const pins = rawPins
          .map((p) => parseDesignPinComment(p))
          .filter((p): p is DesignPinComment => p !== undefined)
          .slice(0, 100);
        const prev = readDesignState(root);
        const nextState = writeDesignState(root, {
          schemaVersion: 1,
          source: prev?.source ?? 'factory-native',
          status: prev?.status ?? 'draft',
          revision: prev?.revision ?? 1,
          ...(prev?.approvedCommit ? { approvedCommit: prev.approvedCommit } : {}),
          ...(prev?.approvedDigest ? { approvedDigest: prev.approvedDigest } : {}),
          ...(prev?.approvedAt ? { approvedAt: prev.approvedAt } : {}),
          ...(prev?.adoptionMode ? { adoptionMode: prev.adoptionMode } : {}),
          ...(prev?.summary ? { summary: prev.summary } : {}),
          ...(prev?.changedScreens ? { changedScreens: prev.changedScreens } : {}),
          ...(prev?.lastRequestChangesAt ? { lastRequestChangesAt: prev.lastRequestChangesAt } : {}),
          ...(prev?.lastChangeNote ? { lastChangeNote: prev.lastChangeNote } : {}),
          pins,
        });
        cachedFp = '';
        sendJson(response, 200, { ok: true, pins: nextState.pins ?? [] });
        return;
      }

      if (url.pathname === '/api/prep') {
        const mode = typeof body.mode === 'string' ? body.mode.trim() : '';
        if (!VALID_PREP_MODES.has(mode)) {
          sendJson(response, 400, { ok: false, message: 'Invalid design prep mode.' });
          return;
        }
        if (body.archetype !== undefined && body.archetype !== null && body.archetype !== '' && !isBrandStyleArchetypeId(body.archetype)) {
          sendJson(response, 400, { ok: false, message: 'Invalid brand style archetype.' });
          return;
        }
        if (!hooks?.onPrepDesign) {
          sendJson(response, 501, { ok: false, message: 'Prepare / Update Design is unavailable in standalone mode.' });
          return;
        }
        const brief = typeof body.brief === 'string' && body.brief.trim() ? body.brief.trim() : undefined;
        const archetype = isBrandStyleArchetypeId(body.archetype) ? body.archetype : undefined;
        const lockStyle = typeof body.lockStyle === 'boolean' ? body.lockStyle : undefined;
        const result = await hooks.onPrepDesign({
          mode: mode as DesignStudioPrepMode,
          ...(brief !== undefined ? { brief } : {}),
          ...(archetype !== undefined ? { archetype } : {}),
          ...(lockStyle !== undefined ? { lockStyle } : {}),
        });
        cachedFp = '';
        if (!result.ok) {
          sendJson(response, 400, { ok: false, message: result.message });
          return;
        }
        sendJson(response, 200, { ok: true, message: result.message ?? 'Dispatched to Design Lead.' });
        return;
      }

      if (url.pathname === '/api/design-lead/chat') {
        const messageText = typeof body.message === 'string' ? body.message.trim().slice(0, 2000) : '';
        const rawPins = Array.isArray(body.pins) ? body.pins : [];
        const pins = rawPins
          .map((p) => parseDesignPinComment(p))
          .filter((p): p is DesignPinComment => p !== undefined)
          .slice(0, 100);
        const activeScreen = typeof body.activeScreen === 'string' ? body.activeScreen.trim() : undefined;
        if (!messageText && pins.length === 0) {
          sendJson(response, 400, { ok: false, message: 'Message or pin comments required.' });
          return;
        }
        if (pins.length > 0) {
          const prev = readDesignState(root);
          writeDesignState(root, {
            schemaVersion: 1,
            source: prev?.source ?? 'factory-native',
            status: prev?.status ?? 'draft',
            revision: prev?.revision ?? 1,
            ...(prev?.approvedCommit ? { approvedCommit: prev.approvedCommit } : {}),
            ...(prev?.approvedDigest ? { approvedDigest: prev.approvedDigest } : {}),
            ...(prev?.approvedAt ? { approvedAt: prev.approvedAt } : {}),
            ...(prev?.adoptionMode ? { adoptionMode: prev.adoptionMode } : {}),
            ...(prev?.summary ? { summary: prev.summary } : {}),
            ...(prev?.changedScreens ? { changedScreens: prev.changedScreens } : {}),
            pins,
            lastRequestChangesAt: new Date().toISOString(),
            ...(messageText ? { lastChangeNote: messageText } : {}),
          });
          commitDesignStudioFilesOnRoot(root, {
            commitMessage: 'chore(design): record Design Studio feedback pins',
          });
        }
        if (hooks?.onSendDesignLeadMessage) {
          const res = await hooks.onSendDesignLeadMessage({ message: messageText, pins, activeScreen });
          cachedFp = '';
          sendJson(response, res.ok ? 200 : 400, {
            ok: res.ok,
            message: res.message ?? (res.ok ? 'Sent to Design Lead.' : 'Failed to message Design Lead.'),
            designLead: res.designLead ?? hooks.getDesignLeadStatus?.() ?? null,
          });
          return;
        }
        if (hooks?.onRequestChanges) {
          await hooks.onRequestChanges({ pins, note: messageText, ...(activeScreen ? { activeScreen } : {}) });
          cachedFp = '';
          sendJson(response, 200, { ok: true, message: 'Sent to Design Lead.', designLead: hooks.getDesignLeadStatus?.() ?? null });
          return;
        }
        sendJson(response, 501, { ok: false, message: 'Design Lead chat is unavailable in standalone mode.' });
        return;
      }

      if (url.pathname === '/api/design-lead/cancel') {
        if (!hooks?.onCancelDesignLead) {
          sendJson(response, 501, { ok: false, message: 'Design Lead cancel unavailable in standalone mode.' });
          return;
        }
        const res = await hooks.onCancelDesignLead();
        cachedFp = '';
        sendJson(response, res.ok ? 200 : 400, {
          ok: res.ok,
          message: res.message ?? 'Cancelled.',
          designLead: hooks.getDesignLeadStatus?.() ?? null,
        });
        return;
      }

      if (url.pathname === '/api/approve') {
        const prev = readDesignState(root);
        const model = getModel();
        const digest = computeDesignBundleDigest(root);
        const approvedCommitBefore = hooks?.getApprovedCommit?.() ?? prev?.approvedCommit;
        writeDesignState(root, {
          schemaVersion: 1,
          source: 'factory-native',
          status: 'approved',
          revision: (prev?.revision ?? 0) + 1,
          approvedDigest: digest,
          approvedAt: new Date().toISOString(),
          ...(approvedCommitBefore ? { approvedCommit: approvedCommitBefore } : {}),
          ...(prev?.adoptionMode ? { adoptionMode: prev.adoptionMode } : {}),
          ...(prev?.summary ? { summary: prev.summary } : {}),
          changedScreens: [],
          pins: [],
        });
        const commit = commitDesignStudioFilesOnRoot(root, {
          commitMessage: 'chore(design): approve Factory Design Studio specification',
        });
        cachedFp = '';
        if (!commit.ok) {
          sendJson(response, 409, {
            ok: false,
            code: commit.reason,
            message: commit.message,
            blockedPaths: commit.blockedPaths ?? [],
          });
          return;
        }
        const sha = commit.committed ? commit.commitSha : commit.headSha;
        const notifySupervisor = body.notifySupervisor === true;
        await hooks?.onApprove?.({
          digest,
          ...(sha ? { commitSha: sha } : {}),
          screenCount: model.screens.length,
          ...(model.brandStyle?.archetype ? { archetype: model.brandStyle.archetype } : {}),
          notifySupervisor,
        });
        sendJson(response, 200, {
          ok: true,
          status: 'approved',
          digest,
          notifySupervisor,
          ...(sha ? { commitSha: sha } : {}),
        });
        return;
      }

      if (url.pathname === '/api/request-changes') {
        const prev = readDesignState(root);
        const rawPins = Array.isArray(body.pins) ? body.pins : (prev?.pins ?? []);
        const pins = rawPins
          .map((p) => parseDesignPinComment(p))
          .filter((p): p is DesignPinComment => p !== undefined)
          .slice(0, 100);
        const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : '';
        const activeScreen = typeof body.activeScreen === 'string' ? body.activeScreen.trim() : undefined;
        const approvedCommit = hooks?.getApprovedCommit?.() ?? prev?.approvedCommit;
        writeDesignState(root, {
          schemaVersion: 1,
          source: prev?.source ?? 'factory-native',
          status: 'draft',
          revision: prev?.revision ?? 1,
          ...(approvedCommit ? { approvedCommit } : {}),
          ...(prev?.approvedDigest ? { approvedDigest: prev.approvedDigest } : {}),
          ...(prev?.approvedAt ? { approvedAt: prev.approvedAt } : {}),
          ...(prev?.adoptionMode ? { adoptionMode: prev.adoptionMode } : {}),
          ...(prev?.summary ? { summary: prev.summary } : {}),
          ...(prev?.changedScreens ? { changedScreens: prev.changedScreens } : {}),
          pins,
          lastRequestChangesAt: new Date().toISOString(),
          ...(note ? { lastChangeNote: note } : {}),
        });
        const commit = commitDesignStudioFilesOnRoot(root, {
          commitMessage: 'chore(design): record Design Studio feedback pins',
        });
        cachedFp = '';
        const sha = commit.ok ? (commit.committed ? commit.commitSha : commit.headSha) : undefined;
        await hooks?.onRequestChanges?.({
          pins,
          note,
          ...(activeScreen ? { activeScreen } : {}),
          ...(sha ? { commitSha: sha } : {}),
        });
        sendJson(response, 200, {
          ok: true,
          status: 'draft',
          pinCount: pins.length,
          ...(sha ? { commitSha: sha } : {}),
        });
        return;
      }

      if (url.pathname === '/api/discard-draft') {
        const prev = readDesignState(root);
        const approvedCommit = hooks?.getApprovedCommit?.() ?? prev?.approvedCommit;
        if (!approvedCommit) {
          sendJson(response, 409, { ok: false, message: 'No approved commit available to restore.' });
          return;
        }
        discardDesignDraftToApproved(root, approvedCommit);
        const digest = computeDesignBundleDigest(root);
        writeDesignState(root, {
          schemaVersion: 1,
          source: 'factory-native',
          status: 'approved',
          revision: (prev?.revision ?? 1) + 1,
          approvedCommit,
          approvedDigest: digest,
          approvedAt: prev?.approvedAt ?? new Date().toISOString(),
          changedScreens: [],
          pins: [],
        });
        const commit = commitDesignStudioFilesOnRoot(root, {
          commitMessage: `chore(design): discard draft and restore ${approvedCommit.slice(0, 7)}`,
        });
        cachedFp = '';
        if (!commit.ok) {
          sendJson(response, 409, {
            ok: false,
            code: commit.reason,
            message: commit.message,
            blockedPaths: commit.blockedPaths ?? [],
          });
          return;
        }
        const sha = commit.committed ? commit.commitSha : commit.headSha;
        await hooks?.onDiscardDraft?.({
          restoredCommit: approvedCommit,
          ...(sha ? { commitSha: sha } : {}),
        });
        sendJson(response, 200, {
          ok: true,
          restoredCommit: approvedCommit,
          ...(sha ? { commitSha: sha } : {}),
        });
        return;
      }

      sendJson(response, 404, { ok: false, message: `Unknown endpoint: ${url.pathname}` });
    } catch (err) {
      sendJson(response, 400, {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  const refresh = () => {
    clearTimeout(expiry);
    expiry = setTimeout(() => {
      server.close();
      previews.delete(key);
    }, PREVIEW_IDLE_TIMEOUT_MS);
    expiry.unref();
  };

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Preview listener unavailable');
  const urls = ['127.0.0.1', ...listReachableHostIps()].map((ip) => {
    hosts.add(`${ip}:${address.port}`);
    return `http://${ip}:${address.port}/?token=${token}`;
  });
  previews.set(key, { server, url: urls[0], urls, fingerprint: cachedFp });
  server.unref();
  refresh();
  server.once('close', () => clearTimeout(expiry));
  return { url: urls[0], urls };
}

/** Back-compatible wrapper validating that a linked or native design exists before starting Studio. */
export async function serveLinkedPreview(root: string) {
  linkedPreviewBundle(root);
  return serveDesignStudio(root);
}
