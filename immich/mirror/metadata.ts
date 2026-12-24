import type { SettingOption, SerializableValue } from '@/types';
import type { MirrorStore } from './store';
import type { MirrorCatalog } from '../model/types';
import { isMirrorCatalog } from './validation';

export interface ImmichMirrorStatus {
  phase: 'idle' | 'scanning' | 'downloading';
  matching: number;
  targeted: number;
  downloaded: number;
  bytes: number;
  syncedAt: number | null;
}


export async function readMirrorCatalog(mirror: MirrorStore, source: string): Promise<MirrorCatalog | null> {
  const value = await mirror.metadata.get(source, 'catalog');
  return isMirrorCatalog(value) ? value : null;
}

export async function readMirrorOptions(mirror: MirrorStore, source: string, fieldKey: string): Promise<SettingOption[]> {
  const catalog = await readMirrorCatalog(mirror, source);
  if (!catalog) return [];
  switch (fieldKey) {
    case 'albums': case 'mirrorAlbums': return catalog.albums;
    case 'people': case 'mirrorPeople': return catalog.people;
    case 'tags': case 'mirrorTags': return catalog.tags;
    default: return [];
  }
}

export async function readMirrorStatus(mirror: MirrorStore, source: string): Promise<ImmichMirrorStatus> {
  const [value, progress, stats] = await Promise.all([
    mirror.metadata.get(source, 'status'), mirror.metadata.get(source, 'progress'), mirror.stats(source),
  ]);
  const status = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const phase = progress && typeof progress === 'object' && !Array.isArray(progress) ? progress.phase : null;
  return { phase: phase === 'scanning' || phase === 'downloading' ? phase : 'idle',
    matching: typeof status.matching === 'number' ? status.matching : 0,
    targeted: typeof status.targeted === 'number' ? status.targeted : 0,
    syncedAt: typeof status.syncedAt === 'number' ? status.syncedAt : null,
    downloaded: stats.count, bytes: stats.bytes };
}

export function catalogValue(catalog: MirrorCatalog): SerializableValue {
  const options = (values: SettingOption[]): SerializableValue[] => values.map(({ label, value }) => ({ label, value }));
  return { albums: options(catalog.albums), people: options(catalog.people), tags: options(catalog.tags),
    memberships: catalog.memberships };
}
