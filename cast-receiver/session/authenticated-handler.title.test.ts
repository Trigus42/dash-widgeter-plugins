import { describe, expect, it, vi } from 'vitest';
import { applyCastQueueMutation, createCastQueueSnapshot, MAX_CAST_QUEUE_BYTES, MAX_CAST_QUEUE_ITEM_BYTES,
  parseCastQueueItem, type CastQueueItem, type CastQueueMutation } from '@/cast-protocol';
import type { CastVideoTitleResult } from '@/protocol/playlist-import';
import type { ReceiverEntry } from './receiver-entry';
import type { ScreenSession } from './session-publication';
import type { ReceiverPlatformHandler } from './platform-handler';
import { createAuthenticatedHandler } from './authenticated-handler';
const item: CastQueueItem = { id: 'abcdefghijklmnop', title: '', command: { sourceKind: 'youtube',
  sourceUrl: 'https://www.youtube.com/watch?v=Fsd1Olh0Az4', muted: false, outputMode: 'audio-video' } };
function setup() {
  const result = Promise.withResolvers<CastVideoTitleResult>(); let active = true;
  const send = vi.fn(); const otherSend = vi.fn();
  const entry = { receiver: { send }, trusted: true } as unknown as ReceiverEntry;
  const other = { receiver: { send: otherSend }, trusted: true } as unknown as ReceiverEntry;
  const state = { queue: createCastQueueSnapshot(), command: null, pairingVisible: false } as ScreenSession['state'];
  const failure = vi.fn(); const publish = vi.fn(); const cancelVideoTitle = vi.fn(async () => {});
  const resolveVideoTitle = vi.fn(() => result.promise); const resolvePlaylist = vi.fn();
  const owner = createAuthenticatedHandler({ state, connected: new Set([entry, other]), telemetry: { failure } as never,
    platform: {} as ReceiverPlatformHandler, current: (candidate) => candidate !== entry || active, publish, advanceEpoch: () => 1,
    revokeLivePresenter: vi.fn(), resolvePlaylist, cancelPlaylist: vi.fn(async () => {}), resolveVideoTitle, cancelVideoTitle });
  const mutate = (mutation: CastQueueMutation, target = entry) => owner(target)({ type: 'queue-mutation', mutation }, target === entry ? send : otherSend);
  return { result, send, otherSend, entry, state, failure, publish, owner, mutate, resolveVideoTitle, cancelVideoTitle, resolvePlaylist,
    retire: () => { active = false; owner.retire(entry); } };
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
describe('authenticated individual YouTube title additions', () => {
  it('broadcasts the receiver-authoritative enriched inert item to every sender', async () => {
    const ctx = setup(); ctx.mutate({ type: 'queue-add', item, expectedRevision: 0 });
    expect(ctx.state.queue.items).toEqual([]); ctx.result.resolve({ status: 'resolved', title: 'Video title' }); await flush();
    expect(ctx.state.queue).toMatchObject({ revision: 1, currentItemId: null, items: [{ ...item, title: 'Video title' }] });
    expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'queue-snapshot', snapshot: ctx.state.queue, conflict: false }));
    expect(ctx.otherSend).toHaveBeenCalledWith(expect.objectContaining({ snapshot: ctx.state.queue }));
    expect(ctx.state.command).toBeNull(); expect(ctx.resolvePlaylist).not.toHaveBeenCalled();
  });
  it('adds the original item when title enrichment crosses the individual transport byte limit', async () => {
    const ctx = setup(); const encoder = new TextEncoder();
    const source = item.command.sourceUrl + '&padding=' + '界'.repeat(4900);
    const untitled = { ...item, command: { ...item.command, sourceUrl: source } };
    untitled.command.sourceUrl += 'x'.repeat(MAX_CAST_QUEUE_ITEM_BYTES - 100 - encoder.encode(JSON.stringify(untitled)).byteLength);
    const mutation = { type: 'queue-add' as const, item: untitled, expectedRevision: 0 };
    expect(parseCastQueueItem(untitled)).not.toBeNull(); expect(applyCastQueueMutation(ctx.state.queue, mutation)).not.toBeNull();
    expect(applyCastQueueMutation(ctx.state.queue, { ...mutation, item: { ...untitled, title: 'a'.repeat(200) } })).toBeNull();
    ctx.mutate(mutation); ctx.result.resolve({ status: 'resolved', title: 'a'.repeat(200) }); await flush();
    expect(ctx.state.queue.revision).toBe(1); expect(ctx.state.queue.items).toEqual([untitled]);
    expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ conflict: false, snapshot: ctx.state.queue }));
  });
  it('adds the original item when title enrichment crosses total queue capacity', async () => {
    const ctx = setup(); const encoder = new TextEncoder();
    const filler = { id: '0000000000000000', command: { ...item.command, sourceKind: 'website' as const, sourceUrl: 'https://example.test/' + '界'.repeat(4800) } };
    const empty = createCastQueueSnapshot(); const envelopeBytes = encoder.encode(JSON.stringify(empty)).byteLength;
    const addedBytes = encoder.encode(JSON.stringify(item)).byteLength + 1;
    const target = MAX_CAST_QUEUE_BYTES - addedBytes - 50;
    const fillerBytes = encoder.encode(JSON.stringify(filler)).byteLength + 1;
    const count = Math.floor((target - envelopeBytes) / fillerBytes);
    const items = Array.from({ length: count }, (_, index) => ({ ...filler, id: String(index).padStart(16, '0') }));
    const last = { ...filler, id: '9999999999999999', command: { ...filler.command, sourceUrl: 'https://example.test/' } };
    const remaining = target - encoder.encode(JSON.stringify({ ...empty, items: [...items, last] })).byteLength;
    last.command.sourceUrl += '界'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3);
    ctx.state.queue = { ...empty, items: [...items, last] };
    const mutation = { type: 'queue-add' as const, item, expectedRevision: 0 };
    expect(parseCastQueueItem(last)).not.toBeNull(); expect(applyCastQueueMutation(ctx.state.queue, mutation)).not.toBeNull();
    expect(applyCastQueueMutation(ctx.state.queue, { ...mutation, item: { ...item, title: 'a'.repeat(200) } })).toBeNull();
    ctx.mutate(mutation); ctx.result.resolve({ status: 'resolved', title: 'a'.repeat(200) }); await flush();
    expect(ctx.state.queue.revision).toBe(1); expect(ctx.state.queue.items.at(-1)).toEqual(item);
    expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ conflict: false, snapshot: ctx.state.queue }));
  });
  it.each(['My custom title', ' '])('never looks up or alters an explicit title %j', (title) => {
    const ctx = setup(); ctx.mutate({ type: 'queue-add', item: { ...item, title }, expectedRevision: 0 });
    expect(ctx.state.queue.items[0]?.title).toBe(title); expect(ctx.state.queue.revision).toBe(1); expect(ctx.resolveVideoTitle).not.toHaveBeenCalled();
  });
  it('enriches an omitted title and retains a normal URL fallback on metadata failure', async () => {
    const ctx = setup(); const { title: _title, ...untitled } = item; ctx.mutate({ type: 'queue-add', item: untitled, expectedRevision: 0 });
    ctx.result.resolve({ status: 'unavailable', category: 'dependency_response', correlationId: crypto.randomUUID() }); await flush();
    expect(ctx.state.queue.items).toEqual([untitled]); expect(ctx.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'queue-operation-error' }));
    expect(ctx.failure).not.toHaveBeenCalled();
  });
  it('preserves a normal add and records an unexpected RPC rejection without disclosing its cause', async () => {
    const ctx = setup(); ctx.mutate({ type: 'queue-add', item, expectedRevision: 0 }); const cause = new Error('transport unavailable');
    ctx.result.reject(cause); await flush(); expect(ctx.state.queue.items).toEqual([item]);
    expect(ctx.failure).toHaveBeenCalledWith(expect.objectContaining({ operation: 'cast.queue.video-title', category: 'dependency_transport', cause }));
    expect(JSON.stringify(ctx.send.mock.calls)).not.toContain(cause.message);
  });
  it('does not block unrelated queue changes or commit an obsolete add after a conflict', async () => {
    const ctx = setup(); ctx.mutate({ type: 'queue-add', item, expectedRevision: 0 }); await flush();
    ctx.mutate({ type: 'queue-autoplay', autoplay: true, expectedRevision: 0 });
    expect(ctx.state.queue).toMatchObject({ revision: 1, autoplay: true, items: [] }); expect(ctx.cancelVideoTitle).toHaveBeenCalledOnce();
    expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'queue-snapshot', conflict: true, snapshot: ctx.state.queue }));
    ctx.result.resolve({ status: 'resolved', title: 'Obsolete' }); await flush(); expect(ctx.state.queue.items).toEqual([]);
  });
  it('rejects stale revisions without lookup and never resurrects a retired sender or disposed session', async () => {
    const stale = setup(); stale.mutate({ type: 'queue-add', item, expectedRevision: 1 }); expect(stale.resolveVideoTitle).not.toHaveBeenCalled();
    const ctx = setup(); ctx.mutate({ type: 'queue-add', item, expectedRevision: 0 }); await flush(); ctx.retire();
    ctx.result.resolve({ status: 'resolved', title: 'Obsolete' }); await flush(); expect(ctx.state.queue.items).toEqual([]); expect(ctx.send).not.toHaveBeenCalled();
    const disposed = setup(); disposed.mutate({ type: 'queue-add', item, expectedRevision: 0 }); await flush(); disposed.owner.dispose();
    disposed.result.resolve({ status: 'resolved', title: 'Obsolete' }); await flush(); expect(disposed.state.queue.revision).toBe(0);
  });
  it('does not replace an externally advanced queue revision with a late metadata result', async () => {
    const ctx = setup(); ctx.mutate({ type: 'queue-add', item, expectedRevision: 0 }); await flush();
    ctx.state.queue = { ...ctx.state.queue, revision: 1, autoplay: true };
    ctx.result.resolve({ status: 'resolved', title: 'Obsolete' }); await flush();
    expect(ctx.state.queue).toMatchObject({ revision: 1, autoplay: true, items: [] });
    expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ conflict: true, snapshot: ctx.state.queue }));
  });
  it('keeps a playlist import usable while an individual title lookup is pending', async () => {
    const ctx = setup(); ctx.resolvePlaylist.mockResolvedValueOnce({ status: 'resolved', playlist: { title: 'Mix', tracks: [{ title: 'Imported song', url: item.command.sourceUrl }] } });
    ctx.mutate({ type: 'queue-add', item, expectedRevision: 0 }); await flush();
    ctx.mutate({ type: 'queue-import', item: { ...item, id: 'ponmlkjihgfedcba', command: { ...item.command, sourceUrl: 'https://www.youtube.com/playlist?list=PL1234567890' } }, expectedRevision: 0 });
    await flush(); expect(ctx.state.queue.items[0]).toMatchObject({ title: 'Imported song', import: { title: 'Mix' } });
    expect(ctx.cancelVideoTitle).toHaveBeenCalledOnce(); ctx.result.resolve({ status: 'resolved', title: 'Obsolete' }); await flush();
    expect(ctx.state.queue.revision).toBe(1); expect(ctx.state.queue.items).toHaveLength(1);
  });
  it('does not commit a cancelled lookup', async () => {
    const ctx = setup(); ctx.mutate({ type: 'queue-add', item, expectedRevision: 0 }); ctx.result.resolve({ status: 'cancelled' }); await flush();
    expect(ctx.state.queue.items).toEqual([]); expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ conflict: true }));
  });
  it('falls back at the metadata deadline but ignores late results', async () => {
    vi.useFakeTimers();
    try {
      const ctx = setup(); ctx.mutate({ type: 'queue-add', item, expectedRevision: 0 }); await vi.advanceTimersByTimeAsync(12000);
      expect(ctx.state.queue.items).toEqual([item]); expect(ctx.cancelVideoTitle).toHaveBeenCalledOnce();
      expect(ctx.failure).toHaveBeenCalledWith(expect.objectContaining({ operation: 'cast.queue.video-title', category: 'dependency_transport' }));
      ctx.result.resolve({ status: 'resolved', title: 'Late' }); await flush(); expect(ctx.state.queue.revision).toBe(1); expect(ctx.state.queue.items).toEqual([item]);
    } finally { vi.useRealTimers(); }
  });
  it('does not fetch unsupported URLs or non-YouTube items', () => {
    for (const command of [{ ...item.command, sourceUrl: 'https://private.test/watch?v=Fsd1Olh0Az4' }, { ...item.command, sourceKind: 'website' as const }]) {
      const ctx = setup(); ctx.mutate({ type: 'queue-add', item: { ...item, command }, expectedRevision: 0 });
      expect(ctx.resolveVideoTitle).not.toHaveBeenCalled(); expect(ctx.state.queue.revision).toBe(1);
    }
  });
});
