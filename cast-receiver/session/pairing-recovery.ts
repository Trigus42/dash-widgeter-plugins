import { normalizeError } from '@/protocol/telemetry';
import { httpResponseFailure } from '@/core/net/http-response';
import type { TimerHandle } from './session-publication';
import type { CastPairingStatus } from '@/types';

/** Retry only transport failures; configuration and denied authority require user action. */
function transient(error: unknown): boolean {
  const detail = normalizeError(httpResponseFailure(error));
  return detail?.name === 'TypeError' || detail?.name === 'TimeoutError'
    || /^(?:Relay rejected room|Relay cleanup failed) \((?:429|500|502|503|504)\)$/.test(detail?.message ?? '');
}

export function createPairingRecovery(allocate: () => Promise<void>, report: (cause: unknown) => void,
  signal: AbortSignal, status?: (value: CastPairingStatus) => void): { request(): void; failed(cause: unknown): void } {
  let timer: TimerHandle | undefined;
  let running = false, requested = false, terminal = false, attempt = 0;
  const schedule = (): void => {
    if (signal.aborted || timer !== undefined) return;
    timer = setTimeout(() => { timer = undefined; void run(); }, Math.min(100 * 2 ** Math.min(attempt++, 9), 30_000));
  };
  const run = async (): Promise<void> => {
    if (signal.aborted || running) return;
    running = true; requested = false; terminal = false; status?.('loading');
    try { await allocate(); if (!requested) { attempt = 0; if (!signal.aborted) status?.('ready'); } }
    catch (cause) { if (!signal.aborted) { report(cause); requested = transient(cause); terminal = !requested; status?.(terminal ? 'failed' : 'retrying'); } }
    finally { running = false; if (requested) schedule(); }
  };
  const request = (): void => {
    if (signal.aborted) return;
    if (running) { requested = true; return; }
    clearTimeout(timer); timer = undefined; void run();
  };
  const wake = (): void => { if (!running && !terminal) request(); };
  const visible = (): void => { if (document.visibilityState === 'visible') wake(); };
  const stop = (): void => {
    clearTimeout(timer); timer = undefined;
    window.removeEventListener('online', wake); document.removeEventListener('visibilitychange', visible);
  };
  window.addEventListener('online', wake); document.addEventListener('visibilitychange', visible);
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  return { request, failed(cause) {
    if (signal.aborted) return;
    report(cause); requested = transient(cause); terminal = !requested; status?.(terminal ? 'failed' : 'retrying');
    if (!running && requested) schedule();
  } };
}
