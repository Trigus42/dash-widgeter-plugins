import type { GuestWidgetContext } from '@/sandbox/sdk';
import type { AuthenticatedMessageHandler, DataMessage } from '@/core/cast/protocol/data-message';
import { applyReceivedQueueMutation } from './queue-application';
import type { ReceiverEntry } from './receiver-entry';
import type { ScreenSession } from './session-publication';
import type { ReceiverPlatformHandler } from './platform-handler';
import { importPlaylist } from './playlist-import';
import type { CastPlaylistImportResult } from '@/protocol/playlist-import';
import { createVideoTitleAddition } from './video-title-addition';
import { MAX_CAST_QUEUE_REVISION } from '@/cast-protocol';
import { buildFailureRecord } from '@/protocol/telemetry';

interface AuthenticatedSessionContext {
  state: ScreenSession['state'];
  connected: Set<ReceiverEntry>;
  telemetry: GuestWidgetContext['telemetry'];
  platform: ReceiverPlatformHandler;
  current: (entry: ReceiverEntry) => boolean;
  publish: (patch: Partial<ScreenSession['state']>) => void;
  advanceEpoch: () => number;
  revokeLivePresenter: () => void;
  resolvePlaylist: (source: string, requestId: string) => Promise<CastPlaylistImportResult>;
  cancelPlaylist: (requestId: string) => Promise<void>;
  resolveVideoTitle: GuestWidgetContext['resolveCastVideoTitle'];
  cancelVideoTitle: GuestWidgetContext['cancelCastVideoTitle'];
}

export function createAuthenticatedHandler(context: AuthenticatedSessionContext) {
  const { state, publish } = context;
  const broadcastQueue = (conflictEntry?: ReceiverEntry): void => {
    for (const entry of context.connected) if (context.current(entry)) entry.receiver?.send?.({ type: 'queue-snapshot', snapshot: state.queue, conflict: entry === conflictEntry, pairingVisible: state.pairingVisible });
  };
  const adding = createVideoTitleAddition({ ...context,
    commit: (entry, mutation, send) => handler(entry)({ type: 'queue-mutation', mutation }, send) });
  let importing: { entry: ReceiverEntry; id: string; revision: number; send: (message: DataMessage) => void } | undefined;
  const cancelImport = (): void => {
    const current = importing;
    if (!current) return;
    importing = undefined;
    void context.cancelPlaylist(current.id).catch((cause: unknown) => context.telemetry.failure({ operation: 'cast.queue.import.cancel', category: 'dependency_transport', cause }));
  };
  const handler = (entry: ReceiverEntry): AuthenticatedMessageHandler => (message, send) => {
    if (!context.current(entry)) return;
    if (message.type === 'platform-request') {
      const receiver = entry.receiver;
      context.platform.enqueue(entry, message, send, () => context.current(entry) && entry.connected && entry.receiver === receiver);
      return;
    }
    if (message.type === 'pair-display-request') {
      publish({ pairingVisible: message.visible, pairingReveal: message.visible ? state.pairingReveal + 1 : state.pairingReveal });
      broadcastQueue();
      return;
    }
    if (adding.begin(entry, message.mutation, send)) return;
    if (message.mutation.type === 'queue-import') {
      const mutation = message.mutation;
      if (importing || mutation.expectedRevision !== state.queue.revision || state.queue.revision >= MAX_CAST_QUEUE_REVISION) {
        send({ type: 'queue-snapshot', snapshot: state.queue, conflict: true, pairingVisible: state.pairingVisible }); return;
      }
      const operation = { entry, send, id: mutation.item.id, revision: mutation.expectedRevision };
      importing = operation;
      adding.conflict(state.queue);
      void context.resolvePlaylist(mutation.item.command.sourceUrl, operation.id).then((result) => {
        if (importing !== operation || !context.current(entry)) return;
        if (result.status === 'unavailable') {
          send({ type: 'queue-operation-error', revision: mutation.expectedRevision, category: result.category, correlationId: result.correlationId }); return;
        }
        if (result.status === 'cancelled' || mutation.expectedRevision !== state.queue.revision) {
          send({ type: 'queue-snapshot', snapshot: state.queue, conflict: true, pairingVisible: state.pairingVisible }); return;
        }
        state.queue = importPlaylist(state.queue, mutation.item, result.playlist);
        adding.conflict(state.queue); publish({ queue: state.queue }); broadcastQueue();
      }).catch((cause: unknown) => {
        if (importing !== operation || !context.current(entry)) return;
        const correlationId = crypto.randomUUID();
        context.telemetry.ingest(buildFailureRecord({ scope: 'cast-receiver', operation: 'cast.queue.import.transport', category: 'dependency_transport', error: cause, correlationId }));
        send({ type: 'queue-operation-error', revision: mutation.expectedRevision, category: 'dependency_transport', correlationId });
      }).finally(() => { if (importing === operation) importing = undefined; });
      return;
    }
    const next = applyReceivedQueueMutation(state.queue, message.mutation, context.telemetry);
    if (!next) { send({ type: 'queue-snapshot', snapshot: state.queue, conflict: true, pairingVisible: state.pairingVisible }); return; }
    if (importing && context.current(importing.entry)) importing.send({ type: 'queue-snapshot', snapshot: next, conflict: true, pairingVisible: state.pairingVisible });
    cancelImport(); adding.conflict(next); state.queue = next;
    const current = next.items.find((item) => item.id === next.currentItemId);
    const sourceChanged = Boolean(current && (state.command?.sourceKind !== current.command.sourceKind || state.command.sourceUrl !== current.command.sourceUrl));
    const command = current ? { ...current.command, outputMode: next.outputMode } : null;
    if (current && sourceChanged) {
      const epoch = context.advanceEpoch(); entry.epochOffset = epoch - entry.state.presentationEpoch;
      context.revokeLivePresenter();
      publish({ queue: next, command, stream: null, presentationEpoch: epoch, status: 'casting' });
    } else if (!current && next.currentItemId === null && state.command && next.items.length === 0) {
      const epoch = context.advanceEpoch();
      context.revokeLivePresenter();
      publish({ queue: next, command: null, stream: null, presentationEpoch: epoch, status: context.connected.size ? 'paired' : 'disconnected' });
    } else publish({ queue: next, ...(command ? { command } : {}) });
    broadcastQueue();
  };
  return Object.assign(handler, { retire(entry: ReceiverEntry): void { if (importing?.entry === entry) cancelImport(); adding.retire(entry); },
    dispose(): void { cancelImport(); adding.dispose(); } });
}
