import { describe, it, expect, vi, beforeEach } from 'vitest';

// The global test-setup.ts mocks both ./lib/supabase.js and ./lib/edge-function.js.
// Since we are testing edge-function itself, unmock it so the real implementation runs.
// The supabase mock remains active, providing getSupabaseUrl, getServiceKey, etc.
vi.unmock('./edge-function.js');

import { callEdgeFunction, safeFailureDetails, NOT_FOUND_MESSAGE } from './edge-function.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal Response-like object for stubbing global.fetch. */
function mockResponse(status: number, body: string, ok?: boolean) {
  return {
    ok: ok ?? (status >= 200 && status < 300),
    status,
    text: async () => body,
  };
}

/** Extract the parsed JSON body that was sent to fetch. */
function sentBody(): Record<string, unknown> {
  const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
  const [, init] = fetchMock.mock.calls[0];
  const payload = JSON.parse(init.body as string) as { body?: Record<string, unknown> };
  return payload.body ?? payload;
}

/** Extract the headers object that was sent to fetch. */
function sentHeaders(): Record<string, string> {
  const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
  const [, init] = fetchMock.mock.calls[0];
  return init.headers;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('callEdgeFunction', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.SOCIALNEURON_API_KEY = 'snk_live_test';
  });

  it('honors redirect rejection for upload capabilities without logging URLs', async () => {
    const url = 'https://media.socialneuron.com/_upload/secret.signature';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError(url);
      })
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await callEdgeFunction(
      'mcp-data',
      { action: 'upload-session-sign' },
      { redirect: 'error' }
    );
    expect(fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ redirect: 'error' })
    );
    expect(JSON.stringify([result, warn.mock.calls, error.mock.calls])).not.toContain(url);
  });

  // 1. Happy path JSON
  it('returns parsed JSON data on 200 response', async () => {
    const payload = { items: [1, 2, 3], total: 3 };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(200, JSON.stringify(payload)))
    );

    const result = await callEdgeFunction('test-fn', { query: 'hello' });

    expect(result.data).toEqual(payload);
    expect(result.error).toBeNull();
  });

  // 2. Non-JSON 200 response
  it('wraps plain text in { text } on non-JSON 200 response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(200, 'OK plain text'))
    );

    const result = await callEdgeFunction('test-fn', {});

    expect(result.data).toEqual({ text: 'OK plain text' });
    expect(result.error).toBeNull();
  });

  // 3. HTTP error with JSON body containing "error" field
  it('preserves only allowlisted machine error codes from JSON error responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(400, JSON.stringify({ error: 'DAILY_LIMIT_REACHED' })))
    );

    const result = await callEdgeFunction('test-fn', {});

    expect(result.data).toBeNull();
    expect(result.error).toBe('daily_limit_reached');
  });

  // 4. HTTP error with plain text body
  it('does not relay plain-text upstream error bodies', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(500, 'SQL at private.internal: password=secret'))
    );

    const result = await callEdgeFunction('test-fn', {});

    expect(result.data).toBeNull();
    expect(result.error).toBe('Backend request failed (HTTP 500).');
  });

  // 5. HTTP error with empty body
  it('returns HTTP status code when error body is empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(502, ''))
    );

    const result = await callEdgeFunction('test-fn', {});

    expect(result.data).toBeNull();
    expect(result.error).toBe('Backend request failed (HTTP 502).');
  });

  // 6. Timeout / AbortError
  it('returns timeout error when fetch throws AbortError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      })
    );

    const result = await callEdgeFunction('my-function', {}, { timeoutMs: 5000 });

    expect(result.data).toBeNull();
    expect(result.error).toBe("Edge Function 'my-function' timed out after 5000ms");
  });

  // 7. Network error
  it('does not relay raw network failure details', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED private.internal:5432 token=secret');
      })
    );

    const result = await callEdgeFunction('test-fn', {});

    expect(result.data).toBeNull();
    expect(result.error).toBe('Network request failed. Please retry.');
  });

  // 7b. The status arrived, the body did not: an HTTP failure with that status, not a network error.
  describe('a response whose status arrived but whose body cannot be read', () => {
    const bodyFails = (status: number, error: Error = new TypeError('terminated')) =>
      vi.fn(async () => ({
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => null },
        text: async () => {
          throw error;
        },
      }));

    it.each([409, 400, 404, 422])(
      'HTTP %i: reported as that HTTP failure with an empty body, never "Please retry"',
      async status => {
        vi.stubGlobal('fetch', bodyFails(status));
        const result = await callEdgeFunction('schedule-post', {});
        expect(result.data).toBeNull();
        expect(result.failure).toEqual({ kind: 'http', status });
        expect(result.error).toBe(`Backend request failed (HTTP ${status}).`);
        expect(result.error).not.toMatch(/retry/i);
      }
    );

    it('HTTP 429 keeps its own rate-limit message and is an HTTP failure', async () => {
      vi.stubGlobal('fetch', bodyFails(429));
      const result = await callEdgeFunction('schedule-post', {});
      expect(result.failure).toEqual({ kind: 'http', status: 429 });
      expect(result.error).toContain('Rate limit exceeded (HTTP 429)');
    });

    it('HTTP 401 keeps its own sign-in message and is an HTTP failure', async () => {
      vi.stubGlobal('fetch', bodyFails(401));
      const result = await callEdgeFunction('schedule-post', {});
      expect(result.failure).toEqual({ kind: 'http', status: 401 });
      expect(result.error).toContain('Authentication failed (HTTP 401)');
    });

    it("the caller's own deadline cuts the body read off (the body stays open until the request's signal fires): still the HTTP failure, the status is known", async () => {
      let requestSignal: AbortSignal | undefined;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: unknown, init: { signal: AbortSignal }) => {
          requestSignal = init.signal;
          return {
            ok: false,
            status: 409,
            headers: { get: () => null },
            // Held open: it ends only when the request's own signal aborts it.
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
      const started = Date.now();
      const result = await callEdgeFunction('schedule-post', {}, { timeoutMs: 80 });
      expect(requestSignal?.aborted).toBe(true);
      expect(Date.now() - started).toBeGreaterThanOrEqual(70);
      expect(result.failure).toEqual({ kind: 'http', status: 409 });
    }, 3_000);

    it.each([200, 500, 502, 503, 507, 520, 524])(
      'HTTP %i whose body cannot be read is unchanged from before: a network failure',
      async status => {
        vi.stubGlobal('fetch', bodyFails(status));
        const result = await callEdgeFunction('schedule-post', {});
        expect(result.data).toBeNull();
        expect(result.failure).toEqual({ kind: 'network' });
        expect(result.error).toBe('Network request failed. Please retry.');
      }
    );

    it('a true transport failure (no status at all) is unchanged', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new TypeError('fetch failed');
        })
      );
      const result = await callEdgeFunction('schedule-post', {});
      expect(result.failure).toEqual({ kind: 'network' });
      expect(result.error).toBe('Network request failed. Please retry.');
    });
  });

  // 8. Auto-injects userId and user_id when body has neither
  it('auto-injects userId and user_id from default when body has neither', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(200, '{}'))
    );

    await callEdgeFunction('test-fn', { foo: 'bar' });

    const body = sentBody();
    expect(body.userId).toBe('test-user-id');
    expect(body.user_id).toBe('test-user-id');
    expect(body.foo).toBe('bar');
  });

  // 9. Preserves existing userId
  it('preserves existing userId and does not override it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(200, '{}'))
    );

    await callEdgeFunction('test-fn', { userId: 'custom-id' });

    const body = sentBody();
    expect(body.userId).toBe('custom-id');
  });

  // 10. Syncs userId to user_id
  it('syncs userId to user_id when only userId is provided', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(200, '{}'))
    );

    await callEdgeFunction('test-fn', { userId: 'custom-id' });

    const body = sentBody();
    expect(body.userId).toBe('custom-id');
    expect(body.user_id).toBe('custom-id');
  });

  // 11. Syncs user_id to userId
  it('syncs user_id to userId when only user_id is provided', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(200, '{}'))
    );

    await callEdgeFunction('test-fn', { user_id: 'snake-id' });

    const body = sentBody();
    expect(body.user_id).toBe('snake-id');
    expect(body.userId).toBe('snake-id');
  });

  // 12. Auto-injects projectId and project_id
  it('auto-injects projectId and project_id from default when body has neither', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(200, '{}'))
    );

    await callEdgeFunction('test-fn', {});

    const body = sentBody();
    expect(body.projectId).toBe('test-project-id');
    expect(body.project_id).toBe('test-project-id');
  });

  it('can skip project enrichment for requests that discover project scope', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(200, '{}'))
    );

    await callEdgeFunction(
      'mcp-data',
      { action: 'projects', userId: 'test-user-id', user_id: 'test-user-id' },
      { skipProjectIdEnrichment: true }
    );

    const body = sentBody();
    expect(body).not.toHaveProperty('projectId');
    expect(body).not.toHaveProperty('project_id');
  });

  // 13b. Per-request token beats the env var (hosted multi-tenant safety)
  it('per-request token wins over SOCIALNEURON_API_KEY env var', async () => {
    // Regression for the 2026-07-15 review P1: env-key-before-request-token
    // meant a Railway-level SOCIALNEURON_API_KEY would execute EVERY hosted
    // customer's calls as that one account (cross-tenant by configuration).
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(200, JSON.stringify({ ok: true })))
    );
    const { requestContext } = await import('./request-context.js');
    await requestContext.run(
      {
        userId: 'user-req',
        scopes: [],
        token: 'snk_live_example_token',
        creditsUsed: 0,
        assetsGenerated: 0,
        projectId: null,
      },
      async () => {
        await callEdgeFunction('test-fn', {});
      }
    );
    expect(sentHeaders().Authorization).toBe('Bearer snk_live_example_token');
  });

  // 13. Sets Authorization header with Bearer token
  it('proxies through mcp-gateway with the API key', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(200, '{}'))
    );

    await callEdgeFunction('test-fn', {});

    const headers = sentHeaders();
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    expect(fetchMock.mock.calls[0][0]).toBe('https://test.supabase.co/functions/v1/mcp-gateway');
    expect(headers.Authorization).toBe('Bearer snk_live_test');
    expect(headers['Content-Type']).toBe('application/json');
  });

  it('returns an auth error when no API key is configured', async () => {
    delete process.env.SOCIALNEURON_API_KEY;
    vi.stubGlobal('fetch', vi.fn());

    const result = await callEdgeFunction('test-fn', {});

    expect(result.data).toBeNull();
    expect(result.error).toContain('Not authenticated');
    // Store wording: no plan requirement or pricing link in a relayed error.
    expect(result.error).toBe('Not authenticated. Run: npx @socialneuron/mcp-server login');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  // 14. 401 = authentication failure → re-authenticate prompt
  it('treats 401 as an authentication failure (re-authenticate prompt)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(401, JSON.stringify({ error: 'invalid token' })))
    );

    const result = await callEdgeFunction('test-fn', {});

    expect(result.data).toBeNull();
    expect(result.error).toContain('HTTP 401');
    expect(result.error).toMatch(/re-authenticate/i);
  });

  // 15. 403 = authorization failure → scoped tool error, NO re-authenticate signal.
  // Regression guard: a 403 that emits "re-authenticate" can make a connector
  // tear down the entire OAuth connection over one denied call (the
  // reproducible global-403 teardown). 403 must stay a per-call error.
  it('treats 403 as a scoped authorization error WITHOUT a re-authenticate signal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          403,
          JSON.stringify({ error: { error_type: 'permission_denied', message: 'private detail' } })
        )
      )
    );

    const result = await callEdgeFunction('test-fn', {});

    expect(result.data).toBeNull();
    expect(result.error).toContain('HTTP 403');
    expect(result.error).toContain('permission_denied');
    expect(result.error).not.toContain('private detail');
    expect(result.error).not.toMatch(/re-authenticate/i);
    expect(result.error).toMatch(/still valid/i);
  });

  // identity_mismatch (routine-staleness canary v2,
  // STALENESS_IDENTITY_ENFORCE=true) is a producer-registration conflict,
  // not a plan/scope denial. Before this fix it fell through to the generic
  // "still valid" sentence above and lost its message entirely, misdirecting
  // the agent toward checking permissions instead of fixing registration.
  it('relays identity_mismatch code + message instead of the generic 403 sentence', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          403,
          JSON.stringify({
            success: false,
            error: 'identity_mismatch',
            message:
              'Agent slug "ciso-daily" is registered to a different producer (producer_kind=exo-cron).',
            agent: 'ciso-daily',
          })
        )
      )
    );

    const result = await callEdgeFunction('test-fn', {});

    expect(result.error).toContain('identity_mismatch');
    expect(result.error).toContain('registered to a different producer');
    // Must NOT fall back to the generic plan/scope sentence.
    expect(result.error).not.toMatch(/account, plan, or scope/i);
  });

  it('falls back to a scoped identity_mismatch message (still not the generic plan/scope one) if the body carries no message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(403, JSON.stringify({ success: false, error: 'identity_mismatch' }))
      )
    );

    const result = await callEdgeFunction('test-fn', {});

    expect(result.error).toContain('identity_mismatch');
    expect(result.error).toMatch(/registered to a different producer/i);
    expect(result.error).not.toMatch(/account, plan, or scope/i);
  });

  // generation_blocked is the content safety gate's designed refusal
  // (generation EF 403), not an auth/scope denial. It must surface the
  // plain-language reason + zero-charge fact + appeal route + a do-not-rephrase
  // instruction — never the generic plan/scope sentence, and never raw
  // classifier category codes.
  it('shapes a generation_blocked 403 into the designed refusal with appeal route', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          403,
          JSON.stringify({
            error: 'generation_blocked',
            reason: 'prohibited_category',
            detail: 'server detail',
            credits_charged: 0,
            billing_status: 'blocked_no_charge',
          })
        )
      )
    );

    const result = await callEdgeFunction('kie-image-generate', {});

    expect(result.error).toContain('safety system');
    expect(result.error).toContain('not charged');
    expect(result.error).toContain('support@socialneuron.com');
    expect(result.error).toContain('socialneuron.com/ai-transparency');
    expect(result.error).toMatch(/do not retry/i);
    expect(result.error).not.toMatch(/account, plan, or scope/i);
    expect(result.error).not.toMatch(/sexual|violence|illicit/i);
    // Structured zero-charge evidence relays through failure data.
    expect(result.data).toMatchObject({
      credits_charged: 0,
      billing_status: 'blocked_no_charge',
    });
  });

  it('gives named_person its consent-specific refusal reason', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(403, JSON.stringify({ error: 'generation_blocked', reason: 'named_person' }))
      )
    );

    const result = await callEdgeFunction('kie-video-generate', {});

    expect(result.error).toContain('real, identifiable person');
    expect(result.error).toContain('not charged');
  });

  it('gives classifier_unavailable retry copy instead of refusal copy', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          403,
          JSON.stringify({ error: 'generation_blocked', reason: 'classifier_unavailable' })
        )
      )
    );

    const result = await callEdgeFunction('kie-video-generate', {});

    expect(result.error).toMatch(/retry shortly/i);
    expect(result.error).toContain('not charged');
    expect(result.error).not.toContain('safety system:');
  });

  it('surfaces a retryable identity registry outage without relaying private detail', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          503,
          JSON.stringify({
            error: 'identity_check_unavailable',
            message: 'private registry detail',
          })
        )
      )
    );

    const result = await callEdgeFunction('test-fn', {});

    expect(result.error).toContain('identity_check_unavailable');
    expect(result.error).not.toContain('private registry detail');
  });

  it('preserves only allowlisted billing evidence from a failed generation response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          500,
          JSON.stringify({
            status: 'failed',
            credits_reserved: 30,
            credits_charged: 30,
            credits_refunded: 30,
            billing_status: 'refunded',
            failure_reason: 'generation_failed',
            error: 'SQL at private.internal: password=secret',
            internal_trace: 'secret',
          })
        )
      )
    );

    const result = await callEdgeFunction<Record<string, unknown>>('test-fn', {});

    expect(result.error).toBe('Backend request failed (HTTP 500).');
    expect(result.data).toEqual({
      status: 'failed',
      credits_reserved: 30,
      credits_charged: 30,
      credits_refunded: 30,
      billing_status: 'refunded',
      failure_reason: 'generation_failed',
    });
    expect(result.data).not.toHaveProperty('error');
    expect(result.data).not.toHaveProperty('internal_trace');
  });

  it('rejects untrusted billing fields instead of relaying them', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          500,
          JSON.stringify({
            status: 'private_debug_state',
            credits_charged: -1,
            billing_status: 'internal_manual_override',
            failure_reason: 'database_host_private.internal',
          })
        )
      )
    );

    const result = await callEdgeFunction<Record<string, unknown>>('test-fn', {});

    expect(result.data).toBeNull();
    expect(result.error).toBe('Backend request failed (HTTP 500).');
  });
});

/**
 * 1e (2026-07-17 sweep): actionable 4xx bodies with { error, message } relay
 * code + scrubbed message instead of collapsing to "Backend request failed".
 */
describe('actionable 4xx passthrough (1e)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.SOCIALNEURON_API_KEY = 'snk_live_test';
  });

  it('relays the gateway INJECTION_DETECTED message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          400,
          JSON.stringify({
            error: 'INJECTION_DETECTED',
            message:
              "Request rejected: Shell metacharacter detected in value in field 'topic'. Remove special characters and retry.",
          })
        )
      )
    );

    const result = await callEdgeFunction('test-fn', {});
    expect(result.error).toContain('INJECTION_DETECTED');
    expect(result.error).toContain("field 'topic'");
  });

  it('neutralises plan-upgrade promotion in a relayed 402 (plugin directories forbid it)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          402,
          JSON.stringify({
            error: 'plan_upgrade_required',
            message: 'Your plan does not include MCP access. Upgrade to Starter or higher.',
            upgrade_url: 'https://socialneuron.com/pricing',
          })
        )
      )
    );

    const result = await callEdgeFunction('test-fn', {});
    // The machine code survives so agents can branch on it; the sales copy does not.
    expect(result.error).toContain('plan_upgrade_required');
    expect(result.error).toContain("isn't available on this account's current plan");
    expect(result.error).not.toMatch(/Upgrade to|pricing|trial|Starter/i);
  });

  it('labels only the gateway tool-limit 429 with its code', async () => {
    const reply = (body: Record<string, unknown>) => ({
      ok: false,
      status: 429,
      headers: { get: (name: string) => (name.toLowerCase() === 'retry-after' ? '13' : null) },
      text: async () => JSON.stringify(body),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply({ error: 'Rate limit exceeded', error_code: 'tool_rate_limit' }))
    );
    const gateway = await callEdgeFunction('test-fn', {});
    expect(gateway.failure).toMatchObject({
      kind: 'http',
      status: 429,
      code: 'tool_rate_limit',
      retryAfterMs: 13_000,
    });

    // The same status from a function behind the gateway carries no code.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply({ error: 'Rate limit exceeded', retryAfter: 13 }))
    );
    const downstream = await callEdgeFunction('test-fn', {});
    expect(downstream.failure).toMatchObject({ kind: 'http', status: 429 });
    expect(downstream.failure).not.toHaveProperty('code');
  });

  it.each([
    'Buy more credits to continue.',
    'Top up your balance in Settings.',
    'Purchase a credit pack to keep generating.',
    'Available on the Team plan or higher.',
    'Start a checkout to unlock this.',
    'Only 29 per month.',
    'Two free trials are available.',
    'Use promo code LAUNCH for a discount.',
    'Add credits in Settings to continue.',
    'Choose a plan to continue.',
    'Go Pro to unlock this.',
  ])('neutralises sales wording in a relayed 402: %s', async message => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(402, JSON.stringify({ error: 'insufficient_credits', message }))
      )
    );

    const result = await callEdgeFunction('test-fn', {});
    expect(result.error).toBe(
      "insufficient_credits: This action isn't available on this account's current plan. Your connection is still valid."
    );
  });

  it.each([
    'Not enough credits for this request (needs 15, balance 3).',
    'This content plan has no posts to schedule.',
    'The pro model is busy; try the standard model.',
  ])('leaves a factual 402 message alone: %s', async message => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(402, JSON.stringify({ error: 'insufficient_credits', message }))
      )
    );

    const result = await callEdgeFunction('test-fn', {});
    expect(result.error).toContain(message);
  });

  it('keeps a 422 validation message that quotes the user text, even when that text sells something', async () => {
    const message = 'Caption "Buy now, 20% discount" is too long (max 2200 characters).';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(422, JSON.stringify({ error: 'validation_error', message })))
    );

    const result = await callEdgeFunction('test-fn', {});
    expect(result.error).toContain(message);
    expect(result.error).not.toContain("isn't available on this account's current plan");
  });

  it('relays a validation 422 message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          422,
          JSON.stringify({
            error: 'validation_error',
            message: 'platforms must be a non-empty array',
          })
        )
      )
    );

    const result = await callEdgeFunction('test-fn', {});
    expect(result.error).toContain('platforms must be a non-empty array');
  });

  it('scrubs PII from a relayed 4xx message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          400,
          JSON.stringify({
            error: 'validation_error',
            message: 'user someone@example.com missing project_id',
          })
        )
      )
    );

    const result = await callEdgeFunction('test-fn', {});
    expect(result.error).not.toContain('someone@example.com');
    expect(result.error).toContain('project_id');
  });

  it('does NOT relay 5xx bodies (still collapses)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(500, JSON.stringify({ error: 'internal', message: 'stack at private.table' }))
      )
    );

    const result = await callEdgeFunction('test-fn', {});
    expect(result.error).toBe('Backend request failed (HTTP 500).');
  });

  it('does NOT relay a sensitive 4xx message (falls back to collapsed code)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          400,
          JSON.stringify({ error: 'weird', message: 'stripe rejected sk_live_abc123' }) // gitleaks:allow — synthetic fixture
        )
      )
    );

    const result = await callEdgeFunction('test-fn', {});
    expect(result.error).not.toContain('sk_live_');
  });

  // schedule-post's TikTok compliance gate returns `{ code, error }` (NOT
  // `{ error, message }`). Before the passthrough recognised this shape the
  // code was dropped and the 400 collapsed to a generic "Backend request
  // failed", so agent callers could not self-correct. (Phase 5, 2026-07-18.)
  it('surfaces the schedule-post TikTok privacy-required code+message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          400,
          JSON.stringify({
            success: false,
            code: 'TIKTOK_PRIVACY_LEVEL_REQUIRED',
            error:
              'TikTok requires a privacy level to be selected. Please choose a privacy level before posting.',
          })
        )
      )
    );

    const result = await callEdgeFunction('schedule-post', {});
    expect(result.error).toContain('TIKTOK_PRIVACY_LEVEL_REQUIRED');
    expect(result.error).toContain('privacy level');
    expect(result.error).not.toBe('Backend request failed (HTTP 400).');
  });

  it('surfaces the schedule-post TikTok branded/SELF_ONLY conflict code+message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          400,
          JSON.stringify({
            success: false,
            code: 'TIKTOK_BRANDED_SELF_ONLY_CONFLICT',
            error:
              'Branded content visibility cannot be set to private on TikTok. Please select a different privacy level.',
          })
        )
      )
    );

    const result = await callEdgeFunction('schedule-post', {});
    expect(result.error).toContain('TIKTOK_BRANDED_SELF_ONLY_CONFLICT');
    expect(result.error).not.toBe('Backend request failed (HTTP 400).');
  });
  // Message-less `{ error: "<string>" }` bodies — the generation-EF catch /
  // reportGenerationFailure 400 shape (kie-image-generate etc). Previously
  // ALWAYS collapsed to the generic error, which made the 2026-07-20 carousel
  // per-slide 400s undiagnosable from the client side. Actionable lone strings
  // now relay (scrubbed); non-actionable / sensitive ones still collapse.
  it('relays an actionable message-less error string from a generation-EF 400', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          400,
          JSON.stringify({
            error: 'aspect ratio 4:5 is not allowed for this model',
            taskId: '',
            status: 'failed',
            billing_status: 'failed_no_charge',
          })
        )
      )
    );

    const result = await callEdgeFunction('kie-image-generate', {});
    expect(result.error).toContain('not allowed');
    expect(result.error).not.toBe('Backend request failed (HTTP 400).');
  });

  it.each([
    'provider_credits',
    'provider_throttled',
    'provider_error',
    'invalid_model',
    'missing_reference',
    'missing_input',
  ])('preserves the safe image failure reason %s and receipt on HTTP 400', async code => {
    const receipt = {
      failure_reason: code,
      status: 'failed',
      billing_status: 'refund_pending',
      credits_charged: 15,
      credits_refunded: 0,
    };
    const error = 'Generation failed. Contact support.';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(400, JSON.stringify({ ...receipt, code, error, raw: 'PRIVATE' }))
      )
    );
    const result = await callEdgeFunction('kie-image-generate', {});
    expect(result.data).toEqual(receipt);
    expect(result.error).toBe(code + ': ' + error);
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('still collapses a non-actionable message-less error string', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(400, JSON.stringify({ error: 'boom', status: 'failed' })))
    );

    const result = await callEdgeFunction('kie-image-generate', {});
    expect(result.error).toBe('Backend request failed (HTTP 400).');
  });

  it('still collapses a sensitive message-less error string (kie internals)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          400,
          JSON.stringify({ error: 'kie.ai createTask rejected: prompt invalid', status: 'failed' })
        )
      )
    );

    const result = await callEdgeFunction('kie-image-generate', {});
    expect(result.error).toBe('Backend request failed (HTTP 400).');
  });

  it('logs only an opaque fingerprint when a sanitizer-rejected 4xx body is not relayed', async () => {
    const sensitiveBody = JSON.stringify({
      error: `Kie.ai API error: 400 - {"provider_token":"sk_live_${'SUPER_SECRET_PROVIDER_TOKEN'}","signed_url":"https://cdn.example.invalid/private.png?X-Amz-Signature=abc123"}`,
      status: 'failed',
      billing_status: 'failed_no_charge',
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(400, sensitiveBody))
    );

    const result = await callEdgeFunction('kie-image-generate', {});

    expect(result.error).toBe('Backend request failed (HTTP 400).');
    expect(warnSpy).toHaveBeenCalledOnce();
    const warning = String(warnSpy.mock.calls[0]?.[0]);
    expect(warning).toContain('[edge-function] unrelayed 400 from kie-image-generate');
    expect(warning).toContain('body_sha256=');
    expect(warning).toContain(`body_bytes=${Buffer.byteLength(sensitiveBody, 'utf8')}`);
    expect(warning).not.toContain(`sk_live_${'SUPER_SECRET_PROVIDER_TOKEN'}`);
    expect(warning).not.toContain('X-Amz-Signature');
    expect(warning).not.toContain('Kie.ai API error');
  });
});

// ---------------------------------------------------------------------------
// Allowlisted failure details and the plain 404 (plugin live check, 2026-11-13)
// ---------------------------------------------------------------------------

const CAROUSEL_CODE = 'carousel_text_violates_constraints';
// NUL, right-to-left override and a zero-width space, built from code points so
// this file holds no invisible characters.
const CONTROL_CHARS = String.fromCharCode(0x0000, 0x202e, 0x200b);

/** A backend body that tries to carry everything that must never be relayed. */
function hostileCarouselBody(violations: unknown): string {
  return JSON.stringify({
    success: false,
    code: CAROUSEL_CODE,
    error: 'Generated carousel text violates the supplied constraints.',
    violations,
    stack: 'Error: boom\n    at handler (file:///src/some-function/handler.ts:10:9)',
    internal_id: '11111111-2222-4333-8444-555555555555',
    issue: '#1234',
    table: 'public.some_private_table',
    signed_url: 'https://bucket.example.invalid/k.png?X-Amz-Signature=deadbeef',
    other_user: { email: 'someone@example.invalid', user_id: 'user-b' },
  });
}

describe('safeFailureDetails', () => {
  it('passes rule and offending text for the carousel code, and nothing else', () => {
    const details = safeFailureDetails(
      hostileCarouselBody([
        {
          rule: 'unsupported_number',
          text: 'Save 40% today',
          slideIndex: 2,
          field: 'headline',
          internal_id: 'row-77',
          user_id: 'user-b',
        },
      ])
    );
    expect(details).toEqual({
      violations: [{ rule: 'unsupported_number', text: 'Save 40% today' }],
    });
    const flat = JSON.stringify(details);
    for (const leak of [
      'stack',
      'handler.ts',
      '11111111-2222',
      '1234',
      'some_private_table',
      'X-Amz',
      'example.invalid',
      'user-b',
      'row-77',
      'slideIndex',
      'headline',
    ]) {
      expect(flat).not.toContain(leak);
    }
  });

  it('ignores every code that has not opted in, whatever the body carries', () => {
    for (const code of ['some_other_code', 'CAROUSEL_TEXT_VIOLATES_CONSTRAINTS', '', '__proto__']) {
      const body = JSON.parse(hostileCarouselBody([{ rule: 'x', text: 'y' }])) as Record<
        string,
        unknown
      >;
      body.code = code;
      expect(safeFailureDetails(JSON.stringify(body))).toBeNull();
    }
    expect(safeFailureDetails('not json')).toBeNull();
    expect(safeFailureDetails('[]')).toBeNull();
    expect(safeFailureDetails('null')).toBeNull();
  });

  it('drops violations whose rule is not a plain rule name or whose text is not a string', () => {
    const details = safeFailureDetails(
      hostileCarouselBody([
        { rule: 'ok_rule', text: 'kept' },
        { rule: 'Bad Rule; DROP TABLE posts', text: 'dropped' },
        { rule: 'https://evil.example.invalid', text: 'dropped' },
        { rule: 'ok_rule', text: { nested: 'object' } },
        { rule: 'ok_rule', text: '' },
        'a string entry',
        null,
        ['array entry'],
      ])
    );
    expect(details).toEqual({ violations: [{ rule: 'ok_rule', text: 'kept' }] });
  });

  it('removes links and control characters from offending text and caps its length', () => {
    const details = safeFailureDetails(
      hostileCarouselBody([
        {
          rule: 'unsupported_url',
          text: 'Get it at https://bucket.example.invalid/k.png?X-Amz-Signature=deadbeef now',
        },
        {
          rule: 'unsupported_url',
          text: `see www.example.invalid/path${CONTROL_CHARS}\nnext line`,
        },
        { rule: 'invalid_slide', text: 'x'.repeat(500) },
      ])
    );
    expect(details?.violations?.[0].text).toBe('Get it at [link] now');
    expect(details?.violations?.[1].text).toBe('see [link] next line');
    expect(details?.violations?.[2].text).toHaveLength(160);
    expect(JSON.stringify(details)).not.toMatch(/X-Amz|example\.invalid/);
  });

  it('caps the number of violations', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ rule: 'slide_count', text: `v${i}` }));
    expect(safeFailureDetails(hostileCarouselBody(many))?.violations).toHaveLength(10);
  });
});

describe('safeFailureDetails: refused resend after an unknown outcome', () => {
  const CODE = 'POSSIBLE_DUPLICATE_OUTCOME_UNKNOWN';
  const EARLIER = '3f2b8c1e-5a47-4d09-9c1b-7e6a2d4f8b10';

  it('relays the earlier post id when it is a uuid, and nothing else from the body', () => {
    const details = safeFailureDetails(
      JSON.stringify({
        code: CODE,
        earlier_post_id: EARLIER,
        message: 'May already be live.',
        caption: 'sample caption that must not be relayed',
        user_id: '9d0f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b',
      })
    );
    expect(details).toEqual({ earlier_post_id: EARLIER });
  });

  it('drops an earlier post id that is not a uuid', () => {
    for (const bad of [
      'not-a-uuid',
      `${EARLIER} extra`,
      '',
      42,
      null,
      { id: EARLIER },
      [EARLIER],
    ]) {
      expect(safeFailureDetails(JSON.stringify({ code: CODE, earlier_post_id: bad }))).toBeNull();
    }
    expect(safeFailureDetails(JSON.stringify({ code: CODE }))).toBeNull();
  });

  it('does not relay an earlier post id under any other code', () => {
    expect(
      safeFailureDetails(JSON.stringify({ code: 'SOME_OTHER_CODE', earlier_post_id: EARLIER }))
    ).toBeNull();
    expect(
      safeFailureDetails(
        JSON.stringify({ code: 'carousel_text_violates_constraints', earlier_post_id: EARLIER })
      )
    ).toBeNull();
  });
});

describe('callEdgeFunction failure details and 404', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.SOCIALNEURON_API_KEY = 'snk_live_test';
  });

  it('attaches only the allowlisted details to a relayed carousel 422', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(422, hostileCarouselBody([{ rule: 'unsupported_number', text: '40%' }]))
      )
    );
    const result = await callEdgeFunction('generate-carousel', {});
    expect(result.error).toContain(CAROUSEL_CODE);
    expect(result.failure).toMatchObject({
      kind: 'http',
      status: 422,
      details: { violations: [{ rule: 'unsupported_number', text: '40%' }] },
    });
    const everything = JSON.stringify(result);
    for (const leak of [
      'handler.ts',
      '11111111-2222',
      '1234',
      'some_private_table',
      'X-Amz',
      'user-b',
    ]) {
      expect(everything).not.toContain(leak);
    }
  });

  it('attaches no details to a 4xx whose code has not opted in', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(
          400,
          JSON.stringify({
            code: 'validation_error',
            error: 'Bad input',
            violations: [{ rule: 'x', text: 'y' }],
          })
        )
      )
    );
    const result = await callEdgeFunction('test-fn', {});
    expect(result.failure).not.toHaveProperty('details');
  });

  it('passes the plan-schedule codes through, and no other code on a 503', async () => {
    const answer = (status: number, code: string) =>
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          mockResponse(status, JSON.stringify({ success: false, code, error: 'not relayed' }))
        )
      );
    answer(503, 'plan_schedule_disabled');
    const off = await callEdgeFunction('test-fn', {});
    expect(off.failure).toMatchObject({
      kind: 'http',
      status: 503,
      code: 'plan_schedule_disabled',
    });
    answer(503, 'plan_schedule_unavailable');
    const unknown = await callEdgeFunction('test-fn', {});
    expect(unknown.failure).toMatchObject({
      kind: 'http',
      status: 503,
      code: 'plan_schedule_unavailable',
    });
    answer(409, 'plan_busy');
    const busy = await callEdgeFunction('test-fn', {});
    expect(busy.failure).toMatchObject({ kind: 'http', status: 409, code: 'plan_busy' });
    answer(503, 'some_internal_code');
    const other = await callEdgeFunction('test-fn', {});
    expect(other.failure).toMatchObject({ kind: 'http', status: 503 });
    expect(other.failure).not.toHaveProperty('code');
  });

  it('reports a bare 404 as not found, without relaying its body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockResponse(404, JSON.stringify({ detail: 'relation "private.jobs" row 42 missing' }))
      )
    );
    const result = await callEdgeFunction('test-fn', {});
    expect(result.error).toBe(NOT_FOUND_MESSAGE);
    expect(result.error).toMatch(/not found/i);
    expect(result.error).not.toContain('private.jobs');
  });

  it('keeps the generic wording for a 404 no function answered', async () => {
    for (const body of ['<html>404 page not found</html>', 'Function not found', '', '[]']) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => mockResponse(404, body))
      );
      const result = await callEdgeFunction('test-fn', {});
      expect(result.error).toBe('Backend request failed (HTTP 404).');
    }
  });

  it('keeps the generic wording for other unrelayed statuses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse(500, 'boom'))
    );
    expect((await callEdgeFunction('test-fn', {})).error).toBe(
      'Backend request failed (HTTP 500).'
    );
  });
});
