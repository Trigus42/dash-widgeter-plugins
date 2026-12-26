import type { CastResumeSessionOptions } from '@/cast-protocol';
import { decode } from '@/cast-protocol';
import { validCastLifetime } from '@/cast-protocol/lifetime';
import type { ReceiverResumeBinding } from '@/core/cast/setup/resume-binding';
import { createResumeSession, CastResumeLookupError } from '@/core/cast/setup/receiver-client';
import { castRelayHttpUrl } from '@/core/cast/setup/setup-url';
import { httpResponseFailure } from '@/core/net/http-response';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import type { HostCastResumeRegistration } from '@/types';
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

async function registerReceiverResume(relayUrl: string, binding: ReceiverResumeBinding, store: ResumeStore,
  signal: AbortSignal, authorizationCurrent: () => boolean, castRelay: NonNullable<CastRelay>,
  serialize: <T>(operation: () => Promise<T>) => Promise<T>): Promise<void> {
  const current = () => {
    signal.throwIfAborted();
    if (!authorizationCurrent() || binding.expiresAt <= Date.now()) throw new CastResumeLookupError('Receiver authorization expired or revoked', 'invalid');
  };
  current();
  const lifetimeMs = binding.expiresAt - Date.now();
  if (!validCastLifetime(lifetimeMs)) throw new CastResumeLookupError('Receiver authorization expired or has an invalid lifetime', 'invalid');
  const base = castRelayHttpUrl(relayUrl);
  const requestStarted = performance.now();
  const registered = await castRelay.registerResume(base.href, binding.bindingId, lifetimeMs);
  current();
  validateRegistration(registered, binding.bindingId, lifetimeMs, requestStarted);
  await serialize(async () => {
      current();
      const previous = await store.get();
      current();
      const stored = previous.find((item) => item.bindingId === binding.bindingId);
      if (!stored || stored.resumePassword !== binding.resumePassword || stored.expiresAt !== binding.expiresAt
        || stored.ownerCapability !== binding.ownerCapability || stored.roomId !== binding.roomId) {
        throw new CastResumeLookupError('Receiver authorization changed or was revoked', 'invalid');
      }
      validateRegistration(registered, binding.bindingId, lifetimeMs, requestStarted);
      if (stored.roomId === registered.roomId) return;
      const next = { ...stored, roomId: registered.roomId };
      try {
        await store.replace(previous.map((item) => item.bindingId === binding.bindingId ? next : item));
        current();
        validateRegistration(registered, binding.bindingId, lifetimeMs, requestStarted);
      } catch (error) {
        await store.replace(previous).catch(() => undefined);
        throw error;
      }
      binding.roomId = next.roomId;
  });
}

function validateRegistration(value: HostCastResumeRegistration, bindingId: string, requestedLifetimeMs: number, requestStarted: number): void {
  if (!value || typeof value !== 'object' || value.bindingId !== bindingId
    || typeof value.roomId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.roomId)
    || !validCastLifetime(value.lifetimeMs) || value.lifetimeMs > requestedLifetimeMs
    || requestStarted + value.lifetimeMs <= performance.now()) {
    throw new CastResumeLookupError('Relay returned an invalid or expired resume registration', 'transient');
  }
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
    const failure = httpResponseFailure(error);
    if (!(failure instanceof CastResumeLookupError) || failure.authority !== 'not-found' || signal.aborted) throw error;
  }
  if (!binding.ownerCapability) {
    if (!castRelay) throw new CastResumeLookupError('Cast resume authentication is unavailable', 'rejected');
    await registerReceiverResume(relayUrl, binding, store, signal, authorizationCurrent, castRelay, serialize);
    throw new CastResumeLookupError('Waiting for the sender to restore its relay room', 'not-found');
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
