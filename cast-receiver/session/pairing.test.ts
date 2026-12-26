import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_CAST_RESUME_LIFETIME_MS } from '@/cast-protocol/lifetime';
import { createPairingSession } from './pairing';
import { castRelayHttpUrl } from '@/core/cast/setup/setup-url';

const capability = (character: string) => character.repeat(43);
const room = { kind: 'anonymousRoomView', roomId: capability('R'), roomJoinCode: '123456', generation: capability('G'), lifetimeMs: 60_000, joinCodeLifetimeMs: 30_000, receiverAttachmentTicket: capability('T'), ownerCapability: capability('O') };

describe('createPairingSession', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it('creates a room using the normalized WebSocket relay origin', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(room), { status: 201 }));
    vi.stubGlobal('fetch', fetcher);
    const session = await createPairingSession(castRelayHttpUrl('wss://relay.example').href,
      new AbortController().signal, vi.fn(async () => {}));
    expect(fetcher.mock.calls[0]?.[0]).toEqual(new URL('https://relay.example/v1/rooms'));
    expect(session.options.relayUrl).toBe('wss://relay.example/v1/socket');
  });
  it('generates PAKE authentication locally and validates the socket origin', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify(room), { status: 201 }))));
    vi.stubGlobal('crypto', { getRandomValues: (value: Uint32Array) => { value[0] = 384910; return value; } });
    const validate = vi.fn(() => Promise.resolve()); const result = await createPairingSession('https://relay.example', new AbortController().signal, validate);
    expect(validate).toHaveBeenCalledWith('wss://relay.example/v1/socket');
    expect(result.roomJoinCode).toBe('123456'); expect(result.authCode).toBe('384910');
    expect(result.options.mode).toBe('pairing');
    if (result.options.mode !== 'pairing') throw new Error('pairing mode required');
    expect(result.options.ownerCapability).toBe(capability('O'));
  });
  it.each([401, 503])('cancels a nonempty rejected room response while preserving status %i', async (status) => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('relay rejected room')); }, cancel }), { status, headers: { 'cache-control': 'no-store' } });
    const fetcher = vi.fn(async () => response); vi.stubGlobal('fetch', fetcher);
    const validate = vi.fn(async () => {});
    await expect(createPairingSession('https://relay.example', new AbortController().signal, validate)).rejects.toThrow(`Relay rejected room (${status})`);
    expect(cancel).toHaveBeenCalledOnce(); await expect(response.body!.getReader().read()).resolves.toEqual({ done: true, value: undefined });
    expect(fetcher).toHaveBeenCalledOnce(); expect(validate).not.toHaveBeenCalled();
  });
  it.each([200, 404, 401, 503])('cancels a nonempty room-close response while preserving status %i', async (status) => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('room cleanup')); }, cancel }), { status });
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(room), { status: 201 })).mockResolvedValueOnce(response);
    vi.stubGlobal('fetch', fetcher);
    const session = await createPairingSession('https://relay.example', new AbortController().signal, async () => {});
    if (status === 200 || status === 404) await expect(session.close()).resolves.toBeUndefined();
    else await expect(session.close()).rejects.toThrow(`Relay cleanup failed (${status})`);
    expect(cancel).toHaveBeenCalledOnce(); await expect(response.body!.getReader().read()).resolves.toEqual({ done: true, value: undefined });
    const cleanup = fetcher.mock.calls[1]?.[1] as RequestInit;
    expect(cleanup.headers).toEqual({ authorization: `DashRoom ${room.ownerCapability}` });
  });
  it('preserves denied origin when cleanup also loses transport', async () => {
    const failure = new Error('Origin not approved');
    const cleanup = new TypeError('Failed to fetch');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(room), { status: 201 })).mockRejectedValueOnce(cleanup));
    await expect(createPairingSession('https://relay.example', new AbortController().signal, async () => { throw failure; }))
      .rejects.toMatchObject({ name: 'AggregateError', message: failure.message, cause: failure, errors: [failure, cleanup] });
  });
  it('rejects anonymous renewal without extending lifetime', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify(room), { status: 201 }))));
    const result = await createPairingSession('https://relay.example', new AbortController().signal, vi.fn(() => Promise.resolve()));
    await expect(result.renew()).rejects.toThrow(/cannot be renewed/);
  });
  it('rejects an unapproved socket origin and deletes its allocated room', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(room), { status: 201 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetcher);
    await expect(createPairingSession('https://relay.example', new AbortController().signal, vi.fn(() => Promise.reject(new Error('not approved'))))).rejects.toThrow('not approved');
    expect(fetcher.mock.calls[1]?.[0]).toEqual(new URL(`https://relay.example/v1/rooms/${room.roomId}`));
    const cleanup = fetcher.mock.calls[1]?.[1] as RequestInit;
    expect(cleanup.headers).toEqual({ authorization: `DashRoom ${room.ownerCapability}` });
    expect(cleanup.signal).toBeInstanceOf(AbortSignal);
  });
  it.each([-7, 7])('subtracts transport, decoding and origin approval elapsed time despite %i days of wall clock skew', async (days) => {
    let now = 1_000; vi.stubGlobal('performance', { now: () => now });
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000 + days * 86_400_000);
    vi.stubGlobal('fetch', vi.fn(async () => {
      now += 10_000;
      return { ok: true, body: null, json: async () => { now += 5_000; return room; } };
    }));
    const session = await createPairingSession('https://relay.example', new AbortController().signal, async () => { now += 5_000; });
    expect(session.deadline).toBe(31_000); expect(session.deadline - now).toBe(10_000);
  });
  it('deletes a host room whose creation completes after cancellation', async () => {
    const controller = new AbortController(); const result = Promise.withResolvers<Omit<typeof room, 'kind' | 'ownerCapability'>>();
    const relay = { createRoom: vi.fn(() => result.promise), deleteRoom: vi.fn(async () => {}), provisionResume: vi.fn(), registerResume: vi.fn(), reconnectResume: vi.fn(), revokeResume: vi.fn() };
    const pending = createPairingSession('https://relay.example', controller.signal, vi.fn(), relay);
    controller.abort(); result.resolve(room);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(relay.deleteRoom).toHaveBeenCalledWith('https://relay.example/', room.roomId);
  });

  it('uses the join-code lifetime rather than keeping an expired locator visible for the room lifetime', async () => {
    vi.stubGlobal('performance', { now: () => 1_000 });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...room, lifetimeMs: 600_000, joinCodeLifetimeMs: 20_000 }), { status: 201 })));
    const session = await createPairingSession('https://relay.example', new AbortController().signal, async () => {});
    expect(session.deadline).toBe(21_000);
  });

  it.each(['transport', 'decoding', 'approval'])('rejects a lease exhausted during %s', async (phase) => {
    let now = 1_000; vi.stubGlobal('performance', { now: () => now });
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (phase === 'transport') now += room.lifetimeMs;
      return { ok: true, body: null, json: async () => { if (phase === 'decoding') now += room.lifetimeMs; return room; } };
    }));
    await expect(createPairingSession('https://relay.example', new AbortController().signal, async () => {
      if (phase === 'approval') now += room.lifetimeMs;
    })).rejects.toThrow(/expired before use/);
  });
  it('deletes a successful anonymous allocation with invalid metadata using its valid owner capability', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('room deleted')); }, cancel }), { status: 200 });
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ ...room, roomJoinCode: 'invalid' }), { status: 201 })).mockResolvedValueOnce(response);
    vi.stubGlobal('fetch', fetcher);
    await expect(createPairingSession('https://relay.example', new AbortController().signal, async () => {})).rejects.toThrow('invalid room');
    expect(fetcher.mock.calls[1]?.[0]).toEqual(new URL(`https://relay.example/v1/rooms/${room.roomId}`));
    const cleanupInit = fetcher.mock.calls[1]?.[1] as RequestInit;
    expect(cleanupInit.headers).toEqual({ authorization: `DashRoom ${room.ownerCapability}` });
    expect(cancel).toHaveBeenCalledOnce(); await expect(response.body!.getReader().read()).resolves.toEqual({ done: true, value: undefined });
  });

  it.each(['lifetimeMs', 'joinCodeLifetimeMs'])('rejects malformed %s durations', async (field) => {
    for (const lifetimeMs of [0, -1, 0.5, MAX_CAST_RESUME_LIFETIME_MS + 1, Number.MAX_SAFE_INTEGER + 1, '60000', null, undefined]) {
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ ...room, [field]: lifetimeMs }), { status: 201 }))));
      await expect(createPairingSession('https://relay.example', new AbortController().signal, async () => undefined)).rejects.toThrow(/invalid room/);
    }
  });
  it('rejects historical wall-clock room expiry fields', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ ...room, lifetimeMs: undefined, joinCodeLifetimeMs: undefined, expiresAt, joinCodeExpiresAt: expiresAt }), { status: 201 }))));
    await expect(createPairingSession('https://relay.example', new AbortController().signal, async () => undefined)).rejects.toThrow(/invalid room/);
  });
  it('uses host-mediated castRelay RPC for authenticated rooms without ownerCapability', async () => {
    const fetchSpy = vi.fn(); vi.stubGlobal('fetch', fetchSpy);
    const castRelay = {
      createRoom: vi.fn(async () => ({ roomId: capability('R'), roomJoinCode: '654321', generation: capability('G'), lifetimeMs: 60_000, joinCodeLifetimeMs: 30_000, receiverAttachmentTicket: capability('T') })),
      deleteRoom: vi.fn(async () => undefined),
      provisionResume: vi.fn(), registerResume: vi.fn(), reconnectResume: vi.fn(), revokeResume: vi.fn(),
    };
    const session = await createPairingSession('https://relay.example', new AbortController().signal, async () => undefined, castRelay);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(castRelay.createRoom).toHaveBeenCalledWith('https://relay.example/');
    expect(session.ownerCapability).toBeUndefined();
    await session.close();
    expect(castRelay.deleteRoom).toHaveBeenCalledWith('https://relay.example/', capability('R'));
  });
  it('falls back to anonymous room creation when host castRelay has no auth token', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify(room), { status: 201 }))));
    const castRelay = { createRoom: vi.fn(async () => null), deleteRoom: vi.fn(), provisionResume: vi.fn(), registerResume: vi.fn(), reconnectResume: vi.fn(), revokeResume: vi.fn() };
    const session = await createPairingSession('https://relay.example', new AbortController().signal, async () => undefined, castRelay);
    expect(castRelay.createRoom).toHaveBeenCalledWith('https://relay.example/');
    expect(session.ownerCapability).toBe(capability('O'));
  });
});
