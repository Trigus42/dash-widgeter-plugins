import type { SerializableValue, SettingOption } from '@/types';
import type { ImmichAsset, MirrorCatalog } from '../model/types';
import type { MirroredAsset } from './filters';
import { MirrorSyncError } from './errors';

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === 'string');
}
function nullableString(value: unknown): boolean { return value == null || typeof value === 'string'; }
function nullableNumber(value: unknown): boolean { return value == null || (typeof value === 'number' && Number.isFinite(value)); }

/** Runtime public-API schema, limited to fields consumed by display, policy and revisions. */
export function isImmichAsset(value: unknown): value is ImmichAsset {
  if (!object(value) || typeof value.id !== 'string' || !value.id
    || typeof value.type !== 'string' || typeof value.originalFileName !== 'string') return false;
  for (const key of ['checksum', 'updatedAt', 'fileModifiedAt', 'localDateTime', 'thumbhash', 'visibility']) {
    if (!nullableString(value[key])) return false;
  }
  for (const key of ['isEdited', 'isFavorite', 'isTrashed']) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') return false;
  }
  if (value.people !== undefined && (!Array.isArray(value.people) || !value.people.every((person: unknown) =>
    object(person) && typeof person.id === 'string' && typeof person.name === 'string'))) return false;
  if (value.tags !== undefined && (!Array.isArray(value.tags) || !value.tags.every((tag: unknown) =>
    object(tag) && typeof tag.id === 'string' && typeof tag.name === 'string' && typeof tag.value === 'string'))) return false;
  if (value.exifInfo != null) {
    if (!object(value.exifInfo)) return false;
    const exif = value.exifInfo;
    for (const key of ['dateTimeOriginal', 'description', 'city', 'state', 'country']) {
      if (!nullableString(exif[key])) return false;
    }
    for (const key of ['rating', 'exifImageWidth', 'exifImageHeight']) {
      if (!nullableNumber(exif[key])) return false;
    }
  }
  return true;
}

export function parseImmichAsset(value: unknown): ImmichAsset {
  if (!isImmichAsset(value)) throw new MirrorSyncError('integrity');
  return value;
}

function isOptions(value: unknown): value is SettingOption[] {
  return Array.isArray(value) && value.every((option: unknown) => object(option)
    && typeof option.label === 'string' && typeof option.value === 'string');
}

export function isMirrorCatalog(value: SerializableValue): value is SerializableValue & MirrorCatalog {
  return object(value) && isOptions(value.albums) && isOptions(value.people) && isOptions(value.tags)
    && object(value.memberships) && Object.values(value.memberships).every(strings);
}

export function isMirroredAsset(value: SerializableValue): value is SerializableValue & MirroredAsset {
  if (!isImmichAsset(value) || !object(value) || !strings(value.albumIds)) return false;
  const face = value.face;
  if (face === undefined || face === null) return true;
  return object(face) && ['cx', 'cy'].every((key) => {
    const coordinate = face[key];
    return typeof coordinate === 'number' && Number.isFinite(coordinate) && coordinate >= 0 && coordinate <= 1;
  });
}
