import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_CAST_RESUME_LIFETIME_MS } from '@/cast-protocol/lifetime';
import { createPairingSession } from './pairing';

const capability = (character: string) => character.repeat(43);
const room = { kind: 'anonymousRoomView', roomId: capability('R'), roomJoinCode: '123456', generation: capability('G'), lifetimeMs: 60_000, joinCodeLifetimeMs: 30_000, receiverAttachmentTicket: capability('T'), ownerCapability: capability('O') };

describe('createPairingSession', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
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
  it('rejects anonymous renewal without extending lifetime', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify(room), { status: 201 }))));
    const result = await createPairingSession('https://relay.example', new AbortController().signal, vi.fn(() => Promise.resolve()));
    await expect(result.renew()).rejects.toThrow(/cannot be renewed/);
  });
  it('rejects an unapproved socket origin', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify(room), { status: 201 }))));
    await expect(createPairingSession('https://relay.example', new AbortController().signal, vi.fn(() => Promise.reject(new Error('not approved'))))).rejects.toThrow('not approved');
  });
  it.each([-7, 7])('subtracts transport, decoding and origin approval elapsed time despite %i days of wall clock skew', async (days) => {
    let now = 1_000; vi.stubGlobal('performance', { now: () => now });
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000 + days * 86_400_000);
    vi.stubGlobal('fetch', vi.fn(async () => {
      now += 10_000;
      return { ok: true, json: async () => { now += 5_000; return room; } };
    }));
    const session = await createPairingSession('https://relay.example', new AbortController().signal, async () => { now += 5_000; });
    expect(session.deadline).toBe(61_000); expect(session.deadline - now).toBe(40_000);
  });
  it.each(['transport', 'decoding', 'approval'])('rejects a lease exhausted during %s', async (phase) => {
    let now = 1_000; vi.stubGlobal('performance', { now: () => now });
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (phase === 'transport') now += room.lifetimeMs;
      return { ok: true, json: async () => { if (phase === 'decoding') now += room.lifetimeMs; return room; } };
    }));
    await expect(createPairingSession('https://relay.example', new AbortController().signal, async () => {
      if (phase === 'approval') now += room.lifetimeMs;
    })).rejects.toThrow(/expired before use/);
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
      provisionResume: vi.fn(), reconnectResume: vi.fn(), revokeResume: vi.fn(),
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
    const castRelay = { createRoom: vi.fn(async () => null), deleteRoom: vi.fn(), provisionResume: vi.fn(), reconnectResume: vi.fn(), revokeResume: vi.fn() };
    const session = await createPairingSession('https://relay.example', new AbortController().signal, async () => undefined, castRelay);
    expect(castRelay.createRoom).toHaveBeenCalledWith('https://relay.example/');
    expect(session.ownerCapability).toBe(capability('O'));
  });
});
