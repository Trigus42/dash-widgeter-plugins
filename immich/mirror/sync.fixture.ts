import { locks } from 'node:worker_threads';
import type { HttpRequest, HttpResponse, SerializableValue } from '@/types';
import type { DatabaseRecord, DatabaseVolume } from '@/types/database-volume';
import { MirrorStore } from './store';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import type { ImmichAsset } from '../model/types';

export function asset(id: string, extra: Partial<ImmichAsset> = {}): ImmichAsset {
  return { id, type: 'IMAGE', originalFileName: `${id}.jpg`, localDateTime: '2020-06-15T12:00:00',
    checksum: `checksum-${id}`, updatedAt: '2026-06-15T00:00:00Z', fileModifiedAt: '2020-06-15T00:00:00Z',
    isEdited: false, isFavorite: true, people: [{ id: 'p', name: 'Ada' }],
    tags: [{ id: 't', name: 'Nature', value: 'Nature' }], exifInfo: { rating: 4 }, ...extra };
}


export function mirrorFixture(initial = [asset('a'), asset('b'), asset('c')]) {
  let records = new Map<string, DatabaseRecord>();
  const calls: HttpRequest[] = [];
  const writes: string[] = [];
  const deletes: string[] = [];
  const updates: string[] = [];
  const failures: string[] = [];
  const failureDetails: Array<{ operation?: string; category?: string; cause?: unknown; publicMessage?: string }> = [];
  let assets = initial;
  let owner = 'first-account';
  let failScan = false;
  let failMedia = '';
  let failWrite = '';
  const omitted = new Set<string>();
  const sharedOnly = new Set<string>();
  let failMembership = false;
  let duringMedia: ((item: ImmichAsset) => void) | null = null;
  const sizes = new Map<string, number>();
  const faces = new Map<string, SerializableValue>();
  const albumMemberships = new Map<string, string[]>();
  const albumsFor = (id: string): string[] => albumMemberships.get(id) ?? (id === 'b' ? [] : ['album']);
  const volume: DatabaseVolume = {
    id: crypto.randomUUID(),
    get: (key) => Promise.resolve(records.get(key) ?? null),
    read: (keys) => Promise.resolve(keys.map((key) => records.get(key) ?? null)),
    list: (options = {}) => {
      const matching = [...records.values()].filter((record) => record.key.startsWith(options.prefix ?? ''))
        .sort((a, b) => a.key.localeCompare(b.key));
      const start = options.cursor ? matching.findIndex((record) => record.key === options.cursor) + 1 : 0;
      const page = matching.slice(start, start + (options.limit ?? 2));
      return Promise.resolve({ records: page.map(({ blob: _blob, ...info }) => info),
        cursor: start + page.length < matching.length ? page.at(-1)!.key : null });
    },
    batch: (operations, options) => Promise.resolve().then(() => {
      if (options?.signal?.aborted) throw new Error('Canceled');
      const pending = new Map(records);
      const pendingWrites: string[] = [], pendingUpdates: string[] = [], pendingDeletes: string[] = [];
      for (const operation of operations) {
        const isMedia = operation.key.includes('/media/');
        const id = decodeURIComponent(operation.key.slice(operation.key.lastIndexOf('/') + 1));
        if (isMedia && operation.type === 'put' && id === failWrite) throw new Error('Database quota exceeded');
        if (operation.type === 'delete') {
          pending.delete(operation.key);
          if (isMedia) pendingDeletes.push(id);
        } else if (operation.type === 'update') {
          const previous = pending.get(operation.key);
          if (!previous) throw new Error('Missing database record');
          pending.set(operation.key, { ...previous, value: structuredClone(operation.value) });
          if (isMedia) pendingUpdates.push(id);
        } else {
          pending.set(operation.key, { key: operation.key, value: structuredClone(operation.value),
            bytes: operation.blob?.size ?? 0, ...(operation.blob ? { blob: operation.blob, contentType: operation.blob.type } : {}) });
          if (isMedia) pendingWrites.push(id);
        }
      }
      records = pending;
      writes.push(...pendingWrites); updates.push(...pendingUpdates); deletes.push(...pendingDeletes);
    }),
    stats: () => Promise.resolve({ count: records.size, persistent: false,
      bytes: [...records.values()].reduce((total, record) => total + record.bytes, 0) }),
    withLock: (name, callback, options) => locks.request(`immich-fixture:${volume.id}:${name}`,
      options?.signal ? { signal: options.signal } : {}, callback),
  };
  const store = new MirrorStore(volume);
  const http = (request: HttpRequest): Promise<HttpResponse<unknown>> => Promise.resolve().then(() => {
    calls.push(request);
    const url = new URL(request.url);
    const reply = (data: unknown, status = 200): HttpResponse<unknown> => ({ ok: status === 200, status, headers: {}, data });
    if (url.pathname.endsWith('/users/me')) return reply({ id: owner, email: 'private@example.invalid' });
    if (url.pathname.endsWith('/search/metadata')) {
      const body = request.body as { cursor?: string; filter?: { id?: { eq?: string }; albumIds?: { any?: string[] } } };
      if (failScan && body.cursor) return reply({}, 500);
      const scoped = body.filter?.albumIds?.any;
      const identity = body.filter?.id?.eq;
      const visible = assets.filter((item) => (!identity || item.id === identity)
        && (identity || !omitted.has(item.id))
        && (scoped ? scoped.some((id) => albumsFor(item.id).includes(id)) : !sharedOnly.has(item.id)));
      const page = body.cursor ? visible.slice(2) : visible.slice(0, 2);
      const items = page.map((item) => { const searchItem = { ...item }; delete searchItem.tags; return searchItem; });
      return reply({ assets: { items, nextCursor: !body.cursor && visible.length > 2 ? 'cursor-two' : null } });
    }
    if (url.pathname.endsWith('/albums')) {
      if (url.searchParams.has('assetId')) {
        if (failMembership) return reply(null, 503);
        return reply(albumsFor(url.searchParams.get('assetId') ?? '').map((id) => ({ id, albumName: 'Travel' })));
      }
      return reply([{ id: 'album', albumName: 'Travel' }]);
    }
    if (url.pathname.endsWith('/albums/album')) return reply({ id: 'album', albumName: 'Travel' });
    if (url.pathname.endsWith('/people')) {
      return reply({ people: url.searchParams.get('page') === '1' ? [{ id: 'p', name: 'Ada' }] : [{ id: 'q', name: 'Grace' }],
        hasNextPage: url.searchParams.get('page') === '1' });
    }
    if (url.pathname.endsWith('/tags')) return reply([{ id: 't', value: 'Nature' }]);
    if (url.pathname.endsWith('/faces')) return reply(faces.get(url.searchParams.get('id') ?? '') ?? []);
    const match = /\/assets\/([^/]+)(.*)$/.exec(url.pathname);
    if (!match) throw new Error('Unexpected fixture operation');
    const item = assets.find((value) => value.id === match[1]);
    if (!item) return reply({ message: 'Not found or no asset.read access' }, 400);
    if (!match[2]) return reply(structuredClone(item));
    if (item.id === failMedia) return { ok: false, status: 0, headers: { 'x-plugin-request-error': 'dependency_transport' }, data: null };
    const bytes = new TextEncoder().encode(`${item.id}:${item.updatedAt}:${item.isEdited}`);
    const blob = new Blob([bytes], { type: item.type === 'VIDEO' ? 'video/mp4' : 'image/jpeg' });
    const sized = sizes.has(item.id) ? new Blob([new Uint8Array(sizes.get(item.id)!)], { type: blob.type }) : blob;
    duringMedia?.(item);
    return reply(sized);
  });
  const context = { volume: { database: { retained: () => Promise.resolve(volume) } }, http,
    resources: { downloadBudget: () => Promise.resolve({ adaptive: false, maxConcurrent: 1 }) },
    telemetry: { failure: (input: typeof failureDetails[number]) => {
      failureDetails.push(input); failures.push(input.publicMessage ?? '');
    } },
  } as unknown as GuestWidgetContext;
  const config: Record<string, unknown> = { serverUrl: 'https://immich.example', apiKey: '{{secret:apiKey}}',
    mirrorEnabled: true, mirrorLimitMode: 'all' };
  return { context, config, calls, writes, deletes, updates, volume, store, failures, failureDetails, sizes, faces, albumMemberships,
    setAssets: (value: ImmichAsset[]) => { assets = value; }, setOwner: (value: string) => { owner = value; },
    failScan: () => { failScan = true; }, failMedia: (id: string) => { failMedia = id; },
    omitFromScan: (id: string) => { omitted.add(id); }, failMembership: () => { failMembership = true; },
    sharedOnly: (id: string) => { sharedOnly.add(id); },
    failWrite: (id: string) => { failWrite = id; }, duringMedia: (callback: (item: ImmichAsset) => void) => { duringMedia = callback; } };
}
