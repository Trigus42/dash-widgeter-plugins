import { locks } from 'node:worker_threads';
import type { DatabaseVolume } from '@/types/database-volume';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImmichMirror } from './sync';
import { asset, mirrorFixture } from './sync.fixture';
import { metadataKey } from './store';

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
