import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import { MAX_CAST_RESUME_LIFETIME_MS } from '@/cast-protocol/lifetime';
import type { provisionReceiverResume } from './resume-lifecycle';
import type * as ReceiverClient from '@/core/cast/setup/receiver-client';
import type { CastSessionOptions } from '@/cast-protocol';

type ProvisionResume = typeof provisionReceiverResume;
const mocks = vi.hoisted(() => ({ createPairingSession: vi.fn(), createResumeSession: vi.fn(), createPluginReceiver: vi.fn(), provisionReceiverResume: vi.fn<ProvisionResume>() }));
vi.mock('./pairing', () => ({ createPairingSession: mocks.createPairingSession }));
vi.mock('@/core/cast/setup/receiver-client', async (original) => ({ ...await original<typeof ReceiverClient>(), createResumeSession: mocks.createResumeSession }));
vi.mock('./resume-lifecycle', () => ({ provisionReceiverResume: mocks.provisionReceiverResume }));
vi.mock('../receiver', () => ({ createPluginReceiver: mocks.createPluginReceiver }));
import { createScreenSession } from './screen-session';

const lifecycleTick = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve(); };
describe('screen session room lifecycle', () => {
  it('logs a queue application rejection once and preserves the explicit conflict response', async () => {
    const pairing = { roomJoinCode: '123411', authCode: '111111', deadline: performance.now() + 60_000, options: { generation: 'test-generation' }, close: vi.fn(() => Promise.resolve()) };
    mocks.createPairingSession.mockResolvedValueOnce(pairing);
    const receiver = { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() };
    mocks.createPluginReceiver.mockReturnValue(receiver);
    const failure = vi.fn();
    const context = { config: { relayUrl: 'wss://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()),
      telemetry: { failure, ingest: vi.fn(), disclose: vi.fn() } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    await vi.waitFor(() => expect(mocks.createPluginReceiver).toHaveBeenCalled());
    const call = mocks.createPluginReceiver.mock.calls[0]!;
    const onConnection = call[6] as (event: { generation: string; trusted: boolean }) => void;
    const onMessage = call[5] as (message: { type: 'queue-mutation'; mutation: { type: 'queue-clear'; expectedRevision: number } }, send: typeof receiver.send) => void;
    onConnection({ generation: 'test-generation', trusted: true });
    const queue = session.state.queue;
    receiver.send.mockClear();
    onMessage({ type: 'queue-mutation', mutation: { type: 'queue-clear', expectedRevision: 1 } }, receiver.send);
    expect(session.state.queue).toBe(queue);
    expect(failure).toHaveBeenCalledOnce();
    expect(failure).toHaveBeenCalledWith({ operation: 'cast.queue.apply', category: 'invalid_input', attributes: { stage: 'queue.apply', revision: 0 } });
    expect(receiver.send).toHaveBeenCalledOnce();
    expect(receiver.send).toHaveBeenCalledWith({ type: 'queue-snapshot', snapshot: queue, conflict: true, pairingVisible: false });
    session.close();
  });

  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetAllMocks(); mocks.provisionReceiverResume.mockImplementation(async (_relayUrl, room, peer, store) => {
    const binding = { bindingId: peer.bindingId, resumePassword: peer.resumePassword, roomId: room.roomId, ...(room.ownerCapability ? { ownerCapability: room.ownerCapability } : {}), expiresAt: Date.now() + MAX_CAST_RESUME_LIFETIME_MS };
    await store.replace([binding]); return { binding, previous: [], rollback: async () => undefined };
  }); });
  it.each([false, true])('replaces a failed pre-authentication room immediately, including synchronous initialization=%s', async (synchronous) => {
    const rooms = [0, 1].map((index) => ({ options: { generation: `generation-${index}` }, roomJoinCode: String(index + 1).repeat(6), authCode: '654321', deadline: performance.now() + 300_000, close: vi.fn(async () => {}) }));
    mocks.createPairingSession.mockResolvedValueOnce(rooms[0]).mockResolvedValueOnce(rooms[1]);
    let firstUpdate!: (state: Record<string, unknown>) => void;
    const receivers = rooms.map(() => ({ listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() }));
    const error = { status: 'error', command: null, presentationEpoch: 0, stream: null, peerCount: 0, error: 'Cast connection failed' };
    mocks.createPluginReceiver.mockImplementationOnce((_options, _asset, update: (state: Record<string, unknown>) => void) => { firstUpdate = update; if (synchronous) update(error); return receivers[0]; }).mockReturnValueOnce(receivers[1]);
    const context = { config: { relayUrl: 'wss://relay.example' }, secureWebRtcCryptoAsset: vi.fn(async () => ({ bytes: new Uint8Array(), sha256: '' })),
      validateNativeOrigin: vi.fn(async () => {}), setCastState: vi.fn(async () => {}), reportStatus: vi.fn(), telemetry: { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    try {
      if (!synchronous) { await vi.waitFor(() => expect(mocks.createPluginReceiver).toHaveBeenCalledOnce()); firstUpdate(error); }
      await vi.waitFor(() => expect(session.state.roomJoinCode).toBe(rooms[1]!.roomJoinCode));
      expect(receivers[0]!.close).toHaveBeenCalledOnce(); expect(rooms[0]!.close).toHaveBeenCalledOnce();
      expect(receivers[1]!.close).not.toHaveBeenCalled(); expect(rooms[1]!.close).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it('replaces a failed fresh pairing room without retiring another connected sender', async () => {
    const rooms = [0, 1, 2].map((index) => ({ options: { generation: `generation-${index}` }, roomJoinCode: String(index + 1).repeat(6), authCode: '654321', deadline: performance.now() + 300_000, close: vi.fn(async () => {}) }));
    rooms.forEach((room) => mocks.createPairingSession.mockResolvedValueOnce(room));
    const updates: Array<(state: Record<string, unknown>) => void> = []; const receivers = rooms.map(() => ({ listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() }));
    mocks.createPluginReceiver.mockImplementation((_options, _asset, update: (state: Record<string, unknown>) => void) => { const index = updates.length; updates.push(update); return receivers[index]; });
    const context = { config: { relayUrl: 'wss://relay.example' }, secureWebRtcCryptoAsset: vi.fn(async () => ({ bytes: new Uint8Array(), sha256: '' })),
      validateNativeOrigin: vi.fn(async () => {}), setCastState: vi.fn(async () => {}), reportStatus: vi.fn(), telemetry: { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    try {
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      updates[0]!({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null });
      await vi.waitFor(() => expect(updates).toHaveLength(2));
      updates[1]!({ status: 'error', command: null, presentationEpoch: 0, stream: null, peerCount: 0, error: 'Cast connection failed' });
      await vi.waitFor(() => expect(session.state.roomJoinCode).toBe(rooms[2]!.roomJoinCode));
      expect(session.state.peerCount).toBe(1); expect(receivers[0]!.close).not.toHaveBeenCalled(); expect(rooms[0]!.close).not.toHaveBeenCalled();
      expect(receivers[1]!.close).toHaveBeenCalledOnce(); expect(rooms[1]!.close).toHaveBeenCalledOnce();
    } finally { session.close(); }
  });

  it('rotates an unpaired room at expiry', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1_000);
    const first = { roomJoinCode: '123411', authCode: '111111', deadline: performance.now() + 31_000, options: {}, renew: vi.fn(), close: vi.fn(() => Promise.resolve()) };
    const second = { roomJoinCode: '567822', authCode: '222222', deadline: performance.now() + 64_000, options: {}, renew: vi.fn(), close: vi.fn(() => Promise.resolve()) };
    mocks.createPairingSession.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    mocks.createPluginReceiver.mockReturnValue({ listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn() });
    const context = { config: { relayUrl: 'https://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()),
      reportStatus: vi.fn() } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.advanceTimersByTimeAsync(1);
    expect(session.state.roomJoinCode).toBe(first.roomJoinCode); expect(session.state.authCode).toBe(first.authCode);
    await vi.advanceTimersByTimeAsync(31_001); await lifecycleTick();
    expect(first.close).toHaveBeenCalledOnce(); expect(mocks.createPairingSession).toHaveBeenCalledTimes(2);
    expect(session.state.roomJoinCode).toBe(second.roomJoinCode); expect(session.state.authCode).toBe(second.authCode); session.close();
  });
  it('never sends live media through host state RPC', async () => {
    const pairing = { roomJoinCode: '123411', authCode: '111111', deadline: performance.now() + 60_000, options: {}, renew: vi.fn(), close: vi.fn(() => Promise.resolve()) };
    mocks.createPairingSession.mockResolvedValueOnce(pairing);
    mocks.createPluginReceiver.mockImplementation((_options, _asset, onState: (state: object) => void) => {
      onState({ status: 'connecting', command: null, stream: {} as MediaStream, peerCount: 0, error: null });
      return { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn() };
    });
    const setCastState = vi.fn<(state: Record<string, unknown>) => Promise<void>>(() => Promise.resolve());
    const context = { config: { relayUrl: 'https://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState, reportStatus: vi.fn() } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(setCastState).toHaveBeenCalled());
    for (const [state] of setCastState.mock.calls) {
      expect(state).not.toHaveProperty('stream'); expect(state).not.toHaveProperty('screenStream');
    }
    session.close();
  });

  it('displays the receiver SAS for comparison and defers trust to the sender', async () => {
    const pairing = { roomJoinCode: '123411', authCode: '111111', deadline: performance.now() + 60_000, options: {}, close: vi.fn(() => Promise.resolve()) };
    mocks.createPairingSession.mockResolvedValueOnce(pairing);
    let callback: ((state: Record<string, unknown>) => void) | undefined;
    const receiver = { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() };
    mocks.createPluginReceiver.mockImplementation((_options, _asset, onState: (state: Record<string, unknown>) => void) => {
      callback = onState; return receiver;
    });
    const setCastState = vi.fn<(state: Record<string, unknown>) => Promise<void>>(() => Promise.resolve());
    const context = { config: { relayUrl: 'https://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState, reportStatus: vi.fn(), log: vi.fn() } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(callback).toBeTypeOf('function'));
    callback?.({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null, sas: '654321', sasTrusted: false });
    expect(session.state.sas).toBe('654321'); expect(session.state.sasTrusted).not.toBe(true);
    expect(receiver.confirmSas).not.toHaveBeenCalled();
    expect(setCastState).toHaveBeenCalledWith(expect.objectContaining({ sas: '654321' }));
    session.close();
  });
  it('publishes the sender-confirmed SAS transition so pairing UI can close', async () => {
    const pairing = { roomJoinCode: '123411', authCode: '111111', deadline: performance.now() + 60_000, options: {}, close: vi.fn(() => Promise.resolve()) };
    mocks.createPairingSession.mockResolvedValueOnce(pairing);
    let callback: ((state: Record<string, unknown>) => void) | undefined;
    mocks.createPluginReceiver.mockImplementation((_options, _asset, onState: (state: Record<string, unknown>) => void) => {
      callback = onState; return { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() };
    });
    const context = { config: { relayUrl: 'https://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()), reportStatus: vi.fn() } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(callback).toBeTypeOf('function'));
    callback?.({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null, sas: '654321', sasTrusted: false });
    expect(session.state.sas).toBe('654321');
    callback?.({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null, sasTrusted: true });
    expect(session.state.sas).toBeUndefined(); expect(session.state.sasTrusted).toBe(true);
    callback?.({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null });
    expect(session.state.sasTrusted).toBe(true); session.close();
  });
  it('clears failed verification on disconnect without discarding the next pairing room', async () => {
    const rooms = ['111111', '222222'].map((roomJoinCode) => ({ roomJoinCode, authCode: '444444', deadline: performance.now() + 60_000, options: {}, close: vi.fn(() => Promise.resolve()) }));
    mocks.createPairingSession.mockResolvedValueOnce(rooms[0]).mockResolvedValueOnce(rooms[1]);
    const states: Array<(state: Record<string, unknown>) => void> = [];
    mocks.createPluginReceiver.mockImplementation((_options, _asset, onState: (state: Record<string, unknown>) => void) => {
      states.push(onState); return { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() };
    });
    const context = { config: { relayUrl: 'https://relay.example' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()), reportStatus: vi.fn() } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(states).toHaveLength(1));
    states[0]!({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null, sas: '654321', sasTrusted: false });
    await vi.waitFor(() => expect(session.state.roomJoinCode).toBe('222222'));
    states[0]!({ status: 'error', command: null, presentationEpoch: 0, stream: null, peerCount: 0, error: 'Cast connection failed' });
    expect(session.state.sas).toBeUndefined(); expect(session.state.sasTrusted).not.toBe(true);
    expect(session.state.roomJoinCode).toBe('222222'); expect(session.state.peerCount).toBe(0);
    session.close();
  });
  it('hides and rejects the receiver SAS after the configured timeout elapses', async () => {
    vi.useFakeTimers();
    const pairing = { roomJoinCode: '123411', authCode: '111111', deadline: performance.now() + 600_000, options: {}, close: vi.fn(() => Promise.resolve()) };
    mocks.createPairingSession.mockResolvedValue(pairing);
    let callback: ((state: Record<string, unknown>) => void) | undefined;
    const receiver = { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() };
    mocks.createPluginReceiver.mockImplementation((_options, _asset, onState: (state: Record<string, unknown>) => void) => {
      callback = onState; return receiver;
    });
    const context = { config: { relayUrl: 'https://relay.example', senderUrl: '/cast.html', sasTimeoutSeconds: 10 }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()), reportStatus: vi.fn(), log: vi.fn(), telemetry: { disclose: vi.fn(), failure: vi.fn() } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(callback).toBeTypeOf('function'));
    callback?.({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null, sas: '654321', sasTrusted: false });
    expect(session.state.sas).toBe('654321');
    await vi.advanceTimersByTimeAsync(10_001);
    expect(session.state.sas).toBeUndefined(); expect(session.state.sasTrusted).not.toBe(true);
    expect(receiver.confirmSas).toHaveBeenCalledWith(false);
    session.close();
  });

  it('keeps another connected room alive when one receiver disconnects', async () => {
    const rooms = ['111111', '222222', '333333'].map((roomJoinCode) => ({
      roomJoinCode, authCode: '444444', deadline: performance.now() + 60_000, options: {}, renew: vi.fn(), close: vi.fn(() => Promise.resolve()),
    }));
    mocks.createPairingSession.mockResolvedValueOnce(rooms[0]).mockResolvedValueOnce(rooms[1]).mockResolvedValueOnce(rooms[2]);
    const callbacks: Array<(state: { status: 'paired' | 'disconnected'; command: null; stream: null; peerCount: number; error: null }) => void> = [];
    const receivers = rooms.map(() => ({ listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn() }));
    mocks.createPluginReceiver.mockImplementation((_options, _asset, onState: (state: Parameters<(typeof callbacks)[number]>[0]) => void) => {
      callbacks.push(onState); return receivers[callbacks.length - 1];
    });
    const setCastState = vi.fn<(state: Record<string, unknown>) => Promise<void>>(() => Promise.resolve());
    const context = { config: { relayUrl: 'https://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState, reportStatus: vi.fn() } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    callbacks[0]!({ status: 'paired', command: null, stream: null, peerCount: 1, error: null });
    await vi.waitFor(() => expect(callbacks).toHaveLength(2));
    callbacks[1]!({ status: 'paired', command: null, stream: null, peerCount: 1, error: null });
    await vi.waitFor(() => expect(session.state.peerCount).toBe(2));
    callbacks[0]!({ status: 'disconnected', command: null, stream: null, peerCount: 0, error: null });
    await vi.waitFor(() => expect(rooms[0]!.close).toHaveBeenCalledOnce());
    expect(receivers[0]!.close).toHaveBeenCalledOnce();
    expect(receivers[1]!.close).not.toHaveBeenCalled();
    expect(session.state.peerCount).toBe(1);
    expect(session.state.status).toBe('paired');
    for (const call of setCastState.mock.calls) expect(() => structuredClone(call[0])).not.toThrow();
    session.close();
  });
  it('clears the active stream when its presenter stops sharing', async () => {
    const room = { roomJoinCode: '111111', authCode: '444444', deadline: performance.now() + 60_000,
      options: {}, renew: vi.fn(), close: vi.fn(() => Promise.resolve()) };
    mocks.createPairingSession.mockResolvedValue(room);
    let callback: ((state: { status: 'casting' | 'paired'; command: null; stream: MediaStream | null; presentationEpoch: number; peerCount: number; error: null }) => void) | undefined;
    mocks.createPluginReceiver.mockImplementation((_options, _asset, onState: NonNullable<typeof callback>) => {
      callback = onState; return { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn() };
    });
    const context = { config: { relayUrl: 'https://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()),
      reportStatus: vi.fn(), log: vi.fn() } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(callback).toBeTypeOf('function'));
    const stream = {} as MediaStream;
    callback?.({ status: 'casting', command: null, stream, presentationEpoch: 1, peerCount: 1, error: null });
    expect(session.state.stream).toBe(stream);
    callback?.({ status: 'paired', command: null, stream: null, presentationEpoch: 1, peerCount: 1, error: null });
    expect(session.state.stream).toBeNull(); expect(session.state.status).toBe('paired'); session.close();
  });
  it('keeps a trusted fresh-pair receiver alive while allocating the next pairing room', async () => {
    const rooms = ['111111', '222222'].map((roomJoinCode, index) => ({
      roomJoinCode, authCode: '444444', deadline: performance.now() + 60_000, options: { generation: `generation-${index}` }, close: vi.fn(() => Promise.resolve()),
    }));
    mocks.createPairingSession.mockResolvedValueOnce(rooms[0]).mockResolvedValueOnce(rooms[1]);
    const states: Array<(state: Record<string, unknown>) => void> = [];
    const messages: Array<(message: { type: string; mutation?: object }) => void> = [];
    const connections: Array<(event: { generation: string; trusted: boolean }) => void> = [];
    const receivers = rooms.map(() => ({ listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() }));
    mocks.createPluginReceiver.mockImplementation((_options, _asset, onState: (state: Record<string, unknown>) => void,
      _binding, _revoke, onMessage: (message: { type: string; mutation?: object }, send: () => void) => void,
      onConnection: (event: { generation: string; trusted: boolean }) => void) => {
      const index = states.length; states.push(onState); messages.push((message) => onMessage(message, vi.fn())); connections.push(onConnection); return receivers[index];
    });
    const context = { config: { relayUrl: 'https://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()), reportStatus: vi.fn() } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(states).toHaveLength(1));
    states[0]!({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null });
    connections[0]!({ generation: 'generation-0', trusted: true });
    await vi.waitFor(() => expect(states).toHaveLength(2));
    expect(receivers[0]!.close).not.toHaveBeenCalled(); expect(rooms[0]!.close).not.toHaveBeenCalled(); expect(session.state.peerCount).toBe(1);
    const command = { sourceKind: 'website', sourceUrl: 'https://example.test', muted: false, outputMode: 'audio-video' };
    messages[0]!({ type: 'queue-mutation', mutation: { type: 'queue-add', item: { id: '0123456789abcdef', command }, expectedRevision: 0 } });
    expect(session.state.queue.revision).toBe(1);
    states[0]!({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null });
    expect(session.state.peerCount).toBe(1); expect(receivers[0]!.close).not.toHaveBeenCalled(); session.close();
  });
  it('accepts authenticated messages only after the exact receiver generation is trusted', async () => {
    const options = { mode: 'pairing', relayUrl: 'https://relay.example', roomJoinCode: '123456', authCode: '654321', attachmentTicket: 'T'.repeat(43), generation: 'expected-generation' } as const;
    const pairing = { roomJoinCode: '123411', authCode: '111111', deadline: performance.now() + 60_000, options, close: vi.fn(() => Promise.resolve()) };
    mocks.createPairingSession.mockResolvedValueOnce(pairing);
    let message: ((value: { type: string; mutation?: object; visible?: boolean }) => void) | undefined;
    let connection: ((event: { generation: string; trusted: boolean }) => void) | undefined;
    const send = vi.fn();
    mocks.createPluginReceiver.mockImplementation((_options, _asset, _state, _binding, _revoke,
      onMessage: (value: { type: string; mutation?: object; visible?: boolean }, outgoing: (message: object) => void) => void,
      onConnection: (event: { generation: string; trusted: boolean }) => void) => {
      message = (value) => { onMessage(value, send); }; connection = onConnection;
      connection?.({ generation: 'wrong-generation', trusted: true });
      return { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send };
    });
    const context = { config: { relayUrl: 'https://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()), reportStatus: vi.fn() } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(message).toBeTypeOf('function'));
    const command = { sourceKind: 'website', sourceUrl: 'https://example.test', muted: false, outputMode: 'audio-video' };
    const mutation = { type: 'queue-add', item: { id: '0123456789abcdef', command }, expectedRevision: 0 };
    message?.({ type: 'pair-display-request', visible: true }); message?.({ type: 'queue-mutation', mutation });
    expect(session.state.pairingReveal).toBe(0); expect(session.state.queue.revision).toBe(0); expect(send).not.toHaveBeenCalled();
    connection?.({ generation: 'wrong-generation', trusted: true }); message?.({ type: 'queue-mutation', mutation });
    expect(session.state.queue.revision).toBe(0);
    connection?.({ generation: options.generation, trusted: true }); message?.({ type: 'pair-display-request', visible: true }); message?.({ type: 'queue-mutation', mutation });
    expect(session.state.pairingReveal).toBe(1); expect(session.state.queue.revision).toBe(1); expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'queue-snapshot' }));
    session.close();
  });
  it('preserves authoritative playback and queue while a sender reconnects', async () => {
    const rooms = ['111111', '222222'].map((roomJoinCode, index) => ({ roomJoinCode, authCode: '444444', deadline: performance.now() + 60_000, options: { generation: String(index) }, close: vi.fn(() => Promise.resolve()) }));
    mocks.createPairingSession.mockResolvedValueOnce(rooms[0]).mockResolvedValueOnce(rooms[1]);
    const callbacks: Array<(state: Record<string, unknown>) => void> = [];
    const messages: Array<(message: { type: string; mutation?: object }) => void> = [];
    const receivers = rooms.map(() => ({ listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() }));
    mocks.createPluginReceiver.mockImplementation((_options, _asset, onState: (state: Record<string, unknown>) => void,
      _binding, _revoke, onMessage: (message: { type: string; mutation?: object }, send: () => void) => void,
      onConnection: (event: { generation: string; trusted: boolean }) => void) => {
      const index = callbacks.length; callbacks.push(onState); messages.push((message) => onMessage(message, vi.fn())); queueMicrotask(() => onConnection({ generation: String(index), trusted: true })); return receivers[index];
    });
    const context = { config: { relayUrl: 'https://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()), reportStatus: vi.fn() } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    await Promise.resolve();
    const command = { sourceKind: 'website', sourceUrl: 'https://example.test', muted: false, outputMode: 'audio-video' };
    callbacks[0]!({ status: 'casting', command, presentationEpoch: 1, stream: null, peerCount: 1, error: null });
    messages[0]!({ type: 'queue-mutation', mutation: { type: 'queue-add', item: { id: '0123456789abcdef', command }, expectedRevision: 0 } });
    const before = { command: session.state.command, epoch: session.state.presentationEpoch, queue: session.state.queue };
    callbacks[0]!({ status: 'disconnected', command: null, presentationEpoch: 1, stream: null, peerCount: 0, error: null });
    await vi.waitFor(() => expect(callbacks).toHaveLength(2));
    await Promise.resolve();
    callbacks[1]!({ status: 'connecting', command: null, presentationEpoch: 0, stream: null, peerCount: 0, error: null });
    expect(session.state).toMatchObject({ command: before.command, presentationEpoch: before.epoch, queue: before.queue });
    callbacks[1]!({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null });
    messages[1]!({ type: 'queue-mutation', mutation: { type: 'queue-play', itemId: '0123456789abcdef', expectedRevision: 1 } });
    expect(session.state.queue.revision).toBe(2); expect(session.state.command).toEqual({ ...command, paused: false }); session.close();
  });
  it('ignores revoked epochs and permits a genuinely newer A epoch to reacquire', async () => {
    const rooms = ['111111', '222222'].map((roomJoinCode) => ({
      roomJoinCode, authCode: '444444', deadline: performance.now() + 60_000, options: {}, close: vi.fn(() => Promise.resolve()),
    }));
    mocks.createPairingSession.mockResolvedValueOnce(rooms[0]).mockResolvedValueOnce(rooms[1]);
    const callbacks: Array<(state: Record<string, unknown>) => void> = [];
    const receivers = rooms.map(() => ({ listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn() }));
    mocks.createPluginReceiver.mockImplementation((_options, _asset, onState: (state: Record<string, unknown>) => void) => {
      callbacks.push(onState); return receivers[callbacks.length - 1];
    });
    const context = { config: { relayUrl: 'https://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()), reportStatus: vi.fn() } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    const firstCommand = { sourceKind: 'youtube', sourceUrl: 'first', muted: false, outputMode: 'audio-video' };
    callbacks[0]!({ status: 'casting', command: firstCommand, presentationEpoch: 1, stream: null, peerCount: 1, error: null });
    await vi.waitFor(() => expect(callbacks).toHaveLength(2));
    callbacks[1]!({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null });
    const secondCommand = { sourceKind: 'youtube', sourceUrl: 'second', muted: false, outputMode: 'audio-video' };
    callbacks[1]!({ status: 'casting', command: secondCommand, presentationEpoch: 1, stream: null, peerCount: 1, error: null });
    expect(receivers[0]!.revokePresenter).toHaveBeenCalledWith(1);
    callbacks[0]!({ status: 'paired', command: null, presentationEpoch: 1, stream: null, peerCount: 1, error: null });
    callbacks[0]!({ status: 'casting', command: firstCommand, presentationEpoch: 1, stream: null, peerCount: 1, error: null });
    expect(session.state.command).toEqual(secondCommand);
    callbacks[0]!({ status: 'casting', command: { ...firstCommand, sourceUrl: 'fresh' }, presentationEpoch: 2, stream: null, peerCount: 1, error: null });
    expect(session.state.command?.sourceUrl).toBe('fresh');
    expect(receivers[1]!.revokePresenter).toHaveBeenCalledWith(1);
    callbacks[1]!({ status: 'paired', command: null, presentationEpoch: 1, stream: null, peerCount: 1, error: null });
    expect(session.state.command?.sourceUrl).toBe('fresh'); session.close();
  });
  it('does not retain or reclaim with contentless casting state at a revoked epoch', async () => {
    const rooms = ['111111', '222222'].map((roomJoinCode) => ({
      roomJoinCode, authCode: '444444', deadline: performance.now() + 60_000, options: {}, close: vi.fn(() => Promise.resolve()),
    }));
    mocks.createPairingSession.mockResolvedValueOnce(rooms[0]).mockResolvedValueOnce(rooms[1]);
    const callbacks: Array<(state: Record<string, unknown>) => void> = [];
    const receivers = rooms.map(() => ({ listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn() }));
    mocks.createPluginReceiver.mockImplementation((_options, _asset, onState: (state: Record<string, unknown>) => void) => {
      callbacks.push(onState); return receivers[callbacks.length - 1];
    });
    const context = { config: { relayUrl: 'https://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()), reportStatus: vi.fn() } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    const firstCommand = { sourceKind: 'youtube', sourceUrl: 'first', muted: false, outputMode: 'audio-video' };
    callbacks[0]!({ status: 'casting', command: firstCommand, presentationEpoch: 1, stream: null, peerCount: 1, error: null });
    await vi.waitFor(() => expect(callbacks).toHaveLength(2));
    callbacks[1]!({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null });
    const secondCommand = { sourceKind: 'youtube', sourceUrl: 'second', muted: false, outputMode: 'audio-video' };
    callbacks[1]!({ status: 'casting', command: secondCommand, presentationEpoch: 1, stream: null, peerCount: 1, error: null });
    expect(receivers[0]!.revokePresenter).toHaveBeenCalledWith(1);
    callbacks[0]!({ status: 'casting', command: null, presentationEpoch: 1, stream: null, peerCount: 1, error: null });
    expect(session.state.command).toEqual(secondCommand);
    callbacks[1]!({ status: 'paired', command: null, presentationEpoch: 1, stream: null, peerCount: 1, error: null });
    expect(session.state.command).toEqual(secondCommand);
    expect(receivers[0]!.revokePresenter).toHaveBeenCalledTimes(1);
    session.close();
  });
  it('serializes simultaneous sender binding installations without losing either durable sender', async () => {
    const rooms = [0, 1].map((index) => ({ roomId: String(index + 1).repeat(43), ownerCapability: String(index + 3).repeat(43), roomJoinCode: '123456', authCode: '654321', deadline: performance.now() + 60_000, options: { generation: `g-${index}` }, close: vi.fn(async () => {}) }));
    mocks.createPairingSession.mockResolvedValueOnce(rooms[0]).mockResolvedValueOnce(rooms[1]).mockImplementation(() => new Promise(() => {}));
    const updates: Array<(state: Record<string, unknown>) => void> = [];
    const installs: Array<(binding: { bindingId: string; resumePassword: string }) => Promise<void>> = [];
    mocks.createPluginReceiver.mockImplementation((_options, _asset, update: (state: Record<string, unknown>) => void, install: (binding: { bindingId: string; resumePassword: string }) => Promise<void>) => { updates.push(update); installs.push(install); return { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), send: vi.fn(), revokePresenter: vi.fn() }; });
    const stored: Array<{ bindingId: string; resumePassword: string; roomId: string; ownerCapability?: string; expiresAt: number }> = [];
    const persisted = Promise.withResolvers<void>();
    mocks.provisionReceiverResume.mockImplementation(async (_url, room, peer, store) => {
      if (peer.bindingId.startsWith('a')) await persisted.promise;
      const previous = await store.get(); const binding = { ...peer, roomId: room.roomId, expiresAt: Date.now() + MAX_CAST_RESUME_LIFETIME_MS };
      await store.replace([...previous, binding]); return { binding, previous, rollback: async () => {} };
    });
    const context = { config: { relayUrl: 'wss://relay.example' }, validateNativeOrigin: vi.fn(async () => {}), secureWebRtcCryptoAsset: vi.fn(async () => ({ bytes: new Uint8Array(), sha256: 'x' })),
      setCastState: vi.fn(async () => {}), reportStatus: vi.fn(), telemetry: { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() },
      castResume: { get: vi.fn(async () => [...stored]), replace: vi.fn(async (values: typeof stored) => { stored.splice(0, stored.length, ...values); }), delete: vi.fn(async () => {}) } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    try {
      await vi.waitFor(() => expect(installs).toHaveLength(1));
      updates[0]!({ status: 'paired', command: null, stream: null, presentationEpoch: 0, peerCount: 1, error: null });
      await vi.waitFor(() => expect(installs).toHaveLength(2));
      const first = installs[0]!({ bindingId: 'a'.repeat(43), resumePassword: 'A'.repeat(43) });
      const second = installs[1]!({ bindingId: 'b'.repeat(43), resumePassword: 'B'.repeat(43) });
      await expect(installs[1]!({ bindingId: 'a'.repeat(43), resumePassword: 'A'.repeat(43) })).rejects.toThrow('another sender');
      await second;
      expect(stored.map((binding) => binding.bindingId)).toEqual(['b'.repeat(43)]);
      persisted.resolve(); await first;
      await expect(installs[0]!({ bindingId: 'c'.repeat(43), resumePassword: 'C'.repeat(43) })).rejects.toThrow('already has');
      await installs[0]!({ bindingId: 'a'.repeat(43), resumePassword: 'A'.repeat(43) });
      expect(stored.map((binding) => binding.bindingId)).toEqual(['b'.repeat(43), 'a'.repeat(43)]);
      expect(mocks.provisionReceiverResume).toHaveBeenCalledTimes(2);
    } finally { session.close(); }
  });

  it('keeps resumed recovery independent while another binding blocks and pairing expires', async () => {
    vi.useFakeTimers(); const now = Date.now();
    const bindings = ['a', 'b'].map((letter) => ({ bindingId: letter.repeat(43), resumePassword: letter.toUpperCase().repeat(43), roomId: 'R'.repeat(43), ownerCapability: 'O'.repeat(43), expiresAt: now + 60_000 }));
    const rooms = [0, 1].map((index) => ({ options: { generation: `pair-${index}` }, roomJoinCode: String(index + 1).repeat(6), authCode: '654321', deadline: performance.now() + (index + 1) * 1_000, close: vi.fn(async () => {}) }));
    mocks.createPairingSession.mockResolvedValueOnce(rooms[0]).mockResolvedValueOnce(rooms[1]);
    const blocked = Promise.withResolvers<object>(); let firstA = true;
    mocks.createResumeSession.mockImplementation(async (_url: string, id: string) => {
      if (id === bindings[0]!.bindingId && !firstA) return blocked.promise;
      firstA = id === bindings[0]!.bindingId ? false : firstA;
      return { mode: 'resume', generation: `resume-${id}`, relayUrl: 'wss://relay.example/v1/socket', attachmentTicket: 'T'.repeat(43), resumeBindingId: id, resumePassword: new Uint8Array(32) };
    });
    const updates = new Map<string, (state: Record<string, unknown>) => void>();
    mocks.createPluginReceiver.mockImplementation((options: CastSessionOptions, _asset, update: (state: Record<string, unknown>) => void) => {
      if (options.mode === 'resume') updates.set(options.resumeBindingId, update);
      return { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() };
    });
    const context = { config: { relayUrl: 'wss://relay.example' }, castResume: { get: async () => bindings }, secureWebRtcCryptoAsset: async () => ({ bytes: new Uint8Array(), sha256: '' }),
      validateNativeOrigin: async () => {}, setCastState: async () => {}, reportStatus: vi.fn(), telemetry: { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.advanceTimersByTimeAsync(0);
    const connected = { status: 'paired', command: null, stream: null, presentationEpoch: 0, peerCount: 1, error: null };
    updates.get(bindings[0]!.bindingId)!(connected); updates.get(bindings[1]!.bindingId)!(connected);
    updates.get(bindings[0]!.bindingId)!({ ...connected, peerCount: 0, status: 'disconnected' });
    await vi.advanceTimersByTimeAsync(0);
    updates.get(bindings[1]!.bindingId)!({ ...connected, peerCount: 0, status: 'disconnected' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.createResumeSession.mock.calls.filter((call) => call[1] === bindings[1]!.bindingId)).toHaveLength(2);
    expect(mocks.createPairingSession).toHaveBeenCalledTimes(2);
    session.close(); blocked.resolve({});
  });

  it('rejects a binding read delivered after unlink from a previous presentation session', async () => {
    vi.useFakeTimers(); const read = Promise.withResolvers<Array<{ bindingId: string; resumePassword: string; roomId: string; ownerCapability: string; expiresAt: number }>>();
    const context = { config: { relayUrl: 'wss://relay.example' }, getCastState: vi.fn(async () => ({ sasDecision: { action: 'unlink', sessionId: 'previous-session', version: 1 } })),
      castResume: { get: () => read.promise, delete: vi.fn(async () => {}) }, setCastState: vi.fn(async () => {}), telemetry: { disclose: vi.fn(), failure: vi.fn() },
      validateNativeOrigin: vi.fn(async () => {}), secureWebRtcCryptoAsset: vi.fn(async () => ({ bytes: new Uint8Array(), sha256: '' })) } as unknown as GuestWidgetContext;
    mocks.createPairingSession.mockImplementation(() => new Promise(() => {}));
    const session = createScreenSession(context); await vi.advanceTimersByTimeAsync(200);
    read.resolve([{ bindingId: 'a'.repeat(43), resumePassword: 'A'.repeat(43), roomId: 'R'.repeat(43), ownerCapability: 'O'.repeat(43), expiresAt: Date.now() + 60_000 }]);
    await read.promise; await lifecycleTick();
    expect(mocks.createResumeSession).not.toHaveBeenCalled(); expect(mocks.createPluginReceiver).not.toHaveBeenCalled(); session.close();
  });

  it('does not construct a receiver after disposal during crypto asset loading', async () => {
    const asset = Promise.withResolvers<{ bytes: Uint8Array; sha256: string }>();
    const loadAsset = vi.fn(() => asset.promise);
    const context = { config: { relayUrl: 'wss://relay.example' }, validateNativeOrigin: vi.fn(async () => {}), secureWebRtcCryptoAsset: loadAsset,
      setCastState: vi.fn(async () => {}), telemetry: { failure: vi.fn(), disclose: vi.fn() }, reportStatus: vi.fn() } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    await vi.waitFor(() => expect(loadAsset).toHaveBeenCalledOnce()); session.close();
    asset.resolve({ bytes: new Uint8Array(), sha256: 'x' });
    await asset.promise; await lifecycleTick();
    expect(mocks.createPairingSession).not.toHaveBeenCalled(); expect(mocks.createPluginReceiver).not.toHaveBeenCalled();
  });

  it('settles binding after relay provisioning without opening a parallel receiver', async () => {
    const pairing = { roomId: 'R'.repeat(43), ownerCapability: 'O'.repeat(43), roomJoinCode: '123411', authCode: '111111', deadline: performance.now() + 60_000, options: { generation: 'pair-generation' }, close: vi.fn(() => Promise.resolve()) };
    const never = Promise.withResolvers<never>(); mocks.createPairingSession.mockResolvedValueOnce(pairing).mockImplementation(() => never.promise);
    let install: ((binding: { bindingId: string; resumePassword: string }) => Promise<void>) | undefined;
    const pairingReceiver = { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() };
    mocks.createPluginReceiver.mockImplementation((_options, _asset, _state, onBinding: typeof install) => { install = onBinding; return pairingReceiver; });
    const stored: Array<{ bindingId: string; resumePassword: string; roomId: string; ownerCapability?: string; expiresAt: number }> = [];
    const replace = vi.fn((bindings: typeof stored) => { stored.splice(0, stored.length, ...bindings); return Promise.resolve(); });
    mocks.provisionReceiverResume.mockImplementationOnce(async (relayUrl, room, peer, store) => {
      const binding = { bindingId: peer.bindingId, resumePassword: peer.resumePassword, roomId: room.roomId, ...(room.ownerCapability ? { ownerCapability: room.ownerCapability } : {}), expiresAt: Date.now() + MAX_CAST_RESUME_LIFETIME_MS };
      await store.replace([binding]); expect(relayUrl).toBe('https://relay.example/');
      return { binding, previous: [], rollback: async () => undefined };
    });
    const context = { config: { relayUrl: 'wss://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()), secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()), reportStatus: vi.fn(),
      castResume: { get: vi.fn(() => Promise.resolve([...stored])), replace, delete: vi.fn(() => Promise.resolve()) } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(install).toBeTypeOf('function'));
    await install!({ bindingId: 'a'.repeat(43), resumePassword: 'A'.repeat(43) });
    expect(mocks.provisionReceiverResume).toHaveBeenCalledWith('https://relay.example/', pairing, expect.objectContaining({ bindingId: 'a'.repeat(43) }), context.castResume, expect.any(AbortSignal), undefined, undefined, expect.any(Function));
    expect(replace).toHaveBeenCalledWith([expect.objectContaining({ roomId: pairing.roomId, ownerCapability: pairing.ownerCapability })]);
    expect(mocks.createPluginReceiver).toHaveBeenCalledOnce(); session.close();
  });
  it('revokes delayed unconfirmed binding persistence instead of starting a resume listener', async () => {
    const pairing = { roomId: 'R'.repeat(43), ownerCapability: 'O'.repeat(43), roomJoinCode: '123411', authCode: '111111', deadline: performance.now() + 60_000, options: { generation: 'pair-generation' }, close: vi.fn(() => Promise.resolve()) };
    const never = Promise.withResolvers<never>(); mocks.createPairingSession.mockResolvedValueOnce(pairing).mockImplementation(() => never.promise);
    const persisted = Promise.withResolvers<void>(); mocks.provisionReceiverResume.mockImplementationOnce(async (_relayUrl, room, peer, store) => {
      await persisted.promise; const binding = { ...peer, expiresAt: Date.now() + MAX_CAST_RESUME_LIFETIME_MS, roomId: room.roomId, ...(room.ownerCapability ? { ownerCapability: room.ownerCapability } : {}) };
      await store.replace([binding]); return { binding, previous: [], rollback: async () => undefined };
    });
    let install: ((binding: { bindingId: string; resumePassword: string }) => Promise<void>) | undefined; let update: ((state: Record<string, unknown>) => void) | undefined;
    mocks.createPluginReceiver.mockImplementationOnce((_options, _asset, onState: typeof update, onBinding: typeof install) => { update = onState; install = onBinding; return { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn() }; });
    mocks.createResumeSession.mockResolvedValue({ mode: 'resume', relayUrl: 'wss://relay.example/v1/socket', generation: 'resume-generation', attachmentTicket: 'T'.repeat(43), bindingId: 'a'.repeat(43), resumePassword: new Uint8Array(32) });
    const removeBinding = vi.fn(() => Promise.resolve());
    const context = { config: { relayUrl: 'wss://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()), secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()), reportStatus: vi.fn(), castResume: { get: vi.fn(() => Promise.resolve([])), replace: vi.fn(() => Promise.resolve()), delete: removeBinding } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(install).toBeTypeOf('function'));
    const pending = install!({ bindingId: 'a'.repeat(43), resumePassword: 'A'.repeat(43) }); update!({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null }); await lifecycleTick(); update!({ status: 'disconnected', command: null, presentationEpoch: 0, stream: null, peerCount: 0, error: null });
    expect(pairing.close).not.toHaveBeenCalled(); expect(mocks.createResumeSession).not.toHaveBeenCalled(); persisted.resolve(); await expect(pending).rejects.toThrow('revoked'); await lifecycleTick();
    await vi.waitFor(() => expect(removeBinding).toHaveBeenCalledWith('a'.repeat(43)));
    expect(pairing.close).toHaveBeenCalled(); expect(mocks.createResumeSession).not.toHaveBeenCalled(); session.close();
  });
  it('allocates a fresh pairing room while an existing resume listener stays pending', async () => {
    const binding = { bindingId: 'b'.repeat(43), resumePassword: 'B'.repeat(43), roomId: 'R'.repeat(43), ownerCapability: 'O'.repeat(43), expiresAt: Date.now() + 60_000 };
    const pairing = { roomJoinCode: '123411', authCode: '111111', deadline: performance.now() + 60_000, options: {}, close: vi.fn(() => Promise.resolve()) };
    mocks.createPairingSession.mockResolvedValueOnce(pairing); mocks.createResumeSession.mockResolvedValueOnce({ mode: 'resume', relayUrl: 'wss://relay.example/v1/socket', generation: 'resume', attachmentTicket: 'T'.repeat(43), bindingId: binding.bindingId, resumePassword: new Uint8Array(32) });
    const pendingListening = Promise.withResolvers<void>(); mocks.createPluginReceiver.mockImplementation((options: { mode?: string }) => ({
      listening: options.mode === 'resume' ? pendingListening.promise : Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() }));
    const context = { config: { relayUrl: 'wss://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()), secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()), reportStatus: vi.fn(), castResume: { get: vi.fn(() => Promise.resolve([binding])), replace: vi.fn(() => Promise.resolve()), delete: vi.fn(() => Promise.resolve()) } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    await vi.waitFor(() => expect(mocks.createPairingSession).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(mocks.createPluginReceiver).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(session.state.roomJoinCode).toBe(pairing.roomJoinCode)); session.close(); pendingListening.resolve();
  });
  it('restarts a disconnected sender while another remains connected and never restarts its revoked listener', async () => {
    const rooms = ['111111', '222222'].map((roomJoinCode, index) => ({ roomId: String(index + 1).repeat(43), ownerCapability: String(index + 3).repeat(43), roomJoinCode, authCode: '444444', deadline: performance.now() + 60_000, options: { generation: `g-${index}` }, close: vi.fn(() => Promise.resolve()) }));
    mocks.createPairingSession.mockResolvedValueOnce(rooms[0]).mockResolvedValueOnce(rooms[1]).mockImplementation(() => new Promise(() => undefined));
    mocks.createResumeSession.mockImplementation(() => new Promise(() => undefined));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    const states: Array<(state: Record<string, unknown>) => void> = []; const bindings: Array<(binding: { bindingId: string; resumePassword: string }) => Promise<void>> = []; const revokes: Array<(bindingId: string) => Promise<void>> = [];
    mocks.createPluginReceiver.mockImplementation((_options, _asset, onState: (state: Record<string, unknown>) => void, onBinding: (binding: { bindingId: string; resumePassword: string }) => Promise<void>, onRevoke: (bindingId: string) => Promise<void>, _message, onConnection: (event: { generation: string; trusted: boolean }) => void) => { const index = states.length; states.push((state) => { if (state.peerCount === 1) onConnection({ generation: `g-${index}`, trusted: true }); onState(state); }); bindings.push(onBinding); revokes.push(onRevoke); return { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() }; });
    const deleteBinding = vi.fn(async () => {});
    const context = { config: { relayUrl: 'wss://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()), secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState: vi.fn(() => Promise.resolve()), reportStatus: vi.fn(), castResume: { get: vi.fn(() => Promise.resolve([])), replace: vi.fn(() => Promise.resolve()), delete: deleteBinding } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context); await vi.waitFor(() => expect(states).toHaveLength(1));
    await bindings[0]!({ bindingId: 'a'.repeat(43), resumePassword: 'A'.repeat(43) }); states[0]!({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null }); await vi.waitFor(() => expect(states).toHaveLength(2));
    await bindings[1]!({ bindingId: 'b'.repeat(43), resumePassword: 'B'.repeat(43) }); states[1]!({ status: 'paired', command: null, presentationEpoch: 0, stream: null, peerCount: 1, error: null }); states[0]!({ status: 'disconnected', command: null, presentationEpoch: 0, stream: null, peerCount: 0, error: null }); await lifecycleTick();
    await vi.waitFor(() => expect(mocks.createResumeSession).toHaveBeenCalledWith(expect.any(String), 'a'.repeat(43), expect.any(Uint8Array), rooms[0]!.ownerCapability, expect.any(AbortSignal)));
    expect(session.state.peerCount).toBe(1);
    await expect(revokes[1]!('a'.repeat(43))).rejects.toThrow('does not belong');
    await revokes[0]!('a'.repeat(43));
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toEqual(new URL('https://relay.example/v1/resume/revoke'));
    expect(vi.mocked(fetch).mock.calls[1]?.[0]).toEqual(new URL(`https://relay.example/v1/rooms/${rooms[0]!.roomId}`));
    expect(rooms[1]!.close).not.toHaveBeenCalled();
    expect(deleteBinding).toHaveBeenCalledWith('a'.repeat(43));
    states[1]!({ status: 'disconnected', command: null, presentationEpoch: 0, stream: null, peerCount: 0, error: null });
    session.close();
    expect(mocks.createResumeSession.mock.calls.filter((call) => call[1] === 'a'.repeat(43))).toHaveLength(1);
  });
  it('logs an actionable transferred failure before publishing error state', async () => {
    const transferredFailure = { name: 'Error', message: 'Penpal signaling request failed', cause: { reason: 'Relay certificate rejected' } };
    mocks.createPairingSession.mockRejectedValueOnce(transferredFailure);
    const calls: string[] = [];
    const setCastState = vi.fn((state: Record<string, unknown>) => { if (state.error) calls.push('publish'); return Promise.resolve(); });
    const failure = vi.fn(); const disclose = vi.fn(() => calls.push('log'));
    const context = { config: { relayUrl: 'https://relay.example', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
      secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'x' })), setCastState, reportStatus: vi.fn(), telemetry: { failure, disclose } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    await vi.waitFor(() => expect(session.state.status).toBe('error'));
    expect(session.state.error).toBe('The plugin service is temporarily unavailable.');
    expect(disclose).toHaveBeenCalledWith(expect.objectContaining({ category: 'dependency_transport', operation: 'cast.session', publicMessage: 'The plugin service is temporarily unavailable.' }));
    expect(failure).not.toHaveBeenCalled();
    expect(calls[0]).toBe('log'); expect(calls.slice(1)).toEqual(['publish', 'publish']);
    session.close();
  });
});
