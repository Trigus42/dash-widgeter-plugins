import type { SettingOption, SerializableValue } from '@/types';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import type { MirrorCatalog } from '../model/types';
import { isMirrorCatalog } from './validation';

export type MirrorStore = GuestWidgetContext['mirror'];
export interface ImmichMirrorStatus {
  matching: number;
  targeted: number;
  downloaded: number;
  bytes: number;
  syncedAt: number | null;
}

export async function resolvedMirrorSource(mirror: MirrorStore, server: string): Promise<string> {
  const owner = await mirror.metadata.get(server, 'owner');
  if (owner && typeof owner === 'object' && !Array.isArray(owner) && typeof owner.id === 'string') {
    return `${server}|owner=${encodeURIComponent(owner.id)}`;
  }
  return server;
}

export async function readMirrorCatalog(mirror: MirrorStore, source: string): Promise<MirrorCatalog | null> {
  const value = await mirror.metadata.get(source, 'catalog');
  return isMirrorCatalog(value) ? value : null;
}

export async function readMirrorOptions(mirror: MirrorStore, source: string, fieldKey: string): Promise<SettingOption[]> {
  const resolved = await resolvedMirrorSource(mirror, source);
  const catalog = await readMirrorCatalog(mirror, resolved);
  if (!catalog) return [];
  switch (fieldKey) {
    case 'albums': case 'mirrorAlbums': return catalog.albums;
    case 'people': case 'mirrorPeople': return catalog.people;
    case 'tags': case 'mirrorTags': return catalog.tags;
    default: return [];
  }
}

export async function readMirrorStatus(mirror: MirrorStore, source: string): Promise<ImmichMirrorStatus> {
  const resolved = await resolvedMirrorSource(mirror, source);
  const [value, stats] = await Promise.all([mirror.metadata.get(resolved, 'status'), mirror.stats(resolved)]);
  const status = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return { matching: typeof status.matching === 'number' ? status.matching : 0,
    targeted: typeof status.targeted === 'number' ? status.targeted : 0,
    syncedAt: typeof status.syncedAt === 'number' ? status.syncedAt : null,
    downloaded: stats.count, bytes: stats.bytes };
}

export function catalogValue(catalog: MirrorCatalog): SerializableValue {
  const options = (values: SettingOption[]): SerializableValue[] => values.map(({ label, value }) => ({ label, value }));
  return { albums: options(catalog.albums), people: options(catalog.people), tags: options(catalog.tags),
    memberships: catalog.memberships };
}
