import { describe, expect, it } from 'vitest';
import { createCastQueueSnapshot, type CastQueueItem } from '@/cast-protocol';
import { importPlaylist } from './playlist-import';
const item: CastQueueItem = { id: 'abcdefghijklmnop', title: 'My mix', command: { sourceKind: 'youtube', sourceUrl: 'https://music.youtube.com/playlist?list=PLrEptZx9OtLkFLh5asVxVHX_tI7i0Bnxx', paused: false, muted: false, outputMode: 'audio-video' } };
const track = { url: 'https://www.youtube.com/watch?v=Fsd1Olh0Az4', title: 'First song' };
describe('independent playlist imports', () => {
  it('imports 546 separate occurrences without playing or losing playlist identity', () => {
    const before = createCastQueueSnapshot();
    const next = importPlaylist(before, item, { title: 'Original name', tracks: Array.from({ length: 546 }, () => track) });
    expect(next.items).toHaveLength(546); expect(next.currentItemId).toBeNull(); expect(next.revision).toBe(1);
    expect(new Set(next.items.map((entry) => entry.id)).size).toBe(546);
    expect(next.items[0]).toMatchObject({ title: track.title, import: { id: item.id, title: 'My mix' }, command: { sourceUrl: track.url } });
    expect(before.items).toHaveLength(0);
  });
  it.each([{ tracks: [] }, { tracks: [{ ...track, url: 'https://private.test/file' }] }, { tracks: [{ ...track, title: 'x'.repeat(201) }] }])('rejects invalid import atomically: %j', ({ tracks }) => {
    const before = createCastQueueSnapshot();
    expect(() => importPlaylist(before, item, { title: 'Mix', tracks })).toThrow(); expect(before.revision).toBe(0);
  });
  it('rejects overflow and repeated import identity', () => {
    const next = importPlaylist(createCastQueueSnapshot(), item, { title: 'Mix', tracks: [track] });
    expect(() => importPlaylist(next, item, { title: 'Mix', tracks: [track] })).toThrow('Duplicate');
    expect(() => importPlaylist(createCastQueueSnapshot(), item, { title: 'Mix', tracks: Array.from({ length: 10001 }, () => track) })).toThrow();
  });
});
