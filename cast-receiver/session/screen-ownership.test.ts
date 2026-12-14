import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import type { createPluginReceiver, PluginReceiver, ReceiverState } from '../receiver';
import type { CastReceiverState } from '@/core/cast/types';
import type { DataMessage } from '@/core/cast/protocol/data-message';
import type { EncryptedSignaling } from '@/core/cast/protocol/signaling';
import { handleReceiverDataMessage } from '@/core/cast/session/receiver/receiver-channel-handler';
import { handleReceiverSignalWire } from '@/core/cast/session/receiver/receiver-signaling';
import { handleReceiverTrack } from '@/core/cast/session/receiver/receiver-track-handler';
import { shareScreenOperation, stopScreenOperation, type SenderScreenCaptureContext } from '@/core/cast/session/sender/session/sender-screen';
import type { CastChannel } from '@/core/cast/session/transport/relay-channel';

const mocks = vi.hoisted(() => ({ pairing: vi.fn(), receiver: vi.fn<typeof createPluginReceiver>() }));
vi.mock('./pairing', () => ({ createPairingSession: mocks.pairing }));
vi.mock('../receiver', () => ({ createPluginReceiver: mocks.receiver }));
import { createScreenSession } from './screen-session';

class Track extends EventTarget {
  readyState: MediaStreamTrackState = 'live';
  readonly kind = 'video';
  readonly stop = vi.fn(() => { this.readyState = 'ended'; });
  end(): void { this.stop(); this.dispatchEvent(new Event('ended')); }
}
class Stream {
  private readonly tracks: MediaStreamTrack[] = [];
  getTracks(): MediaStreamTrack[] { return this.tracks; }
  getVideoTracks(): MediaStreamTrack[] { return this.tracks; }
  getAudioTracks(): MediaStreamTrack[] { return []; }
  addTrack(track: MediaStreamTrack): void { this.tracks.push(track); }
  removeTrack(track: MediaStreamTrack): void { this.tracks.splice(this.tracks.indexOf(track), 1); }
}
function capture() {
  const track = new Track(); const stream = new Stream(); stream.addTrack(track as unknown as MediaStreamTrack);
  return { track, stream: stream as unknown as MediaStream };
}
interface SenderSide {
  ctx: SenderScreenCaptureContext;
  sent: DataMessage[];
  remoteTrack: Track;
  emit(): void;
  revokePresenter: Mock<(epoch: number) => void>;
  drained(): Promise<void>;
  receiver: PluginReceiver;
}

function sender(update: (state: ReceiverState) => void): SenderSide {
  const state: CastReceiverState = { status: 'paired', command: null, presentationEpoch: 0, screenStream: null, peerCount: 1, error: null };
  let pending: MediaStream | null = null; let applying: number | undefined;
  const epochs = new WeakMap<RTCRtpTransceiver, number>();
  let stream: MediaStream | null = null; let epoch = 0; let videoSender: RTCRtpSender | undefined;
  let transceiver: RTCRtpTransceiver | undefined; let deliveredTrack = false;
  const remoteTrack = new Track(); const remoteStream = new Stream(); remoteStream.addTrack(remoteTrack as unknown as MediaStreamTrack);
  const emit = () => update({ ...state, stream: state.screenStream });
  const receive = (message: DataMessage) => handleReceiverDataMessage(message, {
    state, isActive: () => true, trusted: true, setTrusted: vi.fn(), options: { generation: 'generation' },
    pendingStream: pending, setPendingStream: (value) => { pending = value; }, emit,
    fail: (error) => { throw error; }, closeChannel: vi.fn(), send: vi.fn(),
  });
  const sent: DataMessage[] = [];
  const channel = { readyState: 'open', send: (value: string) => { const message = JSON.parse(value) as DataMessage; sent.push(message); receive(message); } } as unknown as CastChannel;
  const peer = { connectionState: 'connected', addTransceiver: () => {
    videoSender = { replaceTrack: vi.fn(() => Promise.resolve()) } as unknown as RTCRtpSender;
    transceiver = { receiver: { track: remoteTrack }, sender: videoSender, currentDirection: 'recvonly' } as unknown as RTCRtpTransceiver;
    return transceiver;
  } } as unknown as RTCPeerConnection;
  const receiverPeer = {
    getTransceivers: () => transceiver ? [transceiver] : [],
    setRemoteDescription: async () => {
      if (!transceiver || deliveredTrack) return;
      deliveredTrack = true;
      handleReceiverTrack({ track: remoteTrack, streams: [remoteStream], transceiver } as unknown as RTCTrackEvent, {
        state, isActive: () => true, applyingOfferEpoch: applying, transceiverEpochs: epochs,
        getPendingStream: () => pending, setPendingStream: (value) => { pending = value; }, emit,
      });
    },
    createAnswer: async () => ({ type: 'answer', sdp: '' }), setLocalDescription: async () => {}, localDescription: { type: 'answer', sdp: '' },
  } as unknown as RTCPeerConnection;
  const signaling = { send: async () => {} } as unknown as EncryptedSignaling;
  const ctx: SenderScreenCaptureContext = {
    renegotiate: (presentationEpoch) => handleReceiverSignalWire({ type: 'offer', description: { type: 'offer', sdp: '' }, presentationEpoch }, signaling, receiverPeer, {
      state, isActive: () => true, applyingOfferEpoch: applying, setApplyingOfferEpoch: (value) => { applying = value; }, transceiverEpochs: epochs,
      getPendingStream: () => pending, setPendingStream: (value) => { pending = value; },
    }),
    getPeer: () => peer, getSignaling: () => undefined, getChannel: () => channel,
    getRelayMedia: () => undefined, setRelayMedia: vi.fn(), getRelayMimeTypes: () => [],
    getStream: () => stream, setStream: (value) => { stream = value; },
    getVideoSender: () => videoSender, setVideoSender: (value) => { videoSender = value; }, getAudioSender: () => undefined, setAudioSender: vi.fn(),
    getEpoch: () => epoch, setEpoch: (value) => { epoch = value; }, onSharingChanged: vi.fn(), onError: (error) => { throw error; },
  };
  let cleanup = Promise.resolve();
  const revokePresenter = vi.fn((revokedEpoch: number) => { cleanup = stopScreenOperation(ctx, revokedEpoch); });
  return {
    ctx, sent, remoteTrack, emit, revokePresenter, drained: () => cleanup,
    receiver: { listening: Promise.resolve(), close: () => { stream?.getTracks().forEach((track) => track.stop()); }, confirmSas: vi.fn(), revokePresenter, send: vi.fn() },
  };
}

async function setup() {
  const rooms = [0, 1].map((index) => ({ options: { generation: `g-${index}` }, roomJoinCode: '123456', authCode: '654321', deadline: performance.now() + 60_000, close: vi.fn(() => Promise.resolve()) }));
  mocks.pairing.mockResolvedValueOnce(rooms[0]).mockResolvedValueOnce(rooms[1]).mockImplementation(() => new Promise(() => undefined));
  const senders: SenderSide[] = [];
  mocks.receiver.mockImplementation((_options, _asset, update) => { const side = sender(update); senders.push(side); return side.receiver; });
  const context = { config: { relayUrl: 'wss://relay.test', senderUrl: '/cast.html' }, validateNativeOrigin: vi.fn(() => Promise.resolve()),
    secureWebRtcCryptoAsset: vi.fn(() => Promise.resolve({ bytes: new Uint8Array(), sha256: 'digest' })), setCastState: vi.fn(() => Promise.resolve()),
    reportStatus: vi.fn(), telemetry: { failure: vi.fn(), disclose: vi.fn(), ingest: vi.fn() } } as unknown as GuestWidgetContext;
  const session = createScreenSession(context);
  await vi.waitFor(() => expect(senders).toHaveLength(1));
  senders[0]!.emit();
  await vi.waitFor(() => expect(senders).toHaveLength(2));
  senders[1]!.emit();
  return { session, first: senders[0]!, second: senders[1]! };
}

describe('alternating sender screen ownership', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

  it('reclaims A/B/A with reused receiver tracks and ignores obsolete revocation and stop messages', async () => {
    const a = capture(); const b = capture(); const replacement = capture();
    vi.stubGlobal('MediaStream', Stream); vi.stubGlobal('isSecureContext', true);
    const picker = vi.fn().mockResolvedValueOnce(a.stream).mockResolvedValueOnce(b.stream).mockResolvedValueOnce(replacement.stream);
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: picker } });
    const { session, first, second } = await setup();
    try {
      await shareScreenOperation(first.ctx, 'video-only');
      const firstRemote = session.state.stream; expect(firstRemote?.getTracks()).toContain(first.remoteTrack);
      await shareScreenOperation(second.ctx, 'video-only'); await first.drained();
      expect(a.track.readyState).toBe('ended'); expect(b.track.readyState).toBe('live');
      expect(vi.mocked(first.ctx.getVideoSender()!).replaceTrack.mock.calls.at(-1)).toEqual([null]);
      expect(session.state.stream?.getTracks()).toContain(second.remoteTrack);
      await shareScreenOperation(first.ctx, 'video-only'); await second.drained();
      expect(second.revokePresenter).toHaveBeenCalledWith(1);
      expect(b.track.readyState).toBe('ended'); expect(replacement.track.readyState).toBe('live');
      expect(vi.mocked(second.ctx.getVideoSender()!).replaceTrack.mock.calls.at(-1)).toEqual([null]);
      expect(vi.mocked(first.ctx.getVideoSender()!).replaceTrack.mock.calls.at(-1)).toEqual([replacement.stream.getVideoTracks()[0]]);
      expect(session.state.stream?.getTracks()).toContain(first.remoteTrack);
      expect(session.state.presentationEpoch).toBeGreaterThan(2);
      await stopScreenOperation(first.ctx, 1); second.emit();
      a.track.dispatchEvent(new Event('ended'));
      expect(replacement.track.readyState).toBe('live');
      expect(session.state.stream?.getTracks()).toContain(first.remoteTrack);
      // The original ontrack listener follows its reused receiver track's new epoch and stream.
      first.remoteTrack.end();
      expect(session.state.stream).toBeNull();
      await stopScreenOperation(first.ctx, first.ctx.getEpoch());
      expect(replacement.track.readyState).toBe('ended'); expect(session.state.status).toBe('paired');
    } finally { session.close(); }
  });

  it('keeps the original presentation and tracks when a challenger or replacement picker is rejected', async () => {
    const original = capture(); const denial = new DOMException('Picker denied', 'NotAllowedError');
    vi.stubGlobal('MediaStream', Stream); vi.stubGlobal('isSecureContext', true);
    const picker = vi.fn().mockResolvedValueOnce(original.stream).mockRejectedValue(denial);
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: picker } });
    const { session, first, second } = await setup();
    try {
      await shareScreenOperation(first.ctx, 'video-only'); const current = session.state.stream; const epoch = session.state.presentationEpoch;
      await expect(shareScreenOperation(second.ctx, 'video-only')).rejects.toBe(denial);
      await expect(shareScreenOperation(first.ctx, 'video-only')).rejects.toBe(denial);
      expect(original.track.readyState).toBe('live'); expect(first.ctx.getStream()).toBe(original.stream);
      expect(session.state.stream).toBe(current); expect(session.state.presentationEpoch).toBe(epoch);
      expect(first.revokePresenter).not.toHaveBeenCalled(); expect(second.sent).toEqual([]);
      expect(first.sent).toEqual([{ type: 'presentation-start', epoch: 1 }, { type: 'stream', active: true, epoch: 1 }]);
    } finally { session.close(); }
  });
});

describe('negotiated receiver track recovery', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { direction: 'recvonly', ended: false, offerEpoch: 3, relay: false, recovered: true },
    { direction: 'sendrecv', ended: false, offerEpoch: 3, relay: false, recovered: true },
    { direction: 'sendonly', ended: false, offerEpoch: 3, relay: false, recovered: false },
    { direction: 'inactive', ended: false, offerEpoch: 3, relay: false, recovered: false },
    { direction: 'recvonly', ended: true, offerEpoch: 3, relay: false, recovered: false },
    { direction: 'recvonly', ended: false, offerEpoch: 1, relay: false, recovered: false },
    { direction: 'recvonly', ended: false, offerEpoch: 3, relay: true, recovered: false },
  ] as const)('recovers only current live incoming media: $direction/$ended/$offerEpoch/$relay', async ({ direction, ended, offerEpoch, relay, recovered }) => {
    vi.stubGlobal('MediaStream', Stream);
    const track = new Track(); if (ended) track.stop();
    const transceiver = { receiver: { track }, currentDirection: direction } as unknown as RTCRtpTransceiver;
    let pending: MediaStream | null = null;
    const state: CastReceiverState = { status: 'casting', command: null, presentationEpoch: 3, screenStream: null, peerCount: 1, error: null,
      relayMedia: relay ? { epoch: 3, url: 'blob:relay', hasVideo: true, hasAudio: true } : null };
    const peer = { setRemoteDescription: async () => {}, createAnswer: async () => ({ type: 'answer', sdp: '' }),
      setLocalDescription: async () => {}, localDescription: { type: 'answer', sdp: '' }, getTransceivers: () => [transceiver] } as unknown as RTCPeerConnection;
    await handleReceiverSignalWire({ type: 'offer', description: { type: 'offer', sdp: '' }, presentationEpoch: offerEpoch },
      { send: async () => {} } as unknown as EncryptedSignaling, peer, {
        state, isActive: () => true, applyingOfferEpoch: undefined, setApplyingOfferEpoch: vi.fn(), transceiverEpochs: new WeakMap(),
        getPendingStream: () => pending, setPendingStream: (value) => { pending = value; },
      });
    if (recovered) expect((pending as MediaStream | null)?.getTracks()).toContain(track);
    else expect(pending).toBeNull();
  });
});
