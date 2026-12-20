/** Token-bound Factory Design Studio server (loopback + Tailscale/LAN host IPs). */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import { FactoryError } from '../errors.ts';
import { commitDesignStudioFilesOnRoot } from '../workspace.ts';
import {
  computeDesignBundleDigest,
  defaultBrandStyleProfile,
  DESIGN_STATE_REL_PATH,
  DESIGN_STYLE_REL_PATH,
  discardDesignDraftToApproved,
  isBrandStyleArchetypeId,
  parseDesignPinComment,
  readBrandStyle,
  readDesignState,
  writeBrandStyle,
  writeDesignState,
  type BrandStyleProfile,
  type DesignPinComment,
} from '../design-studio/brand-style.ts';
import { approvedSnapshotBundle, designStudioBundle, linkedPreviewBundle } from './preview-bundle.ts';

export const previews = new Map<string, { server: Server; url: string; urls: string[]; fingerprint: string }>();
export const PREVIEW_IDLE_TIMEOUT_MS = 24 * 60 * 60_000;
const MAX_JSON_BODY_BYTES = 256 * 1024;

export interface DesignStudioServerHooks {
  getApprovedCommit?: () => string | undefined;
  onBrandStyleSaved?: (info: { profile: BrandStyleProfile; commitSha?: string }) => void | Promise<void>;
  onApprove?: (info: { digest: string; commitSha?: string; screenCount: number; archetype?: string }) => void | Promise<void>;
  onRequestChanges?: (info: { pins: DesignPinComment[]; note: string; activeScreen?: string; commitSha?: string }) => void | Promise<void>;
  onDiscardDraft?: (info: { restoredCommit: string; commitSha?: string }) => void | Promise<void>;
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
  const port = process.env.PASEO_FACTORY_PREVIEW_PORT ? Number(process.env.PASEO_FACTORY_PREVIEW_PORT) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new FactoryError('invalid-preview-port', 'port must be 0..65535');
  }
  const hosts = new Set<string>();
  let expiry: ReturnType<typeof setTimeout>;
  let cachedFp = '';
  let cachedBundle = designStudioBundle(root, {
    approvedCommitOverride: hooks?.getApprovedCommit?.(),
    canMutate: true,
  });

  const getBundle = () => {
    const approvedCommit = hooks?.getApprovedCommit?.();
    const fp = currentFingerprint(root, approvedCommit);
    if (fp !== cachedFp) {
      cachedBundle = designStudioBundle(root, {
        approvedCommitOverride: approvedCommit,
        canMutate: true,
      });
      cachedFp = fp;
    }
    return cachedBundle;
  };
  cachedFp = currentFingerprint(root, hooks?.getApprovedCommit?.());

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const reqToken = url.searchParams.get('token') ?? String(request.headers['x-studio-token'] ?? '');
    if (!hosts.has(request.headers.host ?? '') || reqToken !== token) {
      response.writeHead(403);
      response.end();
      return;
    }
    refresh();

    try {
      const method = request.method ?? 'GET';
      if (method === 'GET' || method === 'HEAD') {
        if (url.pathname === '/healthz' || url.pathname === '/api/state') {
          const bundle = getBundle();
          response.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          });
          response.end(method === 'HEAD' ? undefined : JSON.stringify(bundle.model));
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
          const bundle = getBundle();
          response.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          });
          response.end(method === 'HEAD' ? undefined : bundle.studioHtml);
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

      if (url.pathname === '/api/approve') {
        const prev = readDesignState(root);
        const bundle = getBundle();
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
        await hooks?.onApprove?.({
          digest,
          ...(sha ? { commitSha: sha } : {}),
          screenCount: bundle.model.screens.length,
          ...(bundle.model.brandStyle?.archetype ? { archetype: bundle.model.brandStyle.archetype } : {}),
        });
        sendJson(response, 200, {
          ok: true,
          status: 'approved',
          digest,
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
