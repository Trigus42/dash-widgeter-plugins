import type { CastResumeSessionOptions } from '@/cast-protocol';
import type { ReceiverResumeBinding } from '@/core/cast/setup/resume-binding';
import { createResumeSession, CastResumeLookupError } from '@/core/cast/setup/receiver-client';
import { decode } from '@/cast-protocol';
import { createPairingSession } from './pairing';
import { provisionReceiverResume } from './resume-lifecycle';

interface ResumeStore {
  get(): Promise<ReceiverResumeBinding[]>;
  replace(bindings: ReceiverResumeBinding[]): Promise<void>;
  delete(id: string): Promise<void>;
}

/** An expired relay allocation is not a revocation of the receiver's local grant. */
export async function reconnectReceiverResource(relayUrl: string, binding: ReceiverResumeBinding, store: ResumeStore,
  signal: AbortSignal, validateOrigin: (url: string) => Promise<void>, authorizationCurrent: () => boolean): Promise<CastResumeSessionOptions> {
  if (!authorizationCurrent() || binding.expiresAt <= Date.now()) throw new CastResumeLookupError('Receiver authorization expired or revoked', 'invalid');
  try {
    const options = await createResumeSession(relayUrl, binding.bindingId, decode(binding.resumePassword), binding.ownerCapability, signal);
    signal.throwIfAborted();
    if (!authorizationCurrent() || binding.expiresAt <= Date.now()) throw new CastResumeLookupError('Receiver authorization expired or revoked', 'invalid');
    return options;
  } catch (error) {
    if (!(error instanceof CastResumeLookupError) || error.authority !== 'not-found' || signal.aborted) throw error;
  }
  const room = await createPairingSession(relayUrl, signal, validateOrigin);
  try {
    const provisioned = await provisionReceiverResume(relayUrl, room, binding, store, signal, binding.expiresAt);
    signal.throwIfAborted();
    if (!authorizationCurrent() || binding.expiresAt <= Date.now()) throw new CastResumeLookupError('Receiver authorization expired or revoked', 'invalid');
    Object.assign(binding, provisioned.binding);
    const options = await createResumeSession(relayUrl, binding.bindingId, decode(binding.resumePassword), binding.ownerCapability, signal);
    signal.throwIfAborted();
    if (!authorizationCurrent() || binding.expiresAt <= Date.now()) throw new CastResumeLookupError('Receiver authorization expired or revoked', 'invalid');
    return options;
  } catch (error) {
    await Promise.all([!authorizationCurrent() || binding.expiresAt <= Date.now() ? store.delete(binding.bindingId) : Promise.resolve(), room.close()]);
    throw error;
  }
}
