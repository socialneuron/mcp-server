/**
 * Tests for the Sentry error-tracking init guard + error-boundary capture
 * helpers in src/lib/sentry.ts.
 *
 * Uses vi.mock('@sentry/node') so no real Sentry.init/network call ever
 * happens in the test run. Each test dynamically re-imports the module
 * (vi.resetModules()) to get a fresh `isInitialized` closure, since that
 * state is module-private by design (mirrors worker/sentry.js).
 */
import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sentryMock = {
  SDK_VERSION: '11.12.0',
  init: vi.fn(),
  withScope: vi.fn((cb: (scope: unknown) => void) => {
    cb({ setExtras: vi.fn(), setTag: vi.fn() });
  }),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  flush: vi.fn(async () => true),
  close: vi.fn(async () => true),
};

vi.mock('@sentry/node', () => sentryMock);

const ENV_KEYS = [
  'SENTRY_DSN',
  'SENTRY_ENVIRONMENT',
  'SENTRY_RELEASE',
  'RAILWAY_ENVIRONMENT_NAME',
  'RAILWAY_ENVIRONMENT',
  'RAILWAY_PROJECT_ID',
  'RAILWAY_SERVICE_ID',
  'RAILWAY_GIT_COMMIT_SHA',
  'NODE_ENV',
  'DO_NOT_TRACK',
  'SOCIALNEURON_NO_TELEMETRY',
];

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  vi.resetModules();
  sentryMock.init.mockClear();
  sentryMock.withScope.mockClear();
  sentryMock.captureException.mockClear();
  sentryMock.captureMessage.mockClear();
  sentryMock.flush.mockClear();
  sentryMock.close.mockClear();

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('initSentry — guard behavior', () => {
  it('does not call Sentry.init and does not throw when SENTRY_DSN is unset', async () => {
    const { initSentry, isSentryInitialized } = await import('./sentry.js');
    await expect(initSentry()).resolves.toBeUndefined();
    expect(sentryMock.init).not.toHaveBeenCalled();
    expect(isSentryInitialized()).toBe(false);
  });

  it('does not call Sentry.init when telemetry is disabled via DO_NOT_TRACK, even with a DSN', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    process.env.DO_NOT_TRACK = '1';
    const { initSentry, isSentryInitialized } = await import('./sentry.js');
    await initSentry();
    expect(sentryMock.init).not.toHaveBeenCalled();
    expect(isSentryInitialized()).toBe(false);
  });

  it('calls Sentry.init exactly once when SENTRY_DSN is set', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    const { initSentry, isSentryInitialized } = await import('./sentry.js');
    await Promise.all([initSentry(), initSentry()]);
    await initSentry();
    expect(sentryMock.init).toHaveBeenCalledTimes(1);
    expect(isSentryInitialized()).toBe(true);
  });

  it('preserves the v10 data collection baseline when initializing Sentry', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    const { initSentry } = await import('./sentry.js');
    await initSentry();

    expect(sentryMock.init).toHaveBeenCalledTimes(1);
    expect(sentryMock.init.mock.calls[0][0].dataCollection).toEqual({
      userInfo: false,
      cookies: false,
      httpHeaders: {
        request: { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] },
        response: { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] },
      },
      httpBodies: [],
      urlQueryParams: { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      graphQL: { document: false, variables: false },
    });
  });

  it('derives release from RAILWAY_GIT_COMMIT_SHA when set', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    process.env.RAILWAY_GIT_COMMIT_SHA = 'abcdef0123456789';
    const { initSentry } = await import('./sentry.js');
    await initSentry();
    const call = sentryMock.init.mock.calls[0][0];
    expect(call.release).toBe('socialneuron-mcp@abcdef012345');
  });

  it('falls back to "unknown" release when no commit sha is available', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    const { initSentry } = await import('./sentry.js');
    await initSentry();
    const call = sentryMock.init.mock.calls[0][0];
    expect(call.release).toBe('socialneuron-mcp@unknown');
  });

  it('resolves environment from RAILWAY_ENVIRONMENT_NAME over NODE_ENV', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
    process.env.NODE_ENV = 'development';
    const { initSentry } = await import('./sentry.js');
    await initSentry();
    const call = sentryMock.init.mock.calls[0][0];
    expect(call.environment).toBe('production');
  });
});

describe('captureException — error boundary', () => {
  it('is a safe no-op when Sentry was never initialized (no DSN)', async () => {
    const { captureException } = await import('./sentry.js');
    expect(() => captureException(new Error('boom'))).not.toThrow();
    expect(sentryMock.captureException).not.toHaveBeenCalled();
    expect(sentryMock.withScope).not.toHaveBeenCalled();
  });

  it('forwards to Sentry.captureException within a scope once initialized', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    const { initSentry, captureException } = await import('./sentry.js');
    await initSentry();

    const err = new Error('boundary failure');
    captureException(err, { tags: { boundary: 'express_error_handler' } });

    expect(sentryMock.withScope).toHaveBeenCalledTimes(1);
    expect(sentryMock.captureException).toHaveBeenCalledWith(err);
  });

  it('wraps non-Error values in an Error before capturing', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    const { initSentry, captureException } = await import('./sentry.js');
    await initSentry();

    captureException('a raw string failure');

    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
    const captured = sentryMock.captureException.mock.calls[0][0];
    expect(captured).toBeInstanceOf(Error);
    expect(captured.message).toBe('a raw string failure');
  });
});

describe('PII scrubbing', () => {
  it('strips queries and fragments from URLs without truncating whitespace-prefixed # tokens in prose/JSON', async () => {
    const { stripUrlQueryAndFragment } = await import('./sentry.js');
    expect(stripUrlQueryAndFragment('GET /oauth?code=secret')).toBe('GET /oauth');
    expect(stripUrlQueryAndFragment('redirect oauth/callback?code=fixture')).toBe(
      'redirect oauth/callback'
    );
    expect(stripUrlQueryAndFragment('redirect callback?code=fixture')).toBe('redirect callback');
    expect(stripUrlQueryAndFragment('https://example.com/cb#secret')).toBe(
      'https://example.com/cb'
    );
    expect(stripUrlQueryAndFragment('cb#secret')).toBe('cb');
    expect(stripUrlQueryAndFragment('Issue #5425 failed for job')).toBe(
      'Issue #5425 failed for job'
    );
    const compactJsonError =
      'Edge function failed: {"error":"Invalid colour #fff","code":"BAD_COLOR","detail":"important"}';
    expect(stripUrlQueryAndFragment(compactJsonError)).toBe(compactJsonError);
    expect(stripUrlQueryAndFragment('Cannot read private member #cache from obj')).toBe(
      'Cannot read private member #cache from obj'
    );
  });

  it('scrubs 8,192-char strings linearly with email regex while redacting prefixed addresses', async () => {
    const { scrubPII } = await import('./sentry.js');
    const aInput = 'a'.repeat(8192);
    const tailInput = `${'a'.repeat(8190)}@x`;

    const t0 = performance.now();
    expect(scrubPII(aInput)).toBe(aInput);
    const aMs = performance.now() - t0;

    const t1 = performance.now();
    expect(scrubPII(tailInput)).toBe(tailInput);
    const tailMs = performance.now() - t1;

    console.info(
      `Sentry email 8192-char check: a=${aMs.toFixed(3)} ms, at=${tailMs.toFixed(3)} ms`
    );
    expect(aMs).toBeLessThan(5);
    expect(tailMs).toBeLessThan(5);
    expect(scrubPII('mailto:user@example.com')).toBe('mailto:[EMAIL_REDACTED]');
    expect(scrubPII('contact=+user@example.com')).toBe('contact=[EMAIL_REDACTED]');
  });

  it('strips URL suffixes in under 10 ms for a 64,000-character path', async () => {
    const { stripUrlQueryAndFragment } = await import('./sentry.js');
    const path = '/'.repeat(64_000);
    const start = performance.now();
    const result = stripUrlQueryAndFragment(path);
    const elapsed = performance.now() - start;
    console.info(`Sentry URL scrubber, 64,000 characters: ${elapsed.toFixed(3)} ms`);
    expect(result).toBe(path);
    expect(elapsed).toBeLessThan(10);
  }, 15_000);

  it('keeps 200,000 trace IDs and 200,000 each of span and parent span IDs intact', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    const { initSentry } = await import('./sentry.js');
    await initSentry();

    const { beforeSend } = sentryMock.init.mock.calls[0][0];
    const count = 200_000;
    let changedTraces = 0;
    let changedSpans = 0;
    let changedParents = 0;
    for (let i = 0; i < count; i++) {
      const hex = createHash('sha256').update(String(i)).digest('hex');
      const trace_id = hex.slice(0, 32);
      const span_id = hex.slice(32, 48);
      const parent_span_id = hex.slice(48);
      const { trace } = beforeSend({
        contexts: { trace: { trace_id, span_id, parent_span_id } },
      }).contexts;
      changedTraces += Number(trace.trace_id !== trace_id);
      changedSpans += Number(trace.span_id !== span_id);
      changedParents += Number(trace.parent_span_id !== parent_span_id);
    }
    const rate = (changed: number) =>
      `${changed}/${count} (${((changed / count) * 100).toFixed(2)}%)`;
    console.info(
      `Sentry IDs altered: trace ${rate(changedTraces)}, span ${rate(changedSpans)}, parent ${rate(changedParents)}`
    );
    expect([changedTraces, changedSpans, changedParents]).toEqual([0, 0, 0]);
  }, 15_000);

  it('scrubPII redacts emails, IPs, and JWT-shaped tokens', async () => {
    const { scrubPII } = await import('./sentry.js');
    const input =
      'user user@example.com from 10.0.0.1 sent eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dGVzdA';
    const out = scrubPII(input) as string;
    expect(out).not.toContain('user@example.com');
    expect(out).not.toContain('10.0.0.1');
    expect(out).toContain('[EMAIL_REDACTED]');
    expect(out).toContain('[IP_REDACTED]');
    expect(out).toContain('[JWT_REDACTED]');
  });

  it('scrubObject redacts sensitive field names entirely, including auth headers', () => {
    return import('./sentry.js').then(({ scrubObject }) => {
      const out = scrubObject({
        authorization: 'Bearer sometoken',
        Authorization: 'Bearer sometoken',
        password: 'hunter2',
        note: 'call user@example.com',
      }) as Record<string, unknown>;
      expect(out.authorization).toBe('[REDACTED]');
      expect(out.Authorization).toBe('[REDACTED]');
      expect(out.password).toBe('[REDACTED]');
      expect(out.note).toBe('call [EMAIL_REDACTED]');
    });
  });

  it('beforeSend strips request body and auth/cookie headers outright (not just scrubbed)', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    const { initSentry } = await import('./sentry.js');
    await initSentry();

    const beforeSend = sentryMock.init.mock.calls[0][0].beforeSend as (
      event: Record<string, any>
    ) => Record<string, any>;

    const event = beforeSend({
      request: {
        data: '{"tool":"schedule_post","content":"secret draft"}',
        cookies: { session: 'abc' },
        headers: { Authorization: 'Bearer real-token', 'content-type': 'application/json' },
      },
      user: { id: 'u1', email: 'user@example.com', username: 'u', ip_address: '1.2.3.4' },
    });

    expect(event.request.data).toBeUndefined();
    expect(event.request.cookies).toBeUndefined();
    expect(event.request.headers.Authorization).toBeUndefined();
    expect(event.request.headers['content-type']).toBe('application/json');
    expect(event.user.email).toBeUndefined();
    expect(event.user.username).toBeUndefined();
    expect(event.user.ip_address).toBeUndefined();
  });

  it('scrubPII redacts snk_/sno_/sk-ant- secrets and compressed IPv6 addresses', async () => {
    const { scrubPII } = await import('./sentry.js');
    const sno = ['sno_', 'secret12345'].join('');
    const snk = ['snk_', 'abcdef12345'].join('');
    const ant = ['sk-ant-', 'api03-secret999'].join('');
    const out = scrubPII(
      `auth=Bearer ${sno} key=${snk} provider=${ant} ipv6=2001:db8::1`
    ) as string;
    expect(out).not.toContain(sno);
    expect(out).not.toContain(snk);
    expect(out).not.toContain(ant);
    expect(out).not.toContain('2001:db8::1');
    expect(out).toContain('[IP_REDACTED]');
  });

  it('beforeSend strips URL queries and scrubs message, tags, breadcrumbs, and extra', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    const { initSentry } = await import('./sentry.js');
    await initSentry();

    const snkVal = ['snk_', 'secret_val'].join('');
    const snoVal = ['sno_', 'abc123456'].join('');
    const opts = sentryMock.init.mock.calls[0][0];
    const event = opts.beforeSend({
      message: `Failed for user@example.com with ${snkVal}`,
      request: {
        url: 'https://mcp.socialneuron.com/mcp?code=secret_code&email=a@b.com#frag',
        query_string: 'code=secret_code',
      },
      tags: { client: 'user@example.com' },
      breadcrumbs: [{ message: `called Bearer ${snoVal}`, data: { token: 'secret' } }],
      extra: { prompt: 'user@example.com' },
    });

    expect(event.message).toContain('[EMAIL_REDACTED]');
    expect(event.message).not.toContain(snkVal);
    expect(event.request.url).toBe('https://mcp.socialneuron.com/mcp');
    expect(event.request.query_string).toBeUndefined();
    expect(event.tags.client).toBe('[EMAIL_REDACTED]');
    expect(event.breadcrumbs[0].message).not.toContain(snoVal);
    expect(event.breadcrumbs[0].data.token).toBe('[REDACTED]');
    expect(event.extra.prompt).toBe('[EMAIL_REDACTED]');
  });

  it('preserves typed trace identifiers while scrubbing untrusted context values', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    const { initSentry } = await import('./sentry.js');
    await initSentry();
    const traceId = 'a1234567890bcdef0123456789abcdef';
    const spanId = 'b123456789012cde';

    const { beforeSend } = sentryMock.init.mock.calls[0][0];
    const { contexts } = beforeSend({
      contexts: {
        trace: {
          trace_id: traceId,
          'otel.span_id': spanId,
          parentSpanId: 'user@example.com',
          data: { url: 'callback?code=fixture', token: 'secret' },
        },
        custom: { trace_id: traceId, note: 'email user@example.com' },
      },
    });
    expect(contexts.trace).toEqual({
      trace_id: traceId,
      'otel.span_id': spanId,
      parentSpanId: '[EMAIL_REDACTED]',
      data: { url: 'callback', token: '[REDACTED]' },
    });
    expect(contexts.custom).toEqual({
      trace_id: 'a[PHONE_REDACTED]bcdef[PHONE_REDACTED]abcdef',
      note: 'email [EMAIL_REDACTED]',
    });
  });

  it('strips breadcrumb URL queries, http.query, Referer, and forwarded IP headers', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    const { initSentry } = await import('./sentry.js');
    await initSentry();

    const opts = sentryMock.init.mock.calls[0][0];
    const event = opts.beforeSend({
      message: 'Callback failed at https://mcp.socialneuron.com/cb?code=auth_secret',
      request: {
        url: 'https://mcp.socialneuron.com/mcp?state=st1',
        headers: {
          Referer: 'https://mcp.socialneuron.com/authorize?code=auth_secret',
          'x-forwarded-for': '203.0.113.9',
          'User-Agent': 'Agent/1.0 contact=user@example.com',
          'content-type': 'application/json',
        },
      },
      breadcrumbs: [
        {
          message: 'Visited /oauth?code=auth_secret',
          data: {
            url: 'https://mcp.socialneuron.com/oauth?code=auth_secret&state=st2',
            http: { url: 'https://mcp.socialneuron.com/token?code=c2', query: 'code=c2&state=st2' },
          },
        },
      ],
      spans: [
        {
          description: 'HTTP GET',
          data: { 'http.query': 'code=auth_secret&state=st3' },
        },
      ],
    });

    expect(event.message).not.toContain('auth_secret');
    expect(event.request.headers.Referer).toBeUndefined();
    expect(event.request.headers['x-forwarded-for']).toBeUndefined();
    expect(event.request.headers['User-Agent']).toBe('Agent/1.0 contact=[EMAIL_REDACTED]');
    expect(event.request.headers['content-type']).toBe('application/json');
    expect(event.breadcrumbs[0].message).not.toContain('auth_secret');
    expect(event.breadcrumbs[0].data.url).toBe('https://mcp.socialneuron.com/oauth');
    expect(event.breadcrumbs[0].data.http.url).toBe('https://mcp.socialneuron.com/token');
    expect(event.breadcrumbs[0].data.http.query).toBe('[REDACTED]');
    expect(event.spans[0].data['http.query']).toBe('[REDACTED]');
  });

  it('keeps 200,000 streamed-span trace, segment, span, parent, profiler, and replay IDs intact while scrubbing non-hex PII', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    const { initSentry } = await import('./sentry.js');
    await initSentry();

    const { beforeSendSpan } = sentryMock.init.mock.calls[0][0];
    const count = 200_000;
    const altered = {
      segment: 0,
      span: 0,
      parent: 0,
      trace: 0,
      profiler: 0,
      replay: 0,
    };
    for (let i = 0; i < count; i++) {
      const hex = createHash('sha256').update(String(i)).digest('hex');
      const trace_id = hex.slice(0, 32);
      const span_id = hex.slice(32, 48);
      const parent_span_id = hex.slice(48);
      const result = beforeSendSpan({
        trace_id,
        span_id,
        parent_span_id,
        name: 'GET /mcp',
        start_timestamp: 0,
        status: 'ok',
        is_segment: true,
        attributes: {
          'sentry.segment.id': span_id,
          span_id,
          parent_span_id,
          trace_id,
          'sentry.profiler_id': trace_id,
          'sentry.replay_id': trace_id,
        },
      });
      altered.segment += Number(result.attributes['sentry.segment.id'] !== span_id);
      altered.span += Number(result.attributes.span_id !== span_id);
      altered.parent += Number(result.attributes.parent_span_id !== parent_span_id);
      altered.trace += Number(result.attributes.trace_id !== trace_id);
      altered.profiler += Number(result.attributes['sentry.profiler_id'] !== trace_id);
      altered.replay += Number(result.attributes['sentry.replay_id'] !== trace_id);
    }
    console.info(`Sentry beforeSendSpan 200k altered counts: ${JSON.stringify(altered)}`);
    expect(altered).toEqual({
      segment: 0,
      span: 0,
      parent: 0,
      trace: 0,
      profiler: 0,
      replay: 0,
    });

    const dirtySpan = beforeSendSpan({
      trace_id: 'a1234567890bcdef0123456789abcdef',
      span_id: 'b123456789012cde',
      name: 'GET /mcp',
      start_timestamp: 0,
      status: 'ok',
      is_segment: true,
      attributes: {
        'sentry.segment.id': 'user@example.com',
      },
    });
    expect(dirtySpan.attributes['sentry.segment.id']).toBe('[EMAIL_REDACTED]');
  }, 15_000);

  it('fails closed in beforeSendSpan without leaking raw span data when reading attributes throws', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    const { initSentry } = await import('./sentry.js');
    await initSentry();

    const { beforeSendSpan } = sentryMock.init.mock.calls[0][0];
    const throwingSpan = {
      trace_id: 'a1234567890bcdef0123456789abcdef',
      span_id: 'b123456789012cde',
      name: 'GET /oauth?code=raw_secret_leak',
      start_timestamp: 0,
      status: 'ok' as const,
      is_segment: true,
    };
    Object.defineProperty(throwingSpan, 'attributes', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });

    const scrubbed = beforeSendSpan(throwingSpan);
    expect(scrubbed).toMatchObject({ name: '[SCRUB_ERROR]', attributes: {} });
    expect(scrubbed.attributes).toEqual({});
    expect(JSON.stringify(scrubbed)).not.toContain('raw_secret_leak');
  });
});

describe('flushSentry / shutdownSentry', () => {
  it('are safe no-ops when never initialized', async () => {
    const { flushSentry, shutdownSentry } = await import('./sentry.js');
    await expect(flushSentry()).resolves.toBeUndefined();
    await expect(shutdownSentry()).resolves.toBeUndefined();
    expect(sentryMock.flush).not.toHaveBeenCalled();
    expect(sentryMock.close).not.toHaveBeenCalled();
  });

  it('call through to Sentry.flush / Sentry.close once initialized', async () => {
    process.env.SENTRY_DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0';
    const { initSentry, flushSentry, shutdownSentry, isSentryInitialized } =
      await import('./sentry.js');
    await initSentry();

    await flushSentry(500);
    expect(sentryMock.flush).toHaveBeenCalledWith(500);

    await shutdownSentry();
    expect(sentryMock.close).toHaveBeenCalledTimes(1);
    expect(isSentryInitialized()).toBe(false);
  });
});

describe('optional HTTP monitoring SDK', () => {
  afterEach(() => vi.doMock('@sentry/node', () => sentryMock));

  it.each(['no configuration', 'telemetry disabled'])('never loads the SDK with %s', async mode => {
    const load = vi.fn(() => { throw new Error('unexpected SDK load'); });
    vi.doMock('@sentry/node', load);
    if (mode === 'telemetry disabled') {
      process.env.SENTRY_DSN = 'https://example.invalid/1';
      process.env.DO_NOT_TRACK = '1';
    }
    const api = await import('./sentry.js');
    await api.initSentry();
    api.captureException(new Error('untracked'));
    await api.flushSentry();
    await api.shutdownSentry();
    expect(api.isSentryInitialized()).toBe(false);
    expect(load).not.toHaveBeenCalled();
  });

  it.each(['absent', '10.0.0', '11.11.9', '11.12.0-beta.1', '12.0.0'])('refuses a configured but %s SDK before capture', async mode => {
    process.env.SENTRY_DSN = 'https://example.invalid/1';
    vi.doMock('@sentry/node', () => {
      if (mode === 'absent') throw new Error('private loader detail');
      return { ...sentryMock, SDK_VERSION: mode };
    });
    const api = await import('./sentry.js');
    await expect(api.initSentry()).rejects.toThrow(
      /^Install @sentry\/node@\^11\.12\.0 to use SENTRY_DSN\.$/
    );
    expect(api.isSentryInitialized()).toBe(false);
    expect(sentryMock.init).not.toHaveBeenCalled();
  });
});
