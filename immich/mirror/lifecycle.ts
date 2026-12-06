import type { DatabaseVolume } from '@/types/database-volume';

/** Cancellation cannot undo a running transaction, but fences every subsequent call. */
export function guardedVolume(volume: DatabaseVolume, assertCurrent: () => void, signal?: AbortSignal): DatabaseVolume {
  async function current<T>(operation: () => Promise<T>): Promise<T> {
    assertCurrent();
    try {
      const result = await operation();
      assertCurrent();
      return result;
    } catch (error) {
      assertCurrent();
      throw error;
    }
  }
  return {
    id: volume.id,
    get: (key) => current(() => volume.get(key)),
    read: (keys) => current(() => volume.read(keys)),
    list: (options) => current(() => volume.list(options)),
    batch: (operations) => current(() => volume.batch(operations, signal ? { signal } : undefined)),
    stats: () => current(() => volume.stats()),
    withLock: (name, callback) => current(() => volume.withLock(name, () => current(callback), signal ? { signal } : undefined)),
  };
}
