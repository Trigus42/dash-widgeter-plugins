import type { SerializableValue } from '@/types';
import type { DatabaseVolume } from '@/types/database-volume';

export const OFFLINE_PHOTOS_VOLUME = 'Immich.OfflinePhotos';
export function mediaKey(server: string, id: string): string {
  return `server/${encodeURIComponent(server)}/media/${encodeURIComponent(id)}`;
}
export function metadataKey(server: string, key: string): string {
  return `server/${encodeURIComponent(server)}/metadata/${encodeURIComponent(key)}`;
}
export interface MirrorEntry { key: string; revision: string; value: SerializableValue; bytes: number }

/** Immich owns the record layout; the host only atomically stores values and media. */
export class MirrorStore {
  constructor(readonly volume: DatabaseVolume) {}

  async list(server: string): Promise<MirrorEntry[]> {
    const prefix = mediaKey(server, '');
    const entries: MirrorEntry[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.volume.list({ prefix, ...(cursor ? { cursor } : {}) });
      for (const record of page.records) {
        const value = record.value;
        if (!value || typeof value !== 'object' || Array.isArray(value)
          || typeof value.revision !== 'string' || value.asset === undefined) continue;
        entries.push({ key: decodeURIComponent(record.key.slice(prefix.length)), revision: value.revision,
          value: value.asset, bytes: record.bytes });
      }
      cursor = page.cursor ?? undefined;
    } while (cursor);
    return entries;
  }

  async read(server: string, key: string): Promise<Blob | null> {
    return (await this.volume.get(mediaKey(server, key)))?.blob ?? null;
  }

  async write(input: { source: string; key: string; revision: string; value: SerializableValue; blob: Blob }): Promise<void> {
    await this.volume.batch([{ type: 'put', key: mediaKey(input.source, input.key),
      value: { revision: input.revision, asset: input.value }, blob: input.blob }]);
  }

  async update(input: { source: string; key: string; revision: string; value: SerializableValue }): Promise<void> {
    await this.volume.batch([{ type: 'update', key: mediaKey(input.source, input.key),
      value: { revision: input.revision, asset: input.value } }]);
  }

  async reconcile(server: string, metadata: Record<string, SerializableValue>, removed: string[]): Promise<void> {
    await this.volume.batch([
      ...Object.entries(metadata).map(([key, value]) => ({ type: 'put' as const, key: metadataKey(server, key), value })),
      ...removed.map((key) => ({ type: 'delete' as const, key: mediaKey(server, key) })),
    ]);
  }

  async delete(server: string, keys: string[]): Promise<void> {
    await this.volume.batch(keys.map((key) => ({ type: 'delete', key: mediaKey(server, key) })));
  }

  async stats(server: string): Promise<{ count: number; bytes: number }> {
    const entries = await this.list(server);
    return { count: entries.length, bytes: entries.reduce((total, entry) => total + entry.bytes, 0) };
  }

  readonly metadata = {
    get: async (server: string, key: string): Promise<SerializableValue | null> =>
      (await this.volume.get(metadataKey(server, key)))?.value ?? null,
    put: async (server: string, key: string, value: SerializableValue): Promise<void> => {
      await this.volume.batch([{ type: 'put', key: metadataKey(server, key), value }]);
    },
  };
}
