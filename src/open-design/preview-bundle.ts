/** Self-contained Studio bundle supporting Factory-native `design/` and legacy Open Design links. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { designStudioHtml } from './design-studio.ts';
import { readOpenDesignLink, readOpenDesignFiles } from './open-design-link.ts';
import { DESIGN_STATES, designTokens } from './design-vocab.ts';
import type { DesignScreen, DesignTokens } from './design-vocab.ts';
import {
  BRAND_STYLE_ARCHETYPES,
  computeChangedScreensAgainstCommit,
  computeDesignBundleDigest,
  readApprovedDesignFilesFromGit,
  readBrandStyle,
  readDesignState,
  type BrandStyleArchetypeSpec,
  type BrandStyleProfile,
  type DesignPinComment,
  type DesignScreenChange,
} from '../design-studio/brand-style.ts';

export type ScreenRenderMode = 'live' | 'solo-flow' | 'unrouted';

export interface StudioScreen extends DesignScreen {
  entry?: string;
  viewport?: string;
  group?: string;
  renderMode?: ScreenRenderMode;
}

export interface StudioModel {
  flowBoard: boolean;
  frames: string[];
  runId: string;
  projectName: string;
  initiativeId: string;
  revision: number;
  source: 'factory-native' | 'open-design-link' | 'none';
  status: 'not-set' | 'draft' | 'approved';
  brandStyle: BrandStyleProfile | null;
  archetypes: readonly BrandStyleArchetypeSpec[];
  changedScreens: Array<{ id: string; change: DesignScreenChange }>;
  approvedCommit: string | null;
  hasApprovedSnapshot: boolean;
  pins: DesignPinComment[];
  canMutate: boolean;
  canPrep?: boolean;
  assetBase?: string;
  defaultEntry?: string;
  entries?: string[];
  screenRouting?: ScreenRenderMode;
  design: { revision: number; digest: string; refs: unknown[]; browserEvidence: unknown[] };
  screens: StudioScreen[];
  states: readonly string[];
  documents: { design: string; experience: string; context: string; brandStyle: string };
  tokens: DesignTokens;
  evidence: unknown;
}

export interface StudioBundle {
  studioHtml: string;
  files: Record<string, string>;
  model: StudioModel;
}

interface ManifestShape {
  entries?: Record<string, unknown>;
  screens?: Array<{
    id?: unknown;
    title?: unknown;
    surface?: unknown;
    viewport?: unknown;
    group?: unknown;
    files?: unknown;
  }>;
}

function listDesignRelPaths(designDir: string): string[] {
  if (!existsSync(designDir)) return [];
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else if (entry.isFile()) out.push(rel);
    }
  };
  walk(designDir, '');
  return out.sort();
}

function inferSurfaceFromViewport(viewport: string | undefined): DesignScreen['surface'] {
  if (!viewport) return 'responsive';
  const match = /^(\d+)\s*x\s*(\d+)$/i.exec(viewport);
  if (!match) return 'responsive';
  const w = Number(match[1]);
  const h = Number(match[2]);
  if (Math.max(w, h) >= 1000 && w >= h) return 'desktop';
  if (w <= 500) return 'mobile';
  return 'responsive';
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Inspect an HTML entry and its local `<script src="...">` assets to determine
 * whether it supports switching among multiple manifest screens.
 */
export function detectEntryScreenRouting(
  entryPath: string,
  readText: (relPath: string) => string,
  screenIds: readonly string[],
): boolean {
  const entryHtml = readText(entryPath);
  if (!entryHtml) return false;
  const htmlNoComments = entryHtml.replace(/<!--[\s\S]*?-->/g, '');
  const parts: string[] = [htmlNoComments];
  const baseDir = posix.dirname(entryPath);
  const seenScripts = new Set<string>();
  for (const match of htmlNoComments.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    const rawRef = match[1].trim();
    if (!rawRef || /^(?:https?:|data:|blob:|\/\/)/i.test(rawRef)) continue;
    const cleanRef = rawRef.split(/[?#]/)[0];
    if (!cleanRef || cleanRef.includes('\\') || cleanRef.includes('\0')) continue;
    const resolved = posix.normalize(baseDir === '.' ? cleanRef : posix.join(baseDir, cleanRef));
    if (resolved.startsWith('..') || resolved.startsWith('/') || resolved.includes('.od-frames/')) continue;
    if (seenScripts.has(resolved)) continue;
    seenScripts.add(resolved);
    const js = readText(resolved);
    if (js) parts.push(js);
  }
  const combined = parts.join('\n');
  if (/scrum:set-state/.test(combined)) return true;
  if (/\bdataset\.screen\b/.test(combined)) return true;
  if (/\bgetAttribute\s*\(\s*["']data-screen["']\s*\)/.test(combined)) return true;
  if (/\bquerySelector(?:All)?\s*\([^)]*data-screen/.test(combined)) return true;
  if (/(?:URLSearchParams|location\.search)[\s\S]{0,600}\bscreen\b|\bscreen\b[\s\S]{0,160}(?:URLSearchParams|location\.search)/i.test(combined)) {
    return true;
  }
  const uniqueIds = [...new Set(screenIds.filter((id) => typeof id === 'string' && id.trim().length > 0))];
  if (uniqueIds.length >= 2) {
    let matchedCount = 0;
    for (const id of uniqueIds) {
      const attrRe = new RegExp(`\\bdata-screen\\s*=\\s*["']${escapeRegExp(id)}["']`);
      if (attrRe.test(combined)) {
        matchedCount++;
        if (matchedCount >= 2) return true;
      }
    }
  }
  return false;
}

function resolveStudioEntriesAndScreens(
  manifest: ManifestShape,
  filePaths: readonly string[],
  projectName: string,
  readText: (relPath: string) => string,
  hasFlowBoard: boolean,
): { entries: string[]; defaultEntry?: string; screens: StudioScreen[]; screenRouting: ScreenRenderMode } {
  const fileSet = new Set(filePaths);
  const topHtml = filePaths.filter((p) => !p.includes('/') && /\.html?$/i.test(p) && p.toLowerCase() !== 'screens.html');
  const preferred: string[] = [];
  const addPref = (candidate: unknown) => {
    if (typeof candidate === 'string' && candidate.trim() && topHtml.includes(candidate.trim()) && !preferred.includes(candidate.trim())) {
      preferred.push(candidate.trim());
    }
  };
  addPref(manifest.entries?.app);
  addPref(manifest.entries?.tabletApp);
  addPref('index.html');
  addPref('tablet.html');
  for (const h of topHtml) addPref(h);

  const rawScreens = Array.isArray(manifest.screens)
    ? manifest.screens.filter((s): s is NonNullable<typeof s> & { id: string } => typeof s?.id === 'string' && s.id.trim().length > 0)
    : [];

  let firstScreenEntry: string | undefined;
  for (const s of rawScreens) {
    if (Array.isArray(s.files)) {
      const hit = s.files.find((f): f is string => typeof f === 'string' && /\.html?$/i.test(f) && fileSet.has(f));
      if (hit) {
        firstScreenEntry = hit;
        break;
      }
    }
  }

  const defaultEntry =
    firstScreenEntry ??
    (typeof manifest.entries?.app === 'string' && fileSet.has(manifest.entries.app) ? manifest.entries.app : undefined) ??
    (typeof manifest.entries?.tabletApp === 'string' && fileSet.has(manifest.entries.tabletApp) ? manifest.entries.tabletApp : undefined) ??
    (fileSet.has('index.html') ? 'index.html' : undefined) ??
    preferred[0];

  const hasEntryHtml = fileSet.has('index.html') || fileSet.has('screens.html') || preferred.length > 0;
  const screens: StudioScreen[] =
    rawScreens.length > 0
      ? rawScreens.map((s) => {
          const entry = Array.isArray(s.files)
            ? s.files.find((f): f is string => typeof f === 'string' && /\.html?$/i.test(f) && fileSet.has(f)) ?? defaultEntry
            : defaultEntry;
          const viewport = typeof s.viewport === 'string' && s.viewport.trim() ? s.viewport.trim() : undefined;
          const surface: DesignScreen['surface'] =
            s.surface === 'mobile' || s.surface === 'desktop' || s.surface === 'responsive'
              ? s.surface
              : inferSurfaceFromViewport(viewport);
          const group = typeof s.group === 'string' && s.group.trim() ? s.group.trim() : undefined;
          return {
            id: s.id,
            title: typeof s.title === 'string' && s.title.trim() ? s.title : s.id,
            surface,
            body: '',
            line: 1,
            ...(entry ? { entry } : {}),
            ...(viewport ? { viewport } : {}),
            ...(group ? { group } : {}),
          };
        })
      : hasEntryHtml
        ? [{ id: 'preview', title: projectName, surface: 'responsive', body: '', line: 1, ...(defaultEntry ? { entry: defaultEntry } : {}) }]
        : [];

  const entryIds = new Map<string, string[]>();
  for (const s of screens) {
    if (!s.entry) continue;
    const list = entryIds.get(s.entry) ?? [];
    list.push(s.id);
    entryIds.set(s.entry, list);
  }
  const routingCache = new Map<string, boolean>();
  for (const s of screens) {
    const ids = s.entry ? (entryIds.get(s.entry) ?? []) : [];
    const distinctIds = new Set(ids);
    if (screens.length <= 1 || !s.entry || distinctIds.size <= 1) {
      s.renderMode = 'live';
      continue;
    }
    let routed = routingCache.get(s.entry);
    if (routed === undefined) {
      routed = detectEntryScreenRouting(s.entry, readText, [...distinctIds]);
      routingCache.set(s.entry, routed);
    }
    if (routed) s.renderMode = 'live';
    else if (hasFlowBoard) s.renderMode = 'solo-flow';
    else s.renderMode = 'unrouted';
  }
  const screenRouting: ScreenRenderMode = screens.some((s) => s.renderMode === 'unrouted')
    ? 'unrouted'
    : screens.some((s) => s.renderMode === 'solo-flow')
      ? 'solo-flow'
      : 'live';

  return {
    entries: preferred,
    ...(defaultEntry ? { defaultEntry } : {}),
    screens,
    screenRouting,
  };
}

function buildBundleFromFiles(input: {
  files: Record<string, string>;
  projectName: string;
  source: 'factory-native' | 'open-design-link' | 'none';
  status: 'not-set' | 'draft' | 'approved';
  revision: number;
  digest: string;
  brandStyle: BrandStyleProfile | null;
  changedScreens: Array<{ id: string; change: DesignScreenChange }>;
  approvedCommit: string | null;
  hasApprovedSnapshot: boolean;
  pins: DesignPinComment[];
  canMutate: boolean;
}): StudioBundle {
  const read = (name: string) =>
    input.files['mockups/' + name] ? Buffer.from(input.files['mockups/' + name], 'base64').toString('utf8') : '';
  let manifest: ManifestShape = {};
  try {
    manifest = JSON.parse(read('design-manifest.json') || '{}') as ManifestShape;
  } catch {
    manifest = {};
  }
  const relPaths = Object.keys(input.files)
    .filter((k) => k.startsWith('mockups/'))
    .map((k) => k.slice('mockups/'.length));
  const hasFlowBoard = Boolean(input.files['mockups/screens.html']);
  const { entries, defaultEntry, screens, screenRouting } = resolveStudioEntriesAndScreens(
    manifest,
    relPaths,
    input.projectName,
    read,
    hasFlowBoard,
  );
  const brandStyleText = read('brand-style.json') || (input.brandStyle ? JSON.stringify(input.brandStyle, null, 2) : '');
  const documents = {
    design: read('DESIGN.md') || read('styles.css'),
    experience: read('EXPERIENCE.md'),
    context: read('design-manifest.json'),
    brandStyle: brandStyleText,
  };
  const model: StudioModel = {
    flowBoard: hasFlowBoard,
    frames: ['iphone', 'android', 'neutral'],
    runId: input.projectName,
    projectName: input.projectName,
    initiativeId: input.source === 'factory-native' ? 'factory-design' : 'linked-design',
    revision: input.revision,
    source: input.source,
    status: input.status,
    brandStyle: input.brandStyle,
    archetypes: BRAND_STYLE_ARCHETYPES,
    changedScreens: input.changedScreens,
    approvedCommit: input.approvedCommit,
    hasApprovedSnapshot: input.hasApprovedSnapshot,
    pins: input.pins,
    canMutate: input.canMutate,
    ...(defaultEntry ? { defaultEntry } : {}),
    ...(entries.length > 0 ? { entries } : {}),
    screenRouting,
    design: { revision: input.revision, digest: input.digest, refs: [], browserEvidence: [] },
    screens,
    states: DESIGN_STATES,
    documents,
    tokens: designTokens(documents.design + '\n' + documents.context),
    evidence: { network: 'disabled', consoleErrors: [], pageErrors: [], viewports: [], states: [] },
  };
  return studioBundle(input.files, model);
}

/**
 * Build only the lightweight `StudioModel` metadata directly from `design/`
 * without base64-encoding binary assets or large HTML files. Used by the
 * standalone HTTP Design Studio server.
 */
export function designStudioModel(
  root: string,
  opts?: { approvedCommitOverride?: string; canMutate?: boolean; canPrep?: boolean; assetBase?: string },
): StudioModel {
  const link = readOpenDesignLink(root);
  const brandStyle = readBrandStyle(root) ?? null;
  const designState = readDesignState(root) ?? null;
  const designDir = join(root, 'design');
  const filePaths = listDesignRelPaths(designDir);
  const fileSet = new Set(filePaths);
  const projectName = link?.projectName ?? basename(root);

  const readText = (rel: string): string => {
    if (!fileSet.has(rel)) return '';
    try {
      return readFileSync(join(designDir, rel), 'utf8');
    } catch {
      return '';
    }
  };

  let manifest: ManifestShape = {};
  const manifestText = readText('design-manifest.json');
  try {
    manifest = JSON.parse(manifestText || '{}') as ManifestShape;
  } catch {
    manifest = {};
  }

  const hasFlowBoard = fileSet.has('screens.html');
  const { entries, defaultEntry, screens, screenRouting } = resolveStudioEntriesAndScreens(
    manifest,
    filePaths,
    projectName,
    readText,
    hasFlowBoard,
  );

  const source: StudioModel['source'] = link
    ? designState?.source === 'factory-native'
      ? 'factory-native'
      : 'open-design-link'
    : brandStyle || designState || filePaths.length > 0
      ? 'factory-native'
      : 'none';

  const status: StudioModel['status'] = designState
    ? designState.status
    : link
      ? 'approved'
      : fileSet.has('index.html') || fileSet.has('screens.html') || entries.length > 0
        ? 'draft'
        : 'not-set';

  const digest = filePaths.length > 0 ? computeDesignBundleDigest(root) : link?.digest ?? 'empty';
  const approvedCommit = opts?.approvedCommitOverride ?? designState?.approvedCommit ?? null;
  const hasApprovedSnapshot = Boolean(approvedCommit && readApprovedDesignFilesFromGit(root, approvedCommit));

  const changedScreens =
    status === 'draft' && (approvedCommit || designState?.changedScreens?.length)
      ? computeChangedScreensAgainstCommit(
          root,
          screens.map((s) => ({ id: s.id })),
          approvedCommit ?? undefined,
          designState?.changedScreens,
        )
      : (designState?.changedScreens ?? []);

  const brandStyleText = readText('brand-style.json') || (brandStyle ? JSON.stringify(brandStyle, null, 2) : '');
  const documents = {
    design: readText('DESIGN.md') || readText('styles.css'),
    experience: readText('EXPERIENCE.md'),
    context: manifestText,
    brandStyle: brandStyleText,
  };

  return {
    flowBoard: hasFlowBoard,
    frames: ['iphone', 'android', 'neutral'],
    runId: projectName,
    projectName,
    initiativeId: source === 'factory-native' ? 'factory-design' : 'linked-design',
    revision: designState?.revision ?? 0,
    source,
    status,
    brandStyle,
    archetypes: BRAND_STYLE_ARCHETYPES,
    changedScreens,
    approvedCommit,
    hasApprovedSnapshot,
    pins: designState?.pins ?? [],
    canMutate: opts?.canMutate ?? false,
    ...(opts?.canPrep !== undefined ? { canPrep: opts.canPrep } : {}),
    ...(opts?.assetBase ? { assetBase: opts.assetBase } : {}),
    ...(defaultEntry ? { defaultEntry } : {}),
    ...(entries.length > 0 ? { entries } : {}),
    screenRouting,
    design: { revision: designState?.revision ?? 0, digest, refs: [], browserEvidence: [] },
    screens,
    states: DESIGN_STATES,
    documents,
    tokens: designTokens(documents.design + '\n' + documents.context),
    evidence: { network: 'disabled', consoleErrors: [], pageErrors: [], viewports: [], states: [] },
  };
}

/**
 * Build a Studio bundle directly from a project's `design/` folder.
 * Works for Factory-native designs (with or without screens yet) AND legacy
 * Open Design linked bundles.
 */
export function designStudioBundle(
  root: string,
  opts?: { approvedCommitOverride?: string; canMutate?: boolean },
): StudioBundle {
  const link = readOpenDesignLink(root);
  const brandStyle = readBrandStyle(root) ?? null;
  const designState = readDesignState(root) ?? null;
  const designDir = join(root, 'design');
  const rawFiles = existsSync(designDir) ? readOpenDesignFiles(designDir) : [];
  const files = Object.fromEntries(rawFiles.map((f) => ['mockups/' + f.path, f.contentBase64]));
  const projectName = link?.projectName ?? basename(root);

  const source: StudioModel['source'] = link
    ? designState?.source === 'factory-native'
      ? 'factory-native'
      : 'open-design-link'
    : brandStyle || designState || rawFiles.length > 0
      ? 'factory-native'
      : 'none';

  const status: StudioModel['status'] = designState
    ? designState.status
    : link
      ? 'approved'
      : rawFiles.some((f) => f.path === 'index.html' || f.path === 'screens.html')
        ? 'draft'
        : 'not-set';

  const digest = rawFiles.length > 0 ? computeDesignBundleDigest(root) : link?.digest ?? 'empty';
  const approvedCommit = opts?.approvedCommitOverride ?? designState?.approvedCommit ?? null;
  const hasApprovedSnapshot = Boolean(approvedCommit && readApprovedDesignFilesFromGit(root, approvedCommit));

  let manifestScreens: Array<{ id: string }> = [];
  if (files['mockups/design-manifest.json']) {
    try {
      const m = JSON.parse(Buffer.from(files['mockups/design-manifest.json'], 'base64').toString('utf8')) as {
        screens?: Array<{ id?: string }>;
      };
      if (Array.isArray(m.screens)) manifestScreens = m.screens.filter((s): s is { id: string } => typeof s?.id === 'string');
    } catch {
      manifestScreens = [];
    }
  }
  const changedScreens =
    status === 'draft' && (approvedCommit || designState?.changedScreens?.length)
      ? computeChangedScreensAgainstCommit(root, manifestScreens, approvedCommit ?? undefined, designState?.changedScreens)
      : (designState?.changedScreens ?? []);

  return buildBundleFromFiles({
    files,
    projectName,
    source,
    status,
    revision: designState?.revision ?? 0,
    digest,
    brandStyle,
    changedScreens,
    approvedCommit,
    hasApprovedSnapshot,
    pins: designState?.pins ?? [],
    canMutate: opts?.canMutate ?? false,
  });
}

/**
 * Build a read-only Studio bundle from an approved Git commit snapshot for
 * `Compare vs Approved`. Returns `null` if the commit snapshot is unavailable.
 */
export function approvedSnapshotBundle(root: string, approvedCommit: string): StudioBundle | null {
  const snapshotFiles = readApprovedDesignFilesFromGit(root, approvedCommit);
  if (!snapshotFiles || snapshotFiles.length === 0) return null;
  const files = Object.fromEntries(snapshotFiles.map((f) => ['mockups/' + f.path, f.contentBase64]));
  let brandStyle: BrandStyleProfile | null = null;
  if (files['mockups/brand-style.json']) {
    try {
      brandStyle = JSON.parse(Buffer.from(files['mockups/brand-style.json'], 'base64').toString('utf8')) as BrandStyleProfile;
    } catch {
      brandStyle = null;
    }
  }
  return buildBundleFromFiles({
    files,
    projectName: `${basename(root)} (approved ${approvedCommit.slice(0, 7)})`,
    source: 'factory-native',
    status: 'approved',
    revision: 0,
    digest: approvedCommit,
    brandStyle,
    changedScreens: [],
    approvedCommit,
    hasApprovedSnapshot: false,
    pins: [],
    canMutate: false,
  });
}

/** Back-compatible wrapper; supports both linked Open Design bundles and Factory-native `design/`. */
export function linkedPreviewBundle(root: string): StudioBundle {
  const link = readOpenDesignLink(root);
  const brandStyle = readBrandStyle(root);
  const designState = readDesignState(root);
  const hasNativeDesign =
    existsSync(join(root, 'design/index.html')) ||
    existsSync(join(root, 'design/screens.html')) ||
    Boolean(brandStyle) ||
    Boolean(designState);
  if (!link && !hasNativeDesign) {
    throw new Error('Link an Open Design project first');
  }
  return designStudioBundle(root, { canMutate: false });
}

export function studioBundle(files: Record<string, string>, model: StudioModel): StudioBundle {
  const data = JSON.stringify({ files, model }).replace(/</g, '\\u003c');
  const bootstrap = `<script>(${relayRuntime.toString()})(${data});</script>`;
  return { files, model, studioHtml: designStudioHtml().replace('<script>', bootstrap + '<script>') };
}

/** Serialized into Studio; keep dependency-free. Mockups remain in separate opaque sandboxes. */
function relayRuntime(bundle: { files: Record<string, string>; model: unknown }) {
  const mime = (p: string) =>
    ({
      css: 'text/css',
      js: 'text/javascript',
      mjs: 'text/javascript',
      html: 'text/html',
      svg: 'image/svg+xml',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      json: 'application/json',
      woff: 'font/woff',
      woff2: 'font/woff2',
    })[p.split('.').pop()!] ?? 'application/octet-stream';
  const urls = new Map<string, string>();
  const bytes = (p: string) => Uint8Array.from(atob(bundle.files[p]), (c) => c.charCodeAt(0));
  const text = (p: string) => new TextDecoder().decode(bytes(p));
  const resolve = (asset: string, base: string) => new URL(asset, 'https://factory.invalid/' + base);
  const resource = (path: string, query = '', stack: string[] = []): string => {
    const key = path + query;
    if (urls.has(key)) return urls.get(key)!;
    if (!bundle.files[path] || stack.includes(path)) return 'data:text/plain,Unavailable';
    const type = mime(path);
    let body: Uint8Array | string = bytes(path);
    if (/text\//.test(type)) {
      let content = text(path);
      const next = [...stack, path];
      const asset = (value: string) => {
        if (/^(?:data:|blob:|#)/.test(value)) return value;
        const target = resolve(value, path);
        const name = decodeURIComponent(target.pathname.slice(1));
        if (target.origin !== 'https://factory.invalid' || !bundle.files[name]) return 'data:text/plain,Unavailable';
        return resource(name, target.search || (name.endsWith('.js') || name.endsWith('.mjs') ? query : ''), next) + target.hash;
      };
      if (type === 'text/css')
        content = content
          .replace(/url\(\s*(["']?)([^)'"\s]+)\1\s*\)/g, (_, _q, value) => 'url("' + asset(value) + '")')
          .replace(/@import\s+(["'])([^"']+)\1/g, (_, _q, value) => '@import "' + asset(value) + '"');
      if (type === 'text/javascript') content = content.replace(/(?:window\.)?location.search/g, JSON.stringify(query));
      if (type === 'text/html') {
        content = content
          .replace(/(?:window\.)?location.search/g, JSON.stringify(query))
          .replace(/\b(src|href)\s*=\s*(["'])([^"']+)\2/gi, (_, attr, quote, value) => {
            const target = resolve(value, path);
            const sameDocument =
              attr.toLowerCase() === 'href' &&
              target.origin === 'https://factory.invalid' &&
              target.pathname.slice(1) === path &&
              target.search;
            return (
              attr +
              '=' +
              quote +
              (sameDocument ? '#factory-route=' + encodeURIComponent(target.search) : asset(value)) +
              quote
            );
          });
        const route = Object.fromEntries(new URLSearchParams(query));
        const init =
          '<script>(()=>{const route=' +
          JSON.stringify(route).replace(/</g, '\\u003c') +
          ';let isolated=false;function show(){document.documentElement.style.visibility="visible"}' +
          'function mountSolo(finalPass){if(isolated||!route.soloScreen)return;const target=String(route.soloScreen);let matched=null;const all=document.querySelectorAll("[data-screen]");for(let i=0;i<all.length;i++){if(all[i].getAttribute("data-screen")===target){matched=all[i];break}}' +
          'if(matched){const node=matched.querySelector(".flow-frame-inner, .artboard-frame, .screen-frame")||matched;const wrap=document.createElement("div");wrap.id="factory-solo-root";wrap.style.cssText="position:relative;width:100%;height:100%;min-height:100%;margin:0;padding:0;overflow:auto;";node.style.transform="none";node.style.width="100%";node.style.height="100%";node.style.pointerEvents="auto";wrap.appendChild(node);document.body.innerHTML="";document.body.appendChild(wrap);document.body.className="";document.documentElement.style.cssText="width:100%;height:100%;margin:0;padding:0;overflow:hidden;";document.body.style.cssText="width:100%;height:100%;margin:0;padding:0;overflow:auto;background:var(--bg-canvas,#fff);";isolated=true;show();return}' +
          'if(finalPass&&document.body){const box=document.createElement("div");box.style.cssText="min-height:100vh;display:flex;align-items:center;justify-content:center;font:14px/1.5 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#334155;background:#f8fafc;padding:24px;text-align:center;";box.textContent=\'Screen "\'+target+\'" not found in Flow Board\';document.body.innerHTML="";document.body.appendChild(box);document.body.className="";document.body.style.cssText="margin:0;padding:0;";isolated=true;show()}}' +
          'if(route.soloScreen){document.documentElement.style.visibility="hidden";setTimeout(show,350)}' +
          'function apply(){Object.assign(document.documentElement.dataset,route);dispatchEvent(new MessageEvent("message",{data:{type:"scrum:set-state",...route}}));if(route.soloScreen)mountSolo(false)}' +
          'addEventListener("DOMContentLoaded",apply);addEventListener("load",()=>{apply();if(route.soloScreen)requestAnimationFrame(()=>mountSolo(true))});' +
          'addEventListener("message",e=>{if(e.source!==parent)return;if(e.data?.type==="scrum:set-state")Object.assign(document.documentElement.dataset,e.data);if(e.data?.type==="factory:hotspot-flash"){const els=document.querySelectorAll("a[href],button,[data-screen],[role=button]");els.forEach(el=>{el.style.outline="2px solid #38bdf8";el.style.outlineOffset="2px";setTimeout(()=>{el.style.outline="";el.style.outlineOffset=""},650)})}});document.addEventListener("click",e=>{const anchor=e.target.closest?.("a[href]");if(anchor?.hash.startsWith("#factory-route=")){e.preventDefault();Object.assign(route,Object.fromEntries(new URLSearchParams(decodeURIComponent(anchor.hash.slice(15)))));apply()}},true)})();<\/script>';
        const csp =
          '<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\' data: blob:; style-src \'unsafe-inline\' data: blob:; img-src data: blob:; font-src data: blob:; frame-src data: blob:; connect-src \'none\'; form-action \'none\'; base-uri \'none\'">';
        content = csp + init + content;
      }
      body = content;
    }
    const encoded = typeof body === 'string' ? new TextEncoder().encode(body) : body;
    let binary = '';
    for (let i = 0; i < encoded.length; i += 8192) binary += String.fromCharCode(...encoded.subarray(i, i + 8192));
    const url = 'data:' + type + ';base64,' + btoa(binary);
    urls.set(key, url);
    return url;
  };
  (window as unknown as { __factoryBundle: unknown }).__factoryBundle = {
    endpoint(path: string, params: Record<string, string> = {}) {
      if (path === '/api/state') return 'data:application/json,' + encodeURIComponent(JSON.stringify(bundle.model));
      if (path === '/asset') {
        const suffix = params.path.replace(/^\.scratch\/[^/]+\//, '');
        return resource(suffix);
      }
      return resource(
        path === '/mockup' ? 'mockups/index.html' : path.replace(/^\//, ''),
        '?' + new URLSearchParams(params).toString(),
      );
    },
  };
}
