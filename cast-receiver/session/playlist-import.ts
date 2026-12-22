import { MAX_CAST_QUEUE_ITEMS, MAX_CAST_QUEUE_BYTES, parseCastQueueItem, type CastQueueItem, type CastQueueSnapshot } from '@/cast-protocol';
import type { CastPlaylistImport } from '@/protocol/playlist-import';

/** Import one independent track per occurrence; batch identity survives moves and duplicate URLs. */
export function importPlaylist(queue: CastQueueSnapshot, item: CastQueueItem, playlist: CastPlaylistImport): CastQueueSnapshot {
  if (!playlist || !Array.isArray(playlist.tracks) || !playlist.tracks.length
    || queue.items.length + playlist.tracks.length > MAX_CAST_QUEUE_ITEMS || typeof playlist.title !== 'string' || !playlist.title.trim() || playlist.title.length > 200) {
    throw new Error('Invalid or oversized playlist import');
  }
  if (queue.items.some((entry) => entry.id === item.id || entry.import?.id === item.id)) throw new Error('Duplicate playlist import');
  const batch = { id: item.id, title: item.title || playlist.title };
  const items = playlist.tracks.map((track) => {
    const next = parseCastQueueItem({ id: crypto.randomUUID().replaceAll('-', ''), title: track.title,
      command: { ...item.command, sourceKind: 'youtube', sourceUrl: track.url }, import: batch });
    if (!next || !/^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{11}$/.test(next.command.sourceUrl)) throw new Error('Invalid playlist track');
    return next;
  });
  const next = { ...queue, revision: queue.revision + 1, items: [...queue.items, ...items] };
  if (new TextEncoder().encode(JSON.stringify(next)).byteLength > MAX_CAST_QUEUE_BYTES) throw new Error('Playlist import exceeds queue capacity');
  return next;
}
