import { describe, expect, it } from 'vitest';
import { ImmichMirror, MirrorSyncError, readMirrorOptions, readMirrorStatus } from './sync';
import { stableAssetOrder } from './filters';
import { asset, mirrorFixture } from './sync.fixture';
import { mediaKey } from './store';

function ids(values: Array<{ id: string }>): string[] { return values.map((value) => value.id).sort(); }

describe('durable Immich mirror', () => {
  it('scans every cursor and people page; reopens named catalogs and media without network', async () => {
    const fixture = mirrorFixture();
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    expect(ids(await mirror.sync())).toEqual(['a', 'b', 'c']);
    const searches = fixture.calls.filter((request) => request.url.endsWith('/search/metadata'));
    expect(searches.map((request) => (request.body as { cursor?: string }).cursor)).toEqual([undefined, 'cursor-two', undefined]);
    fixture.calls.length = 0;
    const reopened = new ImmichMirror(fixture.context, { ...fixture.config, mirrorEnabled: false });
    expect(ids(await reopened.readAssets())).toEqual(['a', 'b', 'c']);
    expect(await reopened.options('people')).toEqual([{ value: 'p', label: 'Ada' }, { value: 'q', label: 'Grace' }]);
    expect(await readMirrorOptions(fixture.store, 'https://immich.example', 'mirrorAlbums'))
      .toEqual([{ value: 'album', label: 'Travel' }]);
    const status = await readMirrorStatus(fixture.store, 'https://immich.example');
    expect(status).toMatchObject({ matching: 3, targeted: 3, downloaded: 3 });
    expect(status.bytes).toBeGreaterThan(0);
    expect(status.syncedAt).not.toBeNull();
    expect(fixture.calls).toEqual([]);
  });

  it('does not redownload unchanged media and preview requests explicitly select server edits', async () => {
    const fixture = mirrorFixture();
    const mirror = new ImmichMirror(fixture.context, { ...fixture.config, mirrorQuality: 'preview' });
    await mirror.sync();
    const source = mirror.source();
    const previous = await fixture.store.read(source, 'a');
    await mirror.sync();
    expect(fixture.writes).toHaveLength(3);
    const edited = asset('a', { isEdited: true, updatedAt: '2026-06-16T00:00:00Z' });
    fixture.setAssets([edited, asset('b'), asset('c')]);
    await mirror.sync();
    expect(fixture.writes.filter((id) => id === 'a')).toHaveLength(2);
    expect(await (await fixture.store.read(source, 'a'))!.text()).not.toBe(await previous!.text());
    const binaries = fixture.calls.filter((request) => request.responseType === 'binary');
    expect(binaries.every((request) => request.url.includes('thumbnail?size=preview&edited=true'))).toBe(true);
  });

  it.each(['updatedAt', 'fileModifiedAt', 'isEdited', 'thumbhash'] as const)('rejects concurrent %s changes before committing and retains the last complete file', async (field) => {
      const fixture = mirrorFixture([asset('a')]);
      const mirror = new ImmichMirror(fixture.context, fixture.config);
      await mirror.sync();
      const old = await fixture.store.read(mirror.source(), 'a');
      fixture.setAssets([asset('a', { updatedAt: '2026-06-16T00:00:00Z' })]);
      fixture.duringMedia((item) => {
        if (field === 'isEdited') item.isEdited = true;
        else item[field] = 'changed-during-transfer';
      });
      await expect(mirror.sync()).rejects.toMatchObject({ kind: 'integrity' });
      expect(await (await fixture.store.read(mirror.source(), 'a'))!.text()).toBe(await old!.text());
      expect(fixture.deletes).toEqual([]);
    });

  it('detects a revision changed since the scan before downloading', async () => {
    const fixture = mirrorFixture([asset('a')]);
    const originalHttp = fixture.context.http.bind(fixture.context);
    fixture.context.http = async (request) => {
      const response = await originalHttp(request);
      if (request.url.endsWith('/assets/a')) return { ...response, data: asset('a', { isEdited: true }) };
      return response;
    };
    await expect(new ImmichMirror(fixture.context, fixture.config).sync()).rejects.toMatchObject({ kind: 'integrity' });
    expect(fixture.calls.some((request) => request.responseType === 'binary')).toBe(false);
  });

  it('does not reconcile deletions after a failed later cursor page', async () => {
    const fixture = mirrorFixture();
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    fixture.setAssets([asset('a'), asset('b'), asset('new')]);
    fixture.failScan();
    await expect(mirror.sync()).rejects.toMatchObject({ kind: 'response' });
    expect(ids(await mirror.readAssets())).toEqual(['a', 'b', 'c']);
    expect(fixture.deletes).toEqual([]);
  });

  it('does not mistake a failed download for server deletion', async () => {
    const fixture = mirrorFixture();
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    fixture.setAssets([asset('a'), asset('b'), asset('c', { updatedAt: '2026-06-16T00:00:00Z' })]);
    fixture.failMedia('c');
    await expect(mirror.sync()).rejects.toMatchObject({ kind: 'unreachable' });
    expect(ids(await mirror.readAssets())).toEqual(['a', 'b', 'c']);
    expect(fixture.deletes).toEqual([]);
    expect(fixture.failures).toEqual(['Immich mirror sync failed (unreachable)']);
  });

  it('preserves a targeted old revision when host atomic replacement fails', async () => {
    const fixture = mirrorFixture();
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    const previous = await fixture.store.read(mirror.source(), 'a');
    fixture.setAssets([asset('a', { updatedAt: '2026-06-16T00:00:00Z' }), asset('b'), asset('c')]);
    fixture.failWrite('a');
    await expect(mirror.sync()).rejects.toBeInstanceOf(MirrorSyncError);
    expect(await (await fixture.store.read(mirror.source(), 'a'))!.text()).toBe(await previous!.text());
  });

  it('reconciles server deletions only after successful full scanning', async () => {
    const fixture = mirrorFixture();
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    fixture.setAssets([asset('b')]);
    expect(ids(await mirror.sync())).toEqual(['b']);
    expect(fixture.deletes.sort()).toEqual(['a', 'c']);
    expect(await fixture.store.read(mirror.source(), 'a')).toBeNull();
  });

  it('reconciles different accounts into the same server dataset while isolating other servers', async () => {
    const fixture = mirrorFixture([asset('a')]);
    const first = new ImmichMirror(fixture.context, fixture.config);
    await first.sync();
    const firstSource = first.source();
    fixture.setOwner('other-account');
    fixture.setAssets([asset('other')]);
    const second = new ImmichMirror(fixture.context, fixture.config);
    expect(ids(await second.sync())).toEqual(['other']);
    expect(second.source()).toBe(firstSource);
    expect(await fixture.store.read(firstSource, 'a')).toBeNull();
    const isolated = new ImmichMirror(fixture.context, { ...fixture.config, serverUrl: 'https://another.example', mirrorEnabled: false });
    expect(await isolated.readAssets()).toEqual([]);
  });

  it.each([['all', 0, 3], ['count', 1, 1], ['percent', 34, 2]] as const)('downloads stable %s targets independent of view filters', async (mode, value, count) => {
      const fixture = mirrorFixture();
      const mirror = new ImmichMirror(fixture.context, { ...fixture.config, mirrorLimitMode: mode,
        mirrorLimitValue: value, tags: { include: ['not-present'], exclude: [] } });
      expect(await mirror.sync()).toEqual([]);
      expect((await mirror.status()).downloaded).toBe(count);
      expect(fixture.writes).toEqual(stableAssetOrder([asset('a'), asset('b'), asset('c')]).slice(0, count).map((item) => item.id));
    });

  it('packs real preview byte sizes, skipping oversized candidates without storing them', async () => {
    const fixture = mirrorFixture();
    const ordered = stableAssetOrder([asset('a'), asset('b'), asset('c')]);
    fixture.sizes.set(ordered[0]!.id, 8);
    fixture.sizes.set(ordered[1]!.id, 3);
    fixture.sizes.set(ordered[2]!.id, 2);
    const http = fixture.context.http.bind(fixture.context);
    let active = 0; let peak = 0;
    fixture.context.http = async (request) => {
      if (request.responseType !== 'binary') return http(request);
      active += 1; peak = Math.max(peak, active);
      try { return await http(request); } finally { active -= 1; }
    };
    const mirror = new ImmichMirror(fixture.context, { ...fixture.config, mirrorQuality: 'preview', mirrorLimitMode: 'bytes', mirrorLimitValue: 5 / 1024 ** 2 });
    expect(ids(await mirror.sync())).toEqual(ids(ordered.slice(1)));
    expect(peak).toBe(1);
    expect((await mirror.status()).bytes).toBe(5);
    expect(fixture.writes).not.toContain(ordered[0]!.id);
  });

  it('hides old downloads outside the current baseline even with broad display filters', async () => {
    const fixture = mirrorFixture();
    await new ImmichMirror(fixture.context, fixture.config).sync();
    fixture.calls.length = 0;
    const baseline = { ...fixture.config, mirrorEnabled: false, mirrorAlbums: { include: ['album'], exclude: [] } };
    const broad = new ImmichMirror(fixture.context, baseline);
    expect(ids(await broad.sync())).toEqual(['a', 'c']);
    const narrow = new ImmichMirror(fixture.context, { ...baseline, people: { include: ['other-person'], exclude: [] } });
    expect(await narrow.readAssets()).toEqual([]);
    expect((await broad.status()).downloaded).toBe(3);
    expect(fixture.calls).toEqual([]);
  });

  it('defaults to full resolution images and stores locally playable video bytes without direct URLs', async () => {
    const fixture = mirrorFixture([asset('photo'), asset('video', { type: 'VIDEO' })]);
    const mirror = new ImmichMirror(fixture.context, { ...fixture.config, mirrorShowVideos: true, showVideos: true });
    const media = await mirror.sync();
    expect(fixture.calls.some((request) => request.url.endsWith('/photo/original?edited=true'))).toBe(true);
    const video = media.find((item) => item.type === 'VIDEO')!;
    expect(video.directUrl).toBeUndefined();
    expect(video.retainedKey).toBe(mediaKey(mirror.source(), 'video'));
    expect((await fixture.volume.get(video.retainedKey!))!.blob!.type).toBe('video/mp4');
  });

  it('converges when count policy tightens without downloading unchanged files', async () => {
    const fixture = mirrorFixture();
    await new ImmichMirror(fixture.context, fixture.config).sync();
    const mirror = new ImmichMirror(fixture.context, { ...fixture.config, mirrorLimitMode: 'count', mirrorLimitValue: 1 });
    expect(ids(await mirror.sync())).toEqual(ids(stableAssetOrder([asset('a'), asset('b'), asset('c')]).slice(0, 1)));
    expect(fixture.writes).toHaveLength(3);
    expect((await mirror.status()).downloaded).toBe(1);
  });

  it('converges a tighter byte target by releasing lower-priority copies', async () => {
    const fixture = mirrorFixture();
    const ordered = stableAssetOrder([asset('a'), asset('b'), asset('c')]);
    for (const item of ordered) fixture.sizes.set(item.id, 4);
    await new ImmichMirror(fixture.context, fixture.config).sync();
    const leading = ordered[0]!.id;
    fixture.setAssets(ordered.map((item) => item.id === leading ? asset(item.id, { updatedAt: '2026-06-16T00:00:00Z' }) : item));
    fixture.sizes.set(leading, 5);
    const mirror = new ImmichMirror(fixture.context, { ...fixture.config, mirrorLimitMode: 'bytes', mirrorLimitValue: 8 / 1024 ** 2 });
    expect(ids(await mirror.sync())).toEqual([leading]);
    expect((await mirror.status()).bytes).toBe(5);
  });

  it.each(['cancel', 'signal'] as const)('fences an in-flight transfer after %s without mutation or telemetry', async (mode) => {
    const fixture = mirrorFixture([asset('a')]);
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    const controller = new AbortController();
    fixture.duringMedia(() => { if (mode === 'signal') controller.abort(); else mirror.cancel(); });
    await expect(mirror.sync(controller.signal)).rejects.toMatchObject({ kind: 'canceled' });
    expect(fixture.writes).toEqual([]);
    expect(fixture.deletes).toEqual([]);
    expect(fixture.failures).toEqual([]);
  });

  it('persists intended coverage before the first failed download, without advancing sync time', async () => {
    const fixture = mirrorFixture([asset('a')]);
    fixture.failMedia('a');
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await expect(mirror.sync()).rejects.toMatchObject({ kind: 'unreachable' });
    expect(await mirror.status()).toEqual({ phase: 'idle', matching: 1, targeted: 1, downloaded: 0, bytes: 0, syncedAt: null });
    expect(await mirror.options('albums')).toEqual([{ value: 'album', label: 'Travel' }]);
  });

  it('does not delete old media when the catalog scan fails after an asset scan succeeds', async () => {
    const fixture = mirrorFixture();
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    fixture.setAssets([asset('a')]);
    fixture.failMembership();
    await expect(mirror.sync()).rejects.toMatchObject({ kind: 'response' });
    expect(ids(await mirror.readAssets())).toEqual(['a', 'b', 'c']);
    expect(fixture.deletes).toEqual([]);
  });

  it('a zero-byte policy clears prior targets after complete scanning without fetching bytes', async () => {
    const fixture = mirrorFixture();
    await new ImmichMirror(fixture.context, fixture.config).sync();
    fixture.calls.length = 0;
    const mirror = new ImmichMirror(fixture.context, { ...fixture.config, mirrorLimitMode: 'bytes', mirrorLimitValue: 0 });
    expect(await mirror.sync()).toEqual([]);
    expect((await mirror.status()).bytes).toBe(0);
    expect(fixture.calls.some((request) => request.responseType === 'binary')).toBe(false);
  });
});
