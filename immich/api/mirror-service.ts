import type { HttpRequest, HttpResponse } from '@/types';
import type { ImmichAsset, MirrorCatalog, SelectOption } from '../model/types';
import { MirrorSyncError } from '../mirror/errors';
import { parseImmichAsset } from '../mirror/validation';
import { parseFaceBox } from './service-helpers';
import type { FaceBox } from '../model/types';

type Request = (request: HttpRequest) => Promise<HttpResponse<unknown>>;
interface AssetPage { assets: { items: ImmichAsset[]; nextCursor: string | null } }
interface PeoplePage { people: Array<{ id: string; name: string }>; hasNextPage?: boolean }
interface Album { id: string; albumName: string }
interface ProxyFailure { error?: { code?: string } }

/** Public pinned Immich v3.2 API, with no private cache or polling. */
export class ImmichMirrorService {
  constructor(private readonly request: Request, private readonly base: string,
    private readonly headers: Record<string, string>, private readonly assertCurrent: () => void = () => {}) {}

  private async response<T>(path: string, extra: Partial<HttpRequest> = {}): Promise<HttpResponse<T>> {
    let result: HttpResponse<T>;
    try {
      const response = await this.request({ url: `${this.base}${path}`, method: 'GET',
        headers: this.headers, proxy: 'always', ...extra });
      // Consumed response fields are checked by each public API schema below.
      result = response as HttpResponse<T>;
      this.assertCurrent();
    } catch (error) {
      this.assertCurrent();
      if (error instanceof MirrorSyncError) throw error;
      throw new MirrorSyncError('permission');
    }
    if (result.ok) return result;
    const envelope = result.data && typeof result.data === 'object' ? result.data as ProxyFailure : null;
    const code = result.headers['x-dash-proxy-error'] ?? envelope?.error?.code;
    const category = result.headers['x-plugin-request-error'];
    if (category) throw new MirrorSyncError(category === 'dependency_transport' ? 'unreachable'
      : category === 'authentication_required' || category === 'authorization_denied' ? 'permission' : 'response');
    if (code === 'upstream_unreachable' || code === 'dns_resolution_failed' || code === 'dependency_transport') {
      throw new MirrorSyncError('unreachable');
    }
    throw new MirrorSyncError(result.status === 401 || result.status === 403 ? 'permission' : 'response');
  }

  async owner(): Promise<string> {
    const { data } = await this.response<{ id: string }>('/users/me');
    if (!data || typeof data.id !== 'string' || !data.id) throw new MirrorSyncError('integrity');
    return data.id;
  }

  async scanAssets(filter: Record<string, unknown> = {}): Promise<ImmichAsset[]> {
    const assets = new Map<string, ImmichAsset>();
    const visited = new Set<string>();
    let cursor: string | null = null;
    do {
      const { data }: HttpResponse<AssetPage> = await this.response<AssetPage>('/search/metadata', { method: 'POST', body: {
        size: 1000, withExif: true, withPeople: true, withStacked: true,
        filter: { visibility: { in: ['timeline', 'archive'] }, trashedAt: { eq: null }, ...filter },
        orderBy: { field: 'fileCreatedAt', direction: 'asc' },
        ...(cursor ? { cursor } : {}),
      } });
      if (!data?.assets || !Array.isArray(data.assets.items)
        || !(data.assets.nextCursor === null || typeof data.assets.nextCursor === 'string')) {
        throw new MirrorSyncError('integrity');
      }
      for (const raw of data.assets.items) {
        const asset = parseImmichAsset(raw);
        const previous = assets.get(asset.id);
        if (previous && (previous.checksum !== asset.checksum || previous.updatedAt !== asset.updatedAt
          || previous.fileModifiedAt !== asset.fileModifiedAt || previous.isEdited !== asset.isEdited
          || previous.thumbhash !== asset.thumbhash)) {
          throw new MirrorSyncError('integrity');
        }
        assets.set(asset.id, asset);
      }
      cursor = data.assets.nextCursor;
      if (cursor !== null && (!cursor || visited.has(cursor))) throw new MirrorSyncError('integrity');
      if (cursor) visited.add(cursor);
    } while (cursor !== null);
    return [...assets.values()];
  }

  private async people(): Promise<SelectOption[]> {
    const people: SelectOption[] = [];
    let page = 1;
    for (;;) {
      const { data } = await this.response<PeoplePage>(`/people?withHidden=true&size=1000&page=${page}`);
      if (!data || !Array.isArray(data.people)) throw new MirrorSyncError('integrity');
      if (!data.people.every((person) => person && typeof person.id === 'string' && typeof person.name === 'string')) {
        throw new MirrorSyncError('integrity');
      }
      people.push(...data.people.map((person) => ({ value: person.id, label: person.name || person.id })));
      if (data.hasNextPage === false || (data.hasNextPage === undefined && data.people.length < 1000)) return people;
      if (!data.people.length) throw new MirrorSyncError('integrity');
      page += 1;
    }
  }

  async catalog(): Promise<MirrorCatalog> {
    const [{ data: albums }, { data: tags }, people] = await Promise.all([
      this.response<Album[]>('/albums'),
      this.response<Array<{ id: string; value: string }>>('/tags'), this.people(),
    ]);
    if (!Array.isArray(albums) || !Array.isArray(tags)) throw new MirrorSyncError('integrity');
    if (!albums.every((album) => album && typeof album.id === 'string' && typeof album.albumName === 'string')
      || !tags.every((tag) => tag && typeof tag.id === 'string' && typeof tag.value === 'string')) {
      throw new MirrorSyncError('integrity');
    }
    return { albums: albums.map((album) => ({ value: album.id, label: album.albumName })),
      people, tags: tags.map((tag) => ({ value: tag.id, label: tag.value })), memberships: {} };
  }

  /** Supported reverse membership query; album-info responses intentionally omit their assets. */
  async assetAlbums(id: string): Promise<string[]> {
    const { data } = await this.response<Album[]>(`/albums?assetId=${encodeURIComponent(id)}`);
    if (!Array.isArray(data) || !data.every((album) => album && typeof album.id === 'string')) {
      throw new MirrorSyncError('integrity');
    }
    return data.map((album) => album.id);
  }

  async assetOrNull(id: string, albumIds: string[]): Promise<ImmichAsset | null> {
    for (const albumId of [null, ...albumIds]) {
      const assets = await this.scanAssets({ id: { eq: id }, ...(albumId ? { albumIds: { any: [albumId] } } : {}) });
      if (assets.some((asset) => asset.id === id)) return this.asset(id);
    }
    return null;
  }

  /** Offset cursors are not snapshots: authoritative details also recover omitted surviving mirror IDs. */
  async hydrate(assets: ImmichAsset[], storedIds: string[], catalog: MirrorCatalog): Promise<ImmichAsset[]> {
    const scanned = new Map(assets.map((asset) => [asset.id, asset]));
    const hydrated: ImmichAsset[] = [];
    const ids = [...new Set([...scanned.keys(), ...storedIds])];
    // Eight in-flight metadata reads bound server load; settle a failed batch before releasing the sync lock.
    for (let offset = 0; offset < ids.length; offset += 8) {
      const batch = await Promise.allSettled(ids.slice(offset, offset + 8).map(async (id) => {
        const asset = scanned.has(id) ? await this.asset(id)
          : await this.assetOrNull(id, catalog.albums.map((album) => album.value));
        if (!asset) return null;
        const before = scanned.get(id);
        if (before && (before.checksum !== asset.checksum || before.updatedAt !== asset.updatedAt
          || before.fileModifiedAt !== asset.fileModifiedAt || before.isEdited !== asset.isEdited
          || before.thumbhash !== asset.thumbhash)) throw new MirrorSyncError('integrity');
        catalog.memberships[id] = await this.assetAlbums(id);
        return asset;
      }));
      for (const result of batch) {
        if (result.status === 'rejected') throw result.reason;
        if (result.value) hydrated.push(result.value);
      }
    }
    return hydrated;
  }

  async scanLibrary(catalog: MirrorCatalog, includedAlbums: readonly string[]): Promise<ImmichAsset[]> {
    const assets = new Map<string, ImmichAsset>();
    if (!includedAlbums.length) {
      for (const asset of await this.scanAssets()) assets.set(asset.id, asset);
    }
    // An include filter bounds the dataset; unrelated libraries cannot contribute matches.
    const albumIds = catalog.albums.filter((album) => !includedAlbums.length || includedAlbums.includes(album.value))
      .map((album) => album.value);
    for (const albumId of new Set(albumIds)) {
      for (const asset of await this.scanAssets({ albumIds: { any: [albumId] } })) assets.set(asset.id, asset);
    }
    return [...assets.values()];
  }

  async asset(id: string): Promise<ImmichAsset> {
    const { data } = await this.response<ImmichAsset>(`/assets/${encodeURIComponent(id)}`);
    const asset = parseImmichAsset(data);
    if (asset.id !== id) throw new MirrorSyncError('integrity');
    return asset;
  }

  async face(id: string): Promise<FaceBox | null> {
    const { data } = await this.response(`/faces?id=${encodeURIComponent(id)}`);
    return parseFaceBox(data);
  }

  async media(asset: ImmichAsset, quality: 'preview' | 'original'): Promise<Blob> {
    const endpoint = asset.type === 'VIDEO' ? 'video/playback'
      : quality === 'original' ? 'original?edited=true' : 'thumbnail?size=preview&edited=true';
    const { data } = await this.response<Blob>(`/assets/${encodeURIComponent(asset.id)}/${endpoint}`,
      { responseType: 'binary' });
    if (!(data instanceof Blob) || !data.size) throw new MirrorSyncError('integrity');
    // The playback API may label bytes octet-stream. Detect the actual container, never assume MP4.
    if (asset.type === 'VIDEO' && (!data.type || data.type === 'application/octet-stream')) {
      const header = new Uint8Array(await data.slice(0, 12).arrayBuffer());
      this.assertCurrent();
      const mp4 = header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70;
      const webm = header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3;
      if (!mp4 && !webm) throw new MirrorSyncError('integrity');
      return data.slice(0, data.size, mp4 ? 'video/mp4' : 'video/webm');
    }
    return data;
  }
}
