import { readImmichConfig } from '../model/config';
import type { ImmichConfig } from '../model/types';

export type MirrorLimitMode = 'all' | 'count' | 'percent' | 'bytes';
export interface MirrorConfig {
  enabled: boolean;
  quality: 'preview' | 'original';
  mode: MirrorLimitMode;
  limit: number;
  downloadConcurrency: number;
  download: ImmichConfig;
}

/** Canonical server namespace; credential generations and account IDs never partition retained data. */
export function mirrorSource(raw: Record<string, unknown>): string {
  const server = typeof raw.serverUrl === 'string' ? raw.serverUrl.trim() : '';
  if (!server) return '';
  let url: URL;
  try { url = new URL(server); } catch { return ''; }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password
    || url.search || url.hash) return '';
  return url.toString().replace(/\/+$/, '');
}

export function readMirrorConfig(raw: Record<string, unknown>): MirrorConfig {
  const mode: MirrorLimitMode = raw.mirrorLimitMode === 'all' || raw.mirrorLimitMode === 'percent'
    || raw.mirrorLimitMode === 'bytes' ? raw.mirrorLimitMode : 'count';
  const value = typeof raw.mirrorLimitValue === 'number' && Number.isFinite(raw.mirrorLimitValue)
    ? Math.max(0, raw.mirrorLimitValue) : 1000;
  const concurrency = typeof raw.mirrorDownloadConcurrency === 'string' && /^[1-4]$/.test(raw.mirrorDownloadConcurrency)
    ? Number(raw.mirrorDownloadConcurrency) : raw.mirrorDownloadConcurrency;
  return { enabled: raw.mirrorEnabled === true, quality: raw.mirrorQuality === 'preview' ? 'preview' : 'original',
    mode, limit: mode === 'bytes' ? Math.floor(value * 1024 ** 2)
      : mode === 'percent' ? Math.min(100, value) : Math.floor(value),
    downloadConcurrency: typeof concurrency === 'number' && Number.isFinite(concurrency)
      ? Math.max(1, Math.min(4, Math.floor(concurrency))) : 1,
    download: readImmichConfig({ serverUrl: raw.serverUrl, apiKey: raw.apiKey,
      poolMode: raw.mirrorPoolMode, albums: raw.mirrorAlbums, people: raw.mirrorPeople,
      tags: raw.mirrorTags, rating: raw.mirrorRating, showVideos: raw.mirrorShowVideos,
      onlyWithPersons: raw.mirrorOnlyWithPersons }) };
}
