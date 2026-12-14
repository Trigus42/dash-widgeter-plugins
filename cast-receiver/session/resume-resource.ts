import type { CastResumeSessionOptions } from '@/cast-protocol';
import { decode } from '@/cast-protocol';
import { validCastLifetime } from '@/cast-protocol/lifetime';
import type { ReceiverResumeBinding } from '@/core/cast/setup/resume-binding';
import { createResumeSession, CastResumeLookupError } from '@/core/cast/setup/receiver-client';
import { castRelayHttpUrl } from '@/core/cast/setup/setup-url';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import { createPairingSession } from './pairing';
import { provisionReceiverResume } from './resume-lifecycle';

type CastRelay = GuestWidgetContext['castRelay'];
interface ResumeStore {
  get(): Promise<ReceiverResumeBinding[]>;
  replace(bindings: ReceiverResumeBinding[]): Promise<void>;
  delete(id: string): Promise<void>;
}

async function requestReconnect(relayUrl: string, binding: ReceiverResumeBinding, signal: AbortSignal, castRelay?: CastRelay): Promise<CastResumeSessionOptions> {
  const resumePassword = decode(binding.resumePassword);
  if (binding.ownerCapability) return createResumeSession(relayUrl, binding.bindingId, resumePassword, binding.ownerCapability, signal);
  if (!castRelay) throw new CastResumeLookupError('Cast resume authentication is unavailable', 'rejected');
  const base = castRelayHttpUrl(relayUrl);
  const requestStarted = performance.now();
  const result = await castRelay.reconnectResume(base.href, binding.bindingId);
  signal.throwIfAborted();
  if (!result.ok) throw new CastResumeLookupError(`Cast resume lookup failed (${result.status})`, result.authority);
  if (!validCastLifetime(result.lifetimeMs) || requestStarted + result.lifetimeMs <= performance.now()) {
    throw new CastResumeLookupError('Cast resume ticket expired before use', 'transient');
  }
  const websocket = new URL('/v1/socket', base);
  websocket.protocol = websocket.protocol === 'https:' ? 'wss:' : 'ws:';
  return { mode: 'resume', relayUrl: websocket.href, attachmentTicket: result.ticket, generation: result.generation, resumeBindingId: binding.bindingId, resumePassword };
}

/** An expired relay allocation is not a revocation of the receiver's local grant. */
export async function reconnectReceiverResource(relayUrl: string, binding: ReceiverResumeBinding, store: ResumeStore,
  signal: AbortSignal, validateOrigin: (url: string) => Promise<void>, authorizationCurrent: () => boolean, castRelay?: CastRelay,
  serialize: <T>(operation: () => Promise<T>) => Promise<T> = (operation) => operation()): Promise<CastResumeSessionOptions> {
  if (!authorizationCurrent() || binding.expiresAt <= Date.now()) throw new CastResumeLookupError('Receiver authorization expired or revoked', 'invalid');
  try {
    const options = await requestReconnect(relayUrl, binding, signal, castRelay);
    signal.throwIfAborted();
    if (!authorizationCurrent() || binding.expiresAt <= Date.now()) throw new CastResumeLookupError('Receiver authorization expired or revoked', 'invalid');
    return options;
  } catch (error) {
    if (!(error instanceof CastResumeLookupError) || error.authority !== 'not-found' || signal.aborted) throw error;
  }
  const room = await (castRelay ? createPairingSession(relayUrl, signal, validateOrigin, castRelay) : createPairingSession(relayUrl, signal, validateOrigin));
  try {
    const provisioned = await provisionReceiverResume(relayUrl, room, binding, store, signal, binding.expiresAt, castRelay, serialize);
    signal.throwIfAborted();
    if (!authorizationCurrent() || binding.expiresAt <= Date.now()) throw new CastResumeLookupError('Receiver authorization expired or revoked', 'invalid');
    if (provisioned.binding.ownerCapability === undefined) delete binding.ownerCapability;
    Object.assign(binding, provisioned.binding);
    const options = await requestReconnect(relayUrl, binding, signal, castRelay);
    signal.throwIfAborted();
    if (!authorizationCurrent() || binding.expiresAt <= Date.now()) throw new CastResumeLookupError('Receiver authorization expired or revoked', 'invalid');
    return options;
  } catch (error) {
    await Promise.all([!authorizationCurrent() || binding.expiresAt <= Date.now() ? serialize(() => store.delete(binding.bindingId)) : Promise.resolve(), room.close()]);
    throw error;
  }
}
