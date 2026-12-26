import { generateAuthCode, parseAuthCode, parseRoomJoinCode, type CastSessionOptions } from '@/cast-protocol';
import { validCastLifetime } from '@/cast-protocol/lifetime';
import { parseCastRelayUrl } from '@/core/cast/setup/setup-url';
import { withHttpResponse } from '@/core/net/http-response';
import type { GuestWidgetContext } from '@/sandbox/sdk';
import { normalizeError } from '@/protocol/telemetry';

async function preserveFailure(error: unknown, cleanup: () => Promise<void>): Promise<never> {
  try { await cleanup(); }
  catch (cause) { throw new AggregateError([error, cause], normalizeError(error)?.message ?? 'Cast setup failed', { cause: error }); }
  throw error;
}

type CastRelay = GuestWidgetContext['castRelay'];
interface CreatedRoom { roomId: string; roomJoinCode: string; generation: string; lifetimeMs: number; joinCodeLifetimeMs: number; receiverAttachmentTicket: string; ownerCapability?: string }
export interface PairingSession { options: CastSessionOptions; roomId: string; ownerCapability?: string; roomJoinCode: string; authCode: string; generation: string; deadline: number; renew(): Promise<number>; close(): Promise<void> }

export async function createPairingSession(baseUrl: string, signal: AbortSignal, validateOrigin: (url: string) => Promise<void>, castRelay?: CastRelay): Promise<PairingSession> {
  const base = parseCastRelayUrl(baseUrl, 'http');
  const requestStarted = performance.now();
  let created: CreatedRoom | undefined;
  if (castRelay) {
    const value = await castRelay.createRoom(base.href);
    if (signal.aborted) { if (value) await castRelay.deleteRoom(base.href, value.roomId); signal.throwIfAborted(); }
    if (value !== null) {
      if (!validHostRoom(value)) throw new Error('Relay returned an invalid room');
      created = value;
    }
  }
  if (!created) {
    created = await withHttpResponse(await fetch(new URL('/v1/rooms', base), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'createRoomRequest', mode: 'anonymous' }), signal }), async (response) => {
      if (!response.ok) throw new Error(`Relay rejected room (${response.status})`);
      const value: unknown = await response.json();
      if (!validAnonymousRoom(value)) {
        const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
        if (typeof record.roomId === 'string' && /^[A-Za-z0-9_-]{43}$/.test(record.roomId) && typeof record.ownerCapability === 'string' && /^[A-Za-z0-9_-]{43}$/.test(record.ownerCapability)) {
          const roomId = record.roomId, ownerCapability = record.ownerCapability;
          await preserveFailure(new Error('Relay returned an invalid room'), async () => {
            await withHttpResponse(await fetch(new URL(`/v1/rooms/${roomId}`, base), { method: 'DELETE', headers: { authorization: `DashRoom ${ownerCapability}` }, signal: AbortSignal.timeout(15_000) }), (cleanup) => {
              if (!cleanup.ok && cleanup.status !== 404) throw new Error(`Relay cleanup failed (${cleanup.status})`);
            });
          });
        }
        throw new Error('Relay returned an invalid room');
      }
      return value;
    });
  }
  const websocket = new URL('/v1/socket', base); websocket.protocol = websocket.protocol === 'https:' ? 'wss:' : 'ws:';
  const close = async (): Promise<void> => {
    if (!created.ownerCapability) { if (castRelay) await castRelay.deleteRoom(base.href, created.roomId); return; }
    await withHttpResponse(await fetch(new URL(`/v1/rooms/${created.roomId}`, base), { method: 'DELETE', headers: { authorization: `DashRoom ${created.ownerCapability}` }, signal: AbortSignal.timeout(15_000) }), (cleanup) => {
      if (!cleanup.ok && cleanup.status !== 404) throw new Error(`Relay cleanup failed (${cleanup.status})`);
    });
  };
  const deadline = requestStarted + Math.min(created.lifetimeMs, created.joinCodeLifetimeMs);
  try {
    await validateOrigin(websocket.href); signal.throwIfAborted();
    if (deadline <= performance.now()) throw new Error('Relay room expired before use');
  } catch (error) { return preserveFailure(error, close); }
  const authCode = parseAuthCode(generateAuthCode()); const roomJoinCode = parseRoomJoinCode(created.roomJoinCode);
  const owner = created.ownerCapability ? { ownerCapability: created.ownerCapability } : {};
  return {
    options: { mode: 'pairing', relayUrl: websocket.href, roomJoinCode, authCode, generation: created.generation, attachmentTicket: created.receiverAttachmentTicket, ...owner },
    roomId: created.roomId, ...owner, roomJoinCode, authCode, generation: created.generation, deadline,
    renew() { return Promise.reject(new Error('Anonymous relay rooms cannot be renewed')); },
    close,
  };
}
function validBaseRoom(room: Record<string, unknown>): boolean {
  return typeof room.roomId === 'string' && /^[A-Za-z0-9_-]{43}$/.test(room.roomId)
    && typeof room.roomJoinCode === 'string' && /^\d{6}$/.test(room.roomJoinCode)
    && typeof room.generation === 'string' && /^[A-Za-z0-9_-]{43}$/.test(room.generation)
    && typeof room.receiverAttachmentTicket === 'string' && /^[A-Za-z0-9_-]{43}$/.test(room.receiverAttachmentTicket)
    && validCastLifetime(room.lifetimeMs) && validCastLifetime(room.joinCodeLifetimeMs);
}
function validHostRoom(value: unknown): value is CreatedRoom {
  if (!value || typeof value !== 'object') return false; const room = value as Record<string, unknown>;
  return validBaseRoom(room) && (room.ownerCapability === undefined || (typeof room.ownerCapability === 'string' && /^[A-Za-z0-9_-]{43}$/.test(room.ownerCapability)));
}
function validAnonymousRoom(value: unknown): value is CreatedRoom {
  if (!value || typeof value !== 'object') return false; const room = value as Record<string, unknown>;
  return room.kind === 'anonymousRoomView' && validBaseRoom(room)
    && typeof room.ownerCapability === 'string' && /^[A-Za-z0-9_-]{43}$/.test(room.ownerCapability);
}
