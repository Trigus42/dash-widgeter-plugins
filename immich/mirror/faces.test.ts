import { describe, expect, it } from 'vitest';
import type { SerializableValue } from '@/types';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import { ImmichMirror } from './sync';
import { asset, mirrorFixture } from './sync.fixture';
import { readMirroredValue } from './filters';
import { MirrorStore, OFFLINE_PHOTOS_VOLUME } from './store';

const face = { imageWidth: 100, imageHeight: 200, boundingBoxX1: 10, boundingBoxX2: 30,
  boundingBoxY1: 120, boundingBoxY2: 160, embedding: 'not-durable', person: { name: 'private' } };

async function storedFace(fixture: { context: GuestWidgetContext }, mirror: ImmichMirror) {
  const entries = await new MirrorStore(await fixture.context.volume.database.retained(OFFLINE_PHOTOS_VOLUME)).list(mirror.source());
  return readMirroredValue(entries[0]!.value)?.face;
}

describe('durable Immich face framing', () => {
  it('reopens normalized coordinates and explicit no-face metadata without network', async () => {
    const fixture = mirrorFixture([asset('portrait'), asset('landscape'), asset('video', { type: 'VIDEO' })]);
    fixture.faces.set('portrait', [face]);
    const mirror = new ImmichMirror(fixture.context, { ...fixture.config, mirrorShowVideos: true, showVideos: true });
    await mirror.sync();
    fixture.calls.length = 0;
    const reopened = new ImmichMirror(fixture.context, { ...fixture.config, mirrorEnabled: false, mirrorShowVideos: true, showVideos: true });
    const assets = await reopened.readAssets();
    expect(assets.find((item) => item.id === 'portrait')?.face).toEqual({ cx: 0.2, cy: 0.7 });
    expect(assets.find((item) => item.id === 'landscape')?.face).toBeNull();
    expect(assets.find((item) => item.id === 'video')?.face).toBeNull();
    const stored = JSON.stringify(await fixture.store.list(mirror.source()));
    expect(stored).not.toContain('embedding');
    expect(stored).not.toContain('private');
    expect(fixture.calls).toEqual([]);
  });

  it('backfills old downloads and refreshes or clears coordinates without redownloading', async () => {
    const fixture = mirrorFixture([asset('portrait')]);
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    const previous = (await fixture.store.list(mirror.source()))[0]!;
    const value = { ...(previous.value as Record<string, SerializableValue>) };
    delete value.face;
    await fixture.store.update({ source: mirror.source(), key: previous.key, revision: previous.revision, value });
    expect((await mirror.readAssets())[0]?.face).toBeUndefined();
    fixture.faces.set('portrait', [face]);
    fixture.calls.length = 0;
    await mirror.sync();
    expect(await storedFace(fixture, mirror)).toEqual({ cx: 0.2, cy: 0.7 });
    fixture.faces.set('portrait', [{ ...face, boundingBoxX1: 60, boundingBoxX2: 80 }]);
    await mirror.sync();
    expect(await storedFace(fixture, mirror)).toEqual({ cx: 0.7, cy: 0.7 });
    fixture.faces.set('portrait', []);
    await mirror.sync();
    expect(await storedFace(fixture, mirror)).toBeNull();
    expect(fixture.calls.some((request) => request.responseType === 'binary')).toBe(false);
    expect(fixture.writes).toEqual(['portrait']);
  });

  it.each([
    { status: 403, headers: {}, kind: 'permission' },
    { status: 503, headers: {}, kind: 'response' },
    { status: 0, headers: { 'x-plugin-request-error': 'dependency_transport' }, kind: 'unreachable' },
  ])('keeps downloads usable and reports optional $kind face read failures', async ({ status, headers }) => {
    const fixture = mirrorFixture([asset('portrait')]);
    fixture.faces.set('portrait', [face]);
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    const http = fixture.context.http.bind(fixture.context);
    fixture.context.http = (request) => request.url.includes('/faces?')
      ? Promise.resolve({ ok: false, status, headers, data: null }) : http(request);
    expect((await mirror.sync()).map((item) => item.id)).toEqual(['portrait']);
    expect(await storedFace(fixture, mirror)).toBeNull();
    expect(fixture.updates).toEqual(['portrait']);
    expect(fixture.writes).toEqual(['portrait']);
    expect(fixture.failures).toEqual(['']);
    expect((await mirror.status()).syncedAt).not.toBeNull();
  });

  it.each([null, {}, [null], [{ ...face, imageWidth: 0 }], [{ ...face, boundingBoxX1: 31 }]])(
    'uses center framing for malformed optional coordinates: %j', async (data) => {
      const fixture = mirrorFixture([asset('portrait')]);
      fixture.faces.set('portrait', [face]);
      const mirror = new ImmichMirror(fixture.context, fixture.config);
      await mirror.sync();
      const http = fixture.context.http.bind(fixture.context);
      fixture.context.http = (request) => request.url.includes('/faces?')
        ? Promise.resolve({ ok: true, status: 200, headers: {}, data }) : http(request);
      expect((await mirror.sync()).map((item) => item.id)).toEqual(['portrait']);
      expect(await storedFace(fixture, mirror)).toBeNull();
    },
  );

  it.each([
    { box: { ...face, boundingBoxX1: -10 }, center: { cx: 0.15, cy: 0.7 } },
    { box: { ...face, boundingBoxX2: 110 }, center: { cx: 0.55, cy: 0.7 } },
    { box: { ...face, boundingBoxY1: -10 }, center: { cx: 0.2, cy: 0.4 } },
    { box: { ...face, boundingBoxY2: 210 }, center: { cx: 0.2, cy: 0.8 } },
    { box: { ...face, boundingBoxX1: -20, boundingBoxX2: -10 }, center: null },
    { box: { ...face, boundingBoxX1: 110, boundingBoxX2: 120 }, center: null },
    { box: { ...face, boundingBoxY1: -20, boundingBoxY2: -10 }, center: null },
    { box: { ...face, boundingBoxY1: 210, boundingBoxY2: 220 }, center: null },
    { box: { ...face, imageWidth: 1e308, boundingBoxX1: 9e307, boundingBoxX2: 1e308 }, center: { cx: 0.95, cy: 0.7 } },
    { box: { ...face, imageHeight: 1e308, boundingBoxY1: 9e307, boundingBoxY2: 1e308 }, center: { cx: 0.2, cy: 0.95 } },
  ])('downloads and reopens media with clipped or off-image face boxes', async ({ box, center }) => {
    const fixture = mirrorFixture([asset('edge'), asset('next')]);
    fixture.faces.set('edge', [box]);
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    const reopened = new ImmichMirror(fixture.context, { ...fixture.config, mirrorEnabled: false });
    const assets = await reopened.readAssets();
    expect(assets.find((item) => item.id === 'edge')?.face).toEqual(center);
    expect(assets.map((item) => item.id).sort()).toEqual(['edge', 'next']);
    expect((await mirror.status()).downloaded).toBe(2);
    expect(fixture.failures).toEqual([]);
  });

  it.each([403, 503, 0])('downloads new media despite optional face endpoint failure (%s)', async (status) => {
    const fixture = mirrorFixture([asset('portrait'), asset('next')]);
    const http = fixture.context.http.bind(fixture.context);
    fixture.context.http = (request) => request.url.includes('/faces?')
      ? Promise.resolve({ ok: false, status, headers: {}, data: null }) : http(request);
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    expect((await mirror.sync()).map((item) => item.id).sort()).toEqual(['next', 'portrait']);
    expect((await mirror.status()).downloaded).toBe(2);
    expect((await mirror.readAssets()).every((item) => item.face === null)).toBe(true);
    expect(fixture.failures).toHaveLength(2);
  });

  it('downloads new media despite malformed optional face dimensions', async () => {
    const fixture = mirrorFixture([asset('portrait'), asset('next')]);
    fixture.faces.set('portrait', [{ ...face, imageHeight: 0 }]);
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    expect((await mirror.sync()).map((item) => item.id).sort()).toEqual(['next', 'portrait']);
    expect((await mirror.readAssets()).find((item) => item.id === 'portrait')?.face).toBeNull();
    expect(fixture.failures).toEqual([]);
  });

  it.each(['revision', 'cancel'] as const)('fences a face refresh after %s', async (mode) => {
    const fixture = mirrorFixture([asset('portrait')]);
    fixture.faces.set('portrait', [face]);
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    const http = fixture.context.http.bind(fixture.context);
    fixture.context.http = async (request) => {
      const response = await http(request);
      if (request.url.includes('/faces?')) {
        if (mode === 'cancel') mirror.cancel();
        else fixture.setAssets([asset('portrait', { updatedAt: '2026-07-01T00:00:00Z' })]);
      }
      return response;
    };
    await expect(mirror.sync()).rejects.toMatchObject({ kind: mode === 'cancel' ? 'canceled' : 'integrity' });
    expect(await storedFace(fixture, mirror)).toEqual({ cx: 0.2, cy: 0.7 });
    expect(fixture.updates).toEqual([]);
    expect(fixture.failures).toHaveLength(mode === 'cancel' ? 0 : 1);
  });

  it.each([{ cx: -0.1, cy: 0.5 }, { cx: 0.5, cy: 1.1 }, { cx: '0.5', cy: 0.5 }, {}])(
    'does not expose corrupt stored coordinates to framing: %j', (value) => {
      expect(readMirroredValue({ id: 'portrait', type: 'IMAGE', originalFileName: 'portrait.jpg', albumIds: [], face: value })).toBeNull();
    },
  );
});
