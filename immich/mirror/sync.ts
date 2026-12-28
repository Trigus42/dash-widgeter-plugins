import type { SerializableValue, SettingOption } from '@/types';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import type { PhotoAsset } from '@/sandbox/photoframe';
import { ImmichMirrorService } from '../api/mirror-service';
import { readImmichConfig } from '../model/config';
import type { FaceBox, ImmichAsset, MirrorCatalog } from '../model/types';
import { mirrorSource, readMirrorConfig, type MirrorConfig } from './config';
import { MirrorSyncError } from './errors';
import { assetRevision, assetWithMemberships, limitAssets, matchesAssetFilters, memoryYears,
  mirroredValue, readMirroredValue } from './filters';
import { catalogValue, readMirrorCatalog, readMirrorOptions, readMirrorStatus,
  type ImmichMirrorStatus } from './metadata';
import { guardedVolume } from './lifecycle';
import { MirrorStore, OFFLINE_PHOTOS_VOLUME, mediaKey, type MirrorEntry } from './store';

export { mirrorSource, readMirrorConfig } from './config';
export { MirrorSyncError } from './errors';
export { readMirrorOptions, readMirrorStatus } from './metadata';
export { assetRevision, matchesAssetFilters, matchesEntityFilter, limitAssets, stableAssetOrder } from './filters';

interface PreparedMedia { revision: string; value: SerializableValue; bytes: number; blob: Blob | null }

/** Durable mirror operations only. The caller's shared TanStack queries own scheduling and retries. */
export class ImmichMirror {
  private readonly server: string;
  private currentSource: string;

  private readonly cancellation = new AbortController();

  cancel(): void { this.cancellation.abort(); }

  private assertCurrent(signal?: AbortSignal): void {
    if (this.cancellation.signal.aborted || signal?.aborted) throw new MirrorSyncError('canceled');
  }
  constructor(private readonly context: GuestWidgetContext, private readonly rawConfig: Record<string, unknown>) {
    this.server = mirrorSource(rawConfig);
    this.currentSource = this.server;
  }

  source(): string { return this.currentSource; }

  private async store(signal?: AbortSignal): Promise<MirrorStore> {
    this.assertCurrent(signal);
    const volume = await this.context.volume.database.retained(OFFLINE_PHOTOS_VOLUME);
    this.assertCurrent(signal);
    return new MirrorStore(guardedVolume(volume, () => this.assertCurrent(signal), signal));
  }

  async readAssets(signal?: AbortSignal): Promise<PhotoAsset[]> {
    this.assertCurrent(signal);
    if (!this.server) return [];
    const store = await this.store(signal);
    const [entries, catalog] = await Promise.all([
      store.list(this.currentSource), readMirrorCatalog(store, this.currentSource),
    ]);
    const display = readImmichConfig(this.rawConfig);
    const download = readMirrorConfig(this.rawConfig).download;
    const now = new Date();
    return entries.flatMap((entry) => {
      const asset = readMirroredValue(entry.value);
      if (!asset) return [];
      if (catalog) {
        asset.albumIds = catalog.memberships[asset.id] ?? [];
        asset.albumName = catalog.albums.filter((album) => asset.albumIds.includes(album.value)).map((album) => album.label).join(', ');
        asset.people = (asset.people ?? []).map((person) => ({ ...person,
          name: catalog.people.find((option) => option.value === person.id)?.label ?? person.name }));
        asset.tags = (asset.tags ?? []).map((tag) => ({ ...tag,
          name: catalog.tags.find((option) => option.value === tag.id)?.label ?? tag.name }));
      }
      if (!matchesAssetFilters(asset, download, now) || !matchesAssetFilters(asset, display, now)) return [];
      const years = display.poolMode === 'memories' ? memoryYears(asset, now) : 0;
      return [{ ...asset, ...(years ? { memoryTitle: `${years} year${years === 1 ? '' : 's'} ago` } : {}),
        retainedVolume: OFFLINE_PHOTOS_VOLUME, retainedKey: mediaKey(this.currentSource, entry.key) }];
    });
  }

  async options(fieldKey: string): Promise<SettingOption[]> {
    if (!this.server) return [];
    return readMirrorOptions(await this.store(), this.server, fieldKey);
  }

  async status(): Promise<ImmichMirrorStatus> {
    if (!this.server) return { phase: 'idle', matching: 0, targeted: 0, downloaded: 0, bytes: 0, syncedAt: null };
    return readMirrorStatus(await this.store(), this.server);
  }

  async sync(signal?: AbortSignal): Promise<PhotoAsset[]> {
    signal = signal ? AbortSignal.any([signal, this.cancellation.signal]) : this.cancellation.signal;
    this.assertCurrent(signal);
    const config = readMirrorConfig(this.rawConfig);
    if (!config.enabled || !this.server) return this.readAssets(signal);
    try {
      const volume = await this.context.volume.database.retained(OFFLINE_PHOTOS_VOLUME);
      this.assertCurrent(signal);
      const store = new MirrorStore(guardedVolume(volume, () => this.assertCurrent(signal), signal));
      return await store.volume.withLock(`sync:${this.server}`, async () => {
        try {
          await store.metadata.put(this.server, 'progress', { phase: 'scanning' });
          await this.synchronize(config, store, () => this.assertCurrent(signal));
          this.assertCurrent(signal);
          return await this.readAssets(signal);
        } finally {
          // Cleanup stays inside the lock, including cancellation, before a successor can publish progress.
          await new MirrorStore(volume).metadata.put(this.server, 'progress', { phase: 'idle' });
        }
      });
    } catch (error) {
      const failure = error instanceof MirrorSyncError ? error : new MirrorSyncError(
        error instanceof Error && error.name === 'StorageCapacityError' ? 'capacity' : 'storage');
      if (failure.kind !== 'canceled') this.context.telemetry.failure({ operation: 'immich.mirror.sync', publicMessage: failure.message });
      throw failure;
    }
  }

  private async synchronize(config: MirrorConfig, store: MirrorStore, assertCurrent: () => void): Promise<void> {
    const api = new ImmichMirrorService(async (request) => {
      assertCurrent();
      const result = await this.context.http(request);
      assertCurrent();
      return result;
    }, `${this.server}/api`, { 'x-api-key': config.download.apiKey, accept: 'application/json', 'content-type': 'application/json' }, assertCurrent);
    const owner = await api.owner();
    // Accounts are reconciliation metadata, never durable namespace boundaries.
    this.currentSource = this.server;
    const [catalog, entries] = await Promise.all([api.catalog(), store.list(this.currentSource)]);
    const assets = await api.scanLibrary(catalog, config.download.albums.include);
    const hydrated = await api.hydrate(assets, entries.map((entry) => entry.key), catalog);
    const now = new Date();
    const matching = hydrated.map((asset) => assetWithMemberships(asset, catalog))
      .filter((asset) => matchesAssetFilters(asset, config.download, now));
    const candidates = limitAssets(matching, config.mode, config.limit);
    const previousStatus = await store.metadata.get(this.currentSource, 'status');
    const syncedAt = previousStatus && typeof previousStatus === 'object' && !Array.isArray(previousStatus)
      && typeof previousStatus.syncedAt === 'number' ? previousStatus.syncedAt : null;
    // Only a fully hydrated, authoritative scan may change coverage or remove records.
    const allowed = new Set(candidates.map((asset) => asset.id));
    const outside = entries.filter((entry) => !allowed.has(entry.key)).map((entry) => entry.key);
    await store.reconcile(this.currentSource, {
      status: { matching: matching.length, targeted: candidates.length, syncedAt },
      catalog: catalogValue(catalog), owner: { id: owner },
    }, outside);
    await store.metadata.put(this.server, 'progress', { phase: 'downloading' });
    const retained = entries.filter((entry) => allowed.has(entry.key));
    const target = await this.downloadTargets(api, candidates, catalog, retained, config, store, assertCurrent);
    const obsolete = retained.filter((entry) => !target.has(entry.key)).map((entry) => entry.key);
    if (obsolete.length) await store.delete(this.currentSource, obsolete);
    await store.metadata.put(this.currentSource, 'status', {
      matching: matching.length, targeted: target.size, syncedAt: Date.now(),
    });
  }

  private async readFace(api: ImmichMirrorService, id: string): Promise<FaceBox | null> {
    try { return await api.face(id); }
    catch (error) {
      if (!(error instanceof MirrorSyncError) || error.kind === 'canceled') throw error;
      this.context.telemetry.failure({ operation: 'immich.mirror.face', cause: error,
        category: error.kind === 'permission' ? 'permission_denied'
          : error.kind === 'unreachable' ? 'dependency_transport' : 'dependency_response' });
      return null;
    }
  }

  private async prepareMedia(api: ImmichMirrorService, candidate: ImmichAsset, catalog: MirrorCatalog,
    previous: MirrorEntry | undefined, config: MirrorConfig, remaining: number): Promise<PreparedMedia | null> {
    const revision = assetRevision(candidate, config.quality);
    let blob: Blob | null = null;
    if (previous?.revision === revision) {
      if (previous.bytes > remaining) return null;
    } else {
      const before = await api.asset(candidate.id);
      if (assetRevision(before, config.quality) !== revision) throw new MirrorSyncError('integrity');
      blob = await api.media(before, config.quality);
      if (blob.size > remaining) return null;
    }
    const face = candidate.type === 'IMAGE' ? await this.readFace(api, candidate.id) : null;
    const after = await api.asset(candidate.id);
    if (assetRevision(after, config.quality) !== revision) throw new MirrorSyncError('integrity');
    return { revision, value: mirroredValue(assetWithMemberships(after, catalog), catalog, face),
      bytes: blob?.size ?? previous!.bytes, blob };
  }

  private async downloadConcurrency(config: MirrorConfig, assertCurrent: () => void): Promise<number> {
    assertCurrent();
    try {
      const budget = await this.context.resources.downloadBudget();
      assertCurrent();
      return config.mode === 'bytes' ? 1 : budget.adaptive ? budget.maxConcurrent : config.downloadConcurrency;
    } catch (error) {
      assertCurrent();
      if (error instanceof MirrorSyncError && error.kind === 'canceled') throw error;
      if (error instanceof Error && error.name === 'AbortError') throw new MirrorSyncError('canceled');
      this.context.telemetry.failure({ operation: 'immich.mirror.downloadBudget', category: 'internal', cause: error,
        publicMessage: 'Unable to sample download resources; continuing with one download at a time.' });
      return 1;
    }
  }

  private async downloadTargets(api: ImmichMirrorService, candidates: ImmichAsset[], catalog: MirrorCatalog,
    entries: MirrorEntry[], config: MirrorConfig, store: MirrorStore, assertCurrent: () => void): Promise<Set<string>> {
    const existing = new Map(entries.map((entry) => [entry.key, entry]));
    const target = new Set<string>();
    let bytes = 0;
    for (let offset = 0; offset < candidates.length;) {
      if (config.mode === 'bytes' && bytes === config.limit) break;
      const concurrency = await this.downloadConcurrency(config, assertCurrent);
      const batch = candidates.slice(offset, offset + concurrency);
      offset += batch.length;
      const remaining = config.mode === 'bytes' ? config.limit - bytes : Infinity;
      // Keep the synchronization lock until every in-flight request settles, even on failure.
      const prepared = await Promise.allSettled(batch.map((candidate) =>
        this.prepareMedia(api, candidate, catalog, existing.get(candidate.id), config, remaining)));
      for (const [index, result] of prepared.entries()) {
        if (result.status === 'rejected') throw result.reason;
        const media = result.value;
        if (!media) continue;
        const key = batch[index]!.id;
        const { revision, value, blob } = media;
        if (blob) await store.write({ source: this.currentSource, key, revision, value, blob });
        else if (JSON.stringify(existing.get(key)!.value) !== JSON.stringify(value)) {
          await store.update({ source: this.currentSource, key, revision, value });
        }
        bytes += media.bytes;
        target.add(key);
      }
    }
    return target;
  }

}
