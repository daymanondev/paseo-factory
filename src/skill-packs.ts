/** Owner-authored machine pack registry; tombstones survive Private vault synchronization. */
import { join } from 'node:path';
import { atomicJson, readOptionalJson, stateMutation } from './json-store.ts';
import { FactoryError } from './errors.ts';
import { safeId } from './safe-id.ts';

export interface SkillPack { id: string; name: string; description?: string; skills: string[]; updatedAt: string; deleted?: boolean }
export interface SkillPackStore { packs: Record<string, SkillPack> }
export const skillPacksPath = (stateDir: string) => join(stateDir, 'skill-packs.json');
function setOwnPack(packs: Record<string, SkillPack>, id: string, pack: SkillPack): void {
  if (id === '__proto__') return;
  Object.defineProperty(packs, id, { value: pack, enumerable: true, configurable: true, writable: true });
}

export function readSkillPackStore(stateDir: string): SkillPackStore {
  const value = readOptionalJson(skillPacksPath(stateDir), 'skill-packs-invalid') as SkillPackStore | undefined;
  if (value === undefined) return { packs: {} };
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.packs !== 'object' || value.packs === null || Array.isArray(value.packs)) {
    throw new FactoryError('skill-packs-invalid', skillPacksPath(stateDir));
  }
  const packs: Record<string, SkillPack> = {};
  for (const id of Object.getOwnPropertyNames(value.packs)) {
    const p = Object.getOwnPropertyDescriptor(value.packs, id)?.value as SkillPack | undefined;
    if (!safeId(id) || !p || typeof p !== 'object' || Array.isArray(p) || p.id !== id || typeof p.name !== 'string' || !Array.isArray(p.skills) || !p.skills.every(safeId) || !Number.isFinite(Date.parse(p.updatedAt)) || (p.deleted !== undefined && typeof p.deleted !== 'boolean')) {
      throw new FactoryError('skill-packs-invalid', skillPacksPath(stateDir));
    }
    setOwnPack(packs, id, p);
  }
  return { packs };
}
export function listSkillPacks(stateDir: string): SkillPack[] { return Object.values(readSkillPackStore(stateDir).packs).filter(p => !p.deleted).sort((a,b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)); }
export function saveSkillPack(stateDir: string, input: { id?: string; name: string; description?: string; skills: string[]; updatedAt?: string }): SkillPack {
  return stateMutation(stateDir, () => {
    let id = input.id?.trim() ?? input.name?.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if ((input.description !== undefined && typeof input.description !== 'string') || (input.updatedAt !== undefined && !Number.isFinite(Date.parse(input.updatedAt)))) throw new FactoryError('invalid-skill-pack', 'Invalid description or timestamp');
    if (!safeId(id) || ['core','expo','firebase','zcode-3d','science'].includes(id) || id.startsWith('source-') || !input.name?.trim() || !Array.isArray(input.skills) || !input.skills.every(s => typeof s === 'string' && safeId(s.trim()))) throw new FactoryError('invalid-skill-pack', 'A custom pack needs a unique safe id, name and skill names');
    const store = readSkillPackStore(stateDir);
    if (input.id === undefined && Object.hasOwn(store.packs, id)) {
      const base = id; let suffix = 2;
      while (Object.hasOwn(store.packs, id)) id = `${base}-${suffix++}`;
    }
    const pack: SkillPack = { id, name: input.name.trim(), ...(input.description?.trim() ? {description: input.description.trim()} : {}), skills: [...new Set(input.skills.map(s => s.trim()))], updatedAt: input.updatedAt ?? new Date().toISOString() };
    setOwnPack(store.packs, id, pack); atomicJson(skillPacksPath(stateDir), store); return pack;
  });
}
export function deleteSkillPack(stateDir: string, id: string): void {
  stateMutation(stateDir, () => {
    const store = readSkillPackStore(stateDir);
    const pack = safeId(id) && Object.hasOwn(store.packs, id) ? store.packs[id] : undefined;
    if (!pack) throw new FactoryError('skill-pack-not-found', id);
    setOwnPack(store.packs, id, { ...pack, deleted: true, updatedAt: new Date().toISOString() }); atomicJson(skillPacksPath(stateDir), store);
  });
}
export function mergeSkillPackStores(local: SkillPackStore, remote: SkillPackStore, preferRemote = false): SkillPackStore {
  const packs: Record<string, SkillPack> = {};
  for (const [id, pack] of Object.entries(local.packs)) {
    if (!safeId(id)) continue;
    setOwnPack(packs, id, pack);
  }
  for (const [id, incoming] of Object.entries(remote.packs)) {
    if (!safeId(id)) continue;
    const old = Object.hasOwn(packs, id) ? packs[id] : undefined;
    const delta = old ? Date.parse(incoming.updatedAt) - Date.parse(old.updatedAt) : 1;
    if (!old || delta > 0 || (delta === 0 && (incoming.deleted || (!old.deleted && preferRemote)))) setOwnPack(packs, id, incoming);
  }
  return { packs };
}
