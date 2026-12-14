// @vitest-environment node
import 'fake-indexeddb/auto';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteProxy } from 'penpal';
import type { HttpResponse } from '@/types';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import { makeContext, onQueryUpdate, runFetcher, type HostMethods } from '@/sandbox/guest-context';
import { makeCredentialDataBridge, type CredentialDataBridge } from '@/core/sandbox/host-api/credential-data-bridge';
import { queryClient } from '@/core/query/client';
import { secretStore } from '@/core/persistence/secret-store';
import { ImmichBackend } from '../backend';
import { cachedFaceBox } from './face-cache';

vi.mock('@/core/query/client', () => ({
  queryClient: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } }),
}));

const bridges: CredentialDataBridge[] = [];
const owner = 'face-cache-test';
const config = { serverUrl: 'https://photos.example', apiKey: '{{secret:apiKey}}' };
const photo = { id: 'one', imageCacheKey: 'one:revision-1' };
const face = { imageWidth: 100, imageHeight: 100,
  boundingBoxX1: 40, boundingBoxX2: 60, boundingBoxY1: 20, boundingBoxY2: 40 };

function harness(instanceId = owner) {
  const http = vi.fn<GuestWidgetContext['http']>().mockResolvedValue({ ok: true, status: 200, headers: {}, data: [] });
  const bridge = makeCredentialDataBridge('immich', instanceId, { runFetch: runFetcher,
    pushSnapshot: onQueryUpdate }, () => true);
  bridges.push(bridge);
  const disposeData = vi.fn(bridge.api.disposeData);
  const context = makeContext({ ...bridge.api, disposeData, httpRequest: http } as unknown as RemoteProxy<HostMethods>,
    { instanceId, widgetId: 'immich.photoframe', config, locale: 'en', isEditing: false });
  return { context, http, disposeData, backend: new ImmichBackend(context, config) };
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
});
afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.dataBridge.disposeAll();
  queryClient.clear();
  vi.restoreAllMocks();
});

describe('Immich face metadata through the host query cache', () => {
  it('releases a subscription that delivers a cached no-face result synchronously', async () => {
    const dispose = vi.fn();
    const snapshot = { data: null, isLoading: false, isStale: false, fetchedAt: Date.now(), error: null };
    const context = { useData: (options: { onUpdate: (value: typeof snapshot) => void }) => {
      options.onUpdate(snapshot);
      return { snapshot, dispose, refetch: vi.fn() };
    } } as unknown as GuestWidgetContext;
    const fetcher = vi.fn();
    await expect(cachedFaceBox(context, config.serverUrl, photo, fetcher)).resolves.toBeNull();
    expect(dispose).toHaveBeenCalledOnce();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('makes only two no-face requests across repeated transitions and fresh-copy pools', async () => {
    const { backend, http, disposeData } = harness();
    for (const id of ['one', 'two', 'one', 'two', 'one', 'two']) {
      await expect(backend.fetchFaceBox({ id, imageCacheKey: `${id}:revision-1`, people: [] })).resolves.toBeNull();
    }
    expect(http).toHaveBeenCalledTimes(2);
    expect(disposeData).toHaveBeenCalledTimes(6);
  });

  it('deduplicates concurrent requests and keeps detected face coordinates', async () => {
    const { backend, http, disposeData } = harness();
    const response = Promise.withResolvers<HttpResponse<unknown>>();
    http.mockReturnValue(response.promise);
    const loads = [backend.fetchFaceBox(photo), backend.fetchFaceBox({ ...photo })];
    await vi.waitFor(() => expect(http).toHaveBeenCalledOnce());
    response.resolve({ ok: true, status: 200, headers: {}, data: [face] });
    await expect(Promise.all(loads)).resolves.toEqual([{ cx: 0.5, cy: 0.3 }, { cx: 0.5, cy: 0.3 }]);
    await expect(backend.fetchFaceBox(photo)).resolves.toEqual({ cx: 0.5, cy: 0.3 });
    expect(http).toHaveBeenCalledOnce();
    expect(disposeData).toHaveBeenCalledTimes(3);
  });

  it('refreshes negative results when revisions, people or the five-minute window change', async () => {
    const { backend, http } = harness();
    await backend.fetchFaceBox(photo);
    await backend.fetchFaceBox({ ...photo, imageCacheKey: 'one:revision-2' });
    const updated = { ...photo, imageCacheKey: 'one:revision-2', people: [{ id: 'person', name: 'Alice' }] };
    http.mockResolvedValue({ ok: true, status: 200, headers: {}, data: [face] });
    await expect(backend.fetchFaceBox(updated)).resolves.toEqual({ cx: 0.5, cy: 0.3 });
    await backend.fetchFaceBox({ ...updated });
    expect(http).toHaveBeenCalledTimes(3);
    vi.mocked(Date.now).mockReturnValue(1_800_000_300_001);
    await backend.fetchFaceBox(updated);
    expect(http).toHaveBeenCalledTimes(4);
  });

  it('does not share face metadata across servers or widget instances', async () => {
    const first = harness();
    await first.backend.fetchFaceBox(photo);
    await new ImmichBackend(first.context, { ...config, serverUrl: 'https://other.example' }).fetchFaceBox(photo);
    const second = harness('other-face-cache-test');
    await second.backend.fetchFaceBox(photo);
    expect(first.http).toHaveBeenCalledTimes(2);
    expect(second.http).toHaveBeenCalledOnce();
  });

  it('isolates cached results from a new credential generation', async () => {
    const first = harness();
    await first.backend.fetchFaceBox(photo);
    await secretStore.set(owner, 'apiKey', crypto.randomUUID());
    const next = harness();
    next.http.mockResolvedValue({ ok: true, status: 200, headers: {}, data: [face] });
    await expect(next.backend.fetchFaceBox(photo)).resolves.toEqual({ cx: 0.5, cy: 0.3 });
    expect(next.http).toHaveBeenCalledOnce();
  });

  it('does not cache a failed request as no faces and retries on the next lookup', async () => {
    const { backend, http, disposeData } = harness();
    http.mockRejectedValueOnce(new Error('offline'));
    await expect(backend.fetchFaceBox(photo)).rejects.toThrow();
    http.mockResolvedValue({ ok: true, status: 200, headers: {}, data: [face] });
    await expect(backend.fetchFaceBox(photo)).resolves.toEqual({ cx: 0.5, cy: 0.3 });
    expect(http).toHaveBeenCalledTimes(2);
    expect(disposeData).toHaveBeenCalledTimes(2);
  });

  it('waits through intermediate host retries before settling and disposing', async () => {
    queryClient.setDefaultOptions({ queries: { retry: 2, retryDelay: 0, gcTime: Infinity } });
    try {
      const { backend, http, disposeData } = harness();
      http.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue({ ok: true, status: 200, headers: {}, data: [face] });
      await expect(backend.fetchFaceBox(photo)).resolves.toEqual({ cx: 0.5, cy: 0.3 });
      expect(http).toHaveBeenCalledTimes(3);
      expect(disposeData).toHaveBeenCalledOnce();
      http.mockRejectedValue(new Error('offline'));
      await expect(backend.fetchFaceBox({ ...photo, imageCacheKey: 'one:new-revision' })).rejects.toThrow();
      expect(http).toHaveBeenCalledTimes(6);
      expect(disposeData).toHaveBeenCalledTimes(2);
    } finally {
      queryClient.setDefaultOptions({ queries: { retry: false, gcTime: Infinity } });
    }
  });

  it.each([
    { box: { ...face, boundingBoxX1: -10 }, center: { cx: 0.3, cy: 0.3 } },
    { box: { ...face, boundingBoxX2: 110 }, center: { cx: 0.7, cy: 0.3 } },
    { box: { ...face, boundingBoxY1: -10 }, center: { cx: 0.5, cy: 0.2 } },
    { box: { ...face, boundingBoxY2: 110 }, center: { cx: 0.5, cy: 0.6 } },
  ])('caches clipped face framing for edge-crossing detections', async ({ box, center }) => {
    const { backend, http } = harness();
    http.mockResolvedValueOnce({ ok: true, status: 200, headers: {}, data: [box] });
    await expect(backend.fetchFaceBox(photo)).resolves.toEqual(center);
    await expect(backend.fetchFaceBox(photo)).resolves.toEqual(center);
    expect(http).toHaveBeenCalledOnce();
  });

  it('evicts face entries after their final subscription has been inactive for five minutes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { backend, disposeData } = harness();
      const load = backend.fetchFaceBox(photo);
      await vi.advanceTimersByTimeAsync(0);
      await expect(load).resolves.toBeNull();
      expect(disposeData).toHaveBeenCalledOnce();
      expect(queryClient.getQueryCache().getAll()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(300_001);
      expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([null, {}, [{ ...face, imageWidth: 0 }],
    [{ ...face, boundingBoxX1: 70 }],
    [{ ...face, imageHeight: Number.NaN }], [{ ...face, boundingBoxY2: Number.NaN }]])(
    'uses center framing for unusable optional face data (%j)', async (data) => {
      const { backend, http } = harness();
      http.mockResolvedValueOnce({ ok: true, status: 200, headers: {}, data });
      await expect(backend.fetchFaceBox(photo)).resolves.toBeNull();
      await expect(backend.fetchFaceBox(photo)).resolves.toBeNull();
      expect(http).toHaveBeenCalledOnce();
    },
  );
});
