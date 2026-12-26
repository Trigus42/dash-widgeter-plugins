import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReceiverResumeBinding } from '@/core/cast/setup/resume-binding';
import type * as ReceiverClient from '@/core/cast/setup/receiver-client';
import { CastResumeLookupError } from '@/core/cast/setup/receiver-client';
import { HttpResponseCleanupError } from '@/core/net/http-response';
const mocks = vi.hoisted(() => ({ reconnect: vi.fn(), pairing: vi.fn(), provision: vi.fn() }));
vi.mock('@/core/cast/setup/receiver-client', async (original) => ({ ...await original<typeof ReceiverClient>(), createResumeSession: mocks.reconnect }));
vi.mock('./pairing', () => ({ createPairingSession: mocks.pairing }));
vi.mock('./resume-lifecycle', () => ({ provisionReceiverResume: mocks.provision }));
import { reconnectReceiverResource } from './resume-resource';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import type { HostCastResumeRegistration } from '@/types';
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

describe('receiver-authorized relay resource recovery', () => {
  it('removes a provisioned binding and its new room if authorization is revoked during persistence', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const pending = Promise.withResolvers<object>(); const controller = new AbortController();
    const saved = { ...binding }; const remove = vi.fn(async () => undefined);
    const store = { get: async () => [saved], replace: async () => undefined, delete: remove };
    const room = { roomId: 'N'.repeat(43), ownerCapability: 'M'.repeat(43), close: vi.fn(async () => undefined) };
    mocks.reconnect.mockRejectedValueOnce(new CastResumeLookupError('resource missing', 'not-found')); mocks.pairing.mockResolvedValue(room);
    mocks.provision.mockImplementation(() => pending.promise);
    const result = reconnectReceiverResource('https://relay.example', saved, store, controller.signal, vi.fn(), () => !controller.signal.aborted).catch((error: Error) => error);
    await vi.waitFor(() => expect(mocks.provision).toHaveBeenCalledOnce()); controller.abort();
    pending.resolve({ binding: { ...saved, roomId: room.roomId, ownerCapability: room.ownerCapability } });
    expect(await result).toBeInstanceOf(Error); expect(remove).toHaveBeenCalledWith(saved.bindingId); expect(room.close).toHaveBeenCalled();
    expect(saved.roomId).toBe(binding.roomId);
  });
  const now = 100_000;
  const binding: ReceiverResumeBinding = { bindingId: 'B'.repeat(43), resumePassword: 'A'.repeat(43), roomId: 'R'.repeat(43), ownerCapability: 'O'.repeat(43), expiresAt: now + 60_000 };
  it('recreates missing relay allocation without changing receiver authorization expiry or credentials', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const saved = { ...binding }; const store = { get: async () => [saved], replace: vi.fn(async () => undefined), delete: vi.fn(async () => undefined) };
    const room = { roomId: 'N'.repeat(43), ownerCapability: 'M'.repeat(43), close: vi.fn(async () => undefined) };
    const options = { mode: 'resume', generation: 'new-generation' };
    mocks.reconnect.mockRejectedValueOnce(new CastResumeLookupError('resource missing', 'not-found')).mockResolvedValueOnce(options);
    mocks.pairing.mockResolvedValue(room); mocks.provision.mockResolvedValue({ binding: { ...saved, roomId: room.roomId, ownerCapability: room.ownerCapability }, rollback: vi.fn() });
    await expect(reconnectReceiverResource('https://relay.example', saved, store, new AbortController().signal, vi.fn(), () => true)).resolves.toEqual(options);
    expect(saved).toEqual({ ...binding, roomId: room.roomId, ownerCapability: room.ownerCapability });
    expect(mocks.provision).toHaveBeenCalledWith('https://relay.example', room, expect.objectContaining({ bindingId: binding.bindingId, resumePassword: binding.resumePassword }), store, expect.any(AbortSignal), binding.expiresAt, undefined, expect.any(Function));
    expect(room.close).not.toHaveBeenCalled();
  });
  it('repairs primary missing-room authority despite a secondary body cancellation failure', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const saved = { ...binding };
    const store = { get: async () => [saved], replace: vi.fn(), delete: vi.fn() };
    const room = { roomId: 'N'.repeat(43), ownerCapability: 'M'.repeat(43), close: vi.fn() };
    const options = { mode: 'resume', generation: 'fresh-generation' };
    mocks.reconnect.mockRejectedValueOnce(new HttpResponseCleanupError(new CastResumeLookupError('Missing room', 'not-found'), new Error('Body failed')))
      .mockResolvedValueOnce(options);
    mocks.pairing.mockResolvedValue(room);
    mocks.provision.mockResolvedValue({ binding: { ...saved, roomId: room.roomId, ownerCapability: room.ownerCapability } });
    await expect(reconnectReceiverResource('https://relay.example', saved, store, new AbortController().signal, vi.fn(), () => true)).resolves.toEqual(options);
    expect(saved.bindingId).toBe(binding.bindingId);
    expect(saved.resumePassword).toBe(binding.resumePassword);
    expect(mocks.pairing).toHaveBeenCalledOnce();
  });
  it.each(['invalid', 'rejected'] as const)('does not repair primary %s authority when cancellation fails', async (authority) => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const failure = new HttpResponseCleanupError(new CastResumeLookupError('Authorization failed', authority), new TypeError('Body failed'));
    mocks.reconnect.mockRejectedValue(failure);
    await expect(reconnectReceiverResource('https://relay.example', { ...binding }, { get: vi.fn(), replace: vi.fn(), delete: vi.fn() },
      new AbortController().signal, vi.fn(), () => true)).rejects.toBe(failure);
    expect(mocks.pairing).not.toHaveBeenCalled();
    expect(mocks.provision).not.toHaveBeenCalled();
  });

  const authenticated = (): ReceiverResumeBinding => ({ bindingId: binding.bindingId, resumePassword: binding.resumePassword, roomId: binding.roomId, expiresAt: binding.expiresAt });
  const relay = () => ({
    createRoom: vi.fn(), deleteRoom: vi.fn(), provisionResume: vi.fn(),
    reconnectResume: vi.fn<NonNullable<GuestWidgetContext['castRelay']>['reconnectResume']>().mockResolvedValue({ ok: false, authority: 'not-found', status: 404 }),
    registerResume: vi.fn<NonNullable<GuestWidgetContext['castRelay']>['registerResume']>().mockResolvedValue({ bindingId: binding.bindingId, roomId: 'N'.repeat(43), lifetimeMs: 60_000 }),
    revokeResume: vi.fn(async () => undefined),
  });
  it('registers an authenticated dormant binding without allocating a room or renewing receiver authority', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const saved = authenticated(); const other = { ...authenticated(), bindingId: 'C'.repeat(43) };
    const castRelay = relay(); castRelay.registerResume.mockResolvedValue({ bindingId: saved.bindingId, roomId: 'N'.repeat(43), lifetimeMs: 10_000 });
    let values = [other, { ...saved }]; let serialized = false;
    const store = { get: async () => { expect(serialized).toBe(true); return values; }, replace: vi.fn(async (next: ReceiverResumeBinding[]) => { expect(serialized).toBe(true); values = next; }), delete: vi.fn() };
    const serialize = async <T>(operation: () => Promise<T>): Promise<T> => { serialized = true; try { return await operation(); } finally { serialized = false; } };
    await expect(reconnectReceiverResource('https://relay.example', saved, store, new AbortController().signal, vi.fn(), () => true, castRelay, serialize)).rejects.toMatchObject({ authority: 'not-found' });
    expect(castRelay.registerResume).toHaveBeenCalledWith('https://relay.example/', saved.bindingId, 60_000);
    expect(values).toEqual([other, { ...authenticated(), roomId: 'N'.repeat(43) }]);
    expect(saved).toEqual({ ...authenticated(), roomId: 'N'.repeat(43) });
    expect(mocks.pairing).not.toHaveBeenCalled(); expect(castRelay.createRoom).not.toHaveBeenCalled(); expect(castRelay.provisionResume).not.toHaveBeenCalled();
    expect(castRelay.reconnectResume).toHaveBeenCalledOnce(); expect(castRelay.revokeResume).not.toHaveBeenCalled();
  });
  it('rejects a registration whose lease elapsed in transit without revoking its owner', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    let monotonic = 1_000; vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
    const saved = authenticated(); const castRelay = relay();
    castRelay.registerResume.mockImplementation(async () => { monotonic += 1_000; return { bindingId: saved.bindingId, roomId: 'N'.repeat(43), lifetimeMs: 1_000 }; });
    const store = { get: vi.fn(), replace: vi.fn(), delete: vi.fn() };
    await expect(reconnectReceiverResource('https://relay.example', saved, store, new AbortController().signal, vi.fn(), () => true, castRelay)).rejects.toMatchObject({ authority: 'transient' });
    expect(store.get).not.toHaveBeenCalled(); expect(saved).toEqual(authenticated());
    expect(castRelay.revokeResume).not.toHaveBeenCalled();
  });
  it('does not register resources when authenticated reconnect is rejected or transient', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    for (const authority of ['rejected', 'transient'] as const) {
      const castRelay = relay(); castRelay.reconnectResume.mockResolvedValue({ ok: false, authority, status: 403 });
      await expect(reconnectReceiverResource('https://relay.example', authenticated(), { get: vi.fn(), replace: vi.fn(), delete: vi.fn() }, new AbortController().signal, vi.fn(), () => true, castRelay)).rejects.toMatchObject({ authority });
      expect(castRelay.registerResume).not.toHaveBeenCalled(); expect(castRelay.createRoom).not.toHaveBeenCalled();
    }
  });
  it('does not rewrite an unchanged idempotent registration', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const saved = authenticated(); const castRelay = relay();
    castRelay.registerResume.mockResolvedValue({ bindingId: saved.bindingId, roomId: saved.roomId, lifetimeMs: 60_000 });
    const store = { get: async () => [{ ...saved }], replace: vi.fn(), delete: vi.fn() };
    await expect(reconnectReceiverResource('https://relay.example', saved, store, new AbortController().signal, vi.fn(), () => true, castRelay)).rejects.toMatchObject({ authority: 'not-found' });
    expect(store.replace).not.toHaveBeenCalled(); expect(castRelay.revokeResume).not.toHaveBeenCalled();
  });
  it('never revokes a successor registration when an old observer is canceled', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const saved = authenticated(); const castRelay = relay(); const response = Promise.withResolvers<HostCastResumeRegistration>();
    castRelay.registerResume.mockImplementation(() => response.promise);
    const controller = new AbortController(); const store = { get: vi.fn(), replace: vi.fn(), delete: vi.fn() };
    const pending = reconnectReceiverResource('https://relay.example', saved, store, controller.signal, vi.fn(), () => true, castRelay);
    await vi.waitFor(() => expect(castRelay.registerResume).toHaveBeenCalledOnce());
    controller.abort(); response.resolve({ bindingId: saved.bindingId, roomId: 'N'.repeat(43), lifetimeMs: 60_000 });
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(store.get).not.toHaveBeenCalled(); expect(store.replace).not.toHaveBeenCalled();
    expect(castRelay.revokeResume).not.toHaveBeenCalled(); expect(saved).toEqual(authenticated());
  });
  it('fences a local grant deleted or replaced before serialized persistence', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    for (const stored of [[], [{ ...authenticated(), resumePassword: 'D'.repeat(43) }]]) {
      const saved = authenticated(); const castRelay = relay(); const store = { get: async () => stored, replace: vi.fn(), delete: vi.fn() };
      await expect(reconnectReceiverResource('https://relay.example', saved, store, new AbortController().signal, vi.fn(), () => true, castRelay)).rejects.toMatchObject({ authority: 'invalid' });
      expect(store.replace).not.toHaveBeenCalled(); expect(castRelay.revokeResume).not.toHaveBeenCalled(); expect(saved).toEqual(authenticated());
    }
  });
  it('restores partial persistence without revoking an idempotent registration', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const saved = authenticated(); const castRelay = relay(); const previous = [{ ...saved }]; let values = previous;
    const failure = new Error('storage failed'); let first = true;
    const replace = vi.fn(async (next: ReceiverResumeBinding[]) => { values = next; if (first) { first = false; throw failure; } });
    const store = { get: async () => values, replace, delete: vi.fn() };
    await expect(reconnectReceiverResource('https://relay.example', saved, store, new AbortController().signal, vi.fn(), () => true, castRelay)).rejects.toBe(failure);
    expect(values).toEqual(previous); expect(saved).toEqual(authenticated());
    expect(castRelay.revokeResume).not.toHaveBeenCalled();
  });
  it('rolls back persistence when receiver authority is revoked during the write', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const saved = authenticated(); const castRelay = relay(); const previous = [{ ...saved }]; let values = previous; let current = true;
    const store = { get: async () => values, replace: vi.fn(async (next: ReceiverResumeBinding[]) => { values = next; current = false; }), delete: vi.fn() };
    await expect(reconnectReceiverResource('https://relay.example', saved, store, new AbortController().signal, vi.fn(), () => current, castRelay)).rejects.toMatchObject({ authority: 'invalid' });
    expect(values).toEqual(previous); expect(saved).toEqual(authenticated());
    expect(castRelay.revokeResume).not.toHaveBeenCalled();
  });
  it.each([
    { bindingId: 'X'.repeat(43), roomId: 'N'.repeat(43), lifetimeMs: 60_000 },
    { bindingId: 'B'.repeat(43), roomId: 'invalid', lifetimeMs: 60_000 },
    { bindingId: 'B'.repeat(43), roomId: 'N'.repeat(43), lifetimeMs: 60_001 },
    { bindingId: 'B'.repeat(43), roomId: 'N'.repeat(43), lifetimeMs: 0 },
  ])('rejects an invalid registration response without changing or revoking the local grant', async (result) => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const saved = authenticated(); const castRelay = relay(); castRelay.registerResume.mockResolvedValue(result);
    const store = { get: vi.fn(), replace: vi.fn(), delete: vi.fn() };
    await expect(reconnectReceiverResource('https://relay.example', saved, store, new AbortController().signal, vi.fn(), () => true, castRelay)).rejects.toMatchObject({ authority: 'transient' });
    expect(store.get).not.toHaveBeenCalled(); expect(saved).toEqual(authenticated());
    expect(castRelay.revokeResume).not.toHaveBeenCalled();
  });
  it('refuses expired receiver authority even if the relay would issue a ticket', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(binding.expiresAt);
    await expect(reconnectReceiverResource('https://relay.example', { ...binding }, { get: async () => [], replace: async () => undefined, delete: async () => undefined }, new AbortController().signal, vi.fn(), () => true)).rejects.toMatchObject({ authority: 'invalid' });
    expect(mocks.reconnect).not.toHaveBeenCalled(); expect(mocks.pairing).not.toHaveBeenCalled();
  });
  it('does not recreate resources for policy rejection or transient transport failures', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    for (const authority of ['rejected', 'transient'] as const) {
      mocks.reconnect.mockRejectedValueOnce(new CastResumeLookupError('denied', authority));
      await expect(reconnectReceiverResource('https://relay.example', { ...binding }, { get: async () => [], replace: async () => undefined, delete: async () => undefined }, new AbortController().signal, vi.fn(), () => true)).rejects.toMatchObject({ authority });
    }
    expect(mocks.pairing).not.toHaveBeenCalled();
  });
});
