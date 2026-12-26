import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_CAST_RESUME_LIFETIME_MS } from '@/cast-protocol/lifetime';
import type { ReceiverResumeBinding } from '@/core/cast/setup/resume-binding';
import { provisionReceiverResume, restoreReceiverResume } from './resume-lifecycle';

const room = { roomId: 'R'.repeat(43), ownerCapability: 'O'.repeat(43) };
const peer = { bindingId: 'B'.repeat(43), resumePassword: 'P'.repeat(43) };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('receiver resume lifecycle', () => {
  it.each([-7, 7])('retains its receiver-local lease despite a shorter relay TTL and %i days of wall clock skew', async (days) => {
    const now = 1_700_000_000_000 + days * 86_400_000; const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const response = Promise.withResolvers<Response>(); const fetchMock = vi.fn<(input: URL, init: RequestInit) => Promise<Response>>(() => response.promise); vi.stubGlobal('fetch', fetchMock);
    const replace = vi.fn((bindings: ReceiverResumeBinding[]) => { structuredClone(bindings); return Promise.resolve(); }); const store = { get: vi.fn(() => Promise.resolve([])), replace };
    const pending = provisionReceiverResume('wss://relay.example', room, peer, store, new AbortController().signal);
    expect(fetchMock).toHaveBeenCalledOnce(); expect(replace).not.toHaveBeenCalled();
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({ kind: 'provisionResumeRequest', roomId: room.roomId, bindingId: peer.bindingId, lifetimeMs: MAX_CAST_RESUME_LIFETIME_MS });
    clock.mockReturnValue(now + 5_000);
    response.resolve(new Response(JSON.stringify({ bindingId: peer.bindingId, lifetimeMs: 10_000 }), { status: 201 }));
    const provisioned = await pending;
    const expectedBinding = { ...peer, roomId: room.roomId, ownerCapability: room.ownerCapability, expiresAt: now + MAX_CAST_RESUME_LIFETIME_MS };
    expect(provisioned.binding).toEqual(expectedBinding);
    expect(structuredClone(replace.mock.calls[0]?.[0])).toEqual([expectedBinding]);
  });

  it.each([401, 503])('cancels a nonempty rejected provisioning response while preserving status %i', async (status) => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('relay rejected provisioning')); }, cancel }), { status, headers: { 'cache-control': 'no-store' } });
    const fetcher = vi.fn(async () => response); vi.stubGlobal('fetch', fetcher);
    const store = { get: vi.fn(), replace: vi.fn() };
    await expect(provisionReceiverResume('https://relay.example', room, peer, store, new AbortController().signal)).rejects.toThrow(`Relay resume provisioning failed (${status})`);
    expect(cancel).toHaveBeenCalledOnce(); await expect(response.body!.getReader().read()).resolves.toEqual({ done: true, value: undefined });
    expect(fetcher).toHaveBeenCalledOnce(); expect(store.get).not.toHaveBeenCalled(); expect(store.replace).not.toHaveBeenCalled();
  });
  it('allows independent provisioning while another sender relay request is blocked', async () => {
    const blocked = Promise.withResolvers<{ bindingId: string; lifetimeMs: number }>();
    const relay = { createRoom: vi.fn(), deleteRoom: vi.fn(), reconnectResume: vi.fn(), registerResume: vi.fn(), provisionResume: vi.fn(async (_url: string, _room: string, id: string) => id === peer.bindingId ? blocked.promise : { bindingId: id, lifetimeMs: 60_000 }), revokeResume: vi.fn(async () => {}) };
    let stored: ReceiverResumeBinding[] = []; let chain = Promise.resolve();
    const serialize = <T>(operation: () => Promise<T>): Promise<T> => { const pending = chain.then(operation); chain = pending.then(() => {}, () => {}); return pending; };
    const store = { get: async () => [...stored], replace: async (next: ReceiverResumeBinding[]) => { stored = next; } };
    const controller = new AbortController();
    const first = provisionReceiverResume('https://relay.example', { roomId: room.roomId }, peer, store, controller.signal, undefined, relay, serialize);
    const secondPeer = { bindingId: 'C'.repeat(43), resumePassword: 'D'.repeat(43) };
    await provisionReceiverResume('https://relay.example', { roomId: room.roomId }, secondPeer, store, new AbortController().signal, undefined, relay, serialize);
    expect(stored.map((binding) => binding.bindingId)).toEqual([secondPeer.bindingId]);
    controller.abort(); blocked.resolve({ bindingId: peer.bindingId, lifetimeMs: 60_000 });
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(stored.map((binding) => binding.bindingId)).toEqual([secondPeer.bindingId]);
    expect(relay.revokeResume).toHaveBeenCalledWith('https://relay.example/', peer.bindingId);
  });

  it('rolls back relay provisioning when local storage cannot be read', async () => {
    const error = new Error('read failed');
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ bindingId: peer.bindingId, lifetimeMs: 60_000 }), { status: 201 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetcher); const replace = vi.fn();
    await expect(provisionReceiverResume('https://relay.example', room, peer, { get: async () => { throw error; }, replace }, new AbortController().signal)).rejects.toBe(error);
    expect(replace).not.toHaveBeenCalled();
    expect(fetcher.mock.calls[1]?.[0]).toEqual(new URL('https://relay.example/v1/resume/revoke'));
  });

  it('rolls back a host relay response arriving after session cancellation', async () => {
    const controller = new AbortController(); const result = Promise.withResolvers<{ bindingId: string; lifetimeMs: number }>();
    const relay = { createRoom: vi.fn(), deleteRoom: vi.fn(), reconnectResume: vi.fn(), registerResume: vi.fn(), provisionResume: vi.fn(() => result.promise), revokeResume: vi.fn(async () => {}) };
    const store = { get: vi.fn(), replace: vi.fn() };
    const provision = provisionReceiverResume('https://relay.example', { roomId: room.roomId }, peer, store, controller.signal, undefined, relay);
    controller.abort(); result.resolve({ bindingId: peer.bindingId, lifetimeMs: 60_000 });
    await expect(provision).rejects.toMatchObject({ name: 'AbortError' });
    expect(store.get).not.toHaveBeenCalled(); expect(store.replace).not.toHaveBeenCalled();
    expect(relay.revokeResume).toHaveBeenCalledWith('https://relay.example/', peer.bindingId);
  });

  it.each([200, 404, 401, 503])('revokes invalid successful responses without persisting and cancels the ignored status %i response', async (status) => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('resume revoke')); }, cancel }), { status });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ bindingId: 'X'.repeat(43), lifetimeMs: 60_000 }), { status: 201 })).mockResolvedValueOnce(response);
    vi.stubGlobal('fetch', fetchMock); const replace = vi.fn();
    await expect(provisionReceiverResume('https://relay.example', room, peer, { get: vi.fn(), replace }, new AbortController().signal)).rejects.toThrow(/invalid resume binding/);
    expect(replace).not.toHaveBeenCalled(); expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toEqual(new URL('https://relay.example/v1/resume/revoke'));
    expect(cancel).toHaveBeenCalledOnce(); await expect(response.body!.getReader().read()).resolves.toEqual({ done: true, value: undefined });
  });

  it('restores partial persistence and rollback is safe to repeat', async () => {
    const previous = [{ ...peer, roomId: room.roomId, ownerCapability: room.ownerCapability, expiresAt: Date.now() + 60_000 }]; let values = [...previous]; let first = true;
    const replace = vi.fn((next: typeof previous) => { values = [...next]; if (first) { first = false; return Promise.reject(new Error('write failed')); } return Promise.resolve(); });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ bindingId: peer.bindingId, lifetimeMs: 60_000 }), { status: 201 })).mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(provisionReceiverResume('https://relay.example', room, peer, { get: () => Promise.resolve(previous), replace }, new AbortController().signal)).rejects.toThrow('write failed');
    expect(values).toEqual(previous); expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('restores and revokes using cleanup independent of the aborted session signal', async () => {
    const controller = new AbortController(); const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ bindingId: peer.bindingId, lifetimeMs: 60_000 }), { status: 201 })).mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock); const replace = vi.fn(() => Promise.resolve()); const store = { get: () => Promise.resolve([]), replace };
    const provisioned = await provisionReceiverResume('https://relay.example', room, peer, store, controller.signal); controller.abort();
    await Promise.all([restoreReceiverResume(store, provisioned), restoreReceiverResume(store, provisioned)]);
    expect(fetchMock.mock.calls[1]?.[1]).not.toHaveProperty('signal');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it.each([0, -1, 0.5, MAX_CAST_RESUME_LIFETIME_MS + 1, Number.MAX_SAFE_INTEGER + 1, '60000', null, undefined])('revokes an invalid relay lifetime %s without granting durable authority', async (lifetimeMs) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ bindingId: peer.bindingId, lifetimeMs }), { status: 201 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock); const replace = vi.fn();
    await expect(provisionReceiverResume('https://relay.example', room, peer, { get: vi.fn(), replace }, new AbortController().signal)).rejects.toThrow(/invalid resume binding/);
    expect(replace).not.toHaveBeenCalled(); expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('revokes historical absolute-expiry responses instead of accepting a wire alias', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ bindingId: peer.bindingId, expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 201 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock); const replace = vi.fn();
    await expect(provisionReceiverResume('https://relay.example', room, peer, { get: vi.fn(), replace }, new AbortController().signal)).rejects.toThrow(/invalid resume binding/);
    expect(replace).not.toHaveBeenCalled(); expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('reprovisions transport using only the remaining receiver-local authority without extending it', async () => {
    const now = 1_700_000_000_000; vi.spyOn(Date, 'now').mockReturnValue(now);
    const fetchMock = vi.fn<(input: URL, init: RequestInit) => Promise<Response>>(() => Promise.resolve(new Response(JSON.stringify({ bindingId: peer.bindingId, lifetimeMs: 10_000 }), { status: 201 })));
    vi.stubGlobal('fetch', fetchMock); const replace = vi.fn(() => Promise.resolve());
    const provisioned = await provisionReceiverResume('https://relay.example', room, peer, { get: () => Promise.resolve([]), replace }, new AbortController().signal, now + 60_000);
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({ kind: 'provisionResumeRequest', roomId: room.roomId, bindingId: peer.bindingId, lifetimeMs: 60_000 });
    expect(provisioned.binding.expiresAt).toBe(now + 60_000);
    expect(replace).toHaveBeenCalledWith([provisioned.binding]);
  });
  it('does not reprovision expired receiver authority', async () => {
    const now = 1_700_000_000_000; vi.spyOn(Date, 'now').mockReturnValue(now);
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock); const replace = vi.fn();
    await expect(provisionReceiverResume('https://relay.example', room, peer, { get: vi.fn(), replace }, new AbortController().signal, now)).rejects.toThrow(/expired/);
    expect(fetchMock).not.toHaveBeenCalled(); expect(replace).not.toHaveBeenCalled();
  });
  it('revokes a relay lease exceeding the requested remaining authority without replacing the local binding', async () => {
    const now = 1_700_000_000_000; vi.spyOn(Date, 'now').mockReturnValue(now);
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ bindingId: peer.bindingId, lifetimeMs: 60_001 }), { status: 201 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock); const replace = vi.fn();
    await expect(provisionReceiverResume('https://relay.example', room, peer, { get: vi.fn(), replace }, new AbortController().signal, now + 60_000)).rejects.toThrow(/invalid resume binding/);
    expect(replace).not.toHaveBeenCalled(); expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('provisions and revokes authenticated resume bindings through host-mediated castRelay without ownerCapability', async () => {
    const now = 1_700_000_000_000; vi.spyOn(Date, 'now').mockReturnValue(now);
    const fetchSpy = vi.fn(); vi.stubGlobal('fetch', fetchSpy);
    const castRelay = {
      createRoom: vi.fn(), deleteRoom: vi.fn(), reconnectResume: vi.fn(), registerResume: vi.fn(),
      provisionResume: vi.fn(async () => ({ bindingId: peer.bindingId, lifetimeMs: 10_000 })),
      revokeResume: vi.fn(async () => undefined),
    };
    const replace = vi.fn(() => Promise.resolve());
    const provisioned = await provisionReceiverResume('https://relay.example', { roomId: room.roomId }, peer, { get: () => Promise.resolve([]), replace }, new AbortController().signal, now + 60_000, castRelay);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(castRelay.provisionResume).toHaveBeenCalledWith('https://relay.example/', room.roomId, peer.bindingId, 60_000);
    expect(provisioned.binding).toEqual({ ...peer, roomId: room.roomId, expiresAt: now + 60_000 });
    expect(provisioned.binding.ownerCapability).toBeUndefined();
    await provisioned.rollback();
    expect(castRelay.revokeResume).toHaveBeenCalledWith('https://relay.example/', peer.bindingId);
  });
});
