import type { GuestWidgetContext } from '@/sandbox/sdk';

/** Cancellation cannot undo an already-running atomic host transaction, but fences every subsequent call. */
export function guardedMirror(mirror: GuestWidgetContext['mirror'], assertCurrent: () => void, signal?: AbortSignal): GuestWidgetContext['mirror'] {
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
    list: (source) => current(() => mirror.list(source)),
    read: (source, key) => current(() => mirror.read(source, key)),
    write: (input) => current(() => mirror.write({ ...input, ...(signal ? { signal } : {}) })),
    update: (input) => current(() => mirror.update(input)),
    delete: (source, keys) => current(() => mirror.delete(source, keys)),
    stats: (source) => current(() => mirror.stats(source)),
    metadata: { get: (source, key) => current(() => mirror.metadata.get(source, key)),
      put: (source, key, value) => current(() => mirror.metadata.put(source, key, value)) },
  };
}
