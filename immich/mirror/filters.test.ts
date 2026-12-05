import { describe, expect, it } from 'vitest';
import { readImmichConfig } from '../model/config';
import { asset } from './sync.fixture';
import { assetRevision, limitAssets, matchesAssetFilters, mirroredValue, stableAssetOrder } from './filters';
import { mirrorSource, readMirrorConfig } from './config';

const sample = { ...asset('one'), albumIds: ['album'] };
const today = new Date(2026, 5, 15);

describe('mirror quality', () => {
  it.each([{}, { mirrorQuality: 'original' }, { mirrorQuality: 'invalid' }])('defaults to full resolution for %j', (config) => {
    expect(readMirrorConfig(config).quality).toBe('original');
  });
  it('preserves an explicitly chosen reduced resolution', () => {
    expect(readMirrorConfig({ mirrorQuality: 'preview' }).quality).toBe('preview');
  });
});

describe('offline display predicate', () => {
  it('ANDs categories with include-any and exclude-none within each category', () => {
    const config = readImmichConfig({ albums: { include: ['absent', 'album'], exclude: [] },
      people: { include: ['p'], exclude: [] }, tags: { include: ['t'], exclude: [] } });
    expect(matchesAssetFilters(sample, config, today)).toBe(true);
    expect(matchesAssetFilters(sample, { ...config, tags: { include: ['other'], exclude: [] } }, today)).toBe(false);
    expect(matchesAssetFilters(sample, { ...config, people: { include: ['p'], exclude: ['p'] } }, today)).toBe(false);
    expect(matchesAssetFilters(sample, { ...config, albums: { include: [], exclude: ['album'] } }, today)).toBe(false);
    expect(matchesAssetFilters(sample, { ...config, tags: { include: [], exclude: ['t'] } }, today)).toBe(false);
  });

  it('honors favorite, rating, persons, media kind and current-day memories', () => {
    const config = readImmichConfig({ poolMode: 'favorites', rating: 4, onlyWithPersons: true });
    expect(matchesAssetFilters(sample, config, today)).toBe(true);
    expect(matchesAssetFilters({ ...sample, isFavorite: false }, config, today)).toBe(false);
    expect(matchesAssetFilters({ ...sample, exifInfo: { rating: 3 } }, config, today)).toBe(false);
    expect(matchesAssetFilters({ ...sample, people: [] }, config, today)).toBe(false);
    expect(matchesAssetFilters({ ...sample, type: 'VIDEO' }, config, today)).toBe(false);
    expect(matchesAssetFilters({ ...sample, type: 'VIDEO' }, { ...config, showVideos: true }, today)).toBe(true);
    expect(matchesAssetFilters({ ...sample, isTrashed: true }, config, today)).toBe(false);
    expect(matchesAssetFilters(sample, { ...config, poolMode: 'memories' }, today)).toBe(true);
    expect(matchesAssetFilters({ ...sample, visibility: 'hidden' }, config, today)).toBe(false);
    expect(matchesAssetFilters({ ...sample, visibility: 'locked' }, config, today)).toBe(false);
    expect(matchesAssetFilters(sample, { ...config, poolMode: 'memories' }, new Date(2026, 5, 16))).toBe(false);
    expect(matchesAssetFilters({ ...sample, localDateTime: '2026-06-15T00:00:00' }, { ...config, poolMode: 'memories' }, today)).toBe(false);
  });
});

describe('stable mirror limits', () => {
  const assets = ['a', 'b', 'c', 'd', 'e'].map((id) => asset(id));
  it('keeps all and a stable count regardless server page order', () => {
    expect(limitAssets(assets, 'all', 0)).toEqual(stableAssetOrder(assets));
    expect(limitAssets(assets, 'count', 2)).toEqual(limitAssets([...assets].reverse(), 'count', 2));
    expect(limitAssets(assets, 'count', 0)).toEqual([]);
    expect(limitAssets(assets, 'count', 2.9)).toHaveLength(2);
  });
  it('uses ceiling percentages bounded from zero to one hundred', () => {
    expect(limitAssets(assets, 'percent', 21)).toHaveLength(2);
    expect(limitAssets(assets, 'percent', 0)).toEqual([]);
    expect(limitAssets(assets, 'percent', 101)).toHaveLength(5);
  });
  it('converts only byte-mode settings from MB into bytes', () => {
    expect(readMirrorConfig({ mirrorLimitMode: 'bytes', mirrorLimitValue: 1.5 }).limit).toBe(1572864);
    expect(readMirrorConfig({ mirrorLimitMode: 'count', mirrorLimitValue: 1.5 }).limit).toBe(1);
    expect(readMirrorConfig({ mirrorLimitMode: 'percent', mirrorLimitValue: 150 }).limit).toBe(100);
    expect(readMirrorConfig({ mirrorLimitValue: -2 }).limit).toBe(0);
  });
});

describe('mirror privacy and revision', () => {
  it('normalizes safe endpoints and rejects malformed, credentialed or query-bearing endpoints', () => {
    expect(mirrorSource({ serverUrl: 'https://IMMICH.example:443/library///' })).toBe('https://immich.example/library');
    for (const serverUrl of ['https://', 'partial', 'file:///library', 'https://user:pass@immich.example',
      'https://immich.example?key=private', 'https://immich.example#fragment']) {
      expect(mirrorSource({ serverUrl })).toBe('');
    }
  });
  it('strips raw owner/path/EXIF fields while retaining filter/display metadata', () => {
    const unsafe = { ...sample, originalPath: '/private/library.jpg', owner: { email: 'private@example.invalid' },
      exifInfo: { rating: 4, city: 'Oslo', latitude: 60, cameraSerial: 'private' } };
    const stored = JSON.stringify(mirroredValue(unsafe, { albums: [], people: [], tags: [], memberships: {} }));
    expect(stored).toContain('Oslo');
    expect(stored).not.toContain('originalPath');
    expect(stored).not.toContain('owner');
    expect(stored).not.toContain('latitude');
    expect(stored).not.toContain('cameraSerial');
  });
  it('invalidates edited bytes even when original checksum remains unchanged', () => {
    expect(assetRevision(sample, 'preview')).not.toBe(assetRevision({ ...sample, isEdited: true }, 'preview'));
    expect(assetRevision(sample, 'preview')).not.toBe(assetRevision({ ...sample, thumbhash: 'edited' }, 'preview'));
    expect(assetRevision(sample, 'preview')).not.toBe(assetRevision(sample, 'original'));
  });
});
