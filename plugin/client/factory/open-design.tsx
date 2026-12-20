import type { PluginTheme } from '@getpaseo/plugin';
import { useRpc, openExternalUrl } from '@getpaseo/plugin/client';
import { Modal, ScrollView } from '@getpaseo/plugin/client/ui';
import { useEffect, useRef, useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import {
  designStudioAdoptOpenDesign,
  designStudioPrep,
  designStudioSetStyle,
  designStudioStatus,
  openDesignCatalog,
  openDesignPreview,
  openDesignStatus,
  openDesignSync,
  openDesignUnlink,
} from '../../shared/rpc.ts';
import type { BrandStyleArchetypeView } from '../../shared/view.ts';
import type { z } from 'zod';
import { Btn } from '../kit/pill.tsx';
import { RADIUS, SPACING, factoryPalette, text, tint } from '../kit/theme.ts';
import { resolveReachableStudioUrl } from './studio-url.ts';
import { StudioRelay } from './studio-relay.tsx';
import type { StudioPayload } from './studio-relay.tsx';
import { readLocalDesign, readGrantedDesign, readLocalDesignCatalog, designDirectoryStore } from './local-design.ts';
import type { DesignDirectory } from './local-design.ts';

type Catalog = Extract<z.output<typeof openDesignCatalog.output>, { ok: true }>['projects'];
type Link = Extract<z.output<typeof openDesignStatus.output>, { ok: true }>['link'];
type PrepMode = 'new' | 'feature-update' | 'adopt-incremental' | 'adopt-full';

interface ArchetypeCardItem {
  id: BrandStyleArchetypeView;
  label: string;
  examples: string;
  summary: string;
  palette: { canvas: string; accent: string; secondaryAccent?: string; primaryInk: string };
}

interface BrandStyleView {
  archetype: BrandStyleArchetypeView;
  locked: boolean;
  customNotes?: string;
}

const PREP_MODES: ReadonlyArray<{ id: PrepMode; label: string; desc: string }> = [
  { id: 'new', label: 'New App/Web Design (0 → 1)', desc: 'Design from scratch with playable prototype & flow board.' },
  { id: 'feature-update', label: 'Feature Update Preview', desc: 'Add/modify screens over approved baseline with Compare & Changed filter.' },
  { id: 'adopt-incremental', label: 'Adopt Existing App (Incremental)', desc: 'Extract brand style + prototype core/upcoming screens.' },
  { id: 'adopt-full', label: 'Adopt Full Baseline', desc: 'Extract brand style + prototype all primary app screens.' },
];

const FALLBACK_ARCHETYPES: readonly ArchetypeCardItem[] = [
  { id: 'playful-gamified', label: 'Playful & Gamified', examples: 'Duolingo, Habitica', summary: 'Chunky 3D-lip buttons, rounded shapes, friendly mascots.', palette: { canvas: '#F7FBF3', accent: '#58CC02', secondaryAccent: '#1CB0F6', primaryInk: '#1F2933' } },
  { id: 'enterprise-precision', label: 'Enterprise Precision', examples: 'MS Teams, Jira, Linear', summary: 'Structured grids, crisp 1px hairlines, clear hierarchy.', palette: { canvas: '#F8FAFC', accent: '#2563EB', secondaryAccent: '#0F766E', primaryInk: '#0F172A' } },
  { id: 'expressive-creative', label: 'Expressive Creative', examples: 'Canva, Figma, AI tools', summary: 'High-contrast chapters and bold expressive typography.', palette: { canvas: '#0E0F14', accent: '#FF4D8D', secondaryAccent: '#00D4FF', primaryInk: '#F8FAFC' } },
  { id: 'tactile-utility', label: 'Tactile Utility', examples: 'Flighty, PrintConnect', summary: 'Physical craft cues, rapid scannability, reliable feel.', palette: { canvas: '#F6F3EC', accent: '#0F766E', secondaryAccent: '#D97706', primaryInk: '#15221E' } },
  { id: 'editorial-calm', label: 'Editorial Calm', examples: 'Notion, Headspace', summary: 'Warm paper surfaces, calm spacing, serif + sans.', palette: { canvas: '#FBF9F4', accent: '#214F3D', secondaryAccent: '#B4654A', primaryInk: '#1C241E' } },
  { id: 'bold-social', label: 'Bold Social', examples: 'Truth or Dare, party/social', summary: 'Saturated pop contrast, big punchy cards.', palette: { canvas: '#140D24', accent: '#FF5C35', secondaryAccent: '#FACC15', primaryInk: '#FFFDF7' } },
  { id: 'minimal-modern', label: 'Minimal Modern', examples: 'Apple/Stripe utility', summary: 'Ultra-clean restraint and crisp monochrome focus.', palette: { canvas: '#FAFAFA', accent: '#18181B', primaryInk: '#09090B' } },
  { id: 'custom', label: 'Custom Style', examples: 'Bespoke personality', summary: 'Define your own palette, type, and voice rules.', palette: { canvas: '#F8FAFC', accent: '#2563EB', primaryInk: '#0F172A' } },
];

/**
 * Factory Design Studio controller (Desktop-only; Mobile stays read-only).
 * Supports Factory-native Brand Style picking/locking, New/Adopt/Feature-Update
 * design prep, Web Studio launch with interactive Prototype & Approve loop, and
 * secondary Open Design import/adoption for legacy linked repos.
 */
export function OpenDesignControl({
  theme,
  root,
  sourceKey = root,
  onChanged,
  part = 'card',
}: {
  theme: PluginTheme;
  root: string;
  sourceKey?: string;
  onChanged: () => void;
  part?: 'card' | 'menu' | 'unified';
}) {
  const palette = factoryPalette(theme);
  const isCard = part === 'card';
  const isMenu = part === 'menu';
  const isUnified = part === 'unified';
  const ownsPoll = isCard || isUnified;
  const catalog = useRpc(openDesignCatalog);
  const status = useRpc(openDesignStatus);
  const sync = useRpc(openDesignSync);
  const unlink = useRpc(openDesignUnlink);
  const preview = useRpc(openDesignPreview);
  const studioStatusRpc = useRpc(designStudioStatus);
  const setStyleRpc = useRpc(designStudioSetStyle);
  const adoptRpc = useRpc(designStudioAdoptOpenDesign);
  const prepRpc = useRpc(designStudioPrep);

  const [link, setLink] = useState<Link>(null);
  const [update, setUpdate] = useState(false);
  const [bundleReady, setBundleReady] = useState(false);
  const [brandStyle, setBrandStyle] = useState<BrandStyleView | null>(null);
  const [archetypes, setArchetypes] = useState<readonly ArchetypeCardItem[]>(FALLBACK_ARCHETYPES);
  const [projects, setProjects] = useState<Catalog>([]);
  const [localProjects, setLocalProjects] = useState<Awaited<ReturnType<typeof readLocalDesignCatalog>>>([]);
  const [picking, setPicking] = useState(false);
  const [styleModalOpen, setStyleModalOpen] = useState(false);
  const [prepModalOpen, setPrepModalOpen] = useState(false);
  const [draftArchetype, setDraftArchetype] = useState<BrandStyleArchetypeView>('tactile-utility');
  const [draftLocked, setDraftLocked] = useState(false);
  const [draftNotes, setDraftNotes] = useState('');
  const [prepMode, setPrepMode] = useState<PrepMode>('new');
  const [prepBrief, setPrepBrief] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [studio, setStudio] = useState<StudioPayload | null>(null);

  const lane = useRef<Promise<void>>(Promise.resolve());
  const serialized = <T,>(work: () => Promise<T>): Promise<T> => {
    const next = lane.current.catch(() => {}).then(work);
    lane.current = next.then(() => {}, () => {});
    return next;
  };
  const local = useRef<DesignDirectory | undefined>(undefined);
  const current = useRef<Link>(null);
  const syncing = useRef(false);

  const refresh = async () => {
    const result = await status({ projectRoot: root });
    if (!result.ok) throw new Error(result.error);
    setLink(result.link);
    current.current = result.link;
    setUpdate(result.updateAvailable);
    try {
      const ds = await studioStatusRpc({ projectRoot: root });
      if (ds.ok) {
        setBundleReady(ds.bundleReady);
        const bs = ds.brandStyle as BrandStyleView | null;
        setBrandStyle(bs);
        if (Array.isArray(ds.archetypes) && ds.archetypes.length > 0) {
          setArchetypes(ds.archetypes as ArchetypeCardItem[]);
        }
      }
    } catch {
      // keep legacy status working on older servers
    }
    return result;
  };

  useEffect(() => {
    if (!ownsPoll) {
      void refresh().catch((e) => setError(e instanceof Error ? e.message : String(e)));
      return;
    }
    let stopped = false;
    const poll = async () => {
      if (syncing.current) return;
      syncing.current = true;
      try {
        await serialized(async () => {
          if (stopped) return;
          const state = await status({ projectRoot: root });
          if (!state.ok) throw new Error(state.error);
          if (stopped) return;
          setLink(state.link);
          current.current = state.link;
          setUpdate(state.updateAvailable);
          try {
            const ds = await studioStatusRpc({ projectRoot: root });
            if (!stopped && ds.ok) {
              setBundleReady(ds.bundleReady);
              setBrandStyle(ds.brandStyle as BrandStyleView | null);
              if (Array.isArray(ds.archetypes) && ds.archetypes.length > 0) {
                setArchetypes(ds.archetypes as ArchetypeCardItem[]);
              }
            }
          } catch {
            // ignore optional status probe error
          }
          if (!local.current) local.current = await designDirectoryStore(sourceKey);
          if (local.current && state.link && (await local.current.queryPermission({ mode: 'read' })) === 'granted') {
            const bundle = await readGrantedDesign(local.current);
            if (stopped) return;
            if (bundle.project.projectId !== state.link.projectId) {
              local.current = undefined;
              await designDirectoryStore(sourceKey, null);
              setError('The linked project changed in another window. Select its source folder to resume syncing.');
              return;
            }
            if (state.syncRequestId || bundle.project.digest !== state.link.digest || bundle.project.sourceUpdatedAt > state.link.sourceUpdatedAt) {
              setUpdate(true);
              const result = await sync({ projectRoot: root, bundle, syncRequestId: state.syncRequestId, expectedDigest: state.link.digest });
              if (!result.ok) throw new Error(result.error);
              if (!stopped) { setLink(result.link); setUpdate(false); }
            }
          }
        });
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : String(e));
      } finally {
        syncing.current = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 5000);
    return () => { stopped = true; clearInterval(timer); };
  }, [root, sourceKey, status, sync, studioStatusRpc, ownsPoll]);

  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await serialized(work); onChanged(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  const openPicker = () => void act(async () => {
    setPicking(true);
    const response = await catalog({});
    if (!response.ok) throw new Error(response.error);
    setProjects(response.projects);
    const saved = await designDirectoryStore('catalog');
    if (saved && (await saved.queryPermission({ mode: 'read' })) === 'granted') {
      setLocalProjects(await readLocalDesignCatalog(saved));
    }
  });

  const runSync = () => void act(async () => {
    const bundle = local.current ? await readGrantedDesign(local.current) : undefined;
    const response = await sync({ projectRoot: root, bundle });
    if (!response.ok) throw new Error(response.error);
    await refresh();
  });

  const openStudio = () => void act(async () => {
    let url: string | null = null;
    try {
      const response = await preview({ projectRoot: root, operation: 'preview.url' });
      if (response.ok) {
        url = await resolveReachableStudioUrl(
          response.urls ?? (response.url ? [response.url] : []),
          link?.digest ?? 'factory-native',
        );
      }
    } catch {
      /* Relay remains available. */
    }
    if (url) await openExternalUrl(url);
    else {
      const response = await preview({ projectRoot: root, operation: 'preview.bundle' });
      if (!response.ok) throw new Error(response.error);
      setStudio(response.bundle as StudioPayload);
    }
  });

  const runUnlink = () => void act(async () => {
    const response = await unlink({ projectRoot: root });
    if (!response.ok) throw new Error(response.error);
    local.current = undefined;
    await designDirectoryStore(sourceKey, null);
    await refresh();
  });

  const runAdopt = () => void act(async () => {
    const response = await adoptRpc({ projectRoot: root });
    if (!response.ok) throw new Error(response.error);
    local.current = undefined;
    await designDirectoryStore(sourceKey, null);
    await refresh();
  });

  const openStyleModal = () => {
    setDraftArchetype(brandStyle?.archetype ?? 'tactile-utility');
    setDraftLocked(Boolean(brandStyle?.locked));
    setDraftNotes(brandStyle?.customNotes ?? '');
    setStyleModalOpen(true);
  };

  const saveBrandStyle = () => void act(async () => {
    const response = await setStyleRpc({
      projectRoot: root,
      archetype: draftArchetype,
      locked: draftLocked,
      ...(draftNotes.trim() ? { customNotes: draftNotes.trim() } : {}),
    });
    if (!response.ok) throw new Error(response.error);
    setStyleModalOpen(false);
    await refresh();
  });

  const openPrepModal = () => {
    setPrepMode(bundleReady || link !== null ? 'feature-update' : 'new');
    setPrepBrief('');
    setPrepModalOpen(true);
  };

  const submitPrep = () => void act(async () => {
    const response = await prepRpc({
      projectRoot: root,
      mode: prepMode,
      ...(prepBrief.trim() ? { brief: prepBrief.trim() } : {}),
      ...(brandStyle ? { archetype: brandStyle.archetype, lockStyle: brandStyle.locked } : {}),
    });
    if (!response.ok) throw new Error(response.error);
    setPrepModalOpen(false);
    await refresh();
  });

  const linkLocal = async () => {
    const picker = (window as unknown as { showDirectoryPicker?: (options: { mode: string }) => Promise<DesignDirectory> }).showDirectoryPicker;
    if (!picker) throw new Error('Local folder access is unavailable here. Open Factory in Paseo Desktop on the design host to link its catalog.');
    const directory = await picker({ mode: 'read' });
    try {
      await directory.getDirectoryHandle('projects');
      const entries = await readLocalDesignCatalog(directory);
      await designDirectoryStore('catalog', directory);
      setLocalProjects(entries);
      return;
    } catch {
      /* A single project folder also works. */
    }
    const bundle = await readLocalDesign(directory);
    const result = await sync({ projectRoot: root, bundle });
    if (!result.ok) throw new Error(result.error);
    local.current = directory;
    await designDirectoryStore(sourceKey, directory);
    setPicking(false);
    await refresh();
  };

  const canOpenStudio = bundleReady || brandStyle !== null || link !== null;
  const syncLabel = busy ? 'Syncing…' : update ? 'Update available — Sync' : 'Sync';
  const errorNode = error ? (
    <View style={{ borderRadius: RADIUS.md, borderWidth: 1, borderColor: tint(palette.bad, '66'), backgroundColor: tint(palette.bad, '12'), paddingHorizontal: SPACING[2], paddingVertical: SPACING[1.5] }}>
      <Text accessibilityRole="alert" style={{ ...text(theme, 'label'), color: palette.bad }}>{error}</Text>
    </View>
  ) : null;

  return (
    <View style={{ gap: SPACING[2] }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: SPACING[1.5] }}>
        {isMenu ? <Btn theme={theme} small icon="Palette" label={link ? `Linked: ${link.projectName} — change…` : 'Link Open Design…'} disabled={busy} onPress={openPicker} /> : null}
        {isMenu && link ? <Btn theme={theme} small label="Unlink" disabled={busy} onPress={runUnlink} /> : null}
        {isCard && canOpenStudio ? <Btn theme={theme} small icon="ExternalLink" testID="factory-open-design-studio" label="Open Design Studio" disabled={busy} onPress={openStudio} /> : null}
        {isCard && link ? <Btn theme={theme} small icon="RefreshCw" testID="factory-open-design-sync" label={syncLabel} disabled={busy} onPress={runSync} /> : null}
        {isUnified ? <>
          {canOpenStudio ? (
            <Btn theme={theme} small icon="ExternalLink" variant="primary" accentColour={palette.lead} testID="factory-open-design-studio" label="Open Design Studio" disabled={busy} onPress={openStudio} />
          ) : null}
          <Btn theme={theme} small icon="Palette" variant={canOpenStudio ? 'secondary' : 'primary'} {...(!canOpenStudio ? { accentColour: palette.lead } : {})} testID="factory-design-brand-style" label="Brand Style…" disabled={busy} onPress={openStyleModal} />
          <Btn theme={theme} small icon="Sparkles" variant="secondary" testID="factory-design-prep" label="Prepare / Update Design…" disabled={busy} onPress={openPrepModal} />
        </> : null}
      </View>

      {isUnified ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: SPACING[1.5] }}>
          {link ? <>
            <Btn theme={theme} small variant="secondary" testID="factory-design-adopt" label="Adopt into Factory Design" disabled={busy} onPress={runAdopt} />
            <Btn theme={theme} small icon="RefreshCw" variant={update ? 'primary' : 'secondary'} {...(update ? { accentColour: palette.wait } : {})} testID="factory-open-design-sync" label={syncLabel} disabled={busy} onPress={runSync} />
            <Btn theme={theme} small variant="ghost" testID="factory-open-design-change" label="Change…" disabled={busy} onPress={openPicker} />
            <Btn theme={theme} small variant="ghost" accentColour={palette.bad} testID="factory-open-design-unlink" label="Unlink" disabled={busy} onPress={runUnlink} />
          </> : (
            <Btn theme={theme} small variant="ghost" testID="factory-open-design-link" label="Import from Open Design…" disabled={busy} onPress={openPicker} />
          )}
        </View>
      ) : null}

      {errorNode}

      {isUnified && styleModalOpen ? (
        <Modal open title="Brand Style Archetype" onOpenChange={setStyleModalOpen}>
          <Modal.Content>
            <View style={{ gap: SPACING[2] }}>
              <Text style={text(theme, 'meta')}>Choose a visual personality shared between In-App UI and Store Asset Studio.</Text>
              <ScrollView style={{ maxHeight: 340 }}>
                <View style={{ gap: SPACING[1.5] }}>
                  {archetypes.map((spec) => {
                    const selected = draftArchetype === spec.id;
                    return (
                      <View
                        key={spec.id}
                        style={{
                          borderRadius: RADIUS.md,
                          borderWidth: 1,
                          borderColor: selected ? palette.lead : theme.colors.border,
                          padding: SPACING[2],
                          gap: SPACING[1],
                        }}
                      >
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: SPACING[2] }}>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: SPACING[1] }}>
                            {[spec.palette.canvas, spec.palette.accent, spec.palette.secondaryAccent ?? spec.palette.primaryInk].map((hex, idx) => (
                              <View key={idx} style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: hex, borderWidth: 1, borderColor: theme.colors.border }} />
                            ))}
                            <Text style={text(theme, 'rowTitle')}>{spec.label}</Text>
                          </View>
                          <Btn theme={theme} small variant={selected ? 'primary' : 'secondary'} label={selected ? 'Selected' : 'Select'} onPress={() => setDraftArchetype(spec.id)} />
                        </View>
                        <Text style={text(theme, 'meta')}>{spec.examples}</Text>
                        <Text style={text(theme, 'meta')}>{spec.summary}</Text>
                      </View>
                    );
                  })}
                </View>
              </ScrollView>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: SPACING[2] }}>
                <Text style={text(theme, 'label')}>{draftLocked ? 'Locked (agents must follow)' : 'Unlocked (agents may adapt)'}</Text>
                <Btn theme={theme} small variant={draftLocked ? 'primary' : 'secondary'} label={draftLocked ? 'Locked' : 'Lock Style'} onPress={() => setDraftLocked(!draftLocked)} />
              </View>
              <TextInput
                value={draftNotes}
                onChangeText={setDraftNotes}
                placeholder="Optional custom notes (mascot, palette tweaks, voice)…"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={{ borderWidth: 1, borderColor: theme.colors.border, borderRadius: RADIUS.md, paddingHorizontal: SPACING[2], paddingVertical: SPACING[1.5], color: theme.colors.foreground }}
              />
              {errorNode}
              <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: SPACING[1.5] }}>
                <Btn theme={theme} small variant="ghost" label="Cancel" onPress={() => setStyleModalOpen(false)} />
                <Btn theme={theme} small variant="primary" accentColour={palette.lead} testID="factory-design-brand-style-save" label={busy ? 'Saving…' : 'Save Brand Style'} disabled={busy} onPress={saveBrandStyle} />
              </View>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}

      {isUnified && prepModalOpen ? (
        <Modal open title="Prepare / Update Design" onOpenChange={setPrepModalOpen}>
          <Modal.Content>
            <View style={{ gap: SPACING[2] }}>
              <Text style={text(theme, 'meta')}>Dispatch Supervisor → Lead → designer + reviewer to build or update your previewable prototype before coding.</Text>
              <View style={{ gap: SPACING[1.5] }}>
                {PREP_MODES.map((m) => (
                  <View key={m.id} style={{ borderWidth: 1, borderColor: prepMode === m.id ? palette.lead : theme.colors.border, borderRadius: RADIUS.md, padding: SPACING[2], gap: SPACING[0.5] }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                      <Text style={text(theme, 'rowTitle')}>{m.label}</Text>
                      <Btn theme={theme} small variant={prepMode === m.id ? 'primary' : 'secondary'} label={prepMode === m.id ? 'Selected' : 'Choose'} onPress={() => setPrepMode(m.id)} />
                    </View>
                    <Text style={text(theme, 'meta')}>{m.desc}</Text>
                  </View>
                ))}
              </View>
              <TextInput
                value={prepBrief}
                onChangeText={setPrepBrief}
                multiline
                placeholder="Describe the app, redesign, or new feature to preview…"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={{ minHeight: 72, borderWidth: 1, borderColor: theme.colors.border, borderRadius: RADIUS.md, paddingHorizontal: SPACING[2], paddingVertical: SPACING[1.5], color: theme.colors.foreground, textAlignVertical: 'top' }}
              />
              {errorNode}
              <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: SPACING[1.5] }}>
                <Btn theme={theme} small variant="ghost" label="Cancel" onPress={() => setPrepModalOpen(false)} />
                <Btn theme={theme} small variant="primary" accentColour={palette.lead} testID="factory-design-prep-submit" label={busy ? 'Dispatching…' : 'Start Design Wave'} disabled={busy} onPress={submitPrep} />
              </View>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}

      {(isMenu || isUnified) && picking ? (
        <Modal open title="Import from Open Design" onOpenChange={setPicking}>
          <Modal.Content>
            <View style={{ gap: SPACING[3] }}>
              <Text style={text(theme, 'meta')}>Choose an Open Design project to import or link.</Text>
              <Btn theme={theme} variant="primary" accentColour={palette.lead} icon="FolderOpen" label="Choose Open Design folder on this computer…" disabled={busy} onPress={() => void act(linkLocal)} />
              {errorNode}
              <ScrollView style={{ maxHeight: 420 }}>
                <View style={{ gap: SPACING[2] }}>
                  {localProjects.map(({ directory, bundle }) => (
                    <View key={'local-' + bundle.project.projectId} style={{ gap: SPACING[1] }}>
                      <Btn theme={theme} label={bundle.project.projectName + ' · This computer'} disabled={busy} onPress={() => void act(async () => {
                        const latest = await readGrantedDesign(directory);
                        const result = await sync({ projectRoot: root, bundle: latest });
                        if (!result.ok) throw new Error(result.error);
                        local.current = directory;
                        await designDirectoryStore(sourceKey, directory);
                        setPicking(false);
                        await refresh();
                      })} />
                      <Text style={text(theme, 'meta')}>{bundle.project.screenCount} screens · {bundle.project.designSystemId ?? bundle.project.directionId ?? 'Custom design'} · {new Date(bundle.project.sourceUpdatedAt < 1e12 ? bundle.project.sourceUpdatedAt * 1000 : bundle.project.sourceUpdatedAt).toLocaleString()}</Text>
                    </View>
                  ))}
                  {projects.length === 0 ? (
                    <Text style={text(theme, 'meta')}>No Open Design projects found on this host.</Text>
                  ) : projects.map((project) => (
                    <View key={project.projectId} style={{ gap: SPACING[1] }}>
                      <Btn theme={theme} label={project.projectName} disabled={busy} onPress={() => void act(async () => {
                        const result = await sync({ projectRoot: root, projectId: project.projectId });
                        if (!result.ok) throw new Error(result.error);
                        local.current = undefined;
                        await designDirectoryStore(sourceKey, null);
                        setPicking(false);
                        await refresh();
                      })} />
                      <Text style={text(theme, 'meta')}>{project.screenCount} screens · {project.designSystemId ?? project.directionId ?? 'Custom design'} · {new Date(project.sourceUpdatedAt < 1e12 ? project.sourceUpdatedAt * 1000 : project.sourceUpdatedAt).toLocaleString()}</Text>
                    </View>
                  ))}
                </View>
              </ScrollView>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}

      {(isCard || isUnified) && studio !== null ? <StudioRelay theme={theme} bundle={studio} close={() => setStudio(null)} /> : null}
    </View>
  );
}
