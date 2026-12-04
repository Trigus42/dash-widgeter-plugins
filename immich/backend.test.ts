import { describe, expect, it, vi } from 'vitest';
import type { OptionsContext } from '@/sandbox/sdk';
import { loadImmichOptions } from './backend';

describe('offline Immich selectors', () => {
  it.each(['albums', 'people', 'tags', 'mirrorAlbums', 'mirrorPeople', 'mirrorTags'])(
    'keeps an empty mirrored %s catalog usable without server access', async (field) => {
      const http = vi.fn();
      const context = { http, mirror: { metadata: { get: (_source: string, key: string) => Promise.resolve(
        key === 'owner' ? { id: 'owner' } : { albums: [], people: [], tags: [], memberships: {} },
      ) } } } as unknown as OptionsContext;
      await expect(loadImmichOptions(context, field,
        { serverUrl: 'https://photos.example', apiKey: '{{secret:apiKey}}' })).resolves.toEqual([]);
      expect(http).not.toHaveBeenCalled();
    },
  );
});
