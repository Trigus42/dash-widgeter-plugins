import type { CastQueueSnapshot } from '@/cast-protocol';
import type { ReceiverEntry } from './receiver-entry';
import type { AuthenticatedMessageHandler } from '@/core/cast/protocol/data-message';

export function createQueueCompletion(getQueue: () => CastQueueSnapshot, connected: Set<ReceiverEntry>, handler: (entry: ReceiverEntry) => AuthenticatedMessageHandler) {
  let observed: string | undefined;
  return (endedItemId: unknown): void => {
    if (typeof endedItemId !== 'string') { observed = undefined; return; }
    const queue = getQueue();
    const current = queue.items.find((item) => item.id === queue.currentItemId);
    if (!current || !queue.autoplay || endedItemId === observed || current.id !== endedItemId) return;
    const next = queue.items[queue.items.indexOf(current) + 1];
    const entry = [...connected].find((candidate) => !candidate.retired && candidate.trusted);
    if (next && entry) {
      handler(entry)({ type: 'queue-mutation', mutation: { type: 'queue-play', itemId: next.id, expectedRevision: queue.revision } }, (message) => entry.receiver?.send(message));
      observed = endedItemId;
    }
  };
}
