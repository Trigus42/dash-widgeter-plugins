import type { MirrorEntry, SettingOption } from '@/types';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import type { PhotoAsset } from '@/sandbox/photoframe';
import { ImmichMirrorService } from '../api/mirror-service';
import { readImmichConfig } from '../model/config';
import type { ImmichAsset, MirrorCatalog } from '../model/types';
import { mirrorSource, readMirrorConfig, type MirrorConfig } from './config';
import { MirrorSyncError } from './errors';
import { assetRevision, assetWithMemberships, limitAssets, matchesAssetFilters, memoryYears,
  mirroredValue, readMirroredValue } from './filters';
import { catalogValue, readMirrorCatalog, readMirrorOptions, readMirrorStatus, resolvedMirrorSource,
  type ImmichMirrorStatus } from './metadata';
import { guardedMirror } from './lifecycle';

export { mirrorSource, readMirrorConfig } from './config';
export { MirrorSyncError } from './errors';
export { readMirrorOptions, readMirrorStatus } from './metadata';
export { assetRevision, matchesAssetFilters, matchesEntityFilter, limitAssets, stableAssetOrder } from './filters';
const MAX_MIRROR_BYTES = 10 * 1024 ** 3;

/** Durable mirror operations only. The caller's shared TanStack queries own scheduling and retries. */
export class ImmichMirror {
  private readonly server: string;
  private currentSource: string;

  private canceled = false;

  cancel(): void { this.canceled = true; }

  private assertCurrent(signal?: AbortSignal): void {
    if (this.canceled || signal?.aborted) throw new MirrorSyncError('canceled');
  }
  constructor(private readonly context: GuestWidgetContext, private readonly rawConfig: Record<string, unknown>) {
    this.server = mirrorSource(rawConfig);
    this.currentSource = this.server;
  }

  source(): string { return this.currentSource; }

  async readAssets(): Promise<PhotoAsset[]> {
    if (!this.server) return [];
    this.currentSource = await resolvedMirrorSource(this.context.mirror, this.server);
    const [entries, catalog] = await Promise.all([
      this.context.mirror.list(this.currentSource), readMirrorCatalog(this.context.mirror, this.currentSource),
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
        mirrorSource: this.currentSource, mirrorKey: entry.key }];
    });
  }

  async options(fieldKey: string): Promise<SettingOption[]> {
    if (!this.server) return [];
    this.currentSource = await resolvedMirrorSource(this.context.mirror, this.server);
    return readMirrorOptions(this.context.mirror, this.server, fieldKey);
  }

  async status(): Promise<ImmichMirrorStatus> {
    if (!this.server) return { matching: 0, targeted: 0, downloaded: 0, bytes: 0, syncedAt: null };
    this.currentSource = await resolvedMirrorSource(this.context.mirror, this.server);
    return readMirrorStatus(this.context.mirror, this.server);
  }

  async sync(signal?: AbortSignal): Promise<PhotoAsset[]> {
    this.assertCurrent(signal);
    const config = readMirrorConfig(this.rawConfig);
    if (!config.enabled || !this.server) return this.readAssets();
    const store = guardedMirror(this.context.mirror, () => this.assertCurrent(signal), signal);
    try {
      await this.synchronize(config, store, () => this.assertCurrent(signal));
      this.assertCurrent(signal);
      const assets = await this.readAssets();
      this.assertCurrent(signal);
      return assets;
    } catch (error) {
      const failure = error instanceof MirrorSyncError ? error : new MirrorSyncError('storage');
      if (failure.kind !== 'canceled') this.context.telemetry.failure({ operation: 'immich.mirror.sync', publicMessage: failure.message });
      throw failure;
    }
  }

  private async synchronize(config: MirrorConfig, store: GuestWidgetContext['mirror'], assertCurrent: () => void): Promise<void> {
    const api = new ImmichMirrorService(async (request) => {
      assertCurrent();
      const result = await this.context.http(request);
      assertCurrent();
      return result;
    }, `${this.server}/api`, { 'x-api-key': config.download.apiKey, accept: 'application/json', 'content-type': 'application/json' }, assertCurrent);
    const owner = await api.owner();
    this.currentSource = `${this.server}|owner=${encodeURIComponent(owner)}`;
    await store.metadata.put(this.server, 'owner', { id: owner });
    const [catalog, entries] = await Promise.all([api.catalog(), store.list(this.currentSource)]);
    const assets = await api.scanLibrary(catalog);
    const hydrated = await api.hydrate(assets, entries.map((entry) => entry.key), catalog);
    const now = new Date();
    const matching = hydrated.map((asset) => assetWithMemberships(asset, catalog))
      .filter((asset) => matchesAssetFilters(asset, config.download, now));
    const candidates = limitAssets(matching, config.mode, config.limit);
    const previousStatus = await store.metadata.get(this.currentSource, 'status');
    const syncedAt = previousStatus && typeof previousStatus === 'object' && !Array.isArray(previousStatus)
      && typeof previousStatus.syncedAt === 'number' ? previousStatus.syncedAt : null;
    await store.metadata.put(this.currentSource, 'status', {
      matching: matching.length, targeted: candidates.length, syncedAt,
    });
    // A complete scan establishes policy deletions; interrupted downloads retain still-targeted revisions.
    await store.metadata.put(this.currentSource, 'catalog', catalogValue(catalog));
    const allowed = new Set(candidates.map((asset) => asset.id));
    const outside = entries.filter((entry) => !allowed.has(entry.key)).map((entry) => entry.key);
    if (outside.length) await store.delete(this.currentSource, outside);
    const retained = entries.filter((entry) => allowed.has(entry.key));
    const target = await this.downloadTargets(api, candidates, catalog, retained, config, store);
    const obsolete = retained.filter((entry) => !target.has(entry.key)).map((entry) => entry.key);
    if (obsolete.length) await store.delete(this.currentSource, obsolete);
    await store.metadata.put(this.currentSource, 'status', {
      matching: matching.length, targeted: target.size, syncedAt: Date.now(),
    });
  }

  private async downloadTargets(api: ImmichMirrorService, candidates: ImmichAsset[], catalog: MirrorCatalog,
    entries: MirrorEntry[], config: MirrorConfig, store: GuestWidgetContext['mirror']): Promise<Set<string>> {
    const existing = new Map(entries.map((entry) => [entry.key, entry]));
    const priority = new Map(candidates.map((asset, index) => [asset.id, index]));
    const target = new Set<string>();
    let bytes = 0;
    let durableBytes = entries.reduce((total, entry) => total + entry.bytes, 0);
    const maxBytes = config.mode === 'bytes' ? config.limit : MAX_MIRROR_BYTES;
    for (const candidate of candidates) {
      if (config.mode === 'bytes' && bytes === maxBytes) break;
      const revision = assetRevision(candidate, config.quality);
      const previous = existing.get(candidate.id);
      if (previous?.revision === revision) {
        if (config.mode === 'bytes' && bytes + previous.bytes > maxBytes) continue;
        const face = candidate.type === 'IMAGE' ? await api.face(candidate.id) : null;
        const after = await api.asset(candidate.id);
        if (assetRevision(after, config.quality) !== revision) throw new MirrorSyncError('integrity');
        const value = mirroredValue(assetWithMemberships(after, catalog), catalog, face);
        if (JSON.stringify(previous.value) !== JSON.stringify(value)) {
          await store.update({ source: this.currentSource, key: candidate.id, revision, value });
        }
        bytes += previous.bytes;
        target.add(candidate.id);
        continue;
      }
      const before = await api.asset(candidate.id);
      if (assetRevision(before, config.quality) !== revision) throw new MirrorSyncError('integrity');
      const blob = await api.media(before, config.quality);
      if (config.mode === 'bytes' && bytes + blob.size > maxBytes) continue;
      const face = before.type === 'IMAGE' ? await api.face(candidate.id) : null;
      const after = await api.asset(candidate.id);
      if (assetRevision(after, config.quality) !== revision) throw new MirrorSyncError('integrity');
      const replacementBytes = blob.size - (existing.get(candidate.id)?.bytes ?? 0);
      if (config.mode === 'bytes') durableBytes -= await this.releaseDisplaced(existing, target, priority,
        candidate.id, durableBytes + replacementBytes, maxBytes, store);
      const value = mirroredValue(assetWithMemberships(after, catalog), catalog, face);
      await store.write({ source: this.currentSource, key: candidate.id, revision, value, blob, maxBytes });
      existing.set(candidate.id, { key: candidate.id, revision, value, bytes: blob.size });
      durableBytes += replacementBytes;
      bytes += blob.size;
      target.add(candidate.id);
    }
    return target;
  }

  private async releaseDisplaced(existing: Map<string, MirrorEntry>, selected: Set<string>, priority: Map<string, number>,
    key: string, aggregate: number, maxBytes: number, store: GuestWidgetContext['mirror']): Promise<number> {
    if (aggregate <= maxBytes) return 0;
    let released = 0;
    const displaced = [...existing.values()].filter((entry) => entry.key !== key && !selected.has(entry.key))
      .sort((left, right) => (priority.get(right.key) ?? Infinity) - (priority.get(left.key) ?? Infinity));
    const keys: string[] = [];
    for (const entry of displaced) {
      keys.push(entry.key);
      aggregate -= entry.bytes;
      released += entry.bytes;
      if (aggregate <= maxBytes) break;
    }
    if (!keys.length) return 0;
    // Only verified higher-priority bytes reserve space; never delete the revision being replaced.
    await store.delete(this.currentSource, keys);
    for (const displacedKey of keys) existing.delete(displacedKey);
    return released;
  }
}
