import { describe, expect, it, vi } from 'vitest';
import type { GuestWidgetContext, OptionsContext } from '@/sandbox/sdk';
import { ImmichBackend, loadImmichOptions } from './backend';
import { asset, mirrorFixture } from './mirror/sync.fixture';
import { ImmichMirror } from './mirror/sync';
import { metadataKey } from './mirror/store';

describe('offline Immich selectors', () => {
  it('shows scanning instead of an unknown zero target, then displays download counts', async () => {
    const fixture = mirrorFixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const http = fixture.context.http.bind(fixture.context);
    fixture.context.http = async (request) => {
      if (request.url.endsWith('/users/me')) { entered.resolve(); await release.promise; }
      return http(request);
    };
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    const syncing = mirror.sync();
    await entered.promise;
    try {
      const rows = await loadImmichOptions(fixture.context as unknown as OptionsContext, 'mirrorStatus', fixture.config);
      expect(rows).toContainEqual({ label: 'Status', value: 'Scanning media' });
      expect(rows).toContainEqual({ label: 'Downloaded / targeted', value: 'Waiting for scan' });
      expect(rows.some((row) => row.value === '0 / 0 (0%)')).toBe(false);
    } finally { release.resolve(); }
    await syncing;
    const rows = await loadImmichOptions(fixture.context as unknown as OptionsContext, 'mirrorStatus', fixture.config);
    expect(rows).toContainEqual({ label: 'Status', value: 'Synchronized' });
    expect(rows).toContainEqual({ label: 'Downloaded / targeted', value: '3 / 3 (100%)' });
  });

  it('clears scanning on cancellation before the next synchronization starts', async () => {
    const fixture = mirrorFixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const http = fixture.context.http.bind(fixture.context);
    fixture.context.http = async (request) => {
      if (request.url.endsWith('/users/me')) { entered.resolve(); await release.promise; }
      return http(request);
    };
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    const syncing = mirror.sync();
    const rejected = expect(syncing).rejects.toMatchObject({ kind: 'canceled' });
    await entered.promise;
    mirror.cancel(); release.resolve(); await rejected;
    expect((await new ImmichMirror(fixture.context, fixture.config).status()).phase).toBe('idle');
  });

  it('clears the scanning indicator after a failed scan without discarding retained metadata', async () => {
    const fixture = mirrorFixture();
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    fixture.failScan();
    await expect(mirror.sync()).rejects.toBeDefined();
    expect((await mirror.status()).phase).toBe('idle');
    expect(await fixture.volume.get(metadataKey(mirror.source(), 'status'))).not.toBeNull();
    expect((await mirror.readAssets()).length).toBe(3);
  });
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

  it.each(['albums', 'mirrorAlbums'])('refreshes %s beyond the retained catalog, including shared albums', async (field) => {
    const http = vi.fn().mockResolvedValue({ ok: true, status: 200, headers: {}, data: [
      { id: 'owned', albumName: 'My album' }, { id: 'shared', albumName: 'Family album' },
    ] });
    const context = { http, volume: { database: { retained: async () => ({
      get: async (key: string) => ({ key, bytes: 0,
        value: { albums: [{ value: 'owned', label: 'My album' }], people: [], tags: [], memberships: {} } }),
    }) } } } as unknown as OptionsContext;
    await expect(loadImmichOptions(context, field,
      { serverUrl: 'https://photos.example', apiKey: '{{secret:apiKey}}' })).resolves.toEqual([
      { value: 'owned', label: 'My album' }, { value: 'shared', label: 'Family album' },
    ]);
    expect(http).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://photos.example/api/albums', method: 'GET' }));
  });

  it.each(['albums', 'mirrorAlbums'])('preserves offline %s when the server cannot refresh', async (field) => {
    const http = vi.fn().mockResolvedValue({ ok: false, status: 503, headers: {}, data: null });
    const context = { http, volume: { database: { retained: async () => ({
      get: async (key: string) => ({ key, bytes: 0,
        value: { albums: [{ value: 'shared', label: 'Family album' }], people: [], tags: [], memberships: {} } }),
    }) } } } as unknown as OptionsContext;
    await expect(loadImmichOptions(context, field,
      { serverUrl: 'https://photos.example', apiKey: '{{secret:apiKey}}' }))
      .resolves.toEqual([{ value: 'shared', label: 'Family album' }]);
  });

  it.each(['albums', 'mirrorAlbums'])('reports %s refresh failures without a retained catalog', async (field) => {
    const http = vi.fn().mockResolvedValue({ ok: false, status: 403, headers: {}, data: null });
    const context = { http, volume: { database: { retained: async () => ({ get: async () => null }) } } } as unknown as OptionsContext;
    await expect(loadImmichOptions(context, field,
      { serverUrl: 'https://photos.example', apiKey: '{{secret:apiKey}}' })).rejects.toMatchObject({ kind: 'permission' });
  });

  it('uses retained face and album metadata without network even when called directly', async () => {
    const fixture = mirrorFixture([asset('offline')]);
    const [offline] = await new ImmichMirror(fixture.context, fixture.config).sync();
    fixture.calls.length = 0;
    const backend = new ImmichBackend(fixture.context, { ...fixture.config, apiKey: '' });
    await expect(backend.fetchFaceBox(offline!)).resolves.toBeNull();
    await backend.enrichAsset(offline!);
    expect(fixture.calls).toEqual([]);
  });
  it('reports full storage clearly while keeping prior downloads available for retry', async () => {
    const fixture = mirrorFixture([asset('offline')]);
    await new ImmichMirror(fixture.context, fixture.config).sync();
    const batch = fixture.volume.batch.bind(fixture.volume);
    const failure = new Error('private SQL details'); failure.name = 'StorageCapacityError';
    fixture.volume.batch = async () => { throw failure; };
    const backend = new ImmichBackend(fixture.context, fixture.config);
    expect(await backend.mirror.sync()).toEqual({ error: 'Storage is full. Free space or reduce downloads, then retry.', unreachable: false });
    expect((await backend.mirror.readAssets()).map((asset) => asset.id)).toEqual(['offline']);
    fixture.volume.batch = batch;
    expect(await backend.mirror.sync()).toEqual({ error: null, unreachable: false });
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
    expect(first?.imageCacheKey).toContain(':edited-image-v2:');
    expect(backend.preferredImageSize).toBe('original');
    expect(backend.imageRequest(first!, backend.preferredImageSize).url).toContain('/original?edited=true');
    expect(backend.imageRequest(first!, 'preview').url).toContain('/thumbnail?size=preview&edited=true');
    expect(updated?.imageCacheKey).not.toBe(first?.imageCacheKey);
  });
});
