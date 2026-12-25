/**
 * The linked-design clause injected into seat kickoffs, and role
 * contracts (v0.0.84): splits the Owner's linked `design/` bundle into
 * the Design catalog (the only design/ files a Lead reads — structured
 * inventory, a decomposition input) and Design source (interaction logic a
 * Lead NEVER reads and binds by reference in Peer contracts; Peers read the
 * full bundle inside their Task worktree).
 */
import { openDesignBundleReady, readOpenDesignLink, type OpenDesignProjectLink } from './open-design/open-design-link-state.ts';
import { readBrandStyle, readDesignState } from './design-studio/brand-style.ts';

export function linkedDesignSpecification(root?: string, recorded?: OpenDesignProjectLink, role?: 'lead' | 'supervisor' | 'agent'): string {
  const link = (root ? readOpenDesignLink(root) : undefined) ?? recorded;
  const brandStyle = root ? readBrandStyle(root) : undefined;
  const designState = root ? readDesignState(root) : undefined;
  const bundleReady = root ? openDesignBundleReady(root) : false;

  if (!link && !brandStyle && !designState && !bundleReady) return '';

  const lines: string[] = [];
  if (link) {
    lines.push(`Open Design Linked Specification (design/)`);
    lines.push(`${link.projectName} · ${link.screenCount} screens (authoritative UI/UX spec, two halves).`);
  } else if (bundleReady || designState) {
    lines.push(`Factory Design Studio Specification (design/)`);
    lines.push(`Factory-native design specification (two halves).`);
  }

  if (brandStyle) {
    const lockTag = brandStyle.locked ? 'LOCKED — do not change archetype' : brandStyle.source;
    lines.push(`Brand Style: ${brandStyle.archetype} (${lockTag}) · accent ${brandStyle.palette.accent} · display ${brandStyle.typography.displayFont}`);
  }
  if (designState?.status === 'draft') {
    lines.push(`Design Gate: status=draft (awaiting Owner approval in Factory Design Studio before engineer implementation)`);
  }

  if (link || bundleReady) {
    if (role === 'agent') {
      lines.push(`Inspect \`design/\` in this worktree when your task touches UI (\`design/design-manifest.json\`, \`design/screens-data.js\`, \`design/index.html\`, \`design/styles.css\`).`);
    } else {
      lines.push(`Design catalog (the ONLY design/ files a Lead reads): design/design-manifest.json, design/screens-data.js, design/app-data.js, design/screens.html — a decomposition input, not a build spec (name screens by id/flow from design/screens-data.js).`);
      lines.push(`Design source (a Lead NEVER reads; bind by reference in Peer contracts): design/index.html, design/app.js, design/styles.css, design/screens.css (Peers read full design/ in Task worktree).`);
      if (role === 'lead') {
        lines.push(`Visual-Evidence & Screenshot Boundary: Accept from text only (report-<task>-<n>.md 6-Field Handoff, git show --stat, git diff, Gate results). Lead NEVER loads *.png/*.jpg/*.webp (e.g. evidence-*/) because inline images persist and hit provider image caps. Delegate UI parity to a fresh read-only Peer (reviewer or scout) in Task worktree; decide from claim + file:line (blocking vs non-blocking).`);
      }
    }
  }
  return lines.join('\n') + '\n';
}
