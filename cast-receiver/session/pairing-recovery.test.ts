import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import { createPairingRecovery } from './pairing-recovery';
import { HttpResponseCleanupError } from '@/core/net/http-response';
const mocks = vi.hoisted(() => ({ pairing: vi.fn(), receiver: vi.fn() }));
vi.mock('./pairing', () => ({ createPairingSession: mocks.pairing }));
vi.mock('../receiver', () => ({ createPluginReceiver: mocks.receiver }));
import { createScreenSession } from './screen-session';

afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });
describe('pairing transport recovery', () => {
  it.each([false, true])('retries primary transient failures with cleanup diagnostics across RPC=%s', async (rpc) => {
    vi.useFakeTimers();
    const aggregate = new HttpResponseCleanupError(new Error('Relay rejected room (503)'), new Error('Body cleanup failed'));
    const failure = rpc ? { name: aggregate.name, message: aggregate.message } : aggregate;
    const allocate = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
    const report = vi.fn(); const controller = new AbortController();
    const recovery = createPairingRecovery(allocate, report, controller.signal);
    try {
      recovery.request(); await vi.advanceTimersByTimeAsync(100);
      expect(allocate).toHaveBeenCalledTimes(2);
      expect(report).toHaveBeenCalledWith(failure);
    } finally { controller.abort(); }
  });
  it('does not retry denied pairing because body cleanup failed', async () => {
    vi.useFakeTimers();
    const failure = new HttpResponseCleanupError(new Error('Relay rejected room (403)'), new TypeError('Body cleanup failed'));
    const allocate = vi.fn().mockRejectedValue(failure); const controller = new AbortController();
    const recovery = createPairingRecovery(allocate, vi.fn(), controller.signal);
    try {
      recovery.request(); await vi.advanceTimersByTimeAsync(60_000);
      expect(allocate).toHaveBeenCalledOnce();
    } finally { controller.abort(); }
  });
  it.each(['initial', 'receiver', 'expiry'] as const)('recovers %s failure after connectivity returns', async (mode) => {
    vi.useFakeTimers();
    let online = mode !== 'initial';
    let nextState!: (state: { status: string; peerCount: number; error: string }) => void;
    const failure = new TypeError('Failed to fetch');
    const close = vi.fn(async () => { if (!online) throw failure; });
    let sequence = 0;
    mocks.pairing.mockImplementation(async () => {
      // Penpal transfers error detail as a plain object, not a local Error instance.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      if (!online) return Promise.reject({ name: failure.name, message: failure.message });
      sequence += 1;
      return { roomJoinCode: String(sequence).repeat(6), authCode: '654321', deadline: performance.now() + 30_000,
        options: { generation: `generation-${sequence}` }, close };
    });
    mocks.receiver.mockImplementation((_options, _asset, update: typeof nextState) => {
      nextState = update;
      return { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn(), revokePresenter: vi.fn(), send: vi.fn() };
    });
    const telemetry = { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() };
    const context = { config: { relayUrl: 'https://relay.example' },
      secureWebRtcCryptoAsset: vi.fn(async () => ({ bytes: new Uint8Array(), sha256: '' })),
      validateNativeOrigin: vi.fn(async () => {}), setCastState: vi.fn(async () => {}),
      getCastState: vi.fn(async () => null), castResume: { get: vi.fn(async () => []) },
      telemetry, reportStatus: vi.fn(),
    } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const firstCode = session.state.roomJoinCode;
      if (mode !== 'initial') {
        expect(firstCode).toBe('111111'); online = false;
        if (mode === 'receiver') nextState({ status: 'error', peerCount: 0, error: 'Cast relay connection failed' });
        else await vi.advanceTimersByTimeAsync(30_001);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(session.state).toMatchObject({ status: 'error', roomJoinCode: '', authCode: '' });
      expect(telemetry.disclose).toHaveBeenCalledWith(expect.objectContaining({ operation: 'cast.session' }));
      const attempts = mocks.pairing.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mocks.pairing.mock.calls.length).toBeGreaterThan(attempts);
      online = true; window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(1);
      expect(session.state.error).toBeNull(); expect(session.state.roomJoinCode).toBe(mode === 'initial' ? '111111' : '222222');
      expect(session.state.status).not.toBe('error');
      if (mode !== 'initial') expect(telemetry.failure).toHaveBeenCalledWith(expect.objectContaining({ operation: 'cast.session.cleanup', cause: failure }));
    } finally { session.close(); }
    const attempts = mocks.pairing.mock.calls.length;
    window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.pairing).toHaveBeenCalledTimes(attempts);
  });
  it.each([false, true])('handles a freshly opened dialog without duplicating allocation, ready=%s', async (ready) => {
    vi.useFakeTimers();
    mocks.pairing.mockImplementation(async () => { if (!ready) throw new TypeError('Failed to fetch');
      return { roomJoinCode: '123456', authCode: '654321', deadline: performance.now() + 300_000, options: {}, close: vi.fn(async () => {}) }; });
    mocks.receiver.mockReturnValue({ listening: Promise.resolve(), close: vi.fn() });
    let version = 0;
    const context = { config: { relayUrl: 'https://relay.example' }, instanceId: 'screen', validateNativeOrigin: vi.fn(async () => {}),
      secureWebRtcCryptoAsset: vi.fn(async () => ({ bytes: new Uint8Array(), sha256: '' })), setCastState: vi.fn(async () => {}),
      getCastState: vi.fn(async () => version ? { sasDecision: { action: 'pairing', version } } : null),
      castResume: { get: vi.fn(async () => []) }, telemetry: { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    try {
      await vi.advanceTimersByTimeAsync(81_100); const attempts = mocks.pairing.mock.calls.length;
      version = 1; await vi.advanceTimersByTimeAsync(200);
      expect(mocks.pairing).toHaveBeenCalledTimes(attempts + (ready ? 0 : 1));
      await vi.advanceTimersByTimeAsync(1_000); expect(mocks.pairing).toHaveBeenCalledTimes(attempts + (ready ? 0 : 1));
      expect(session.state.pairingStatus).toBe(ready ? 'ready' : 'retrying');
    } finally { session.close(); }
  });

  it('backs off repeated receiver setup failures instead of publishing their QR codes', async () => {
    vi.useFakeTimers();
    let ready = false;
    mocks.pairing.mockImplementation(async () => ({ roomJoinCode: '123456', authCode: '654321', deadline: performance.now() + 300_000,
      options: {}, close: vi.fn(async () => {}) }));
    mocks.receiver.mockImplementation((_options, _asset, update: (state: { status: string; peerCount: number; error: string }) => void) => {
      if (!ready) update({ status: 'error', peerCount: 0, error: 'Cast relay connection failed' });
      return { listening: Promise.resolve(), close: vi.fn() };
    });
    const context = { config: { relayUrl: 'https://relay.example' }, validateNativeOrigin: vi.fn(async () => {}),
      secureWebRtcCryptoAsset: vi.fn(async () => ({ bytes: new Uint8Array(), sha256: '' })), setCastState: vi.fn(async () => {}),
      castResume: { get: vi.fn(async () => []) }, telemetry: { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    try {
      await vi.advanceTimersByTimeAsync(81_100); expect(session.state.pairingStatus).toBe('retrying'); expect(session.state.roomJoinCode).toBe('');
      const attempts = mocks.pairing.mock.calls.length; ready = true;
      await vi.advanceTimersByTimeAsync(29_999); expect(mocks.pairing).toHaveBeenCalledTimes(attempts);
      await vi.advanceTimersByTimeAsync(1); expect(session.state.roomJoinCode).toBe('123456'); expect(session.state.pairingStatus).toBe('ready');
    } finally { session.close(); }
  });

  it.each(['transport', 'crypto', 'stalled'] as const)('handles actual pending receiver listening: %s', async (mode) => {
    vi.useFakeTimers(); const pending = Promise.withResolvers<void>();
    const failure = new Error(mode === 'transport' ? 'Cast relay connection failed' : 'WASM integrity failure');
    const rooms = ['123456', '234567'].map(roomJoinCode => ({ roomJoinCode, authCode: '654321',
      deadline: performance.now() + 1_000, options: {}, close: vi.fn(async () => {}) }));
    mocks.pairing.mockResolvedValueOnce(rooms[0]).mockResolvedValueOnce(rooms[1]);
    let update!: (state: { status: string; peerCount: number; error: string }) => void;
    mocks.receiver.mockImplementationOnce((_options, _asset, next: typeof update) => { update = next;
      return { listening: pending.promise, close: vi.fn(() => pending.reject(new DOMException('Receiver closed', 'AbortError'))) }; })
      .mockReturnValue({ listening: Promise.resolve(), close: vi.fn() });
    const context = { config: { relayUrl: 'https://relay.example' }, validateNativeOrigin: vi.fn(async () => {}),
      secureWebRtcCryptoAsset: vi.fn(async () => ({ bytes: new Uint8Array(), sha256: '' })), setCastState: vi.fn(async () => {}),
      castResume: { get: vi.fn(async () => []) }, telemetry: { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    try {
      await vi.advanceTimersByTimeAsync(1); expect(session.state.roomJoinCode).toBe(''); expect(session.state.pairingStatus).toBe('loading');
      if (mode === 'stalled') await vi.advanceTimersByTimeAsync(999);
      else { pending.reject(failure); update({ status: 'error', peerCount: 0, error: 'Cast connection failed' }); await vi.advanceTimersByTimeAsync(0); }
      expect(session.state.pairingStatus).toBe(mode === 'crypto' ? 'failed' : 'retrying');
      if (mode !== 'crypto') { await vi.advanceTimersByTimeAsync(100); expect(session.state.roomJoinCode).toBe('234567'); }
      else { await vi.advanceTimersByTimeAsync(60_000); expect(mocks.pairing).toHaveBeenCalledOnce(); }
    } finally { session.close(); }
  });

  it('normalizes a WebSocket relay configuration before requesting an HTTP room', async () => {
    vi.useFakeTimers();
    mocks.pairing.mockRejectedValue(new Error('stop after inspection'));
    const context = { config: { relayUrl: 'wss://relay.example' }, setCastState: vi.fn(async () => {}),
      secureWebRtcCryptoAsset: vi.fn(async () => ({ bytes: new Uint8Array(), sha256: '' })),
      castResume: { get: vi.fn(async () => []) }, telemetry: { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.pairing.mock.calls[0]?.[0]).toBe('https://relay.example/');
      expect(session.state.relayUrl).toBe('https://relay.example/');
    } finally { session.close(); }
  });
  it.each(['https://relay.example/path', 'not a URL', 'ftp://relay.example'])('does not retry invalid relay configuration: %s', async (relayUrl) => {
    vi.useFakeTimers(); const telemetry = { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() };
    const context = { config: { relayUrl }, setCastState: vi.fn(async () => {}), telemetry } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    try {
      await vi.advanceTimersByTimeAsync(60_000); window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mocks.pairing).not.toHaveBeenCalled(); expect(telemetry.disclose).toHaveBeenCalledOnce();
      expect(session.state.status).toBe('error');
    } finally { session.close(); }
  });
  it.each(['trusted', 'timeout', 'disconnect'] as const)('keeps comparison visible at capacity and withdraws it after %s', async (release) => {
    vi.useFakeTimers();
    const room = { roomJoinCode: '111111', authCode: '654321', deadline: performance.now() + 30_000, options: {}, close: vi.fn(async () => {}) };
    mocks.pairing.mockResolvedValueOnce(room).mockRejectedValue(new Error('Relay rejected room (429)'));
    let update!: (state: { status: string; peerCount: number; command: null; stream: null; presentationEpoch: number; error: null; sas?: string; sasTrusted?: boolean }) => void;
    mocks.receiver.mockImplementation((_options, _asset, next: typeof update) => { update = next; return { listening: Promise.resolve(), close: vi.fn(), confirmSas: vi.fn() }; });
    const context = { config: { relayUrl: 'https://relay.example' }, validateNativeOrigin: vi.fn(async () => {}),
      secureWebRtcCryptoAsset: vi.fn(async () => ({ bytes: new Uint8Array(), sha256: '' })), setCastState: vi.fn(async () => {}), reportStatus: vi.fn(),
      castResume: { get: vi.fn(async () => []) }, telemetry: { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    try {
      await vi.advanceTimersByTimeAsync(1);
      update({ status: 'paired', peerCount: 1, command: null, stream: null, presentationEpoch: 0, error: null, sas: '246810', sasTrusted: false });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(session.state).toMatchObject({ sas: '246810', roomJoinCode: room.roomJoinCode, authCode: room.authCode });
      if (release === 'trusted') update({ status: 'paired', peerCount: 1, command: null, stream: null, presentationEpoch: 0, error: null, sasTrusted: true });
      else if (release === 'timeout') await vi.advanceTimersByTimeAsync(60_000);
      else update({ status: 'disconnected', peerCount: 0, command: null, stream: null, presentationEpoch: 0, error: null });
      expect(session.state.sas).toBeUndefined(); expect(session.state.roomJoinCode).toBe(''); expect(session.state.authCode).toBe('');
    } finally { session.close(); }
  });
  it('replaces an expired room without waiting for stalled deletion', async () => {
    vi.useFakeTimers(); const cleanup = Promise.withResolvers<void>();
    const first = { roomJoinCode: '111111', authCode: '654321', deadline: performance.now() + 30_000, options: {}, close: vi.fn(() => cleanup.promise) };
    const second = { ...first, roomJoinCode: '222222', deadline: performance.now() + 90_000, close: vi.fn(async () => {}) };
    mocks.pairing.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    mocks.receiver.mockReturnValue({ listening: Promise.resolve(), close: vi.fn() });
    const context = { config: { relayUrl: 'https://relay.example' }, validateNativeOrigin: vi.fn(async () => {}),
      secureWebRtcCryptoAsset: vi.fn(async () => ({ bytes: new Uint8Array(), sha256: '' })), setCastState: vi.fn(async () => {}),
      castResume: { get: vi.fn(async () => []) }, telemetry: { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    try { await vi.advanceTimersByTimeAsync(30_001); expect(session.state.roomJoinCode).toBe('222222'); expect(first.close).toHaveBeenCalledOnce(); }
    finally { cleanup.resolve(); session.close(); }
  });
  it('does not let late failed cleanup overwrite a recovered room', async () => {
    vi.useFakeTimers();
    const cleanup = Promise.withResolvers<void>();
    const close = vi.fn(() => cleanup.promise);
    const rooms = ['111111', '222222'].map(roomJoinCode => ({ roomJoinCode, authCode: '654321',
      deadline: performance.now() + 30_000, options: {}, close }));
    mocks.pairing.mockResolvedValueOnce(rooms[0]).mockResolvedValueOnce(rooms[1]);
    let update!: (state: { status: string; peerCount: number; error: string }) => void;
    mocks.receiver.mockImplementation((_options, _asset, next: typeof update) => { update = next; return { listening: Promise.resolve(), close: vi.fn() }; });
    const telemetry = { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() };
    const context = { config: { relayUrl: 'https://relay.example' }, validateNativeOrigin: vi.fn(async () => {}),
      secureWebRtcCryptoAsset: vi.fn(async () => ({ bytes: new Uint8Array(), sha256: '' })),
      setCastState: vi.fn(async () => {}), telemetry, castResume: { get: vi.fn(async () => []) } } as unknown as GuestWidgetContext;
    const session = createScreenSession(context);
    try {
      await vi.advanceTimersByTimeAsync(1); update({ status: 'error', peerCount: 0, error: 'transport lost' });
      await vi.advanceTimersByTimeAsync(100); expect(session.state.roomJoinCode).toBe('222222');
      cleanup.reject(new TypeError('Failed to fetch')); await vi.advanceTimersByTimeAsync(1);
      expect(session.state.error).toBeNull(); expect(session.state.roomJoinCode).toBe('222222');
      expect(telemetry.failure).toHaveBeenCalledOnce(); expect(telemetry.disclose).toHaveBeenCalledOnce();
    } finally { session.close(); }
  });
});

describe('pairing recovery scheduling', () => {
  it('backs off while offline without an online event and caps repeated attempts', async () => {
    vi.useFakeTimers(); const abort = new AbortController(); const failure = new TypeError('Failed to fetch');
    const allocate = vi.fn().mockRejectedValue(failure); const report = vi.fn();
    const recovery = createPairingRecovery(allocate, report, abort.signal); recovery.request();
    await vi.advanceTimersByTimeAsync(100); expect(allocate).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(200); expect(allocate).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    const attempts = allocate.mock.calls.length;
    allocate.mockResolvedValue(undefined); await vi.advanceTimersByTimeAsync(30_000);
    expect(allocate).toHaveBeenCalledTimes(attempts + 1); abort.abort();
  });
  it('recovers capacity after retired room cleanup frees its slot', async () => {
    vi.useFakeTimers(); const abort = new AbortController();
    const allocate = vi.fn().mockRejectedValueOnce(new Error('Relay rejected room (429)')).mockResolvedValue(undefined);
    createPairingRecovery(allocate, vi.fn(), abort.signal).request();
    await vi.advanceTimersByTimeAsync(100); expect(allocate).toHaveBeenCalledTimes(2); abort.abort();
  });
  it('bypasses capped backoff once and resumes it after another failure', async () => {
    vi.useFakeTimers(); const abort = new AbortController(); const status = vi.fn();
    const allocate = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const recovery = createPairingRecovery(allocate, vi.fn(), abort.signal, status);
    recovery.request(); await vi.advanceTimersByTimeAsync(81_100);
    const attempts = allocate.mock.calls.length;
    recovery.request(); await vi.advanceTimersByTimeAsync(0);
    expect(allocate).toHaveBeenCalledTimes(attempts + 1); expect(status).toHaveBeenLastCalledWith('retrying');
    await vi.advanceTimersByTimeAsync(29_999); expect(allocate).toHaveBeenCalledTimes(attempts + 1);
    allocate.mockResolvedValue(undefined); await vi.advanceTimersByTimeAsync(1);
    expect(allocate).toHaveBeenCalledTimes(attempts + 2); expect(status).toHaveBeenLastCalledWith('ready'); abort.abort();
  });
  it('permits one explicit retry after a terminal failure, not an automatic wake', async () => {
    vi.useFakeTimers(); const abort = new AbortController(); const status = vi.fn();
    const allocate = vi.fn().mockRejectedValue(new Error('Relay rejected room (403)'));
    const recovery = createPairingRecovery(allocate, vi.fn(), abort.signal, status);
    recovery.request(); await vi.advanceTimersByTimeAsync(0); expect(status).toHaveBeenLastCalledWith('failed');
    window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(60_000); expect(allocate).toHaveBeenCalledOnce();
    recovery.request(); await vi.advanceTimersByTimeAsync(60_000); expect(allocate).toHaveBeenCalledTimes(2); abort.abort();
  });

  it('coalesces overlapping wakeups and cancels pending retry on close', async () => {
    vi.useFakeTimers(); const abort = new AbortController(); const pending = Promise.withResolvers<void>();
    const allocate = vi.fn(() => pending.promise); const recovery = createPairingRecovery(allocate, vi.fn(), abort.signal);
    recovery.request(); window.dispatchEvent(new Event('online')); recovery.request();
    expect(allocate).toHaveBeenCalledOnce(); pending.reject(new TypeError('Failed to fetch'));
    await vi.advanceTimersByTimeAsync(1); abort.abort();
    window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(60_000);
    expect(allocate).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['Permission denied', 'Invalid signaling origin', 'Relay rejected room (401)'])('does not automatically retry %s', async (message) => {
    vi.useFakeTimers(); const abort = new AbortController(); const failure = new Error(message);
    const allocate = vi.fn().mockRejectedValue(failure); const report = vi.fn();
    createPairingRecovery(allocate, report, abort.signal).request(); await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event('online')); document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(60_000);
    expect(allocate).toHaveBeenCalledOnce(); expect(report).toHaveBeenCalledWith(failure); abort.abort();
  });
});
