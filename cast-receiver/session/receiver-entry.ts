import type { CastSessionOptions } from '@/cast-protocol';
import type { ReceiverResumeBinding } from '@/core/cast/setup/resume-binding';
import { castRelayHttpUrl } from '@/core/cast/setup/setup-url';
import { withHttpResponse } from '@/core/net/http-response';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import type { PluginReceiver, ReceiverState } from '../receiver';

export interface ReceiverEntry {
  room: { options: CastSessionOptions; roomJoinCode: string; authCode: string; deadline: number; close(): Promise<void> };
  receiver?: PluginReceiver;
  state: ReceiverState;
  connected: boolean;
  trusted: boolean;
  confirmed?: boolean;
  retired?: boolean;
  resumeBinding?: ReceiverResumeBinding;
  bindingInstall?: Promise<void>;
  bindingAbort?: AbortController;
  revokedEpoch: number;
  epochOffset: number;
}

export async function discardUnconfirmedBinding(entry: ReceiverEntry, removeBinding: (id: string) => Promise<void>, bindingId = entry.resumeBinding?.bindingId): Promise<void> {
  await Promise.all([bindingId ? removeBinding(bindingId) : Promise.resolve(), entry.room.close()]);
}

export async function closeResumeRoom(relayUrl: string, binding: ReceiverResumeBinding, castRelay?: GuestWidgetContext['castRelay']): Promise<void> {
  const base = castRelayHttpUrl(relayUrl);
  if (!binding.ownerCapability) {
    if (castRelay) { await castRelay.revokeResume(base.href, binding.bindingId); await castRelay.deleteRoom(base.href, binding.roomId); }
    return;
  }
  await withHttpResponse(await fetch(new URL('/v1/resume/revoke', base), { method: 'POST', headers: { authorization: `DashRoom ${binding.ownerCapability}`, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'revokeResumeRequest', bindingId: binding.bindingId }) }), (revoked) => {
    if (!revoked.ok && revoked.status !== 404) throw new Error(`Relay resume cleanup failed (${revoked.status})`);
  });
  await withHttpResponse(await fetch(new URL(`/v1/rooms/${binding.roomId}`, base), { method: 'DELETE', headers: { authorization: `DashRoom ${binding.ownerCapability}` } }), (response) => {
    if (!response.ok && response.status !== 404) throw new Error(`Relay cleanup failed (${response.status})`);
  });
}

export function retireReceiver(entry: ReceiverEntry, connected: Set<ReceiverEntry>): void {
  entry.retired = true; entry.bindingAbort?.abort(); entry.connected = false; entry.trusted = false; connected.delete(entry); entry.receiver?.close();
}

export async function closeRevokedReceivers(entries: ReceiverEntry[], bindings: ReceiverResumeBinding[], relayUrl: string, removeBinding: (id: string) => Promise<void>, castRelay?: GuestWidgetContext['castRelay']): Promise<void> {
  await Promise.all([...entries.map((entry) => entry.room.close()), ...bindings.map((binding) => closeResumeRoom(relayUrl, binding, castRelay)), ...bindings.map((binding) => removeBinding(binding.bindingId))]);
}
