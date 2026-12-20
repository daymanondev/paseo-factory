/** Self-contained Studio bundle supporting Factory-native `design/` and legacy Open Design links. */
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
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
  design: { revision: number; digest: string; refs: unknown[]; browserEvidence: unknown[] };
  screens: DesignScreen[];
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
  let manifest: { screens?: Array<{ id: string; title?: string; surface?: string }> } = {};
  try {
    manifest = JSON.parse(read('design-manifest.json') || '{}');
  } catch {
    manifest = {};
  }
  const brandStyleText = read('brand-style.json') || (input.brandStyle ? JSON.stringify(input.brandStyle, null, 2) : '');
  const documents = {
    design: read('DESIGN.md') || read('styles.css'),
    experience: read('EXPERIENCE.md'),
    context: read('design-manifest.json'),
    brandStyle: brandStyleText,
  };
  const hasEntryHtml = Boolean(input.files['mockups/index.html'] || input.files['mockups/screens.html']);
  const screens: DesignScreen[] =
    Array.isArray(manifest.screens) && manifest.screens.length > 0
      ? manifest.screens.map((s) => ({
          id: s.id,
          title: s.title ?? s.id,
          surface: (s.surface === 'mobile' || s.surface === 'desktop' || s.surface === 'responsive'
            ? s.surface
            : 'responsive') as DesignScreen['surface'],
          body: '',
          line: 1,
        }))
      : hasEntryHtml
        ? [{ id: 'preview', title: input.projectName, surface: 'responsive', body: '', line: 1 }]
        : [];
  const model: StudioModel = {
    flowBoard: Boolean(input.files['mockups/screens.html']),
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
          ';function apply(){Object.assign(document.documentElement.dataset,route);dispatchEvent(new MessageEvent("message",{data:{type:"scrum:set-state",...route}}))}addEventListener("DOMContentLoaded",apply);addEventListener("load",apply);addEventListener("message",e=>{if(e.source!==parent)return;if(e.data?.type==="scrum:set-state")Object.assign(document.documentElement.dataset,e.data);if(e.data?.type==="factory:hotspot-flash"){const els=document.querySelectorAll("a[href],button,[data-screen],[role=button]");els.forEach(el=>{el.style.outline="2px solid #38bdf8";el.style.outlineOffset="2px";setTimeout(()=>{el.style.outline="";el.style.outlineOffset=""},650)})}});document.addEventListener("click",e=>{const anchor=e.target.closest?.("a[href]");if(anchor?.hash.startsWith("#factory-route=")){e.preventDefault();Object.assign(route,Object.fromEntries(new URLSearchParams(decodeURIComponent(anchor.hash.slice(15)))));apply()}},true)})();<\/script>';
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
