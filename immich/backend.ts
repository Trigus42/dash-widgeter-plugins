import type { HttpRequest, SettingOption } from '@/types';
import type { GuestWidgetContext, OptionsContext } from '@/sandbox/sdk';
import type {
  FaceBox,
  PhotoAsset,
  PhotoBackend,
  PhotoImageSize,
  PhotoMirror,
} from '@/sandbox/photoframe';
import { ImmichService, type ImmichTransport } from './api/service';
import { readImmichConfig } from './model/config';
import type { ImmichAsset } from './model/types';
import { ImmichMirror, MirrorSyncError, mirrorSource, readMirrorConfig, readMirrorOptions, readMirrorStatus } from './mirror/sync';
import { readMirrorCatalog } from './mirror/metadata';
import { MirrorStore, OFFLINE_PHOTOS_VOLUME } from './mirror/store';
import { cachedFaceBox } from './api/face-cache';

/**
 * The Immich photo-source backend: a thin adapter over {@link ImmichService}
 * that satisfies the shared photo-frame SDK's {@link PhotoBackend} contract.
 * The SDK engine owns the slideshow, caching, transitions and overlay; this
 * backend only knows how to list Immich assets and address their image bytes.
 */
export class ImmichBackend implements PhotoBackend {
  readonly preferredImageSize = 'original';
  private readonly service: ImmichService;
  private readonly configured: boolean;
  readonly mirror: PhotoMirror;
  private readonly source: string;

  constructor(private readonly context: GuestWidgetContext, rawConfig: Record<string, unknown>) {
    const config = readImmichConfig(rawConfig);
    this.source = mirrorSource(rawConfig);
    this.configured = this.source !== '' && config.apiKey !== '';
    const transport: ImmichTransport = { request: (req) => context.http(req) };
    this.service = new ImmichService(transport, config);
    const offline = new ImmichMirror(context, rawConfig);
    const policy = readMirrorConfig(rawConfig);
    const { apiKey: _apiKey, ...download } = policy.download;
    this.mirror = {
      enabled: policy.enabled,
      warnOffline: rawConfig.mirrorWarnOffline !== false,
      policyKey: JSON.stringify({ ...policy, download }),
      readAssets: () => offline.readAssets(),
      sync: async (signal) => {
        try {
          await offline.sync(signal);
          return { error: null, unreachable: false };
        } catch (error) {
          if (signal?.aborted) return { error: null, unreachable: false };
          return { error: error instanceof MirrorSyncError ? error.message : 'Offline mirror synchronization failed',
            unreachable: error instanceof MirrorSyncError && error.kind === 'unreachable' };
        }
      },
    };
  }

  isConfigured(): boolean {
    return this.configured;
  }

  poolCacheKey(): string {
    return this.service.poolCacheKey();
  }
  isUnreachable(error: unknown): boolean {
    return error instanceof MirrorSyncError && error.kind === 'unreachable';
  }


  async fetchAssets(count: number): Promise<PhotoAsset[]> {
    const assets = await this.service.fetchAssets(count);
    return assets.map((asset) => ({ ...asset,
      imageCacheKey: `${this.source}:${asset.id}:edited-image-v2:${JSON.stringify([asset.checksum, asset.updatedAt,
        asset.fileModifiedAt, asset.thumbhash, asset.isEdited])}`,
      ...(asset.type.toUpperCase() === 'VIDEO' ? { directUrl: this.service.videoUrl(asset.id) } : {}),
    }));
  }

  imageRequest(asset: PhotoAsset, size: PhotoImageSize): HttpRequest {
    return this.service.imageRequest(asset.id, size);
  }

  fetchFaceBox(asset: PhotoAsset): Promise<FaceBox | null> {
    if (asset.retainedVolume !== undefined) return Promise.resolve(asset.face ?? null);
    return cachedFaceBox(this.context, this.source, asset, () => this.service.fetchFaceBox(asset.id));
  }

  async enrichAsset(asset: PhotoAsset): Promise<void> {
    if (asset.retainedVolume !== undefined) return;
    const immichAsset = asset as ImmichAsset;
    if (immichAsset.albumName) return;
    const albums = await this.service.fetchAssetAlbums(asset.id);
    if (albums.length > 0) immichAsset.albumName = albums.join(', ');
  }
}

/**
 * Dynamic option loader for the album/person/tag multiselects, running in the
 * plugin sandbox. Uses the server URL + API key already entered in the same
 * settings form (routed through the host HTTP capability) to query live lists so
 * users pick real entities instead of pasting UUIDs.
 */
export async function loadImmichOptions(
  context: OptionsContext,
  fieldKey: string,
  rawConfig: Record<string, unknown>,
): Promise<SettingOption[]> {
  const config = readImmichConfig(rawConfig);
  const source = mirrorSource(rawConfig);
  const store = source ? new MirrorStore(await context.volume.database.retained(OFFLINE_PHOTOS_VOLUME)) : null;
  if (fieldKey === 'mirrorStatus') {
    const status = store ? await readMirrorStatus(store, source)
      : { phase: 'idle' as const, matching: 0, targeted: 0, downloaded: 0, bytes: 0, syncedAt: null };
    const percent = status.targeted > 0 ? Math.min(100, Math.floor(status.downloaded / status.targeted * 100)) : 0;
    return [
      { label: 'Status', value: status.phase === 'scanning' ? 'Scanning media'
        : status.phase === 'downloading' ? 'Downloading media' : status.syncedAt ? 'Synchronized' : 'Not synchronized' },
      { label: 'Matching media', value: status.phase === 'scanning' ? 'Scanning media' : String(status.matching) },
      { label: 'Downloaded / targeted', value: status.phase === 'scanning' ? 'Waiting for scan'
        : `${status.downloaded} / ${status.targeted} (${percent}%)` },
      { label: 'Stored media', value: `${(status.bytes / 1024 ** 2).toFixed(1)} MB` },
      { label: 'Last synchronization', value: status.syncedAt ? new Date(status.syncedAt).toLocaleString() : 'Not synchronized' },
    ];
  }
  if (!source || !store) throw new Error('Enter the server URL first.');
  const catalog = await readMirrorCatalog(store, source);
  const service = new ImmichService({ request: (req) => context.http(req) }, config);
  if ((fieldKey === 'albums' || fieldKey === 'mirrorAlbums') && config.apiKey) {
    try {
      return await service.listAlbums();
    } catch (error) {
      if (!catalog) throw error;
      return catalog.albums;
    }
  }
  if (catalog) return readMirrorOptions(store, source, fieldKey);
  if (!config.apiKey) throw new Error('Enter the API key first.');
  if (fieldKey === 'people' || fieldKey === 'mirrorPeople') return service.listPeople();
  return service.listTags();
}
