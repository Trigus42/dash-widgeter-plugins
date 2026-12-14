import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReceiverResumeBinding } from '@/core/cast/setup/resume-binding';
import type * as ReceiverClient from '@/core/cast/setup/receiver-client';
import { CastResumeLookupError } from '@/core/cast/setup/receiver-client';
const mocks = vi.hoisted(() => ({ reconnect: vi.fn(), pairing: vi.fn(), provision: vi.fn() }));
vi.mock('@/core/cast/setup/receiver-client', async (original) => ({ ...await original<typeof ReceiverClient>(), createResumeSession: mocks.reconnect }));
vi.mock('./pairing', () => ({ createPairingSession: mocks.pairing }));
vi.mock('./resume-lifecycle', () => ({ provisionReceiverResume: mocks.provision }));
import { reconnectReceiverResource } from './resume-resource';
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
