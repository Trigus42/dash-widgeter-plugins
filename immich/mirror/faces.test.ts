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
  ])('retains previous metadata on a $kind face read failure', async ({ status, headers, kind }) => {
    const fixture = mirrorFixture([asset('portrait')]);
    fixture.faces.set('portrait', [face]);
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await mirror.sync();
    const http = fixture.context.http.bind(fixture.context);
    fixture.context.http = (request) => request.url.includes('/faces?')
      ? Promise.resolve({ ok: false, status, headers, data: null }) : http(request);
    await expect(mirror.sync()).rejects.toMatchObject({ kind });
    expect(await storedFace(fixture, mirror)).toEqual({ cx: 0.2, cy: 0.7 });
    expect(fixture.updates).toEqual([]);
    expect(fixture.failures).toEqual([`Immich mirror sync failed (${kind})`]);
  });

  it.each([null, {}, [null], [{ ...face, imageWidth: 0 }], [{ ...face, boundingBoxX2: 101 }]])(
    'rejects malformed coordinates without replacing a complete entry: %j', async (data) => {
      const fixture = mirrorFixture([asset('portrait')]);
      fixture.faces.set('portrait', [face]);
      const mirror = new ImmichMirror(fixture.context, fixture.config);
      await mirror.sync();
      const http = fixture.context.http.bind(fixture.context);
      fixture.context.http = (request) => request.url.includes('/faces?')
        ? Promise.resolve({ ok: true, status: 200, headers: {}, data }) : http(request);
      await expect(mirror.sync()).rejects.toMatchObject({ kind: 'integrity' });
      expect(await storedFace(fixture, mirror)).toEqual({ cx: 0.2, cy: 0.7 });
    },
  );

  it('does not commit media when its face read fails', async () => {
    const fixture = mirrorFixture([asset('portrait')]);
    fixture.faces.set('portrait', [{ ...face, imageHeight: 0 }]);
    const mirror = new ImmichMirror(fixture.context, fixture.config);
    await expect(mirror.sync()).rejects.toMatchObject({ kind: 'integrity' });
    expect(await mirror.readAssets()).toEqual([]);
    expect(fixture.writes).toEqual([]);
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
