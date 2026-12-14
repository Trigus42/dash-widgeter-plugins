import { describe, expect, it } from 'vitest';
import { ImmichMirror } from './sync';
import { asset, mirrorFixture } from './sync.fixture';

describe('public Immich reconciliation', () => {
  it('hydrates missing search tags before include/exclude policies and uses supported album membership', async () => {
    const fixture = mirrorFixture([asset('tagged'), asset('untagged', { tags: [] })]);
    fixture.sharedOnly('tagged');
    const included = new ImmichMirror(fixture.context, { ...fixture.config,
      mirrorTags: { include: ['t'], exclude: [] }, mirrorAlbums: { include: ['album'], exclude: [] } });
    expect((await included.sync()).map((item) => item.id)).toEqual(['tagged']);
    expect(fixture.calls.some((request) => request.url.includes('/albums?assetId=tagged'))).toBe(true);
    expect(fixture.calls.some((request) => request.url.endsWith('/albums/album'))).toBe(false);
    const excluded = new ImmichMirror(fixture.context, { ...fixture.config, mirrorTags: { include: [], exclude: ['t'] } });
    expect((await excluded.sync()).map((item) => item.id)).toEqual(['untagged']);
  });

  it('downloads a selected album without hydrating unrelated library assets', async () => {
    const unrelated = Array.from({ length: 200 }, (_, index) => asset(`unrelated-${index}`));
    const fixture = mirrorFixture([...unrelated, asset('selected'), asset('shared')]);
    for (const item of unrelated) fixture.albumMemberships.set(item.id, []);
    fixture.sharedOnly('shared');
    const mirror = new ImmichMirror(fixture.context, { ...fixture.config,
      mirrorAlbums: { include: ['album'], exclude: [] } });
    expect((await mirror.sync()).map((item) => item.id).sort()).toEqual(['selected', 'shared']);
    for (const request of fixture.calls.filter((request) => request.url.endsWith('/search/metadata'))) {
      const body = request.body;
      expect(body).toMatchObject({ filter: { albumIds: { any: ['album'] } } });
    }
    expect(fixture.calls.some((request) => request.url.includes('/assets/unrelated-') || request.url.includes('assetId=unrelated-'))).toBe(false);
    expect((await mirror.status()).downloaded).toBe(2);
  });

  it.each([['missing', 'album'], ['missing']])('never broadens discovery for inaccessible included albums (%s)', async (...included) => {
    const fixture = mirrorFixture([asset('selected'), asset('b')]);
    const mirror = new ImmichMirror(fixture.context, { ...fixture.config,
      mirrorAlbums: { include: included, exclude: [] } });
    expect((await mirror.sync()).map((item) => item.id)).toEqual(included.includes('album') ? ['selected'] : []);
    for (const request of fixture.calls.filter((entry) => entry.url.endsWith('/search/metadata'))) {
      expect(request.body).toMatchObject({ filter: { albumIds: { any: ['album'] } } });
    }
    expect((await mirror.status()).targeted).toBe(included.includes('album') ? 1 : 0);
  });

  it('bounds parallel hydration and settles failures before allowing another synchronization', async () => {
    const fixture = mirrorFixture(Array.from({ length: 20 }, (_, index) => asset(`photo-${index}`)));
    const original = fixture.context.http.bind(fixture.context);
    let active = 0; let peak = 0;
    fixture.context.http = async (request) => {
      if (!new URL(request.url).pathname.match(/\/assets\/[^/]+$/)) return original(request);
      active += 1; peak = Math.max(peak, active);
      try {
        await Promise.resolve();
        if (request.url.endsWith('/assets/photo-0')) throw new Error('Failed metadata');
        return await original(request);
      } finally { active -= 1; }
    };
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await expect(mirror.sync()).rejects.toMatchObject({ kind: 'permission' });
    expect(peak).toBe(8); expect(active).toBe(0); expect(fixture.writes).toEqual([]);
    fixture.context.http = original;
    expect(await mirror.sync()).toHaveLength(20);
  });

  it('preserves downloads when a later selected-album cursor fails', async () => {
    const fixture = mirrorFixture([asset('a'), asset('c'), asset('d')]);
    const mirror = new ImmichMirror(fixture.context, { ...fixture.config,
      mirrorAlbums: { include: ['album'], exclude: [] } });
    await mirror.sync();
    fixture.failScan();
    await expect(mirror.sync()).rejects.toMatchObject({ kind: 'response' });
    expect((await mirror.readAssets()).map((item) => item.id).sort()).toEqual(['a', 'c', 'd']);
    expect(fixture.deletes).toEqual([]);
  });

  it('recovers a surviving stored asset omitted by a terminal offset scan without redownloading', async () => {
    const fixture = mirrorFixture();
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    fixture.omitFromScan('c');
    expect((await mirror.sync()).map((item) => item.id).sort()).toEqual(['a', 'b', 'c']);
    expect(fixture.deletes).toEqual([]);
    expect(fixture.writes).toHaveLength(3);
    expect(fixture.calls.some((request) => request.url.endsWith('/search/metadata')
      && (request.body as { filter?: { id?: { eq?: string } } }).filter?.id?.eq === 'c')).toBe(true);
  });

  it('does not treat proxy-generated 404 as authoritative server deletion', async () => {
    const fixture = mirrorFixture();
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    fixture.omitFromScan('c');
    const originalHttp = fixture.context.http.bind(fixture.context);
    fixture.context.http = async (request) => request.url.endsWith('/assets/c')
      ? { ok: false, status: 404, headers: { 'x-dash-proxy-error': 'not_found' }, data: { error: { code: 'not_found' } } }
      : originalHttp(request);
    await expect(mirror.sync()).rejects.toMatchObject({ kind: 'response' });
    expect(fixture.deletes).toEqual([]);
    expect((await mirror.readAssets()).map((item) => item.id).sort()).toEqual(['a', 'b', 'c']);
  });

  it('preserves stored media if authoritative missing-ID verification fails', async () => {
    const fixture = mirrorFixture();
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    fixture.omitFromScan('c');
    const originalHttp = fixture.context.http.bind(fixture.context);
    fixture.context.http = async (request) => request.url.endsWith('/assets/c')
      ? { ok: false, status: 503, headers: {}, data: null } : originalHttp(request);
    await expect(mirror.sync()).rejects.toMatchObject({ kind: 'response' });
    expect(fixture.deletes).toEqual([]);
  });

  it('refreshes independent EXIF, tags and rating metadata without fetching unchanged media bytes', async () => {
    const fixture = mirrorFixture([asset('a', { exifInfo: { rating: 1, description: 'Before' }, tags: [] })]);
    const initial = new ImmichMirror(fixture.context, fixture.config);
    await initial.sync();
    fixture.setAssets([asset('a', { exifInfo: { rating: 5, description: 'After' } })]);
    fixture.calls.length = 0;
    const updated = new ImmichMirror(fixture.context, { ...fixture.config, rating: 5, mirrorRating: 5,
      mirrorTags: { include: ['t'], exclude: [] } });
    const assets = await updated.sync();
    expect(assets).toHaveLength(1);
    expect(assets[0]?.exifInfo?.description).toBe('After');
    expect(assets[0]?.tags?.[0]?.id).toBe('t');
    expect(fixture.updates).toEqual(['a']);
    expect(fixture.writes).toEqual(['a']);
    expect(fixture.calls.some((request) => request.responseType === 'binary')).toBe(false);

    const reopened = new ImmichMirror(fixture.context, { ...fixture.config, mirrorEnabled: false, rating: 5 });
    expect((await reopened.readAssets())[0]?.exifInfo?.description).toBe('After');
  });
  it('reconciles deleted assets through ID-scoped search without calling detail endpoints that return 400', async () => {
    const fixture = mirrorFixture();
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    fixture.setAssets([asset('b')]);
    fixture.calls.length = 0;
    expect((await mirror.sync()).map((item) => item.id)).toEqual(['b']);
    expect(fixture.deletes.sort()).toEqual(['a', 'c']);
    expect(fixture.calls.some((request) => request.url.endsWith('/assets/a') || request.url.endsWith('/assets/c'))).toBe(false);
  });
});
