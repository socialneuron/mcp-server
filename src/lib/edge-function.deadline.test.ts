import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.unmock('./edge-function.js');
import { callEdgeFunction } from './edge-function.js';

describe('gateway deadlines and typed failures', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('SOCIALNEURON_API_KEY', 'snk_synthetic_deadline_test');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('keeps the deadline alive through a stalled response body and aborts the reader', async () => {
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        requestSignal = init.signal;
        return {
          ok: true,
          status: 200,
          text: () =>
            new Promise((_resolve, reject) => {
              requestSignal!.addEventListener(
                'abort',
                () => reject(new DOMException('Aborted', 'AbortError')),
                { once: true }
              );
            }),
        };
      })
    );
    let settled = false;
    const pending = callEdgeFunction(
      'mcp-data',
      { action: 'upload-session-status' },
      { timeoutMs: 100 }
    ).then(value => {
      settled = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(requestSignal?.aborted).toBe(true);
    expect(settled).toBe(true);
    expect((await pending).failure).toEqual({ kind: 'timeout' });
  });

  it('classifies HTTP denial and retry-after without inspecting human error text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              code: 'UPLOAD_SESSION_RATE_LIMITED',
              error: 'Please wait',
            }),
            { status: 429, headers: { 'retry-after': '7' } }
          )
      )
    );
    const result = await callEdgeFunction('mcp-data', {});
    expect(result.failure).toEqual({
      kind: 'http',
      status: 429,
      code: 'upload_session_rate_limited',
      retryAfterMs: 7000,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              code: 'UPLOAD_SESSION_DISABLED',
              error: 'Not available',
            }),
            { status: 403 }
          )
      )
    );
    expect((await callEdgeFunction('mcp-data', {})).failure).toEqual({
      kind: 'http',
      status: 403,
      code: 'upload_session_disabled',
    });
  });

  it('honours client cancellation and does not label it a retryable timeout', async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true }
            );
          })
      )
    );
    const pending = callEdgeFunction('mcp-data', {}, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect((await pending).failure).toEqual({ kind: 'cancelled' });
  });
});
