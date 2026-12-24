import { createHash } from 'node:crypto';

import { getSupabaseUrl, getDefaultUserId, getAuthenticatedApiKey } from './supabase.js';
import { getRequestToken } from './request-context.js';
import { getActiveProvenanceCollector } from './provenance-context.js';
import { sanitizeUpstreamClientError, sanitizeLoneUpstreamError } from './sanitize-error.js';
import {
  getInvocationToolName,
  recordToolFailureDiagnostic,
  sanitizeErrorCode,
  type McpErrorOrigin,
} from './telemetry-context.js';

const GATEWAY_REJECT_ERROR_CODES = new Set([
  'tool_rate_limit',
  'project_scope_mismatch',
  'loop_detected',
  'injection_detected',
  'content_safety_blocked',
  'daily_limit_reached',
  'rate_limited',
  'identity_mismatch',
  'identity_check_unavailable',
  'plan_upgrade_required',
]);

const PROJECT_INDEPENDENT_MCP_DATA_ACTIONS = new Set([
  'credit-balance',
  'mcp-usage',
  'generation-options',
]);
const INTERNAL_PROJECT_DISCOVERY_MCP_DATA_ACTIONS = new Set(['projects']);

/** Audited global/user-level Edge calls that do not read project-scoped records. */
export function isProjectIndependentEdgeCall(
  functionName: string,
  body: Record<string, unknown>
): boolean {
  if (body.projectId || body.project_id) return false;
  if (functionName !== 'mcp-data') return false;
  const action = typeof body.action === 'string' ? body.action : '';
  if (PROJECT_INDEPENDENT_MCP_DATA_ACTIONS.has(action)) return true;
  return action === 'recipe-details' && body.global_only === true;
}

function isInternalProjectDiscoveryEdgeCall(
  functionName: string,
  body: Record<string, unknown>
): boolean {
  return (
    functionName === 'mcp-data' &&
    !body.projectId &&
    !body.project_id &&
    INTERNAL_PROJECT_DISCOVERY_MCP_DATA_ACTIONS.has(String(body.action ?? ''))
  );
}

/** Explicit operation-specific response project-ID extractors (UUID-validated). */
export const RESPONSE_PROJECT_EXTRACTORS = new Map<string, (data: unknown) => string | null>();

/**
 * Backend operations whose server ignores a sent projectId for legacy
 * (unscoped) credentials and returns user-level rows across projects without
 * guaranteeing the item's project in the response. A projectId sent on them,
 * explicit or injected, cannot establish project scope, so replay provenance
 * must come from response extraction (or fail closed as unknown).
 */
const UNENFORCED_PROJECT_PARAM_EDGE_FUNCTIONS = new Set(['kie-task-status', 'kie-tts-status']);
const UNENFORCED_PROJECT_PARAM_EDGE_CALLS = new Set([
  'mcp-data:job-status',
  'mcp-data:get-pipeline-status',
]);

const SAFE_GATEWAY_ERROR_CODES = new Set([
  'caption_too_long_for_platform',
  'daily_limit_reached',
  'insufficient_credits',
  'project_scope_mismatch',
  'schedule_conflict',
  'post_not_found',
  'post_not_reschedulable',
  'post_in_progress',
  'not_cancellable',
  'not_reschedulable',
  'publishing_in_progress',
  'plan_upgrade_required',
  'rate_limited',
  // The gateway's own per-tool limit, refused before any reservation (create_carousel retries it).
  'tool_rate_limit',
  'validation_error',
  'permission_denied',
  'not_found',
  'identity_mismatch',
  'identity_check_unavailable',
  'upload_session_disabled',
  'upload_session_not_found',
  'upload_session_project_mismatch',
  'upload_session_expired',
  'upload_session_cancelled',
  'upload_session_conflict',
  'upload_session_invalid',
  'upload_session_quota',
  'upload_session_rate_limited',
  'upload_session_storage_unavailable',
  'upload_session_validation_failed',
  'plan_schedule_disabled',
  'plan_schedule_unavailable',
  'plan_busy',
]);

function summarizeUnrelayedClientError(
  responseText: string,
  status: number,
  functionName: string,
  errorCode: string
): string {
  const bodyHash = createHash('sha256').update(responseText).digest('hex').slice(0, 16);
  const safeFunctionName = functionName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  return `[edge-function] unrelayed ${status} from ${safeFunctionName}: error=${errorCode}; body_sha256=${bodyHash}; body_bytes=${Buffer.byteLength(responseText, 'utf8')}`;
}

function safeGatewayError(responseText: string, status: number): string {
  try {
    const parsed = JSON.parse(responseText) as Record<string, unknown>;
    const nested =
      parsed.error && typeof parsed.error === 'object'
        ? (parsed.error as Record<string, unknown>)
        : null;
    const candidates = [
      nested?.error_type,
      nested?.code,
      parsed.error_type,
      parsed.error_code,
      parsed.code,
      typeof parsed.error === 'string' ? parsed.error : null,
    ];
    for (const value of candidates) {
      if (typeof value !== 'string') continue;
      const normalized = value.trim().toLowerCase();
      if (SAFE_GATEWAY_ERROR_CODES.has(normalized)) return normalized;
      const embedded = [...SAFE_GATEWAY_ERROR_CODES].find(code => normalized.includes(code));
      if (embedded) return embedded;
    }
  } catch {
    // Non-JSON upstream bodies are deliberately not relayed.
  }
  return `Backend request failed (HTTP ${status}).`;
}

/**
 * 1e (2026-07-17 sweep): actionable client errors — the gateway's own
 * validation/injection rejections (INJECTION_DETECTED, UNSAFE_URL, …) and
 * target-EF 4xx bodies — used to collapse to "Backend request failed (HTTP
 * 400)." unless their code happened to be in SAFE_GATEWAY_ERROR_CODES,
 * leaving agents retrying blind. When a 4xx body carries a `{ error, message }`
 * pair, relay "CODE: message" after PII scrubbing (sensitive messages still
 * collapse — see sanitizeUpstreamClientError). Applies to 400/402/404/409/422
 * etc.; 401/403/429 keep their dedicated handling above.
 */
// Plugin directories (ChatGPT) reject plan or upgrade promotion anywhere the
// model can see it. Upstream 402 bodies carry sales copy ("Upgrade to …"), so a
// relayed message that promotes plans keeps its machine code and loses the copy.
const PLAN_PROMOTION = /upgrade|pricing|\btrial\b|subscribe|subscription/i;
// A 402 is the payment-required answer, so its message is ours and never quotes the user's own
// text: there the wider net applies (credit sales, tier names). Other 4xx bodies can echo user
// input (a caption that says "buy now"), so they keep the narrow rule above.
const PAYMENT_PROMOTION =
  /\btrials?\b|checkout|\b(top[ -]?up|buy|purchase)\b|add credits|discount|promo|per month|\/mo\b|\b(starter|pro|team|agency|business)\b[^.]{0,20}\bplan\b|plan or higher|choose a plan|\bgo pro\b/i;
const NEUTRAL_PLAN_MESSAGE =
  "This action isn't available on this account's current plan. Your connection is still valid.";

function neutralizePlanPromotion(relayed: string, status?: number): string {
  const promotes =
    PLAN_PROMOTION.test(relayed) || (status === 402 && PAYMENT_PROMOTION.test(relayed));
  if (!promotes) return relayed;
  const code = relayed.match(/^([A-Za-z0-9_.-]+):\s/)?.[1];
  return code ? `${code}: ${NEUTRAL_PLAN_MESSAGE}` : NEUTRAL_PLAN_MESSAGE;
}

function clientErrorPassthrough(responseText: string): string | null {
  try {
    const parsed = JSON.parse(responseText) as Record<string, unknown>;
    const nested =
      parsed.error && typeof parsed.error === 'object'
        ? (parsed.error as Record<string, unknown>)
        : null;
    const errorIsString = typeof parsed.error === 'string' && parsed.error.trim().length > 0;
    // Explicit machine-readable code fields, preferred over the `error` string.
    const explicitCode = [
      nested?.error_type,
      nested?.code,
      parsed.error_type,
      parsed.error_code,
      parsed.code,
    ].find(v => typeof v === 'string' && v.trim().length > 0) as string | undefined;
    // Message candidates. When a body carries BOTH an explicit code AND a string
    // `error`, the `error` string is the human message (the `{ code, error }`
    // shape used by schedule-post's TikTok compliance gate:
    // { success:false, code:'TIKTOK_PRIVACY_LEVEL_REQUIRED', error:'TikTok requires…' }).
    // Without this the code was silently dropped and the whole 400 collapsed to a
    // generic "Backend request failed", leaving agents unable to self-correct.
    const messageCandidate = [
      parsed.message,
      nested?.message,
      parsed.error_description,
      explicitCode && errorIsString ? parsed.error : undefined,
    ].find(v => typeof v === 'string' && v.trim().length > 0) as string | undefined;
    // Code: explicit field first; otherwise fall back to the `error` string
    // (the `{ error:'INJECTION_DETECTED', message:'…' }` gateway shape).
    const codeCandidate = explicitCode ?? (errorIsString ? (parsed.error as string) : undefined);
    if (!messageCandidate) {
      // Message-less `{ error: "<string>" }` bodies (the generation-EF catch /
      // reportGenerationFailure 400 shape) used to always collapse to the
      // generic error, hiding actionable rejects (prompt/param validation)
      // from the calling agent. Relay the lone string through the stricter
      // gate: must match the actionable signature, sensitive patterns still
      // collapse, PII scrubbed.
      if (errorIsString && !explicitCode) {
        return sanitizeLoneUpstreamError(parsed.error as string);
      }
      return null;
    }
    return sanitizeUpstreamClientError(codeCandidate ?? null, messageCandidate);
  } catch {
    return null;
  }
}

const SAFE_BILLING_STATUSES = new Set([
  'reserved',
  'charged',
  'refunded',
  'failed_no_charge',
  'refund_pending',
  'not_charged',
  'blocked_no_charge',
]);

const GENERATION_BLOCKED_APPEAL =
  'If you think this is a mistake, contact support@socialneuron.com — see https://socialneuron.com/ai-transparency for how the safety checks work.';

/**
 * A generation request refused by the content safety system returns a uniform
 * 403 `{ error: 'generation_blocked', reason, ... }` body. Map it to a
 * designed refusal (plain-language reason, zero-charge reassurance, appeal
 * route, and an explicit do-not-rephrase instruction for calling agents)
 * instead of the generic 403 copy. Returns null for every other 403.
 */
function generationBlockedError(responseText: string): string | null {
  let reason: string | null = null;
  try {
    const parsed = JSON.parse(responseText) as Record<string, unknown>;
    if (parsed?.error !== 'generation_blocked') return null;
    reason = typeof parsed.reason === 'string' ? parsed.reason : null;
  } catch {
    return null;
  }
  if (reason === 'classifier_unavailable') {
    return 'Generation is paused: the content safety check could not run, so the request was not processed and you were not charged. Retry shortly.';
  }
  const plainReason =
    reason === 'named_person'
      ? 'it appears to depict a real, identifiable person, which requires verified consent'
      : "it appears to involve content that can't be generated";
  return (
    `Generation blocked by the content safety system: ${plainReason}. ` +
    'You were not charged. Do not retry with a rephrased prompt to work around the safety check. ' +
    GENERATION_BLOCKED_APPEAL
  );
}

const SAFE_JOB_STATUSES = new Set([
  'queued',
  'pending',
  'processing',
  'completed',
  'failed',
  'cancelled',
  'canceled',
]);

/** Whitelist structured billing evidence from an otherwise failed response. */
function safeFailureData<T>(responseText: string): T | null {
  try {
    const parsed = JSON.parse(responseText) as Record<string, unknown>;
    const metric = (name: string): number | undefined => {
      const value = parsed[name];
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
    };
    const billingStatus =
      typeof parsed.billing_status === 'string' && SAFE_BILLING_STATUSES.has(parsed.billing_status)
        ? parsed.billing_status
        : undefined;
    const failureReason =
      parsed.failure_reason === 'generation_failed' ||
      parsed.failure_reason === 'provider_credits' ||
      parsed.failure_reason === 'provider_throttled' ||
      parsed.failure_reason === 'provider_error' ||
      parsed.failure_reason === 'invalid_model' ||
      parsed.failure_reason === 'missing_reference' ||
      parsed.failure_reason === 'missing_input' ||
      parsed.failure_reason === 'authentication_failed' ||
      parsed.failure_reason === 'cancelled_by_user'
        ? parsed.failure_reason
        : undefined;
    const jobStatus =
      typeof parsed.status === 'string' && SAFE_JOB_STATUSES.has(parsed.status)
        ? parsed.status
        : undefined;
    const safe = {
      ...(jobStatus ? { status: jobStatus } : {}),
      ...(metric('credits_reserved') !== undefined
        ? { credits_reserved: metric('credits_reserved') }
        : {}),
      ...(metric('credits_charged') !== undefined
        ? { credits_charged: metric('credits_charged') }
        : {}),
      ...(metric('credits_refunded') !== undefined
        ? { credits_refunded: metric('credits_refunded') }
        : {}),
      ...(billingStatus ? { billing_status: billingStatus } : {}),
      ...(failureReason ? { failure_reason: failureReason } : {}),
    };
    return Object.keys(safe).length > 0 ? (safe as T) : null;
  } catch {
    return null;
  }
}

function getApiKeyOrNull(): string | null {
  // 1. Per-request token from HTTP mode (OAuth / API key per-session).
  //    This MUST win over the env var: on the hosted multi-tenant server, a
  //    Railway-level SOCIALNEURON_API_KEY would otherwise execute EVERY
  //    customer's calls as that one account (cross-tenant by configuration).
  //    In stdio mode there is no request context, so the env override for
  //    local/single-user setups is unchanged.
  const requestToken = getRequestToken();
  if (requestToken) return requestToken;
  // 2. Env var (explicit override — stdio/local only, no request context)
  const envKey = process.env.SOCIALNEURON_API_KEY;
  if (envKey && envKey.trim().length) return envKey.trim();
  // 3. Module-level key from stdio mode initializeAuth()
  return getAuthenticatedApiKey();
}

/**
 * Structured detail a tool may show the assistant beside a relayed 4xx.
 *
 * This is an allowlist, not a relay. A backend error code opts in by name and
 * names the exact fields that may pass; every other field of every body is
 * dropped. Nothing here is copied through as an object, so a new backend field
 * (an id, a stack, a signed URL, another user's row) cannot reach the model by
 * being added upstream.
 */
export interface SafeFailureDetails {
  /** Carousel text rules the generated copy broke: rule name and offending text only. */
  violations?: Array<{ rule: string; text: string }>;
  /** A refused resend after an unknown outcome: the id of the earlier post, uuid only. */
  earlier_post_id?: string;
}

const MAX_VIOLATIONS = 10;
const MAX_VIOLATION_TEXT = 160;
const VIOLATION_RULE_RE = /^[a-z][a-z0-9_]{0,59}$/;
const LINK_RE = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi;
// Printable text only: control, format and line-separator characters are
// replaced with a space before any text reaches the model.
const NON_PRINTABLE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

function safeViolationText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value
    .replace(NON_PRINTABLE_RE, ' ')
    .replace(LINK_RE, '[link]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return text.length > MAX_VIOLATION_TEXT ? `${text.slice(0, MAX_VIOLATION_TEXT - 1)}…` : text;
}

function carouselViolations(parsed: Record<string, unknown>): SafeFailureDetails | null {
  if (!Array.isArray(parsed.violations)) return null;
  const violations: Array<{ rule: string; text: string }> = [];
  for (const entry of parsed.violations) {
    if (violations.length >= MAX_VIOLATIONS) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { rule, text } = entry as Record<string, unknown>;
    if (typeof rule !== 'string' || !VIOLATION_RULE_RE.test(rule)) continue;
    const safeText = safeViolationText(text);
    if (!safeText) continue;
    violations.push({ rule, text: safeText });
  }
  return violations.length > 0 ? { violations } : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function earlierPostId(parsed: Record<string, unknown>): SafeFailureDetails | null {
  const id = parsed.earlier_post_id;
  return typeof id === 'string' && UUID_RE.test(id) ? { earlier_post_id: id } : null;
}

const SAFE_DETAIL_EXTRACTORS: Readonly<
  Record<string, (parsed: Record<string, unknown>) => SafeFailureDetails | null>
> = Object.freeze({
  carousel_text_violates_constraints: carouselViolations,
  POSSIBLE_DUPLICATE_OUTCOME_UNKNOWN: earlierPostId,
});

/** The allowlisted detail for a 4xx body, or null. Exported for tests. */
export function safeFailureDetails(responseText: string): SafeFailureDetails | null {
  try {
    const parsed = JSON.parse(responseText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const body = parsed as Record<string, unknown>;
    const code = body.code;
    if (typeof code !== 'string' || !Object.hasOwn(SAFE_DETAIL_EXTRACTORS, code)) return null;
    return SAFE_DETAIL_EXTRACTORS[code](body);
  } catch {
    return null;
  }
}

function isJsonObject(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/** What a function's own 404 says. Tools add where a valid id comes from. */
export const NOT_FOUND_MESSAGE =
  'Not found (HTTP 404). The item does not exist or is not available to this connection.';

/**
 * Call a Supabase Edge Function by name.
 *
 * All public MCP traffic goes through mcp-gateway using a scoped API key.
 * The legacy direct-to-function service-role path is intentionally disabled.
 */
export type EdgeFailure =
  | {
      kind: 'http';
      status: number;
      code?: string;
      retryAfterMs?: number;
      details?: SafeFailureDetails;
    }
  | { kind: 'network' | 'timeout' | 'cancelled' | 'auth' };

export async function callEdgeFunction<T = unknown>(
  functionName: string,
  body: Record<string, unknown>,
  options?: {
    method?: string;
    timeoutMs?: number;
    query?: Record<string, string | number | boolean>;
    skipProjectIdEnrichment?: boolean;
    signal?: AbortSignal;
    redirect?: 'error';
  }
): Promise<{ data: T | null; error: string | null; status?: number; failure?: EdgeFailure }> {
  const supabaseUrl = getSupabaseUrl();
  const apiKey = getApiKeyOrNull();
  const collector = getActiveProvenanceCollector();

  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? 60_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = options?.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;

  // Enrich payload with userId/projectId when available.
  // Cloud mode also benefits from this, but mcp-gateway will inject if missing.
  const enrichedBody = { ...body } as Record<string, unknown>;
  if (!enrichedBody.userId && !enrichedBody.user_id) {
    try {
      const defaultId = await getDefaultUserId();
      enrichedBody.userId = defaultId;
      enrichedBody.user_id = defaultId;
    } catch {
      // Non-fatal
    }
  } else {
    if (enrichedBody.userId && !enrichedBody.user_id) enrichedBody.user_id = enrichedBody.userId;
    if (enrichedBody.user_id && !enrichedBody.userId) enrichedBody.userId = enrichedBody.user_id;
  }

  const projectIndependentCall =
    !enrichedBody.projectId &&
    !enrichedBody.project_id &&
    !options?.query?.projectId &&
    !options?.query?.project_id &&
    isProjectIndependentEdgeCall(functionName, enrichedBody);
  const internalDiscoveryCall =
    !enrichedBody.projectId &&
    !enrichedBody.project_id &&
    !options?.query?.projectId &&
    !options?.query?.project_id &&
    isInternalProjectDiscoveryEdgeCall(functionName, enrichedBody);

  // Only a project the caller named can scope replay. A default injected below is
  // sent for backward compatibility, but a server that does not enforce it may
  // return another project's resource, so it never counts as the call's scope.
  const callerExplicitProjects = new Set<string>();
  for (const candidate of [
    enrichedBody.projectId,
    enrichedBody.project_id,
    options?.query?.projectId,
    options?.query?.project_id,
  ]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      callerExplicitProjects.add(candidate.trim());
    }
  }
  const hasCallerExplicitProject = callerExplicitProjects.size > 0;

  if (projectIndependentCall) {
    collector?.recordProjectIndependentOperation();
  } else if (
    !options?.skipProjectIdEnrichment &&
    !internalDiscoveryCall &&
    !enrichedBody.projectId &&
    !enrichedBody.project_id
  ) {
    try {
      const { getDefaultProjectId } = await import('./supabase.js');
      const defaultProjectId = await getDefaultProjectId();
      if (defaultProjectId) {
        enrichedBody.projectId = defaultProjectId;
        enrichedBody.project_id = defaultProjectId;
      }
    } catch {
      // Non-fatal
    }
  }

  // Record final authoritative outgoing project identifiers before transport.
  const outgoingProjects = new Set<string>();
  for (const candidate of [
    enrichedBody.projectId,
    enrichedBody.project_id,
    options?.query?.projectId,
    options?.query?.project_id,
  ]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      outgoingProjects.add(candidate.trim());
    }
  }
  if (outgoingProjects.size > 1) {
    collector?.markUnknown('project_param_conflict');
  }
  for (const pid of outgoingProjects) {
    collector?.recordProject(pid);
  }
  const extractorKey = `${functionName}:${typeof enrichedBody.action === 'string' ? enrichedBody.action : ''}`;
  const requiresResponseProvenance =
    !projectIndependentCall &&
    !internalDiscoveryCall &&
    (!hasCallerExplicitProject ||
      UNENFORCED_PROJECT_PARAM_EDGE_FUNCTIONS.has(functionName) ||
      UNENFORCED_PROJECT_PARAM_EDGE_CALLS.has(extractorKey));
  const recordUnscopedResponseProvenance = (parsedData: unknown) => {
    if (!requiresResponseProvenance || !collector) return;
    const extractor = RESPONSE_PROJECT_EXTRACTORS.get(extractorKey);
    const extracted = extractor ? extractor(parsedData) : null;
    if (extracted && UUID_RE.test(extracted)) {
      collector.recordProject(extracted);
    } else {
      collector.markUnknown('resource_scoped_without_project_id');
    }
  };

  let url: URL;
  let method = options?.method ?? 'POST';
  let headers: Record<string, string>;
  let requestBody: unknown;

  if (!apiKey) {
    clearTimeout(timer);
    recordUnscopedResponseProvenance(null);
    recordToolFailureDiagnostic({
      errorCode: 'invalid_token',
      errorOrigin: 'mcp_server',
      errorClass: 'caller_auth',
    });
    return {
      data: null,
      failure: { kind: 'auth' },
      error: 'Not authenticated. Run: npx @socialneuron/mcp-server login',
    };
  }

  url = new URL(`${supabaseUrl}/functions/v1/mcp-gateway`);
  headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };

  requestBody = {
    functionName,
    toolName: getInvocationToolName(),
    body: enrichedBody,
    query: options?.query,
    method: method.toUpperCase(),
    timeoutMs,
  };

  // The gateway owns the outbound timeout to the target function.
  method = 'POST';

  try {
    // The credential is sent only to the configured mcp-gateway. Environment-based
    // URL overrides are an explicit operator trust boundary, never request-controlled.
    // codeql[js/file-access-to-http]
    const response = await fetch(url.toString(), {
      method,
      headers,
      body: method === 'GET' ? undefined : JSON.stringify(requestBody),
      signal,
      // The gateway never redirects. Following one could carry the key elsewhere.
      redirect: 'error',
    });

    // The status line can arrive while the body does not (a dropped connection). A 4xx is the
    // server's decision about this request, so it is reported as that HTTP failure with an empty
    // body, never as a network error with retry advice. Any other status whose body is lost (a
    // success, a 5xx) tells the caller no more than a dropped connection: a network failure.
    let responseText: string;
    try {
      responseText = await response.text();
    } catch (bodyError) {
      if (response.status < 400 || response.status > 499) throw bodyError;
      responseText = '';
    }

    if (!response.ok) {
      recordUnscopedResponseProvenance(null);
      const errorCode = safeGatewayError(responseText, response.status);
      const failureData = safeFailureData<T>(responseText);
      const normalizedCode = SAFE_GATEWAY_ERROR_CODES.has(errorCode)
        ? sanitizeErrorCode(errorCode)
        : `http_${response.status}`;
      const errorOrigin: McpErrorOrigin =
        GATEWAY_REJECT_ERROR_CODES.has(errorCode) || response.status === 401
          ? 'mcp_gateway'
          : functionName === 'mcp-data'
            ? 'mcp_data'
            : 'downstream_ef';
      recordToolFailureDiagnostic({
        httpStatus: response.status,
        errorCode: normalizedCode ?? `http_${response.status}`,
        errorOrigin,
      });
      const retryHeader = response.headers?.get('retry-after');
      const retryAfterMs = retryHeader
        ? Math.min(
            600_000,
            Math.max(
              0,
              /^\d+$/.test(retryHeader)
                ? Number(retryHeader) * 1000
                : Date.parse(retryHeader) - Date.now()
            )
          )
        : undefined;
      const failure: EdgeFailure = {
        kind: 'http',
        status: response.status,
        ...(SAFE_GATEWAY_ERROR_CODES.has(errorCode) ? { code: errorCode } : {}),
        ...(retryAfterMs !== undefined && Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}),
      };
      // 401 = authentication failure → tell the user to re-authenticate. Some
      // connectors read this as "OAuth is dead" and tear down
      // the whole connection — which is correct ONLY for a genuine auth failure.
      if (response.status === 401) {
        return {
          data: failureData,
          failure,
          error: `Authentication failed (HTTP 401). Run 'npx @socialneuron/mcp-server login' to re-authenticate.`,
        };
      }
      // 403 = authorization failure (scope / cross-org / ownership). The session
      // is still valid — do NOT emit a "re-authenticate" signal, or the connector
      // tears down the entire OAuth connection over a single denied call (the
      // reproducible global-403 teardown). Return a scoped, per-call tool error.
      if (response.status === 403) {
        // generation_blocked: the content safety gate's designed refusal
        // (zero charge, appeal route). Checked FIRST — it is neither an auth
        // nor a scope denial, and the generic copy below would misdirect the
        // caller toward permissions.
        const blockedError = generationBlockedError(responseText);
        if (blockedError) {
          return { data: failureData, failure, error: blockedError };
        }
        // identity_mismatch (routine-staleness canary v2,
        // STALENESS_IDENTITY_ENFORCE=true): a producer-registration
        // conflict, not a plan/scope denial — the generic sentence below
        // actively misdirects the agent toward permissions. Relay the EF's
        // own code+message via the same actionable-4xx passthrough used for
        // 400/402/404/409/422 (clientErrorPassthrough). This is the ONLY
        // 403 code that opts into passthrough; every other 403 keeps the
        // deliberate generic message (see comment above about the
        // reproducible global-403 teardown).
        if (errorCode === 'identity_mismatch') {
          const passthrough = clientErrorPassthrough(responseText);
          return {
            data: failureData,
            failure,
            error:
              passthrough ??
              `Forbidden (HTTP 403): identity_mismatch — this agent slug is registered to a different producer; fix the routine registration, not your account/plan/permissions.`,
          };
        }
        return {
          data: failureData,
          failure,
          error: `Forbidden (HTTP 403): ${errorCode}. This action isn't permitted for your account, plan, or scope — your connection is still valid.`,
        };
      }
      if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after') || '60';
        return {
          data: failureData,
          failure,
          error: `Rate limit exceeded (HTTP 429). Wait ${retryAfter}s before retrying. Reduce request frequency.`,
        };
      }
      // Actionable 4xx (validation, injection, limits): relay code+message
      // (scrubbed) so agents can self-correct — see clientErrorPassthrough.
      if (response.status >= 400 && response.status < 500) {
        const passthrough = clientErrorPassthrough(responseText);
        if (passthrough) {
          const details = safeFailureDetails(responseText);
          return {
            data: failureData,
            failure: details ? { ...failure, details } : failure,
            error: neutralizePlanPromotion(passthrough, response.status),
          };
        }
        // Server-side only (Railway logs): record a correlation fingerprint
        // for sanitizer-rejected bodies without persisting the raw upstream
        // payload. These bodies may contain provider internals, signed URLs,
        // tokens, or user-sensitive content.
        console.warn(
          summarizeUnrelayedClientError(responseText, response.status, functionName, errorCode)
        );
      }
      // A 404 that a function answered with a JSON body is a missing item, not a
      // backend fault. Say so plainly; the body itself stays unrelayed. A 404
      // with any other body (a misrouted or undeployed function, a proxy page)
      // keeps the generic wording, so it is never reported as "your id is wrong".
      return {
        data: failureData,
        failure,
        error:
          response.status === 404 &&
          errorCode === 'Backend request failed (HTTP 404).' &&
          isJsonObject(responseText)
            ? NOT_FOUND_MESSAGE
            : errorCode,
      };
    }

    try {
      const data = JSON.parse(responseText) as T;
      recordUnscopedResponseProvenance(data);
      return { data, error: null, status: response.status };
    } catch {
      recordUnscopedResponseProvenance(null);
      return { data: { text: responseText } as T, error: null, status: response.status };
    }
  } catch (err) {
    if (requiresResponseProvenance) {
      collector?.markUnknown('resource_scoped_without_project_id');
    }
    if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      const cancelled = Boolean(options?.signal?.aborted);
      recordToolFailureDiagnostic({
        errorCode: cancelled ? 'cancelled' : 'timeout',
        errorOrigin: cancelled ? 'mcp_server' : 'network',
        errorClass: cancelled ? 'caller_validation' : 'upstream_timeout',
      });
      return {
        data: null,
        error: options?.signal?.aborted
          ? 'Request cancelled.'
          : `Edge Function '${functionName}' timed out after ${timeoutMs}ms`,
        failure: { kind: options?.signal?.aborted ? 'cancelled' : 'timeout' },
      };
    }
    recordToolFailureDiagnostic({
      errorCode: 'network_error',
      errorOrigin: 'network',
      errorClass: 'network',
    });
    return {
      data: null,
      error: 'Network request failed. Please retry.',
      failure: { kind: 'network' },
    };
  } finally {
    clearTimeout(timer);
  }
}
