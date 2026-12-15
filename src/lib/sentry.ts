/**
 * Sentry error tracking for the Social Neuron MCP server (Railway HTTP transport).
 *
 * Mirrors worker/sentry.js's philosophy in the main repo: init ONLY when
 * SENTRY_DSN is set (clean no-op otherwise — every capture call below is a
 * guarded, cheap no-op when uninitialized), scrub PII before anything leaves
 * the process, and never forward request bodies or auth headers — MCP tool
 * arguments and Authorization/session headers can carry user content and
 * secrets that must never reach a third party.
 *
 * NOTE: mcp-server/ is mirrored to a public repo. Never hardcode a DSN,
 * token, or internal URL here — SENTRY_DSN is read from the environment only.
 */

import type * as Sentry from '@sentry/node';
import { isTelemetryDisabled } from './supabase.js';

// ── PII scrubbing (same patterns as worker/sentry.js + lib/sanitize-error.ts) ──

const PII_PATTERNS = {
  email: /(?<![a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
  ipv4: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
  ipv6: /([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}/g,
  compressedIpv6:
    /(?:^|(?<=[\s(\["'=,]))(?:(?:[0-9a-fA-F]{1,4}:){1,7}:(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*|\d{1,3}(?:\.\d{1,3}){3})?|::(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*|\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F]{1,4})?)(?=$|[\s)\]"',;])/g,
  phone: /(\+\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g,
  apiKey: /(sk[-_]|pk[-_]|api[-_]?key|secret|token|bearer)\s*[:=]\s*['"]?[\w-]{20,}['"]?/gi,
  bearer: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  socialNeuronToken: /\b(?:snk|sno)_[a-zA-Z0-9_-]{8,}\b/g,
  providerSecret: /\b(?:sk-ant-|sk-proj-|sb_secret_|whsec_|glpat-|npm_)[a-zA-Z0-9_-]{8,}\b/g,
  jwt: /eyJ[A-Za-z0-9-_]+\.eyJ[A-Za-z0-9-_]+\.[A-Za-z0-9-_.+/=]*/g,
};

const SENSITIVE_FIELDS = [
  'password',
  'passwd',
  'secret',
  'token',
  'api_key',
  'apikey',
  'access_token',
  'refresh_token',
  'authorization',
  'auth',
  'cookie',
  'mcp-session-id',
  'baggage',
  'referer',
  'referrer',
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
  'cf-connecting-ip',
  'true-client-ip',
];

const SENSITIVE_URL_FIELD =
  /(?:^|\.)(?:code|code[_-]challenge|code[_-]verifier|state|scope|fragment)$/;
const BARE_QUERY_PARAMETER =
  /(^|[\s&;])(?:code|code[_-]challenge|code[_-]verifier|state|scope|(?:access_|refresh_|id_)?token)=[^\s&;]*/gi;
const HEX_32_ID_FIELD = /^(?:(?:otel|sentry)\.)?(?:trace|profiler|replay)[._]?id$/;
const HEX_16_ID_FIELD = /^(?:(?:otel|sentry)\.)?(?:(?:parent[._]?)?span|segment)[._]?id$/;
const HEX_ID = /^[0-9a-f]+$/i;
const MAX_PII_SCAN_LENGTH = 8192;

export function stripUrlQueryAndFragment(input: string): string {
  // Match from ? anywhere or # after non-whitespace so URL fragments scrub without truncating inline # tokens.
  return input.replace(/\?\S*|(?<=\S)#\S*/g, '');
}

export function scrubPII(input: unknown): unknown {
  if (typeof input !== 'string') return input;
  // Bound the cost of the PII patterns on arbitrary span attributes and messages.
  if (input.length > MAX_PII_SCAN_LENGTH) return '[REDACTED]';
  let result = input;
  result = result.replace(PII_PATTERNS.email, '[EMAIL_REDACTED]');
  result = result.replace(PII_PATTERNS.ipv4, '[IP_REDACTED]');
  result = result.replace(PII_PATTERNS.ipv6, '[IP_REDACTED]');
  result = result.replace(PII_PATTERNS.compressedIpv6, '[IP_REDACTED]');
  result = result.replace(PII_PATTERNS.phone, '[PHONE_REDACTED]');
  result = result.replace(PII_PATTERNS.bearer, 'Bearer [REDACTED]');
  result = result.replace(PII_PATTERNS.socialNeuronToken, '[SN_TOKEN_REDACTED]');
  result = result.replace(PII_PATTERNS.providerSecret, '[API_KEY_REDACTED]');
  result = result.replace(PII_PATTERNS.apiKey, '[API_KEY_REDACTED]');
  result = result.replace(PII_PATTERNS.jwt, '[JWT_REDACTED]');
  return result;
}

function scrubText(value: string): string {
  const withoutSuffixes = stripUrlQueryAndFragment(value).replace(
    BARE_QUERY_PARAMETER,
    '$1[REDACTED]'
  );
  return scrubPII(withoutSuffixes) as string;
}

function scrubFields(
  fields: Record<string, unknown>,
  preserveTraceIds = false
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => {
      const lowerKey = key.toLowerCase();
      if (preserveTraceIds && typeof value === 'string' && HEX_ID.test(value)) {
        if (
          (value.length === 32 && HEX_32_ID_FIELD.test(lowerKey)) ||
          (value.length === 16 && HEX_16_ID_FIELD.test(lowerKey))
        ) {
          return [key, value];
        }
      }
      if (
        SENSITIVE_FIELDS.some(field => lowerKey.includes(field)) ||
        lowerKey.includes('query') ||
        SENSITIVE_URL_FIELD.test(lowerKey)
      ) {
        return [key, '[REDACTED]'];
      }
      return [key, scrubObject(value)];
    })
  );
}

export function scrubObject(obj: unknown): unknown {
  if (typeof obj === 'string') return scrubText(obj);
  if (Array.isArray(obj)) return obj.map(scrubObject);
  if (isPlainObject(obj)) return scrubFields(obj);
  return obj;
}

function scrubSentryEvent(event: Sentry.Event): void {
  if (event.message) event.message = scrubText(event.message);
  if (event.transaction) event.transaction = scrubText(event.transaction);

  for (const exception of event.exception?.values ?? []) {
    if (exception.value) exception.value = scrubText(exception.value);
  }
  for (const breadcrumb of event.breadcrumbs ?? []) {
    if (breadcrumb.message) breadcrumb.message = scrubText(breadcrumb.message);
    if (breadcrumb.data) breadcrumb.data = scrubFields(breadcrumb.data);
  }
  if (event.tags) event.tags = scrubFields(event.tags) as Sentry.Event['tags'];
  if (event.extra) event.extra = scrubFields(event.extra);
  if (event.contexts) {
    const { trace, ...otherContexts } = event.contexts;
    event.contexts = scrubFields(otherContexts) as NonNullable<Sentry.Event['contexts']>;
    if (trace) event.contexts.trace = scrubFields(trace, true) as typeof trace;
  }
  for (const span of event.spans ?? []) {
    if (span.description) span.description = scrubText(span.description);
    if (span.data) span.data = scrubFields(span.data, true) as typeof span.data;
  }

  // MCP tool arguments, query strings and auth/cookie headers are omitted.
  if (event.request) {
    delete event.request.data;
    delete event.request.cookies;
    delete event.request.query_string;
    if (event.request.url) event.request.url = scrubText(event.request.url);
    if (event.request.headers) {
      event.request.headers = Object.fromEntries(
        Object.entries(event.request.headers)
          .filter(([key]) => !SENSITIVE_FIELDS.some(field => key.toLowerCase().includes(field)))
          .map(([key, value]) => [key, scrubObject(value)])
      ) as typeof event.request.headers;
    }
  }

  if (event.user) {
    delete event.user.ip_address;
    delete event.user.email;
    delete event.user.username;
  }
}

// ── Init ─────────────────────────────────────────────────────────────

let sdk: typeof Sentry | undefined;

function normalizeEnvironment(value: string | undefined | null): string | null {
  if (!value) return null;
  const normalized = String(value).trim().toLowerCase();
  if (['prod', 'production'].includes(normalized)) return 'production';
  if (['dev', 'development', 'local'].includes(normalized)) return 'development';
  return normalized;
}

function resolveEnvironment(): string {
  const railwayFallback =
    process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID ? 'production' : null;

  return (
    normalizeEnvironment(process.env.SENTRY_ENVIRONMENT) ||
    normalizeEnvironment(process.env.RAILWAY_ENVIRONMENT_NAME) ||
    normalizeEnvironment(process.env.RAILWAY_ENVIRONMENT) ||
    normalizeEnvironment(railwayFallback) ||
    normalizeEnvironment(process.env.NODE_ENV) ||
    'development'
  );
}

function resolveRelease(): string {
  const explicit = process.env.SENTRY_RELEASE;
  if (explicit) {
    return explicit.startsWith('socialneuron-mcp@') ? explicit : `socialneuron-mcp@${explicit}`;
  }
  const sha = process.env.RAILWAY_GIT_COMMIT_SHA;
  const version = sha ? sha.slice(0, 12) : 'unknown';
  return `socialneuron-mcp@${version}`;
}

/**
 * Initialize Sentry. No-op (and safe to call repeatedly) when SENTRY_DSN is
 * unset or telemetry is disabled via DO_NOT_TRACK / SOCIALNEURON_NO_TELEMETRY.
 */
export async function initSentry(): Promise<void> {
  if (sdk) return;

  const dsn = process.env.SENTRY_DSN;
  if (!dsn) {
    console.log('[Sentry] No DSN provided, skipping initialization');
    return;
  }
  if (isTelemetryDisabled()) {
    console.log('[Sentry] Telemetry disabled, skipping initialization');
    return;
  }

  // Optional peer for self-hosted HTTP. Never load instrumentation on opt-out.
  const sentry = await import('@sentry/node').catch(() => undefined);
  // Enforce the optional peer range even when the installer ignored peer constraints.
  const version = /^11\.(\d+)\.\d+$/.exec(sentry?.SDK_VERSION ?? '');
  if (!sentry || !version || Number(version[1]) < 12) {
    throw new Error('Install @sentry/node@^11.12.0 to use SENTRY_DSN.');
  }
  if (sdk) return; // Another initializer may have finished during import.

  const environment = resolveEnvironment();
  const release = resolveRelease();

  const client = sentry.init({
    dsn,
    environment,
    release,

    // Preserve the v10 collection baseline for errors and streamed spans.
    dataCollection: {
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
    },

    // Modest trace sampling — this is a request/tool-invocation server, not
    // a latency-critical hot path; keep overhead low in production.
    tracesSampleRate: environment === 'production' ? 0.1 : 1.0,

    beforeSend(event) {
      scrubSentryEvent(event);
      return event;
    },

    // Sentry v11 streams spans with a name and raw attributes; fail closed if scrubbing throws.
    beforeSendSpan(span) {
      try {
        if (typeof span.name === 'string') {
          span.name = scrubText(span.name);
        }
        if (span.attributes && isPlainObject(span.attributes)) {
          span.attributes = scrubFields(span.attributes, true) as typeof span.attributes;
        }
        for (const link of span.links ?? []) {
          if (link.attributes && isPlainObject(link.attributes)) {
            link.attributes = scrubFields(link.attributes, true) as typeof link.attributes;
          }
        }
        return span;
      } catch {
        return failClosedStreamedSpan(span);
      }
    },

    enabled: environment !== 'development',

    ignoreErrors: [
      'Network request failed',
      'Failed to fetch',
      'NetworkError',
      'ECONNRESET',
      'ETIMEDOUT',
      'ENOTFOUND',
    ],
  });

  // The SDK derives the envelope's transaction name from the original span.
  client?.on('beforeEnvelope', ([headers]) => {
    if (
      'trace' in headers &&
      isPlainObject(headers.trace) &&
      typeof headers.trace.transaction === 'string'
    ) {
      headers.trace = { ...headers.trace, transaction: scrubText(headers.trace.transaction) };
    }
  });

  sdk = sentry;
  console.log('[Sentry] Initialized', { environment, release });
}

export function isSentryInitialized(): boolean {
  return sdk !== undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeReadProp<T extends object, K extends keyof T>(obj: T, key: K): T[K] | undefined {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeHexId(value: unknown, expectedLength: number): string | undefined {
  return typeof value === 'string' && value.length === expectedLength && HEX_ID.test(value)
    ? value
    : undefined;
}

function failClosedStreamedSpan<
  T extends {
    trace_id: string;
    span_id: string;
    parent_span_id?: string;
    start_timestamp: number;
    end_timestamp?: number;
    status: 'ok' | 'error';
    is_segment: boolean;
    name: string;
    attributes: Record<string, unknown>;
    links?: unknown[];
  },
>(span: T): T {
  const parentSpanId = safeHexId(safeReadProp(span, 'parent_span_id'), 16);
  const endTimestamp = safeReadProp(span, 'end_timestamp');
  const status = safeReadProp(span, 'status');
  const isSegment = safeReadProp(span, 'is_segment');
  return {
    trace_id: safeHexId(safeReadProp(span, 'trace_id'), 32) ?? '',
    ...(parentSpanId !== undefined ? { parent_span_id: parentSpanId } : {}),
    span_id: safeHexId(safeReadProp(span, 'span_id'), 16) ?? '',
    name: '[SCRUB_ERROR]',
    start_timestamp:
      typeof safeReadProp(span, 'start_timestamp') === 'number'
        ? safeReadProp(span, 'start_timestamp')!
        : 0,
    ...(typeof endTimestamp === 'number' ? { end_timestamp: endTimestamp } : {}),
    status: status === 'error' ? 'error' : 'ok',
    is_segment: typeof isSegment === 'boolean' ? isSegment : false,
    attributes: {},
    ...(safeReadProp(span, 'links') ? { links: [] } : {}),
  } as T;
}

/**
 * Capture an exception at a top-level error boundary (global Express error
 * handler, uncaughtException/unhandledRejection, or a request handler's own
 * catch block that responds directly without reaching that global handler).
 * Deliberately NOT called from individual MCP tool try/catch blocks — those
 * return sanitized, expected `isError: true` tool results, not server faults.
 */
export function captureException(error: unknown, context?: Record<string, unknown>): void {
  if (!sdk) return;

  const err = error instanceof Error ? error : new Error(String(error));
  const scrubbedContext = context ? (scrubObject(context) as Record<string, unknown>) : undefined;

  const sentry = sdk;
  sentry.withScope(scope => {
    if (isPlainObject(scrubbedContext)) {
      // `tags` must land as real Sentry tags (searchable/routable) — setExtras
      // alone buried boundary/handler labels in unindexed extra data.
      const { tags, extra, ...rest } = scrubbedContext as {
        tags?: Record<string, unknown>;
        extra?: Record<string, unknown>;
      };
      if (isPlainObject(tags)) {
        for (const [k, v] of Object.entries(tags)) {
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            scope.setTag(k, String(v));
          }
        }
      }
      const extras = { ...(isPlainObject(extra) ? extra : {}), ...rest };
      if (Object.keys(extras).length) scope.setExtras(extras);
    }
    sentry.captureException(err);
  });
}

/** Flush queued events before process exit (crash handlers only have a brief window). */
export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (!sdk) return;
  try {
    await sdk.flush(timeoutMs);
  } catch {
    // Best effort — never block process exit on a flush failure.
  }
}

/** Graceful shutdown — call alongside shutdownPostHog(). */
export async function shutdownSentry(): Promise<void> {
  if (!sdk) return;
  try {
    await sdk.close(2000);
  } catch {
    // Best effort.
  }
  sdk = undefined;
}
