import { describe, expect, it, vi } from 'vitest';
import type { DownloadBudget } from '@/types/resource-budget';
import { ImmichMirror, MirrorSyncError } from './sync';
import { asset, mirrorFixture } from './sync.fixture';
import { stableAssetOrder } from './filters';

function measuredFixture(count: number) {
  const values = stableAssetOrder(Array.from({ length: count }, (_, index) => asset(`budget-${index}`)));
  const fixture = mirrorFixture(values);
  const http = fixture.context.http.bind(fixture.context);
  const transfers: string[][] = [];
  let entered = 0; let expected = 1; let active = 0;
  let gate = Promise.withResolvers<void>();
  const beginBatch = (size: number) => {
    expect(active).toBe(0);
    expected = Math.min(size, count - transfers.flat().length);
    entered = 0; gate = Promise.withResolvers<void>(); transfers.push([]);
  };
  fixture.context.http = async (request) => {
    if (request.responseType !== 'binary') return http(request);
    active += 1; entered += 1;
    transfers.at(-1)!.push(new URL(request.url).pathname.split('/')[3]!);
    if (entered === expected) gate.resolve();
    try { await gate.promise; return await http(request); }
    finally { active -= 1; }
  };
  return { ...fixture, values, transfers, beginBatch };
}

describe('adaptive mirror download budget', () => {
  it.each([[4, 1, 3], [1, 4, 3]])('resamples native limits %j between settled batches', async (...limits) => {
    const fixture = measuredFixture(8);
    const committed: string[][] = [];
    const sample = vi.fn(async (): Promise<DownloadBudget> => {
      committed.push([...fixture.writes]);
      const maxConcurrent = limits[sample.mock.calls.length - 1]!;
      fixture.beginBatch(maxConcurrent);
      return { adaptive: true, maxConcurrent };
    });
    fixture.context.resources.downloadBudget = sample;
    await new ImmichMirror(fixture.context, { ...fixture.config, mirrorDownloadConcurrency: 2 }).sync();
    expect(fixture.transfers.map((batch) => batch.length)).toEqual(limits);
    expect(committed.map((writes) => writes.length)).toEqual([0, limits[0], limits[0]! + limits[1]!]);
    expect(fixture.writes).toEqual(fixture.values.map((item) => item.id));
    expect(fixture.transfers.flat()).toEqual(fixture.writes);
  });

  it.each([
    [undefined, 1], [2, 2], [3, 3], [4, 4], [0, 1], [-5, 1], [9, 4],
    [2.9, 2], [NaN, 1], [Infinity, 1], ['1', 1], ['2', 2], ['3', 3], ['4', 4],
    ['0', 1], ['9', 1], ['2.9', 1], ['', 1], [null, 1],
  ])('uses browser override %j as bounded concurrency %i', async (override, concurrency) => {
    const fixture = measuredFixture(4);
    fixture.context.resources.downloadBudget = async () => {
      fixture.beginBatch(concurrency);
      return { adaptive: false, maxConcurrent: 1 };
    };
    await new ImmichMirror(fixture.context, { ...fixture.config, mirrorDownloadConcurrency: override }).sync();
    expect(fixture.transfers.map((batch) => batch.length)).toEqual(
      Array.from({ length: Math.ceil(4 / concurrency) }, (_, index) => Math.min(concurrency, 4 - index * concurrency)));
    expect(fixture.writes).toEqual(fixture.values.map((item) => item.id));
  });

  it('keeps actual-byte packing sequential despite native and browser limits of four', async () => {
    const fixture = measuredFixture(4);
    for (const value of fixture.values) fixture.sizes.set(value.id, 1);
    const sample = vi.fn(async () => {
      fixture.beginBatch(1);
      return { adaptive: true, maxConcurrent: 4 };
    });
    fixture.context.resources.downloadBudget = sample;
    await new ImmichMirror(fixture.context, { ...fixture.config, mirrorLimitMode: 'bytes',
      mirrorLimitValue: 3 / 1024 ** 2, mirrorDownloadConcurrency: 4 }).sync();
    expect(fixture.transfers.map((batch) => batch.length)).toEqual([1, 1, 1]);
    expect(sample).toHaveBeenCalledTimes(3);
    expect(fixture.writes).toEqual(fixture.values.slice(0, 3).map((item) => item.id));
  });

  it('reports failed sampling with its cause and conservatively continues one at a time', async () => {
    const fixture = measuredFixture(3);
    const cause = new Error('Resource measurement unavailable');
    fixture.context.resources.downloadBudget = async () => { fixture.beginBatch(1); throw cause; };
    await new ImmichMirror(fixture.context, { ...fixture.config, mirrorDownloadConcurrency: 4 }).sync();
    expect(fixture.transfers.map((batch) => batch.length)).toEqual([1, 1, 1]);
    expect(fixture.failureDetails).toHaveLength(3);
    expect(fixture.failureDetails).toEqual(Array.from({ length: 3 }, () => ({
      operation: 'immich.mirror.downloadBudget', category: 'internal', cause,
      publicMessage: 'Unable to sample download resources; continuing with one download at a time.',
    })));
    expect(fixture.writes).toEqual(fixture.values.map((item) => item.id));
  });

  it.each(['cancel', 'signal'] as const)('does not sample the next batch after %s', async (mode) => {
    const fixture = mirrorFixture([asset('first'), asset('second')]);
    const controller = new AbortController();
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    const sample = vi.fn(fixture.context.resources.downloadBudget.bind(fixture.context.resources));
    fixture.context.resources.downloadBudget = sample;
    const batch = fixture.volume.batch.bind(fixture.volume);
    fixture.volume.batch = async (operations, options) => {
      await batch(operations, options);
      if (operations.some((operation) => operation.key.includes('/media/'))) {
        if (mode === 'cancel') mirror.cancel(); else controller.abort();
      }
    };
    await expect(mirror.sync(controller.signal)).rejects.toMatchObject({ kind: 'canceled' });
    expect(sample).toHaveBeenCalledTimes(1);
    expect(fixture.writes).toHaveLength(1);
    expect(fixture.failures).toEqual([]);
  });

  it.each(['cancel', 'signal'] as const)('fences resolved and rejected budget samples after %s', async (mode) => {
    for (const reject of [false, true]) {
      const fixture = mirrorFixture([asset('photo')]);
      const entered = Promise.withResolvers<void>();
      const budget = Promise.withResolvers<DownloadBudget>();
      fixture.context.resources.downloadBudget = () => { entered.resolve(); return budget.promise; };
      const controller = new AbortController();
      const mirror = new ImmichMirror(fixture.context, fixture.config);
      const rejected = expect(mirror.sync(controller.signal)).rejects.toMatchObject({ kind: 'canceled' });
      await entered.promise;
      if (mode === 'cancel') mirror.cancel(); else controller.abort();
      if (reject) budget.reject(new Error('Resources unavailable')); else budget.resolve({ adaptive: true, maxConcurrent: 4 });
      await rejected;
      expect(fixture.calls.filter((request) => request.responseType === 'binary')).toEqual([]);
      expect(fixture.writes).toEqual([]); expect(fixture.failures).toEqual([]);
    }
  });

  it.each([new MirrorSyncError('canceled'), new DOMException('Canceled', 'AbortError')])(
    'propagates sampling cancellation rather than treating it as unavailable resources', async (cause) => {
      const fixture = mirrorFixture([asset('photo')]);
      fixture.context.resources.downloadBudget = async () => { throw cause; };
      await expect(new ImmichMirror(fixture.context, fixture.config).sync()).rejects.toMatchObject({ kind: 'canceled' });
      expect(fixture.calls.filter((request) => request.responseType === 'binary')).toEqual([]);
      expect(fixture.writes).toEqual([]); expect(fixture.failures).toEqual([]);
    });
});
