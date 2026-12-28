import { locks } from 'node:worker_threads';
import type { DatabaseVolume } from '@/types/database-volume';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImmichMirror } from './sync';
import { asset, mirrorFixture } from './sync.fixture';
import { metadataKey } from './store';
import { stableAssetOrder } from './filters';

afterEach(() => { vi.restoreAllMocks(); });

// Pause immediately before the old session commits its first media replacement.
function pauseMediaWrite(volume: DatabaseVolume) {
  const entered = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
  const batch = volume.batch.bind(volume);
  let paused = false;
  volume.batch = async (operations, options) => {
    if (!paused && operations.some((operation) => operation.type === 'put' && operation.key.includes('/media/'))) {
      paused = true; entered.resolve(); await resume.promise;
    }
    await batch(operations, options);
  };
  return { entered: entered.promise, resume: () => resume.resolve() };
}

function nextNativeRequest() {
  const requested = Promise.withResolvers<void>(); const request = locks.request.bind(locks);
  vi.spyOn(locks, 'request').mockImplementation((...args: Parameters<typeof locks.request>) => {
    requested.resolve(); return request(...args);
  });
  return requested.promise;
}

describe('shared retained volume synchronization', () => {
  it('overlaps four transfers but commits stable targets in order', async () => {
    const values = stableAssetOrder(Array.from({ length: 5 }, (_, index) => asset(`photo-${index}`)));
    const fixture = mirrorFixture(values);
    fixture.context.resources.downloadBudget = async () => ({ adaptive: true, maxConcurrent: 4 });
    const http = fixture.context.http.bind(fixture.context);
    const first = Promise.withResolvers<void>(); const second = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>(); const secondPrepared = Promise.withResolvers<void>();
    const details = new Map<string, number>();
    let active = 0; let peak = 0;
    fixture.context.http = async (request) => {
      const id = new URL(request.url).pathname.split('/')[3]!;
      if (request.responseType !== 'binary') {
        const response = await http(request);
        if (new URL(request.url).pathname.endsWith(`/assets/${id}`)) {
          details.set(id, (details.get(id) ?? 0) + 1);
          if (id === values[1]!.id && details.get(id) === 3) secondPrepared.resolve();
        }
        return response;
      }
      active += 1; peak = Math.max(peak, active);
      if (active === 4) entered.resolve();
      try {
        await entered.promise;
        if (id === values[0]!.id) await first.promise;
        if (id === values[1]!.id) await second.promise;
        return await http(request);
      } finally { active -= 1; }
    };
    const run = new ImmichMirror(fixture.context, fixture.config).sync();
    await entered.promise; second.resolve(); await secondPrepared.promise;
    expect(fixture.writes).toEqual([]);
    first.resolve();
    expect((await run).map((item) => item.id).sort()).toEqual(values.map((item) => item.id).sort());
    expect(fixture.writes).toEqual(values.map((item) => item.id));
    expect(peak).toBe(4); expect(active).toBe(0);
  });

  it('settles an in-flight peer before releasing a failed synchronization lock', async () => {
    const values = stableAssetOrder(Array.from({ length: 5 }, (_, index) => asset(`peer-${index}`)));
    const fixture = mirrorFixture(values);
    fixture.context.resources.downloadBudget = async () => ({ adaptive: true, maxConcurrent: 4 });
    fixture.failMedia(values[0]!.id);
    const http = fixture.context.http.bind(fixture.context);
    const peer = Promise.withResolvers<void>(); const failed = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let active = 0; let settled = false;
    fixture.context.http = async (request) => {
      if (request.responseType !== 'binary') return http(request);
      active += 1;
      if (active === 4) entered.resolve();
      try {
        await entered.promise;
        if (!request.url.includes(`/assets/${values[0]!.id}/`)) await peer.promise;
        const response = await http(request);
        if (!response.ok) failed.resolve();
        return response;
      } finally { active -= 1; }
    };
    const run = new ImmichMirror(fixture.context, fixture.config).sync();
    const rejected = expect(run).rejects.toMatchObject({ kind: 'unreachable' });
    void run.then(() => { settled = true; }, () => { settled = true; });
    await entered.promise; await failed.promise;
    expect(settled).toBe(false); expect(active).toBe(3);
    peer.resolve(); await rejected;
    expect(active).toBe(0); expect(fixture.writes).toEqual([]);
    expect(fixture.calls.filter((request) => request.responseType === 'binary')).toHaveLength(4);
    fixture.failMedia('');
    expect(await new ImmichMirror(fixture.context, fixture.config).sync()).toHaveLength(5);
  });

  it.each(['cancel', 'signal'] as const)('fences all four overlapping transfers after %s', async (mode) => {
    const fixture = mirrorFixture(Array.from({ length: 5 }, (_, index) => asset(`canceled-${index}`)));
    fixture.context.resources.downloadBudget = async () => ({ adaptive: true, maxConcurrent: 4 });
    const http = fixture.context.http.bind(fixture.context);
    const entered = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
    let active = 0;
    fixture.context.http = async (request) => {
      if (request.responseType !== 'binary') return http(request);
      active += 1;
      if (active === 4) entered.resolve();
      try { await resume.promise; return await http(request); }
      finally { active -= 1; }
    };
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    const controller = new AbortController();
    const rejected = expect(mirror.sync(controller.signal)).rejects.toMatchObject({ kind: 'canceled' });
    await entered.promise;
    if (mode === 'cancel') mirror.cancel(); else controller.abort();
    resume.resolve(); await rejected;
    expect(active).toBe(0); expect(fixture.writes).toEqual([]); expect(fixture.failures).toEqual([]);
    expect(fixture.calls.filter((request) => request.responseType === 'binary')).toHaveLength(4);
  });

  it('cancels storage opening before acquiring a lock or sending any requests', async () => {
    const fixture = mirrorFixture([asset('photo')]);
    const opened = Promise.withResolvers<DatabaseVolume>(); const entered = Promise.withResolvers<void>();
    const context = { ...fixture.context, volume: { ...fixture.context.volume, database: { ...fixture.context.volume.database,
      retained: () => { entered.resolve(); return opened.promise; } } } };
    const mirror = new ImmichMirror(context, fixture.config);
    const run = mirror.sync(); const rejected = expect(run).rejects.toMatchObject({ kind: 'canceled' });
    await entered.promise; mirror.cancel(); opened.resolve(fixture.volume); await rejected;
    expect(fixture.calls).toEqual([]); expect(fixture.writes).toEqual([]); expect(fixture.failures).toEqual([]);
  });
  it('cannot resurrect an old account asset after a queued account reconciles the server', async () => {
    const fixture = mirrorFixture([asset('old-account-photo')]);
    const pause = pauseMediaWrite(fixture.volume);
    const old = new ImmichMirror(fixture.context, fixture.config);
    const oldRun = old.sync(); await pause.entered;
    const requests: string[] = [];
    const nextContext = { ...fixture.context, http: async (request: Parameters<typeof fixture.context.http>[0]) => {
      requests.push(request.url);
      if (request.url.endsWith('/users/me')) {
        fixture.setOwner('new-account'); fixture.setAssets([asset('new-account-photo')]);
      }
      return fixture.context.http(request);
    } };
    const next = new ImmichMirror(nextContext, { ...fixture.config, apiKey: '{{secret:next-account}}' });
    const queued = nextNativeRequest(); const nextRun = next.sync(); await queued;
    expect(requests).toEqual([]);
    pause.resume();
    expect((await oldRun).map((item) => item.id)).toEqual(['old-account-photo']);
    expect((await nextRun).map((item) => item.id)).toEqual(['new-account-photo']);
    expect((await old.readAssets()).map((item) => item.id)).toEqual(['new-account-photo']);
    expect((await fixture.volume.get(metadataKey(next.source(), 'owner')))?.value).toEqual({ id: 'new-account' });
    expect(fixture.deletes).toEqual(['old-account-photo']);
  });

  it('applies conflicting download policies sequentially with the last successful session winning', async () => {
    const fixture = mirrorFixture([asset('tagged'), asset('untagged', { tags: [] })]);
    const pause = pauseMediaWrite(fixture.volume);
    const first = new ImmichMirror(fixture.context, { ...fixture.config, mirrorTags: { include: ['t'], exclude: [] } });
    const firstRun = first.sync(); await pause.entered;
    const second = new ImmichMirror(fixture.context, { ...fixture.config, mirrorTags: { include: [], exclude: ['t'] } });
    const queued = nextNativeRequest(); const secondRun = second.sync(); await queued;
    pause.resume();
    expect((await firstRun).map((item) => item.id)).toEqual(['tagged']);
    expect((await secondRun).map((item) => item.id)).toEqual(['untagged']);
    expect((await fixture.store.list(first.source())).map((entry) => entry.key)).toEqual(['untagged']);
    expect(fixture.deletes).toEqual(['tagged']);
    expect((await second.status()).targeted).toBe(1);
  });

  it('canceling a queued mirror cannot execute network or mutate after its predecessor finishes', async () => {
    const fixture = mirrorFixture([asset('photo')]); const pause = pauseMediaWrite(fixture.volume);
    const first = new ImmichMirror(fixture.context, fixture.config);
    const firstRun = first.sync(); await pause.entered;
    const http = vi.fn(fixture.context.http.bind(fixture.context));
    const canceled = new ImmichMirror({ ...fixture.context, http }, fixture.config);
    const queued = nextNativeRequest(); const canceledRun = canceled.sync();
    const rejected = expect(canceledRun).rejects.toMatchObject({ kind: 'canceled' });
    await queued; canceled.cancel(); await rejected;
    pause.resume(); await firstRun;
    expect(http).not.toHaveBeenCalled();
    expect((await first.readAssets()).map((item) => item.id)).toEqual(['photo']);
    expect((await new ImmichMirror(fixture.context, fixture.config).sync()).map((item) => item.id)).toEqual(['photo']);
  });
  it('fences a canceled acquired session before its pending media write and lets the next session finish', async () => {
    const fixture = mirrorFixture([asset('canceled-photo')]);
    const pause = pauseMediaWrite(fixture.volume);
    const first = new ImmichMirror(fixture.context, fixture.config);
    const firstRun = first.sync();
    const rejected = expect(firstRun).rejects.toMatchObject({ kind: 'canceled' });
    await pause.entered;
    const next = new ImmichMirror(fixture.context, fixture.config);
    const queued = nextNativeRequest();
    const nextRun = next.sync();
    await queued;
    first.cancel();
    fixture.setAssets([asset('next-photo')]);
    pause.resume();
    await rejected;
    expect((await nextRun).map((item) => item.id)).toEqual(['next-photo']);
    expect(fixture.writes).toEqual(['next-photo']);
    expect((await fixture.store.list(next.source())).map((entry) => entry.key)).toEqual(['next-photo']);
  });
});
