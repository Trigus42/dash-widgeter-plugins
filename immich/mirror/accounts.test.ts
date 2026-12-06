import { describe, expect, it } from 'vitest';
import { ImmichMirror } from './sync';
import { asset, mirrorFixture } from './sync.fixture';
import { mediaKey, metadataKey } from './store';
import { stableAssetOrder } from './filters';

const ids = (assets: Array<{ id: string }>) => assets.map((item) => item.id).sort();

describe('retained server datasets across account changes', () => {
  it('keeps accessible revisions, replaces changed media, and removes inaccessible and filter-excluded media', async () => {
    const fixture = mirrorFixture([asset('same'), asset('changed'), asset('inaccessible'), asset('excluded')]);
    const first = new ImmichMirror(fixture.context, fixture.config);
    await first.sync();
    const oldChanged = await fixture.volume.get(mediaKey(first.source(), 'changed'));
    fixture.setOwner('second-account');
    fixture.setAssets([asset('same'), asset('changed', { updatedAt: '2026-07-01T00:00:00Z' }),
      asset('excluded', { tags: [] }), asset('new')]);
    const second = new ImmichMirror(fixture.context, { ...fixture.config, apiKey: '{{secret:rotated}}',
      mirrorTags: { include: ['t'], exclude: [] } });
    expect(ids(await second.sync())).toEqual(['changed', 'new', 'same']);
    expect(second.source()).toBe(first.source());
    expect(fixture.writes.filter((id) => id === 'same')).toEqual(['same']);
    expect(fixture.deletes.sort()).toEqual(['excluded', 'inaccessible']);
    const changed = await fixture.volume.get(mediaKey(second.source(), 'changed'));
    expect(await changed!.blob!.text()).not.toBe(await oldChanged!.blob!.text());
    expect(changed!.value).not.toEqual(oldChanged!.value);
    expect((await fixture.volume.get(metadataKey(second.source(), 'owner')))?.value).toEqual({ id: 'second-account' });
  });

  it.each([401, 403, 503, 0])('retains the previous dataset and account metadata after an unsuccessful account scan (%s)', async (status) => {
    const fixture = mirrorFixture();
    const first = new ImmichMirror(fixture.context, fixture.config);
    await first.sync();
    fixture.setOwner('second-account');
    fixture.setAssets([asset('new')]);
    const http = fixture.context.http.bind(fixture.context);
    fixture.context.http = (request) => request.url.endsWith('/search/metadata')
      ? Promise.resolve({ ok: false, status, headers: status === 0
        ? { 'x-plugin-request-error': 'dependency_transport' } as Record<string, string> : {}, data: null })
      : http(request);
    const second = new ImmichMirror(fixture.context, { ...fixture.config, apiKey: '{{secret:rotated}}' });
    await expect(second.sync()).rejects.toMatchObject({ kind: status === 0 ? 'unreachable' : status === 503 ? 'response' : 'permission' });
    expect(ids(await second.readAssets())).toEqual(['a', 'b', 'c']);
    expect(fixture.deletes).toEqual([]);
    expect((await fixture.volume.get(metadataKey(first.source(), 'owner')))?.value).toEqual({ id: 'first-account' });
  });

  it('does not reconcile a new account from an incomplete cursor scan', async () => {
    const fixture = mirrorFixture();
    const first = new ImmichMirror(fixture.context, fixture.config);
    await first.sync();
    fixture.setOwner('second-account');
    fixture.setAssets([asset('a'), asset('b'), asset('new')]);
    fixture.failScan();
    const second = new ImmichMirror(fixture.context, fixture.config);
    await expect(second.sync()).rejects.toMatchObject({ kind: 'response' });
    expect(ids(await second.readAssets())).toEqual(['a', 'b', 'c']);
    expect(fixture.deletes).toEqual([]);
    expect((await fixture.volume.get(metadataKey(second.source(), 'owner')))?.value).toEqual({ id: 'first-account' });
  });

  it('reconciles more than 256 removals in one atomic metadata-and-deletion batch', async () => {
    const fixture = mirrorFixture([asset('survivor')]);
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    await fixture.volume.batch(Array.from({ length: 300 }, (_, index) => ({ type: 'put' as const,
      key: mediaKey(mirror.source(), `removed-${index}`), value: { revision: 'old',
        asset: { id: `removed-${index}`, type: 'IMAGE', originalFileName: 'old.jpg', albumIds: [] } },
      blob: new Blob(['offline']) })));
    const originalBatch = fixture.volume.batch.bind(fixture.volume);
    const reconciliations: number[] = [];
    fixture.volume.batch = (operations, options) => {
      if (operations.some((operation) => operation.type === 'delete')) reconciliations.push(operations.length);
      return originalBatch(operations, options);
    };
    fixture.setOwner('second-account');
    expect(ids(await mirror.sync())).toEqual(['survivor']);
    expect((await mirror.status()).downloaded).toBe(1);
    expect(reconciliations).toEqual([303]);
    expect(fixture.deletes).toEqual(Array.from({ length: 300 }, (_, index) => `removed-${index}`).sort());
  });

  it('retains offline reads immediately after credential removal or rotation without any requests', async () => {
    const fixture = mirrorFixture([asset('same')]);
    await new ImmichMirror(fixture.context, fixture.config).sync();
    fixture.calls.length = 0;
    for (const apiKey of ['', '{{secret:rotated}}']) {
      const reopened = new ImmichMirror(fixture.context, { ...fixture.config, apiKey });
      expect(ids(await reopened.readAssets())).toEqual(['same']);
      expect(await reopened.options('people')).toEqual([{ value: 'p', label: 'Ada' }, { value: 'q', label: 'Grace' }]);
    }
    expect(fixture.calls).toEqual([]);
  });

  it('keeps distinct servers intact when the account on one server is reconciled', async () => {
    const fixture = mirrorFixture([asset('first')]);
    const first = new ImmichMirror(fixture.context, fixture.config);
    await first.sync();
    fixture.setAssets([asset('second')]);
    const other = new ImmichMirror(fixture.context, { ...fixture.config, serverUrl: 'https://other.example' });
    await other.sync();
    fixture.setOwner('new-account');
    fixture.setAssets([asset('replacement')]);
    await first.sync();
    expect(ids(await other.readAssets())).toEqual(['second']);
    expect(ids(await first.readAssets())).toEqual(['replacement']);
  });

  it('keeps a failed replacement intact while preserving earlier successful replacements', async () => {
    const fixture = mirrorFixture([asset('a'), asset('b')]);
    const first = new ImmichMirror(fixture.context, fixture.config);
    await first.sync();
    const before = await fixture.volume.read([mediaKey(first.source(), 'a'), mediaKey(first.source(), 'b')]);
    fixture.setOwner('second-account');
    fixture.setAssets([asset('a', { updatedAt: '2026-07-01T00:00:00Z' }), asset('b', { updatedAt: '2026-07-01T00:00:00Z' })]);
    const originalBatch = fixture.volume.batch.bind(fixture.volume);
    let mediaWrites = 0;
    let failedKey = '';
    fixture.volume.batch = async (operations, options) => {
      const media = operations.find((operation) => operation.type === 'put' && operation.key.includes('/media/'));
      if (media && ++mediaWrites === 2) { failedKey = media.key; throw new Error('Quota exceeded'); }
      return originalBatch(operations, options);
    };
    await expect(first.sync()).rejects.toMatchObject({ kind: 'storage' });
    const after = await fixture.volume.read(before.map((record) => record!.key));
    for (let index = 0; index < before.length; index++) {
      const previous = before[index]!, current = after[index]!;
      if (previous.key === failedKey) {
        expect(current.value).toEqual(previous.value);
        expect(await current.blob!.text()).toBe(await previous.blob!.text());
      } else {
        expect(current.value).not.toEqual(previous.value);
        expect(await current.blob!.text()).not.toBe(await previous.blob!.text());
      }
    }
    expect(fixture.deletes).toEqual([]);
  });

  it('does not lose lower-priority copies when a byte-policy replacement fails', async () => {
    const ordered = stableAssetOrder([asset('a'), asset('b'), asset('c')]);
    const fixture = mirrorFixture(ordered);
    for (const item of ordered) fixture.sizes.set(item.id, 4);
    const first = new ImmichMirror(fixture.context, fixture.config);
    await first.sync();
    const before = await fixture.store.list(first.source());
    const leading = ordered[0]!.id;
    fixture.setAssets(ordered.map((item) => item.id === leading ? asset(item.id, { updatedAt: '2026-07-01T00:00:00Z' }) : item));
    fixture.sizes.set(leading, 7);
    fixture.failWrite(leading);
    const bytes = new ImmichMirror(fixture.context, { ...fixture.config, mirrorLimitMode: 'bytes',
      mirrorLimitValue: 8 / 1024 ** 2 });
    await expect(bytes.sync()).rejects.toMatchObject({ kind: 'storage' });
    expect(await fixture.store.list(first.source())).toEqual(before);
    expect(fixture.deletes).toEqual([]);
  });

  it('rolls back complete coverage reconciliation when a batch mutation fails', async () => {
    const fixture = mirrorFixture();
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    const originalBatch = fixture.volume.batch.bind(fixture.volume);
    fixture.volume.batch = (operations, options) => originalBatch([
      ...operations, { type: 'update', key: 'missing', value: null },
    ], options);
    fixture.setOwner('second-account');
    fixture.setAssets([asset('a')]);
    await expect(mirror.sync()).rejects.toMatchObject({ kind: 'storage' });
    expect(ids(await mirror.readAssets())).toEqual(['a', 'b', 'c']);
    expect(fixture.deletes).toEqual([]);
    expect((await fixture.volume.get(metadataKey(mirror.source(), 'owner')))?.value).toEqual({ id: 'first-account' });
  });

  it('does not impose a ten-GiB media ceiling in all mode', async () => {
    const fixture = mirrorFixture([asset('large')]);
    const http = fixture.context.http.bind(fixture.context);
    const blob = new Blob(['large-file-fixture'], { type: 'image/jpeg' });
    // Exercise policy arithmetic without allocating the entire media file.
    Object.defineProperty(blob, 'size', { value: 11 * 1024 ** 3 });
    fixture.context.http = async (request) => request.responseType === 'binary'
      ? { ok: true, status: 200, headers: {}, data: blob } : http(request);
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    expect(ids(await mirror.sync())).toEqual(['large']);
    expect((await mirror.status()).bytes).toBe(11 * 1024 ** 3);
  });
});
