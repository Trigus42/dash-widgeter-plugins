import type { HttpRequest, HttpResponse, MirrorEntry, SerializableValue } from '@/types';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import type { ImmichAsset } from '../model/types';

export function asset(id: string, extra: Partial<ImmichAsset> = {}): ImmichAsset {
  return { id, type: 'IMAGE', originalFileName: `${id}.jpg`, localDateTime: '2020-06-15T12:00:00',
    checksum: `checksum-${id}`, updatedAt: '2026-06-15T00:00:00Z', fileModifiedAt: '2020-06-15T00:00:00Z',
    isEdited: false, isFavorite: true, people: [{ id: 'p', name: 'Ada' }],
    tags: [{ id: 't', name: 'Nature', value: 'Nature' }], exifInfo: { rating: 4 }, ...extra };
}

interface Stored { entry: MirrorEntry; blob: Blob }

export function mirrorFixture(initial = [asset('a'), asset('b'), asset('c')]) {
  const records = new Map<string, Map<string, Stored>>();
  const metadata = new Map<string, Map<string, SerializableValue>>();
  const calls: HttpRequest[] = [];
  const writes: string[] = [];
  const deletes: string[] = [];
  const updates: string[] = [];
  const failures: string[] = [];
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
  const namespace = (source: string) => {
    let value = records.get(source);
    if (!value) { value = new Map(); records.set(source, value); }
    return value;
  };
  const mirror: GuestWidgetContext['mirror'] = {
    list: (source) => Promise.resolve([...namespace(source).values()].map((record) => record.entry)),
    read: (source, key) => Promise.resolve(namespace(source).get(key)?.blob ?? null),
    write: (input) => {
      const source = namespace(input.source);
      const actual = [...source.values()].reduce((total, value) => total + value.entry.bytes, 0)
        - (source.get(input.key)?.entry.bytes ?? 0) + input.blob.size;
      if (input.key === failWrite || actual > input.maxBytes) throw new Error('Host mirror quota exceeded');
      writes.push(input.key);
      source.set(input.key, { blob: input.blob, entry: { key: input.key, revision: input.revision,
        value: input.value, bytes: input.blob.size } });
      return Promise.resolve();
    },
    update: (input) => {
      const record = namespace(input.source).get(input.key);
      if (!record || record.entry.revision !== input.revision) throw new Error('Host mirror revision conflict');
      updates.push(input.key);
      record.entry.value = input.value;
      return Promise.resolve();
    },
    delete: (source, keys) => { for (const key of keys) { deletes.push(key); namespace(source).delete(key); } return Promise.resolve(); },
    metadata: {
      get: (source, key) => Promise.resolve(metadata.get(source)?.get(key) ?? null),
      put: (source, key, value) => {
        let values = metadata.get(source);
        if (!values) { values = new Map(); metadata.set(source, values); }
        values.set(key, value);
        return Promise.resolve();
      },
    },
    stats: (source) => Promise.resolve({ count: namespace(source).size, persistent: false,
      bytes: [...namespace(source).values()].reduce((total, record) => total + record.entry.bytes, 0) }),
  };
  const http = (request: HttpRequest): Promise<HttpResponse<unknown>> => Promise.resolve().then(() => {
    calls.push(request);
    const url = new URL(request.url);
    const reply = (data: unknown, status = 200): HttpResponse<unknown> => ({ ok: status === 200, status, headers: {}, data });
    if (url.pathname.endsWith('/users/me')) return reply({ id: owner, email: 'private@example.invalid' });
    if (url.pathname.endsWith('/search/metadata')) {
      const body = request.body as { cursor?: string; filter?: { id?: { eq?: string }; albumIds?: { any?: string[] } } };
      if (failScan && body.cursor) return reply({}, 500);
      const scoped = body.filter?.albumIds?.any?.includes('album');
      const identity = body.filter?.id?.eq;
      const visible = assets.filter((item) => (!identity || item.id === identity)
        && (identity || !omitted.has(item.id))
        && (scoped ? item.id !== 'b' : !sharedOnly.has(item.id)));
      const page = body.cursor ? visible.slice(2) : visible.slice(0, 2);
      const items = page.map((item) => { const searchItem = { ...item }; delete searchItem.tags; return searchItem; });
      return reply({ assets: { items, nextCursor: !body.cursor && visible.length > 2 ? 'cursor-two' : null } });
    }
    if (url.pathname.endsWith('/albums')) {
      if (url.searchParams.has('assetId')) {
        if (failMembership) return reply(null, 503);
        return reply(url.searchParams.get('assetId') === 'b' ? [] : [{ id: 'album', albumName: 'Travel' }]);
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
  const context = { mirror, http,
    telemetry: { failure: (input: { publicMessage?: string }) => failures.push(input.publicMessage ?? '') },
  } as unknown as GuestWidgetContext;
  const config: Record<string, unknown> = { serverUrl: 'https://immich.example', apiKey: '{{secret:apiKey}}',
    mirrorEnabled: true, mirrorLimitMode: 'all' };
  return { context, config, calls, writes, deletes, updates, records, failures, sizes, faces,
    setAssets: (value: ImmichAsset[]) => { assets = value; }, setOwner: (value: string) => { owner = value; },
    failScan: () => { failScan = true; }, failMedia: (id: string) => { failMedia = id; },
    omitFromScan: (id: string) => { omitted.add(id); }, failMembership: () => { failMembership = true; },
    sharedOnly: (id: string) => { sharedOnly.add(id); },
    failWrite: (id: string) => { failWrite = id; }, duringMedia: (callback: (item: ImmichAsset) => void) => { duringMedia = callback; } };
}
