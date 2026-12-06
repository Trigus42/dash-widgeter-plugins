import type { SerializableValue } from '@/types';
import type { EntityFilter, FaceBox, ImmichAsset, ImmichConfig, MirrorCatalog } from '../model/types';
import type { MirrorLimitMode } from './config';
import { MirrorSyncError } from './errors';
import { isMirroredAsset } from './validation';

export interface MirroredAsset extends ImmichAsset { albumIds: string[]; face?: FaceBox | null }

export function matchesEntityFilter(ids: readonly string[], filter: EntityFilter): boolean {
  return (!filter.include.length || filter.include.some((id) => ids.includes(id)))
    && !filter.exclude.some((id) => ids.includes(id));
}

/** Memories are explicitly local on-this-day, in the asset's captured calendar date. */
export function memoryYears(asset: ImmichAsset, now = new Date()): number {
  const date = asset.localDateTime || asset.exifInfo?.dateTimeOriginal || '';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  if (!match || Number(match[2]) !== now.getMonth() + 1 || Number(match[3]) !== now.getDate()) return 0;
  return Math.max(0, now.getFullYear() - Number(match[1]));
}

export function matchesAssetFilters(asset: MirroredAsset, config: ImmichConfig, now = new Date()): boolean {
  if (asset.isTrashed || (asset.type !== 'IMAGE' && asset.type !== 'VIDEO')) return false;
  if (asset.visibility === 'hidden' || asset.visibility === 'locked') return false;
  if (asset.type === 'VIDEO' && !config.showVideos) return false;
  if (config.poolMode === 'favorites' && !asset.isFavorite) return false;
  if (config.poolMode === 'memories' && !memoryYears(asset, now)) return false;
  if ((asset.exifInfo?.rating ?? 0) < config.rating) return false;
  const people = asset.people?.map((person) => person.id) ?? [];
  if (config.onlyWithPersons && !people.length) return false;
  return matchesEntityFilter(asset.albumIds, config.albums)
    && matchesEntityFilter(people, config.people)
    && matchesEntityFilter(asset.tags?.map((tag) => tag.id) ?? [], config.tags);
}

function stableHash(id: string): number {
  let hash = 2166136261;
  for (let index = 0; index < id.length; index += 1) hash = Math.imul(hash ^ id.charCodeAt(index), 16777619);
  return hash >>> 0;
}

export function stableAssetOrder<T extends { id: string }>(assets: readonly T[]): T[] {
  return [...assets].sort((left, right) => stableHash(left.id) - stableHash(right.id)
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/** Byte packing is performed on actual downloaded sizes, never EXIF original-size estimates. */
export function limitAssets<T extends { id: string }>(assets: readonly T[], mode: MirrorLimitMode, limit: number): T[] {
  const ordered = stableAssetOrder(assets);
  if (mode === 'all' || mode === 'bytes') return ordered;
  return ordered.slice(0, mode === 'percent' ? Math.ceil(ordered.length * Math.min(100, Math.max(0, limit)) / 100)
    : Math.max(0, Math.floor(limit)));
}

export function assetRevision(asset: ImmichAsset, quality: 'preview' | 'original'): string {
  if (!asset.checksum || !asset.updatedAt || !asset.fileModifiedAt || typeof asset.isEdited !== 'boolean') {
    throw new MirrorSyncError('integrity');
  }
  return JSON.stringify([quality, asset.type, asset.checksum, asset.updatedAt, asset.fileModifiedAt,
    asset.thumbhash ?? null, asset.isEdited]);
}

export function assetWithMemberships(asset: ImmichAsset, catalog: MirrorCatalog): MirroredAsset {
  return { ...asset, albumIds: catalog.memberships[asset.id] ?? [] };
}

/** Explicit allowlist: paths, owner records, raw EXIF and request URLs never become durable. */
export function mirroredValue(asset: MirroredAsset, catalog: MirrorCatalog, face?: FaceBox | null): SerializableValue {
  const exif = asset.exifInfo;
  return { id: asset.id, type: asset.type, originalFileName: asset.originalFileName,
    visibility: asset.visibility ?? 'timeline',
    localDateTime: asset.localDateTime ?? '', thumbhash: asset.thumbhash ?? null,
    checksum: asset.checksum ?? '', updatedAt: asset.updatedAt ?? '', fileModifiedAt: asset.fileModifiedAt ?? '',
    isEdited: asset.isEdited ?? false, isFavorite: asset.isFavorite ?? false, isTrashed: asset.isTrashed ?? false,
    ...(face !== undefined ? { face: face === null ? null : { cx: face.cx, cy: face.cy } } : {}),
    albumIds: asset.albumIds, albumName: catalog.albums.filter((album) => asset.albumIds.includes(album.value))
      .map((album) => album.label).join(', '),
    people: (asset.people ?? []).map((person) => ({ id: person.id,
      name: catalog.people.find((option) => option.value === person.id)?.label ?? person.name })),
    tags: (asset.tags ?? []).map((tag) => ({ id: tag.id,
      name: catalog.tags.find((option) => option.value === tag.id)?.label ?? tag.name ?? tag.value,
      value: tag.value })),
    exifInfo: { dateTimeOriginal: exif?.dateTimeOriginal ?? null, description: exif?.description ?? null,
      city: exif?.city ?? null, state: exif?.state ?? null, country: exif?.country ?? null,
      exifImageWidth: exif?.exifImageWidth ?? null, exifImageHeight: exif?.exifImageHeight ?? null,
      rating: exif?.rating ?? null } };
}

export function readMirroredValue(value: SerializableValue): MirroredAsset | null {
  return isMirroredAsset(value) ? value : null;
}
