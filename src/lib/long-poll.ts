import type { EdgeFailure } from './edge-function.js';

export const MAX_CONCURRENT_WAITS_PER_USER = 3;
const activeWaits = new Map<string, number>();

/** One budget shared by every long-poll tool in this process. Backend limits remain authoritative. */
export function acquireWait(userId: string): (() => void) | null {
  const count = activeWaits.get(userId) ?? 0;
  if (count >= MAX_CONCURRENT_WAITS_PER_USER) return null;
  activeWaits.set(userId, count + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (activeWaits.get(userId) ?? 1) - 1;
    if (next <= 0) activeWaits.delete(userId);
    else activeWaits.set(userId, next);
  };
}

export function isTransientFailure(failure: EdgeFailure | undefined): boolean {
  if (!failure) return false;
  if (failure.kind === 'network' || failure.kind === 'timeout') return true;
  return failure.kind === 'http' && [408, 429, 500, 502, 503, 504].includes(failure.status);
}

/** Abort both fetch and body consumption at the caller's absolute deadline. */
export function createWaitWindow(deadline: number, callerSignal?: AbortSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()));
  const signal = callerSignal
    ? AbortSignal.any([controller.signal, callerSignal])
    : controller.signal;
  return {
    signal,
    remaining: () => Math.max(0, deadline - Date.now()),
    dispose: () => {
      clearTimeout(timer);
      controller.abort();
    },
  };
}

export async function pausePoll(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (milliseconds <= 0 || signal?.aborted) return;
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    signal?.addEventListener('abort', done, { once: true });
    if (signal?.aborted) done();
  });
}
