export type MirrorFailureKind = 'unreachable' | 'permission' | 'storage' | 'capacity' | 'integrity' | 'response' | 'canceled';

/** Safe to disclose; never contains upstream bodies, credentials or URLs. */
export class MirrorSyncError extends Error {
  constructor(readonly kind: MirrorFailureKind) {
    super(kind === 'capacity' ? 'Storage is full. Free space or reduce downloads, then retry.' : `Immich mirror sync failed (${kind})`);
    this.name = 'MirrorSyncError';
  }
}
