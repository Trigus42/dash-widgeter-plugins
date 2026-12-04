import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import type { ReceiverState } from '../receiver';
import type { ReceiverResumeBinding } from '@/core/cast/setup/resume-binding';

const mocks = vi.hoisted(() => ({ pairing: vi.fn(), receiver: vi.fn(), provision: vi.fn(), resume: vi.fn() }));
vi.mock('./pairing', () => ({ createPairingSession: mocks.pairing }));
vi.mock('../receiver', () => ({ createPluginReceiver: mocks.receiver }));
vi.mock('./resume-lifecycle', () => ({ provisionReceiverResume: mocks.provision }));
vi.mock('@/core/cast/setup/receiver-client', () => ({ createResumeSession: mocks.resume }));
import { createScreenSession } from './screen-session';

afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

describe('provisional receiver binding cleanup', () => {
  it('preserves an authorized binding when teardown follows disconnect before the continuation runs', async () => {
    const binding: ReceiverResumeBinding = { bindingId: 'B'.repeat(43), resumePassword: 'P'.repeat(43), roomId: 'R'.repeat(43), ownerCapability: 'O'.repeat(43), expiresAt: Date.now() + 60_000 };
    const room = { roomId: binding.roomId, ownerCapability: binding.ownerCapability, deadline: performance.now() + 60_000, roomJoinCode: '123456', authCode: '654321', options: { generation: 'generation' }, close: vi.fn(async () => undefined) };
    mocks.pairing.mockResolvedValueOnce(room).mockImplementation(() => new Promise(() => undefined));
    mocks.provision.mockResolvedValue({ binding, previous: [], rollback: async () => undefined });
    let update: (state: ReceiverState) => void = () => undefined;
    let install: (peer: { bindingId: string; resumePassword: string }) => Promise<void> = async () => undefined;
    let trust: (event: { generation: string; trusted: boolean }) => void = () => undefined;
    mocks.receiver.mockImplementation((_options: object, _asset: object, state: typeof update, onBinding: typeof install, _revoke: object, _message: object, onTrust: typeof trust) => {
      update = state; install = onBinding; trust = onTrust; return { listening: Promise.resolve(), close: vi.fn(), send: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn() };
    });
    const remove = vi.fn(async () => undefined);
    const context = { config: { relayUrl: 'https://relay.example' }, validateNativeOrigin: async () => undefined,
      secureWebRtcCryptoAsset: async () => ({ bytes: new Uint8Array(), sha256: 'hash' }), setCastState: async () => undefined,
      reportStatus: vi.fn(), castResume: { get: async () => [], replace: async () => undefined, delete: remove },
      telemetry: { disclose: vi.fn(), failure: vi.fn(), ingest: vi.fn() } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(mocks.receiver).toHaveBeenCalledOnce());
    const state: ReceiverState = { status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null };
    update(state); await install({ bindingId: binding.bindingId, resumePassword: binding.resumePassword });
    trust({ generation: 'generation', trusted: true }); update({ ...state, status: 'disconnected', peerCount: 0 }); session.close();
    await Promise.resolve(); await Promise.resolve();
    expect(remove).not.toHaveBeenCalled(); expect(room.close).not.toHaveBeenCalled(); expect(mocks.resume).not.toHaveBeenCalled();
  });
  it.each(['dismiss', 'timeout', 'close'] as const)('never makes delayed %s confirmation resumable', async (terminal) => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<void>();
    const room = { roomId: 'R'.repeat(43), ownerCapability: 'O'.repeat(43), roomJoinCode: '123456', authCode: '654321',
      deadline: performance.now() + 600_000, options: { generation: 'generation' }, close: vi.fn(async () => undefined) };
    mocks.pairing.mockResolvedValueOnce(room).mockImplementation(() => new Promise(() => undefined));
    let values: ReceiverResumeBinding[] = [];
    const remove = vi.fn(async (id: string) => { values = values.filter((item) => item.bindingId !== id); });
    const store = { get: async () => values, replace: async (next: ReceiverResumeBinding[]) => { values = next; }, delete: remove };
    mocks.provision.mockImplementation(async (_url: string, authority: { roomId: string; ownerCapability: string }, peer: { bindingId: string; resumePassword: string }) => {
      await pending.promise; const binding = { ...peer, expiresAt: Date.now() + 60_000, roomId: authority.roomId, ownerCapability: authority.ownerCapability };
      values.push(binding); return { binding, previous: [], rollback: async () => undefined };
    });
    let update: (state: ReceiverState) => void = () => undefined;
    let install: (binding: { bindingId: string; resumePassword: string }) => Promise<void> = async () => undefined;
    const disconnected: ReceiverState = { status: 'disconnected', command: null, presentationEpoch: 0, stream: null, peerCount: 0, error: null };
    const controller = { listening: Promise.resolve(), close: vi.fn(), send: vi.fn(), revokePresenter: vi.fn(),
      confirmSas: vi.fn(() => update(disconnected)) };
    mocks.receiver.mockImplementation((_options: object, _asset: object, state: typeof update, binding: typeof install) => { update = state; install = binding; return controller; });
    let decision: object | null = null;
    const context = { instanceId: 'receiver', config: { relayUrl: 'https://relay.example', sasTimeoutSeconds: 10 },
      validateNativeOrigin: async () => undefined, secureWebRtcCryptoAsset: async () => ({ bytes: new Uint8Array(), sha256: 'hash' }),
      setCastState: async () => undefined, getCastState: async () => ({ sasDecision: decision }), reportStatus: vi.fn(), castResume: store,
      telemetry: { disclose: vi.fn(), failure: vi.fn(), ingest: vi.fn() } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    await vi.waitFor(() => expect(mocks.receiver).toHaveBeenCalledOnce());
    update({ ...disconnected, status: 'paired', peerCount: 1, sas: '123456', sasTrusted: false });
    const binding = { bindingId: 'B'.repeat(43), resumePassword: 'P'.repeat(43) };
    const result = install(binding).catch((error: Error) => error);
    if (terminal === 'close') session.close();
    else if (terminal === 'timeout') await vi.advanceTimersByTimeAsync(10_001);
    else { decision = { action: 'sas', sas: '123456', decision: 'dismiss', version: 1 }; await vi.advanceTimersByTimeAsync(201); }
    pending.resolve();
    expect(await result).toBeInstanceOf(Error);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith(binding.bindingId));
    expect(values).toEqual([]); expect(room.close).toHaveBeenCalled(); expect(mocks.resume).not.toHaveBeenCalled();
    session.close();
  });
});
