import type { GuestWidgetContext } from '@/sandbox/sdk';
import type { SpakeRuntimeAsset } from '@/core/cast/crypto/runtime';
import { retryResumeRendezvous } from '@/core/cast/setup/resume-retry';
import { CastResumeLookupError } from '@/core/cast/setup/receiver-client';
import { createPairingSession } from './pairing';
import { provisionReceiverResume } from './resume-lifecycle';
import { reconnectReceiverResource } from './resume-resource';
import { createCastQueueSnapshot } from '@/cast-protocol';
import { createPluginReceiver, type ReceiverState } from '../receiver';
import { readCastConfig } from '../config/resolve';
import { publicFailure } from '@/protocol/telemetry';
import { closeResumeRoom as closeResumeRoomAt, closeRevokedReceivers, discardUnconfirmedBinding, retireReceiver, type ReceiverEntry } from './receiver-entry';
import { publishSessionState, type ScreenSession, type TimerHandle } from './session-publication';
import { createAuthenticatedHandler } from './authenticated-handler';
import { ReceiverPlatformHandler } from './platform-handler';
import { createQueueCompletion } from './queue-completion';
import { createPairingRecovery } from './pairing-recovery';
import { castRelayHttpUrl } from '@/core/cast/setup/setup-url';
import { httpResponseFailure } from '@/core/net/http-response';

const CAST_UNAVAILABLE_MESSAGE = publicFailure('dependency_transport', 'The plugin service is temporarily unavailable.').message;
export function createScreenSession(context: GuestWidgetContext): ScreenSession {
  const config = readCastConfig(context.config);
  const state: ScreenSession['state'] = { status: 'connecting', command: null, presentationEpoch: 0, stream: null, peerCount: 0, error: null,
    roomJoinCode: '', authCode: '', relayUrl: config.relayUrl, senderUrl: config.senderUrl, queue: createCastQueueSnapshot(config.autoplay), pairingReveal: 0, pairingVisible: false, pairingStatus: 'loading' };
  const listeners = new Set<(state: ScreenSession['state']) => void>();
  const listeningBindings = new Set<string>();
  const pendingBindingInstalls = new Map<string, { entry: ReceiverEntry; install: Promise<void> }>();
  const resumeEntries = new Map<string, ReceiverEntry>();
  const entries = new Set<ReceiverEntry>();
  const resumeAuthorities = new Map<string, NonNullable<ReceiverEntry['resumeBinding']>>();
  const recoveryControllers = new Map<string, AbortController>();
  const connected = new Set<ReceiverEntry>(); const abort = new AbortController();
  const pendingConnectionEvents = new Map<ReceiverEntry, Array<{ generation: string; trusted: boolean }>>();
  let pairing: ReceiverEntry | undefined, livePresenter: ReceiverEntry | undefined, sasOwner: ReceiverEntry | undefined, renewal: TimerHandle | undefined, sasTimer: TimerHandle | undefined, disposed = false;
  let authoritativeEpoch = 0;
  let lifecycle: Promise<void> = Promise.resolve();
  let bindingMutations: Promise<void> = Promise.resolve();
  const mutateBindings = <T>(operation: () => Promise<T>): Promise<T> => {
    const pending = bindingMutations.then(operation, operation);
    bindingMutations = pending.then(() => undefined, () => undefined);
    return pending;
  };
  let observedDecisionVersion = 0;
  let resumeGeneration = 0;
  let resumeRevoked = false;
  const sessionId = crypto.randomUUID();
  const closeResumeRoom = (binding: NonNullable<ReceiverEntry['resumeBinding']>): Promise<void> => closeResumeRoomAt(config.relayUrl, binding, context.castRelay);
  const publish = (patch: Partial<ScreenSession['state']>): void => {
    if (!disposed) publishSessionState(context, sessionId, state, { ...patch,
      ...(!sasOwner ? { roomJoinCode: (patch.pairingStatus ?? state.pairingStatus) === 'ready' ? pairing?.room.roomJoinCode ?? '' : '',
        authCode: (patch.pairingStatus ?? state.pairingStatus) === 'ready' ? pairing?.room.authCode ?? '' : '' } : {}) }, listeners);
  };
  const platform = new ReceiverPlatformHandler((request) => context.platform.request(request), (record) => context.telemetry.ingest(record));
  const authenticatedMessage = createAuthenticatedHandler({ state, connected, telemetry: context.telemetry, platform,
    resolvePlaylist: (source, requestId) => context.resolveCastPlaylist(source, requestId),
    cancelPlaylist: (requestId) => context.cancelCastPlaylist(requestId),
    resolveVideoTitle: (source, requestId) => context.resolveCastVideoTitle(source, requestId),
    cancelVideoTitle: (requestId) => context.cancelCastVideoTitle(requestId),
    current: (entry) => !disposed && entries.has(entry) && !entry.retired && entry.trusted,
    publish, advanceEpoch: () => ++authoritativeEpoch,
    revokeLivePresenter: () => {
      const previous = livePresenter; livePresenter = undefined;
      if (previous) { previous.revokedEpoch = Math.max(previous.revokedEpoch, previous.state.presentationEpoch); previous.receiver?.revokePresenter(previous.state.presentationEpoch); }
    } });
  const report = (cause: unknown): void => {
    if (disposed) { context.telemetry.failure({ operation: 'cast.session.cleanup', category: 'dependency_transport', cause }); return; }
    context.telemetry.disclose({ operation: 'cast.session', category: 'dependency_transport', cause, publicMessage: CAST_UNAVAILABLE_MESSAGE });
    publish({ status: 'error', error: CAST_UNAVAILABLE_MESSAGE, ...(!pairing && !sasOwner ? { roomJoinCode: '', authCode: '' } : {}) });
  };
  const enqueue = (operation: () => Promise<void>): void => { lifecycle = lifecycle.then(operation).catch(report); };
  const completeQueue = createQueueCompletion(() => state.queue, connected, authenticatedMessage);
  const dismissalInterval = context.getCastState ? window.setInterval(() => {
    void context.getCastState().then((hostState) => {
      if (!disposed) completeQueue(hostState?.endedItemId);
      const action = hostState?.resumeAuthorityCurrent === false && !resumeRevoked ? { action: 'unlink', version: observedDecisionVersion + 1 } : hostState?.sasDecision;
      if (disposed || !action || typeof action !== 'object') return;
      const record = action as Record<string, unknown>;
      if (!Number.isSafeInteger(record.version) || Number(record.version) <= observedDecisionVersion) return;
      observedDecisionVersion = Number(record.version);
      if (record.action === 'pairing') { if (!pairing && !sasOwner && validRelay) pairingRecovery.request(); return; }
      if (record.action === 'unlink') {
        resumeRevoked = true; resumeGeneration += 1;
        recoveryControllers.forEach((controller) => controller.abort()); recoveryControllers.clear();
        const revokedEntries = [...entries].filter((entry) => entry !== pairing);
        const bindings = [...resumeAuthorities.values()];
        revokedEntries.forEach((entry) => { platform.retire(entry); authenticatedMessage.retire(entry); retireReceiver(entry, connected); });
        resumeEntries.clear(); resumeAuthorities.clear(); listeningBindings.clear(); livePresenter = undefined; sasOwner = undefined; clearTimeout(sasTimer);
        revokedEntries.forEach((entry) => entries.delete(entry));
        delete state.sas; delete state.sasTrusted;
        publish({ peerCount: 0, command: null, stream: null, status: 'disconnected', pairingVisible: false });
        void mutateBindings(() => closeRevokedReceivers(revokedEntries, bindings, config.relayUrl, (id) => context.castResume.delete(id), context.castRelay)).catch(report);
        return;
      }
      if (!sasOwner || record.action !== 'sas' || record.sas !== state.sas || record.decision !== 'dismiss') return;
      const entry = sasOwner; sasOwner = undefined; clearTimeout(sasTimer);
      platform.retire(entry); authenticatedMessage.retire(entry); entry.receiver?.confirmSas(false); entry.trusted = false;
      delete state.sas; delete state.sasTrusted; publish({});
    }).catch(report);
  }, 200) : undefined;
  const applyConnection = (entry: ReceiverEntry, expectedGeneration: string, event: { generation: string; trusted: boolean }): void => {
    if (disposed || entry.retired || event.generation !== expectedGeneration) return;
    entry.trusted = event.trusted;
    if (!event.trusted) { platform.retire(entry); authenticatedMessage.retire(entry); }
    if (event.trusted) {
      entry.confirmed = true;
      if (!sasOwner || sasOwner === entry) { delete state.sas; publish({ sasTrusted: true,
        ...(!pairing ? { roomJoinCode: '', authCode: '' } : {}) }); }
      entry.receiver?.send?.({ type: 'queue-snapshot', snapshot: state.queue, conflict: false, pairingVisible: state.pairingVisible });
    }
  };
  const aggregate = (entry: ReceiverEntry): void => {
    const latest = { ...entry.state, relayMedia: !entry.state.stream && entry.state.relayMedia?.epoch === entry.state.presentationEpoch ? entry.state.relayMedia : null };
    const live = latest.stream !== null || Boolean(latest.relayMedia);
    const command = latest.command !== null && latest.command.sourceKind !== 'idle';
    const stale = latest.presentationEpoch <= entry.revokedEpoch;
    if ((live || command) && !stale) {
      const epoch = latest.presentationEpoch;
      if (livePresenter !== entry && epoch + entry.epochOffset <= authoritativeEpoch) {
        entry.epochOffset = authoritativeEpoch + 1 - epoch;
      }
      const globalEpoch = latest.presentationEpoch + entry.epochOffset;
      if (globalEpoch > authoritativeEpoch) {
        authoritativeEpoch = globalEpoch;
        const previous = livePresenter; livePresenter = entry;
        if (previous && previous !== entry) { previous.revokedEpoch = Math.max(previous.revokedEpoch, previous.state.presentationEpoch); previous.receiver?.revokePresenter(previous.state.presentationEpoch); }
        publish({ ...latest, presentationEpoch: authoritativeEpoch, peerCount: connected.size, roomJoinCode: state.roomJoinCode, authCode: state.authCode });
      } else if (livePresenter === entry && globalEpoch === authoritativeEpoch) publish({ stream: latest.stream, relayMedia: latest.relayMedia, command: latest.command, status: latest.status, peerCount: connected.size });
    } else if (livePresenter === entry && (state.stream !== null || state.relayMedia) && latest.presentationEpoch > entry.revokedEpoch
        && latest.presentationEpoch + entry.epochOffset === authoritativeEpoch) {
      entry.revokedEpoch = Math.max(entry.revokedEpoch, latest.presentationEpoch);
      livePresenter = undefined; publish({ stream: null, command: null, status: connected.size > 0 ? 'paired' : 'disconnected', peerCount: connected.size, roomJoinCode: state.roomJoinCode, authCode: state.authCode });
    } else publish({ peerCount: connected.size, roomJoinCode: state.roomJoinCode, authCode: state.authCode });
    if (latest.sas && sasOwner !== entry) {
      sasOwner = entry; delete state.sasTrusted; clearTimeout(sasTimer);
      sasTimer = setTimeout(() => {
        if (sasOwner !== entry) return;
        sasOwner = undefined; platform.retire(entry); authenticatedMessage.retire(entry); entry.receiver?.confirmSas(false); entry.trusted = false; delete state.sas; delete state.sasTrusted; publish({});
      }, config.sasTimeoutSeconds * 1_000);
    }
    if (sasOwner === entry && latest.sasTrusted === true) {
      sasOwner = undefined; clearTimeout(sasTimer); delete state.sas;
      publish({ sasTrusted: true, ...(!pairing ? { roomJoinCode: '', authCode: '' } : {}) });
      context.reportStatus(latest.error ? 'error' : 'ok', latest.error ?? ''); return;
    }
    if (sasOwner === entry && !latest.sas) { sasOwner = undefined; clearTimeout(sasTimer); delete state.sas; delete state.sasTrusted; }
    const ownedSas = sasOwner?.state.sas;
    if (!ownedSas) { delete state.sas; if (state.sasTrusted !== true) delete state.sasTrusted; }
    publish({ ...(ownedSas && sasOwner ? { sas: ownedSas,
      ...(!pairing ? { roomJoinCode: sasOwner.room.roomJoinCode, authCode: sasOwner.room.authCode } : {}) } : {}),
      ...(ownedSas && sasOwner?.state.sasTrusted !== undefined ? { sasTrusted: sasOwner.state.sasTrusted } : {}) });
    context.reportStatus(latest.error ? 'error' : 'ok', latest.error ?? '');
  };
  const clearDisconnectedMedia = (entry: ReceiverEntry): void => {
    if (livePresenter !== entry || (!state.stream && !state.relayMedia)) return;
    entry.revokedEpoch = Math.max(entry.revokedEpoch, entry.state.presentationEpoch); livePresenter = undefined;
    publish({ stream: null, command: null });
  };
  const revokeBinding = async (bindingId: string): Promise<void> => {
    recoveryControllers.get(bindingId)?.abort(); recoveryControllers.delete(bindingId);
    const binding = resumeAuthorities.get(bindingId); resumeAuthorities.delete(bindingId);
    const rooms: Promise<void>[] = [];
    for (const owner of entries) if (owner.resumeBinding?.bindingId === bindingId) { platform.retire(owner); authenticatedMessage.retire(owner); }
    for (const entry of entries) if (entry.resumeBinding?.bindingId === bindingId) {
      entry.retired = true; entry.bindingAbort?.abort(); connected.delete(entry); clearDisconnectedMedia(entry); entry.receiver?.close(); entries.delete(entry);
      rooms.push(entry.room.close());
    }
    resumeEntries.delete(bindingId); listeningBindings.delete(bindingId);
    publish({ peerCount: connected.size });
    await Promise.all([mutateBindings(() => context.castResume.delete(bindingId)), ...rooms,
      binding ? closeResumeRoom(binding) : Promise.resolve()]);
  };
  const disposeEntry = async (entry: ReceiverEntry): Promise<void> => {
    platform.retire(entry); authenticatedMessage.retire(entry);
    const wasPairing = pairing === entry;
    entry.retired = true; entry.bindingAbort?.abort(); connected.delete(entry); if (wasPairing) pairing = undefined;
    if (sasOwner === entry) { sasOwner = undefined; clearTimeout(sasTimer); delete state.sas; delete state.sasTrusted; }
    clearDisconnectedMedia(entry); entry.receiver?.close();
    publish({ peerCount: connected.size, status: state.command || state.stream || state.relayMedia ? 'casting' : connected.size > 0 ? 'paired' : 'disconnected',
      ...(wasPairing ? { roomJoinCode: '', authCode: '' } : {}) });
    entries.delete(entry);
    if (!wasPairing) { await entry.room.close(); return; }
    const cleanup = new AbortController();
    const signal = AbortSignal.any([abort.signal, cleanup.signal]);
    const recovery = createPairingRecovery(async () => { await entry.room.close(); cleanup.abort(); }, reportPairingCleanup, signal);
    recovery.request();
  };
  const startResumeBinding = async (binding: NonNullable<ReceiverEntry['resumeBinding']>): Promise<void> => {
    if (disposed || resumeRevoked || listeningBindings.has(binding.bindingId)) return;
    const generation = resumeGeneration;
    const controller = recoveryControllers.get(binding.bindingId) ?? new AbortController(); recoveryControllers.set(binding.bindingId, controller);
    const recoverySignal = AbortSignal.any([abort.signal, controller.signal]);
    listeningBindings.add(binding.bindingId);
    resumeAuthorities.set(binding.bindingId, binding);
    const listen = async (): Promise<void> => {
      try {
        const options = await retryResumeRendezvous(() => reconnectReceiverResource(config.relayUrl, binding, context.castResume, recoverySignal,
          (url) => context.validateNativeOrigin('signaling', url), () => !controller.signal.aborted, context.castRelay, mutateBindings), recoverySignal);
        if (disposed || generation !== resumeGeneration || recoverySignal.aborted || binding.expiresAt <= Date.now()) { listeningBindings.delete(binding.bindingId); return; }
        const asset = await context.secureWebRtcCryptoAsset();
        if (disposed || generation !== resumeGeneration || recoverySignal.aborted || binding.expiresAt <= Date.now()) { listeningBindings.delete(binding.bindingId); return; }
        const entry: ReceiverEntry = { room: { options, roomJoinCode: '', authCode: '', deadline: performance.now() + Math.max(0, binding.expiresAt - Date.now()), close: () => closeResumeRoom(binding) },
          state: { status: 'connecting', command: null, presentationEpoch: 0, stream: null, peerCount: 0, error: null }, connected: false, trusted: true, confirmed: true, resumeBinding: binding, revokedEpoch: 0, epochOffset: authoritativeEpoch };
        entries.add(entry); resumeEntries.set(binding.bindingId, entry);
        entry.receiver = createPluginReceiver({ ...options, authorizationDeadline: performance.now() + binding.expiresAt - Date.now() }, asset, (next) => {
          if (disposed || entry.retired) return; entry.state = next;
          if (next.peerCount > 0 && !entry.connected) { entry.connected = true; connected.add(entry); entry.receiver?.send?.({ type: 'queue-snapshot', snapshot: state.queue, conflict: false, pairingVisible: state.pairingVisible }); }
          if (next.peerCount === 0 && (entry.connected || next.status === 'error')) {
            platform.retire(entry); authenticatedMessage.retire(entry); entry.retired = true; entry.bindingAbort?.abort(); entry.connected = false; connected.delete(entry); entries.delete(entry); resumeEntries.delete(binding.bindingId); listeningBindings.delete(binding.bindingId);
            if (sasOwner === entry) { sasOwner = undefined; clearTimeout(sasTimer); }
            clearDisconnectedMedia(entry); entry.receiver?.close(); publish({ peerCount: connected.size, status: state.command || state.stream || state.relayMedia ? 'casting' : connected.size ? 'paired' : 'disconnected' });
            if (binding.expiresAt <= Date.now()) { void mutateBindings(() => context.castResume.delete(binding.bindingId)).catch(report); resumeAuthorities.delete(binding.bindingId); return; }
            if (!disposed && generation === resumeGeneration && !recoverySignal.aborted) void listen(); return;
          }
          aggregate(entry);
        }, undefined, context.castResume ? (bindingId) => bindingId === binding.bindingId ? revokeBinding(bindingId) : Promise.reject(new Error('Cast resume binding does not belong to this sender')) : undefined, authenticatedMessage(entry), (event) => { if (disposed || entry.retired || event.generation !== options.generation) return; entry.trusted = event.trusted; if (!event.trusted) { platform.retire(entry); authenticatedMessage.retire(entry); } if (event.trusted && !sasOwner) publish({ sasTrusted: true }); }, (record) => context.telemetry.ingest(record));
        await entry.receiver.listening;
      } catch (cause) {
        listeningBindings.delete(binding.bindingId);
        const failure = httpResponseFailure(cause);
        if (!recoverySignal.aborted && failure instanceof CastResumeLookupError && (failure.authority === 'not-found' || failure.authority === 'transient')
          && binding.expiresAt > Date.now() && generation === resumeGeneration) {
          const timer = setTimeout(() => { recoverySignal.removeEventListener('abort', cancel); if (!recoverySignal.aborted) void startResumeBinding(binding).catch(report); }, 1_000);
          const cancel = (): void => clearTimeout(timer);
          recoverySignal.addEventListener('abort', cancel, { once: true });
        } else if (!recoverySignal.aborted) context.telemetry.failure({ operation: 'cast.resume.listen', category: 'dependency_transport', cause });
      }
    };
    await listen();
  };
  const resume = async (): Promise<void> => {
    const generation = resumeGeneration;
    const bindings = context.castResume ? await context.castResume.get() : [];
    if (disposed || resumeRevoked || generation !== resumeGeneration) return;
    for (const binding of bindings) {
      void startResumeBinding(binding).catch((cause: unknown) => {
        if (!abort.signal.aborted) context.telemetry.failure({ operation: 'cast.resume.start', category: 'dependency_transport', cause });
      });
    }
  };
  const allocate = async (): Promise<void> => {
    if (disposed || pairing) return;
    const asset: SpakeRuntimeAsset = await context.secureWebRtcCryptoAsset();
    if (disposed) return;
    const room = await (context.castRelay ? createPairingSession(config.relayUrl, abort.signal, (url) => context.validateNativeOrigin('signaling', url), context.castRelay) : createPairingSession(config.relayUrl, abort.signal, (url) => context.validateNativeOrigin('signaling', url)));
    if (disposed) { await room.close(); return; }
    const initialState: ReceiverState = { status: 'connecting', command: null, presentationEpoch: 0, stream: null, peerCount: 0, error: null };
    const pendingStates: ReceiverState[] = [];
    let preparing = true, setupFailure: TypeError | undefined;
    const entry: ReceiverEntry = { room, state: initialState, connected: false, trusted: false, revokedEpoch: 0, epochOffset: authoritativeEpoch };
    entries.add(entry);
    const applyState = (next: ReceiverState): void => {
      if (disposed || entry.retired) return; entry.state = next;
      if (next.status === 'error' && next.peerCount === 0 && !entry.connected) {
        if (pairing === entry) clearTimeout(renewal);
        void disposeEntry(entry).catch(reportPairingCleanup);
        const cause = new TypeError('Cast relay connection failed', { cause: next.error });
        if (preparing) setupFailure = cause; else pairingRecovery.failed(cause);
        return;
      }
      if (next.peerCount > 0 && !entry.connected) { entry.connected = true; connected.add(entry);
        if (entry.trusted) entry.receiver?.send?.({ type: 'queue-snapshot', snapshot: state.queue, conflict: false, pairingVisible: state.pairingVisible });
        if (pairing === entry) { pairing = undefined; clearTimeout(renewal); pairingRecovery.request(); } }
      if (next.peerCount === 0 && entry.connected) {
        platform.retire(entry); authenticatedMessage.retire(entry); entry.retired = true; entry.bindingAbort?.abort(); entry.connected = false; connected.delete(entry);
        if (sasOwner === entry) { sasOwner = undefined; clearTimeout(sasTimer); delete state.sas; delete state.sasTrusted; }
        clearDisconnectedMedia(entry); entry.receiver?.close(); entries.delete(entry); const generation = resumeGeneration; const settle = entry.bindingInstall ?? Promise.resolve();
        void settle.then(async () => {
          const binding = entry.resumeBinding;
          if (!binding) { await entry.room.close(); return; }
          if (!entry.confirmed) { resumeAuthorities.delete(binding.bindingId); await mutateBindings(() => discardUnconfirmedBinding(entry, (id) => context.castResume.delete(id))); return; }
          if (disposed || generation !== resumeGeneration) return;
          await startResumeBinding(binding);
        }, () => entry.room.close()).catch(report);
        publish({ peerCount: connected.size, status: state.command || state.stream || state.relayMedia ? 'casting' : connected.size ? 'paired' : 'disconnected' }); return;
      }
      aggregate(entry);
    };
    let initialized = false;
    const installBinding = async (binding: { bindingId: string; resumePassword: string }): Promise<void> => {
      if (disposed || entry.retired) throw new Error('Cast receiver binding was revoked');
      if (entry.resumeBinding) {
        if (entry.resumeBinding.bindingId !== binding.bindingId || entry.resumeBinding.resumePassword !== binding.resumePassword) throw new Error('Cast sender already has a resume binding');
        return;
      }
      if (resumeAuthorities.has(binding.bindingId)) throw new Error('Cast resume binding belongs to another sender');
      const generation = resumeGeneration;
      const controller = new AbortController(); entry.bindingAbort = controller;
      const provisioned = await provisionReceiverResume(config.relayUrl, room, binding, context.castResume, AbortSignal.any([abort.signal, controller.signal]), undefined, context.castRelay, mutateBindings);
      if (disposed || entry.retired || generation !== resumeGeneration) { await discardUnconfirmedBinding(entry, (id) => context.castResume.delete(id), binding.bindingId); throw new Error('Cast receiver binding was revoked'); }
      entry.resumeBinding = provisioned.binding;
      resumeAuthorities.set(binding.bindingId, entry.resumeBinding);
    };
    entry.receiver = createPluginReceiver(room.options, asset, (next) => { if (initialized) applyState(next); else pendingStates.push(next); }, (binding) => {
      const existing = pendingBindingInstalls.get(binding.bindingId);
      if (existing) return existing.entry === entry ? existing.install : Promise.reject(new Error('Cast resume binding belongs to another sender'));
      if (entry.bindingInstall) return Promise.reject(new Error('Cast sender binding installation is already pending'));
      const install = installBinding(binding); entry.bindingInstall = install; pendingBindingInstalls.set(binding.bindingId, { entry, install });
      void install.finally(() => {
        if (pendingBindingInstalls.get(binding.bindingId)?.install === install) pendingBindingInstalls.delete(binding.bindingId);
        if (entry.bindingInstall === install) delete entry.bindingInstall;
      }).catch(() => undefined);
      return install;
    }, (bindingId) => entry.resumeBinding?.bindingId === bindingId ? revokeBinding(bindingId) : Promise.reject(new Error('Cast resume binding does not belong to this sender')), authenticatedMessage(entry), (event) => {
      if (!initialized) { const pending = pendingConnectionEvents.get(entry) ?? []; pending.push(event); pendingConnectionEvents.set(entry, pending); return; }
      applyConnection(entry, room.options.generation, event);
    }, (record) => context.telemetry.ingest(record));
    pairing = entry; initialized = true; pendingStates.forEach(applyState);
    for (const event of pendingConnectionEvents.get(entry) ?? []) applyConnection(entry, room.options.generation, event);
    pendingConnectionEvents.delete(entry);
    const expired = Promise.withResolvers<void>();
    let deadlineExpired = false;
    const cancelled = (): void => expired.resolve();
    abort.signal.addEventListener('abort', cancelled, { once: true });
    if (pairing === entry) { clearTimeout(renewal); renewal = setTimeout(() => {
      deadlineExpired = true; expired.resolve();
      if (pairing === entry) { void disposeEntry(entry).catch(reportPairingCleanup); pairingRecovery.request(); }
    }, Math.max(0, room.deadline - performance.now())); }
    try {
      await Promise.race([entry.receiver.listening, expired.promise.then(() => { throw new DOMException('Pairing room expired before receiver readiness', 'TimeoutError'); })]);
      if (setupFailure) throw setupFailure;
    } catch (cause) {
      if (!entry.retired) void disposeEntry(entry).catch(reportPairingCleanup);
      if (deadlineExpired) throw new DOMException('Pairing room expired before receiver readiness', 'TimeoutError');
      if (cause instanceof Error && /^Cast relay (?:connection failed|closed before)/.test(cause.message))
        throw new TypeError('Cast relay connection failed', { cause });
      throw cause;
    } finally { preparing = false; abort.signal.removeEventListener('abort', cancelled); }
    if (disposed || entry.retired) return;
    if (pairing === entry) publish({ roomJoinCode: room.roomJoinCode, authCode: room.authCode, pairingStatus: 'ready', error: null,
      status: state.command || state.stream || state.relayMedia ? 'casting' : connected.size > 0 ? 'paired' : 'connecting' });
  };
  const reportPairingCleanup = (cause: unknown): void => {
    context.telemetry.failure({ operation: 'cast.session.cleanup', category: 'dependency_transport', cause });
  };
  let validRelay = false;
  try { if (config.relayUrl) {
    config.relayUrl = castRelayHttpUrl(config.relayUrl).href;
    state.relayUrl = config.relayUrl; validRelay = true;
  } }
  catch (cause) { report(cause); publish({ pairingStatus: 'failed' }); }
  const pairingRecovery = createPairingRecovery(() => {
    const pending = lifecycle.then(() => validRelay ? allocate() : Promise.resolve());
    lifecycle = pending.catch(() => undefined);
    return pending;
  }, report, abort.signal, (pairingStatus) => { if (!pairing || pairingStatus === 'ready') publish({ pairingStatus }); });
  if (!config.relayUrl) { report('Configure and approve a signaling origin.'); publish({ pairingStatus: 'failed' }); }
  else if (validRelay) { enqueue(resume); pairingRecovery.request(); }
  return { state, subscribe(listener) { listeners.add(listener); listener({ ...state }); return () => listeners.delete(listener); },
    close() { disposed = true; authenticatedMessage.dispose(); platform.close(); abort.abort(); recoveryControllers.clear(); clearInterval(dismissalInterval); clearTimeout(renewal); clearTimeout(sasTimer);
      for (const entry of entries) { entry.bindingAbort?.abort(); entry.receiver?.close(); if (!entry.confirmed) void mutateBindings(() => discardUnconfirmedBinding(entry, (id) => context.castResume.delete(id))).catch(report); }
      state.stream = null; state.relayMedia = null; entries.clear(); resumeEntries.clear(); resumeAuthorities.clear(); listeningBindings.clear(); connected.clear(); pairing = undefined; livePresenter = undefined; sasOwner = undefined; listeners.clear(); } };
}
