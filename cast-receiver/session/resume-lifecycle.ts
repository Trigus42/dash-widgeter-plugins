import { MAX_CAST_RESUME_LIFETIME_MS, validCastLifetime } from '@/cast-protocol/lifetime';
import type { ReceiverResumeBinding } from '@/core/cast/setup/resume-binding';
import { castRelayHttpUrl } from '@/core/cast/setup/setup-url';
import { withHttpResponse } from '@/core/net/http-response';
import type { GuestWidgetContext } from '@/sandbox/sdk';

type CastRelay = GuestWidgetContext['castRelay'];
interface ResumeStore {
  get(): Promise<ReceiverResumeBinding[]>;
  replace(bindings: ReceiverResumeBinding[]): Promise<void>;
}
interface PeerBinding { bindingId: string; resumePassword: string }
interface RoomAuthority { roomId: string; ownerCapability?: string }

export interface ProvisionedResumeBinding {
  binding: ReceiverResumeBinding;
  previous: ReceiverResumeBinding[];
  rollback(): Promise<void>;
}

export async function provisionReceiverResume(relayUrl: string, room: RoomAuthority, peer: PeerBinding,
  store: ResumeStore, signal: AbortSignal, expiresAt = Date.now() + MAX_CAST_RESUME_LIFETIME_MS, castRelay?: CastRelay,
  serialize: <T>(operation: () => Promise<T>) => Promise<T> = (operation) => operation()): Promise<ProvisionedResumeBinding> {
  const base = castRelayHttpUrl(relayUrl);
  const lifetimeMs = Math.min(MAX_CAST_RESUME_LIFETIME_MS, expiresAt - Date.now());
  if (!validCastLifetime(lifetimeMs)) throw new Error('Receiver resume binding expired or has an invalid lifetime');
  let provisionedValue: unknown;
  if (!room.ownerCapability) {
    if (!castRelay) throw new Error('Relay owner capability is required for direct resume calls');
    provisionedValue = await castRelay.provisionResume(base.href, room.roomId, peer.bindingId, lifetimeMs);
  } else {
    provisionedValue = await withHttpResponse(await fetch(new URL('/v1/resume/provision', base), { method: 'POST', headers: headers(room),
      body: JSON.stringify({ kind: 'provisionResumeRequest', roomId: room.roomId, bindingId: peer.bindingId, lifetimeMs }), signal }), async (response) => {
      if (!response.ok) throw new Error(`Relay resume provisioning failed (${response.status})`);
      const value: unknown = await response.json();
      return value;
    });
  }
  let rollbackPromise: Promise<void> | undefined;
  const rollback = () => rollbackPromise ??= revoke(base, room, peer.bindingId, castRelay);
  try { validateProvisioned(provisionedValue, peer.bindingId, lifetimeMs); } catch (error) { await rollback(); throw error; }
  const binding: ReceiverResumeBinding = { bindingId: peer.bindingId, resumePassword: peer.resumePassword, roomId: room.roomId,
    ...(room.ownerCapability ? { ownerCapability: room.ownerCapability } : {}), expiresAt };
  const previous = await serialize(async () => {
    signal.throwIfAborted(); const previous = await store.get(); signal.throwIfAborted();
    try { await store.replace([...previous.filter((item) => item.bindingId !== peer.bindingId), binding]); signal.throwIfAborted(); }
    catch (error) { await store.replace(previous).catch(() => undefined); throw error; }
    return previous;
  }).catch(async (error: unknown) => { await rollback(); throw error; });
  return { binding, previous, rollback };
}

export async function restoreReceiverResume(store: ResumeStore, provisioned: ProvisionedResumeBinding): Promise<void> {
  await store.replace(provisioned.previous).catch(() => undefined);
  await provisioned.rollback();
}

function validateProvisioned(value: unknown, bindingId: string, requestedLifetimeMs: number): void {
  if (!value || typeof value !== 'object') throw new Error('Relay returned an invalid resume binding');
  const record = value as Record<string, unknown>;
  if (record.bindingId !== bindingId || !validCastLifetime(record.lifetimeMs) || record.lifetimeMs > requestedLifetimeMs) throw new Error('Relay returned an invalid resume binding');
}
function headers(room: RoomAuthority): HeadersInit {
  if (!room.ownerCapability) throw new Error('Relay owner capability is required for direct resume calls');
  return { authorization: `DashRoom ${room.ownerCapability}`, 'content-type': 'application/json' };
}
async function revoke(base: URL, room: RoomAuthority, bindingId: string, castRelay?: CastRelay): Promise<void> {
  if (!room.ownerCapability) { await castRelay?.revokeResume(base.href, bindingId).catch(() => undefined); return; }
  await fetch(new URL('/v1/resume/revoke', base), { method: 'POST', headers: headers(room), body: JSON.stringify({ kind: 'revokeResumeRequest', bindingId }) })
    .then((response) => withHttpResponse(response, () => undefined)).catch(() => undefined);
}
