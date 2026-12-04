export type MirrorFailureKind = 'unreachable' | 'permission' | 'storage' | 'integrity' | 'response' | 'canceled';

/** Safe to disclose; never contains upstream bodies, credentials or URLs. */
export class MirrorSyncError extends Error {
  constructor(readonly kind: MirrorFailureKind) {
    super(`Immich mirror sync failed (${kind})`);
    this.name = 'MirrorSyncError';
  }
}
