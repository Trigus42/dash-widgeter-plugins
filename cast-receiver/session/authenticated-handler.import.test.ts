import { describe, expect, it, vi } from 'vitest';
import { createCastQueueSnapshot, type CastQueueItem } from '@/cast-protocol';
import type { CastPlaylistImportResult } from '@/protocol/playlist-import';
import type { TelemetryRecord } from '@/protocol/telemetry';
import type { DataMessage } from '@/core/cast/protocol/data-message';
import type { ReceiverEntry } from './receiver-entry';
import type { ScreenSession } from './session-publication';
import type { ReceiverPlatformHandler } from './platform-handler';
import { createAuthenticatedHandler } from './authenticated-handler';
const item: CastQueueItem = { id: 'abcdefghijklmnop', command: { sourceKind: 'youtube', sourceUrl: 'https://www.youtube.com/playlist?list=PL1234567890', muted: false, outputMode: 'audio-video' } };
function setup() {
  const result = Promise.withResolvers<CastPlaylistImportResult>(); let active = true;
  const send = vi.fn<(message: DataMessage) => void>(); const entry = { receiver: { send }, trusted: true } as unknown as ReceiverEntry;
  const state = { queue: createCastQueueSnapshot(), command: null, pairingVisible: false } as ScreenSession['state'];
  const ingest = vi.fn<(record: TelemetryRecord) => void>(); const publish = vi.fn();
  const cancelPlaylist = vi.fn(async () => {});
  const owner = createAuthenticatedHandler({ state, connected: new Set([entry]), telemetry: { ingest } as never,
    platform: {} as ReceiverPlatformHandler, current: () => active, publish, advanceEpoch: () => 1,
    revokeLivePresenter: vi.fn(), resolvePlaylist: () => result.promise, cancelPlaylist,
    resolveVideoTitle: vi.fn(), cancelVideoTitle: vi.fn(async () => {}) });
  const handler = owner(entry);
  return { result, send, state, ingest, publish, handler, owner, cancelPlaylist, retire: () => { active = false; owner.retire(entry); } };
}
describe('authenticated playlist imports', () => {
  it('publishes one complete inert import and acknowledges it', async () => {
    const ctx = setup(); ctx.handler({ type: 'queue-mutation', mutation: { type: 'queue-import', item, expectedRevision: 0 } }, ctx.send);
    expect(ctx.state.queue.items).toHaveLength(0);
    ctx.result.resolve({ status: 'resolved', playlist: { title: 'Mix', tracks: [{ title: 'Song', url: 'https://www.youtube.com/watch?v=Fsd1Olh0Az4' }] } }); await vi.waitFor(() => expect(ctx.state.queue.revision).toBe(1));
    expect(ctx.state.queue.items[0]?.import?.id).toBe(item.id); expect(ctx.state.queue.currentItemId).toBeNull(); expect(ctx.send).toHaveBeenCalledOnce();
  });
  it('does not overwrite a concurrent edit or resurrect a retired sender', async () => {
    const ctx = setup(); ctx.handler({ type: 'queue-mutation', mutation: { type: 'queue-import', item, expectedRevision: 0 } }, ctx.send);
    ctx.state.queue = { ...ctx.state.queue, revision: 1 }; ctx.retire();
    ctx.result.resolve({ status: 'resolved', playlist: { title: 'Mix', tracks: [{ title: 'Song', url: 'https://www.youtube.com/watch?v=Fsd1Olh0Az4' }] } }); await Promise.resolve(); await Promise.resolve();
    expect(ctx.state.queue.items).toHaveLength(0); expect(ctx.send).not.toHaveBeenCalled();
  });
  it('releases retired import ownership and prevents an obsolete completion from clearing its replacement', async () => {
    const ctx = setup(); ctx.handler({ type: 'queue-mutation', mutation: { type: 'queue-import', item, expectedRevision: 0 } }, ctx.send);
    ctx.owner.dispose(); expect(ctx.cancelPlaylist).toHaveBeenCalledWith(item.id);
    ctx.result.resolve({ status: 'resolved', playlist: { title: 'Mix', tracks: [{ title: 'Song', url: 'https://www.youtube.com/watch?v=Fsd1Olh0Az4' }] } });
    await Promise.resolve(); await Promise.resolve(); expect(ctx.state.queue.items).toHaveLength(0);
  });
  it('forwards host-owned deadline provenance without a second failure record', async () => {
    const ctx = setup(); ctx.handler({ type: 'queue-mutation', mutation: { type: 'queue-import', item, expectedRevision: 0 } }, ctx.send);
    const correlationId = crypto.randomUUID(); ctx.result.resolve({ status: 'unavailable', category: 'dependency_transport', correlationId });
    await vi.waitFor(() => expect(ctx.send).toHaveBeenCalledWith({ type: 'queue-operation-error', revision: 0, category: 'dependency_transport', correlationId }));
    expect(ctx.ingest).not.toHaveBeenCalled(); expect(ctx.state.queue.revision).toBe(0);
  });
  it.each(['rate_limited', 'capacity_exceeded', 'permission_denied', 'configuration', 'dependency_response'] as const)(
    'forwards precise host failure %s without duplicating its record or claiming a conflict', async (category) => {
      const ctx = setup(); ctx.handler({ type: 'queue-mutation', mutation: { type: 'queue-import', item, expectedRevision: 0 } }, ctx.send);
      const correlationId = crypto.randomUUID(); ctx.result.resolve({ status: 'unavailable', category, correlationId });
      await vi.waitFor(() => expect(ctx.send).toHaveBeenCalledWith({ type: 'queue-operation-error', revision: 0, category, correlationId }));
      expect(ctx.ingest).not.toHaveBeenCalled(); expect(ctx.state.queue.items).toEqual([]);
    });
  it('does not commit cancelled imports', async () => {
    const ctx = setup(); ctx.handler({ type: 'queue-mutation', mutation: { type: 'queue-import', item, expectedRevision: 0 } }, ctx.send);
    ctx.result.resolve({ status: 'cancelled' }); await vi.waitFor(() => expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'queue-snapshot', conflict: true })));
    expect(ctx.state.queue.items).toEqual([]); expect(ctx.ingest).not.toHaveBeenCalled();
  });
  it('records an unexpected RPC transport rejection separately without disclosing it', async () => {
    const ctx = setup(); ctx.handler({ type: 'queue-mutation', mutation: { type: 'queue-import', item, expectedRevision: 0 } }, ctx.send);
    const cause = new Error('private bridge failure'); ctx.result.reject(cause);
    await vi.waitFor(() => expect(ctx.send).toHaveBeenCalled());
    expect(ctx.ingest).toHaveBeenCalledOnce(); expect(ctx.ingest.mock.calls[0]?.[0]).toMatchObject({ operation: 'cast.queue.import.transport', category: 'dependency_transport' });
    expect(JSON.stringify(ctx.send.mock.calls)).not.toContain(cause.message);
  });
});
