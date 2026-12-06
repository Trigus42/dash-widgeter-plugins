import { describe, expect, it, vi } from 'vitest';
import type { GuestWidgetContext, OptionsContext } from '@/sandbox/sdk';
import { ImmichBackend, loadImmichOptions } from './backend';
import { asset, mirrorFixture } from './mirror/sync.fixture';
import { ImmichMirror } from './mirror/sync';

describe('offline Immich selectors', () => {
  it.each(['albums', 'people', 'tags', 'mirrorAlbums', 'mirrorPeople', 'mirrorTags'])(
    'keeps an empty mirrored %s catalog usable without server access', async (field) => {
      const http = vi.fn();
      const context = { http, volume: { database: { retained: async () => ({
        get: async (key: string) => ({ key, bytes: 0, value: { albums: [], people: [], tags: [], memberships: {} } }),
      }) } } } as unknown as OptionsContext;
      await expect(loadImmichOptions(context, field,
        { serverUrl: 'https://photos.example', apiKey: '' })).resolves.toEqual([]);
      expect(http).not.toHaveBeenCalled();
    },
  );

  it('uses retained face and album metadata without network even when called directly', async () => {
    const fixture = mirrorFixture([asset('offline')]);
    const [offline] = await new ImmichMirror(fixture.context, fixture.config).sync();
    fixture.calls.length = 0;
    const backend = new ImmichBackend(fixture.context, { ...fixture.config, apiKey: '' });
    await expect(backend.fetchFaceBox(offline!)).resolves.toBeNull();
    await backend.enrichAsset(offline!);
    expect(fixture.calls).toEqual([]);
  });
});

describe('Immich random photo pool', () => {
  it('keeps metadata and changes the image cache identity when the server revision changes', async () => {
    const asset = { id: 'photo', type: 'IMAGE', originalFileName: 'photo.jpg', checksum: 'same-bytes',
      updatedAt: '2026-01-01T12:00:00Z', isEdited: false,
      exifInfo: { city: 'Oslo' }, people: [{ id: 'person', name: 'Alice' }],
      tags: [{ id: 'tag', name: 'Travel', value: 'travel' }] };
    const http = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, headers: {}, data: [asset] })
      .mockResolvedValueOnce({ ok: true, status: 200, headers: {},
        data: [{ ...asset, updatedAt: '2026-01-02T12:00:00Z', isEdited: true }] });
    const backend = new ImmichBackend({ http } as unknown as GuestWidgetContext,
      { serverUrl: 'https://photos.example', apiKey: '{{secret:apiKey}}' });
    const [first] = await backend.fetchAssets(100);
    const [updated] = await backend.fetchAssets(100);
    expect(first).toMatchObject(asset);
    expect(first?.imageCacheKey).toBeDefined();
    expect(updated?.imageCacheKey).not.toBe(first?.imageCacheKey);
  });
});
