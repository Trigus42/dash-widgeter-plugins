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
