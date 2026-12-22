import type { GuestWidgetContext } from '@/sandbox/sdk';
import type { DataMessage } from '@/core/cast/protocol/data-message';
import { applyCastQueueMutation, MAX_CAST_QUEUE_ITEMS, MAX_CAST_QUEUE_REVISION, type CastQueueMutation, type CastQueueSnapshot } from '@/cast-protocol';
import { youtubeVideoId } from '@/protocol/playlist-import';
import type { ReceiverEntry } from './receiver-entry';
import type { ScreenSession } from './session-publication';

interface AdditionContext {
  state: ScreenSession['state'];
  current: (entry: ReceiverEntry) => boolean;
  telemetry: GuestWidgetContext['telemetry'];
  resolveVideoTitle: GuestWidgetContext['resolveCastVideoTitle'];
  cancelVideoTitle: GuestWidgetContext['cancelCastVideoTitle'];
  commit: (entry: ReceiverEntry, mutation: CastQueueMutation, send: (message: DataMessage) => void) => void;
}
type Addition = { entry: ReceiverEntry; mutation: Extract<CastQueueMutation, { type: 'queue-add' }>; id: string;
  timer: number; send: (message: DataMessage) => void };

/** Metadata never holds the queue: an intervening edit invalidates the pending add. */
export function createVideoTitleAddition(context: AdditionContext) {
  let pending: Addition | undefined;
  let committing: CastQueueMutation | undefined;
  const snapshot = (operation: Addition, queue = context.state.queue): void => {
    if (context.current(operation.entry)) operation.send({ type: 'queue-snapshot', snapshot: queue, conflict: true, pairingVisible: context.state.pairingVisible });
  };
  const cancel = (): void => {
    const operation = pending;
    if (!operation) return;
    pending = undefined; clearTimeout(operation.timer);
    void context.cancelVideoTitle(operation.id).catch((cause: unknown) => context.telemetry.failure({
      operation: 'cast.queue.video-title.cancel', category: 'dependency_transport', cause }));
  };
  const finish = (operation: Addition, title?: string): void => {
    if (pending !== operation || !context.current(operation.entry)) return;
    pending = undefined; clearTimeout(operation.timer);
    if (operation.mutation.expectedRevision !== context.state.queue.revision) { snapshot(operation); return; }
    let mutation = title ? { ...operation.mutation, item: { ...operation.mutation.item, title } } : operation.mutation;
    if (title && !applyCastQueueMutation(context.state.queue, mutation)) {
      context.telemetry.failure({ operation: 'cast.queue.video-title', category: 'capacity_exceeded',
        cause: new Error('Video title metadata exceeds queue transport capacity'), attributes: { sourceKind: 'youtube', stage: 'metadata.apply' } });
      mutation = operation.mutation;
    }
    committing = mutation;
    try { context.commit(operation.entry, mutation, operation.send); } finally { committing = undefined; }
  };
  return {
    begin(entry: ReceiverEntry, mutation: CastQueueMutation, send: Addition['send']): boolean {
      if (mutation === committing || mutation.type !== 'queue-add' || mutation.item.command.sourceKind !== 'youtube'
        || mutation.item.title !== undefined && mutation.item.title !== '' || !youtubeVideoId(mutation.item.command.sourceUrl)) return false;
      const queue = context.state.queue;
      if (pending || mutation.expectedRevision !== queue.revision || queue.revision >= MAX_CAST_QUEUE_REVISION
        || queue.items.length >= MAX_CAST_QUEUE_ITEMS || queue.items.some((item) => item.id === mutation.item.id)) {
        send({ type: 'queue-snapshot', snapshot: queue, conflict: true, pairingVisible: context.state.pairingVisible }); return true;
      }
      const operation: Addition = { entry, mutation, send, id: crypto.randomUUID().replaceAll('-', ''), timer: window.setTimeout(() => {
        if (pending !== operation || !context.current(entry)) return;
        context.telemetry.failure({ operation: 'cast.queue.video-title', category: 'dependency_transport',
          cause: new Error('Video title metadata deadline exceeded'), attributes: { sourceKind: 'youtube', stage: 'metadata.read' } });
        cancel();
        if (!context.current(entry)) return;
        if (mutation.expectedRevision !== context.state.queue.revision) { snapshot(operation); return; }
        committing = mutation;
        try { context.commit(entry, mutation, send); } finally { committing = undefined; }
      }, 12_000) };
      pending = operation;
      void Promise.resolve().then(() => pending === operation && context.current(entry)
        ? context.resolveVideoTitle(mutation.item.command.sourceUrl, operation.id) : undefined).then((result) => {
        if (!result) return;
        if (result.status === 'cancelled') { if (pending === operation) { snapshot(operation); cancel(); } return; }
        finish(operation, result.status === 'resolved' ? result.title : undefined);
      }).catch((cause: unknown) => {
        if (pending !== operation || !context.current(entry)) return;
        context.telemetry.failure({ operation: 'cast.queue.video-title', category: 'dependency_transport', cause,
          attributes: { sourceKind: 'youtube', stage: 'metadata.rpc' } });
        finish(operation);
      });
      return true;
    },
    conflict(queue: CastQueueSnapshot): void { if (pending) { snapshot(pending, queue); cancel(); } },
    retire(entry: ReceiverEntry): void { if (pending?.entry === entry) cancel(); },
    dispose: cancel,
  };
}
