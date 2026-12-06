import type { DataSnapshot, DataSubscription, GuestWidgetContext } from '@/sandbox/sdk';
import type { FaceBox, PhotoAsset } from '@/sandbox/photoframe';

const FACE_STALE_MS = 5 * 60 * 1000;

/** One-shot subscriptions reuse host caching, deduplication, credential isolation and retries. */
export function cachedFaceBox(
  context: GuestWidgetContext,
  source: string,
  asset: PhotoAsset,
  fetcher: () => Promise<FaceBox | null>,
): Promise<FaceBox | null> {
  const result = Promise.withResolvers<FaceBox | null>();
  let subscription: DataSubscription<FaceBox | null> | undefined = undefined;
  let settled = false;
  const accept = (snapshot: DataSnapshot<FaceBox | null>): void => {
    if (settled || (snapshot.data === undefined && snapshot.error === null)) return;
    settled = true;
    if (snapshot.data !== undefined) result.resolve(snapshot.data);
    else result.reject(new Error(snapshot.error ?? 'Face metadata is unavailable'));
    subscription?.dispose();
  };
  subscription = context.useData<FaceBox | null>({
    key: ['immich-faces', source, asset.imageCacheKey ?? asset.id, JSON.stringify(asset.people ?? []),
      Math.floor(Date.now() / FACE_STALE_MS)],
    fetcher, onUpdate: accept, staleTimeMs: Infinity, gcTimeMs: FACE_STALE_MS,
    networkMode: 'always', persist: false, reportStatus: false,
  });
  // A synchronous cache hit can settle before useData returns its handle.
  if (settled) subscription.dispose();
  else accept(subscription.snapshot);
  return result.promise;
}
