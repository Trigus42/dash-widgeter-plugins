import { describe, expect, it, vi } from 'vitest';
import { createCastQueueSnapshot } from '@/cast-protocol';
import type { ReceiverEntry } from './receiver-entry';
import { createQueueCompletion } from './queue-completion';
const first = { id: 'abcdefghijklmnop', command: { sourceKind: 'youtube' as const, sourceUrl: 'https://www.youtube.com/watch?v=Fsd1Olh0Az4', muted: false, outputMode: 'audio-video' as const } };
const second = { ...first, id: 'ponmlkjihgfedcba', command: { ...first.command, sourceUrl: 'https://www.youtube.com/watch?v=1EQGOmvUcns' } };
describe('flat queue natural advancement', () => {
  it('advances once after the actual current source ends and never wraps at queue end', () => {
    let queue = { ...createCastQueueSnapshot(true), items: [first, second], currentItemId: first.id };
    const entry = { trusted: true, retired: false, receiver: { send: vi.fn() } } as unknown as ReceiverEntry;
    const apply = vi.fn(); const completion = createQueueCompletion(() => queue, new Set([entry]), () => apply);
    completion(first.id); completion(first.id);
    expect(apply).toHaveBeenCalledOnce(); expect(apply.mock.calls[0]?.[0]).toMatchObject({ mutation: { type: 'queue-play', itemId: second.id } });
    queue = { ...queue, currentItemId: second.id }; completion(second.id);
    expect(apply).toHaveBeenCalledOnce();
  });
  it('processes an ended track after a trusted controller reconnects', () => {
    const queue = { ...createCastQueueSnapshot(true), items: [first, second], currentItemId: first.id };
    const connected = new Set<ReceiverEntry>(); const apply = vi.fn();
    const completion = createQueueCompletion(() => queue, connected, () => apply);
    completion(first.id); expect(apply).not.toHaveBeenCalled();
    connected.add({ trusted: true, receiver: { send: vi.fn() } } as unknown as ReceiverEntry);
    completion(first.id); expect(apply).toHaveBeenCalledOnce();
  });
  it('does not advance for an obsolete source, disabled autoplay, or untrusted connection', () => {
    let queue = { ...createCastQueueSnapshot(), items: [first, second], currentItemId: first.id };
    const apply = vi.fn(); const completion = createQueueCompletion(() => queue, new Set(), () => apply);
    completion(first.id); queue = { ...queue, autoplay: true };
    completion(second.id); completion(first.id);
    expect(apply).not.toHaveBeenCalled();
  });
});
