/**
 * Per-invocation non-PII telemetry context for MCP tool calls.
 *
 * Uses AsyncLocalStorage so both HTTP and stdio invocations capture the
 * decisive failure origin, HTTP status, and closed error code/class without
 * altering tool return payloads or propagating user identifiers/PII.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ToolErrorCode } from './tool-error.js';

export type McpErrorOrigin =
  | 'mcp_sdk'
  | 'mcp_server'
  | 'mcp_auth'
  | 'mcp_gateway'
  | 'mcp_data'
  | 'downstream_ef'
  | 'output_scanner'
  | 'network';

export type McpErrorClass =
  | 'caller_validation'
  | 'caller_auth'
  | 'caller_permission'
  | 'caller_billing'
  | 'caller_policy'
  | 'caller_not_found'
  | 'caller_rate_limit'
  | 'output_blocked'
  | 'upstream_provider'
  | 'upstream_timeout'
  | 'gateway_internal'
  | 'ef_internal'
  | 'network'
  | 'unknown';

export const VALID_ERROR_ORIGINS: ReadonlySet<string> = new Set<McpErrorOrigin>([
  'mcp_sdk',
  'mcp_server',
  'mcp_auth',
  'mcp_gateway',
  'mcp_data',
  'downstream_ef',
  'output_scanner',
  'network',
]);

export const VALID_ERROR_CLASSES: ReadonlySet<string> = new Set<McpErrorClass>([
  'caller_validation',
  'caller_auth',
  'caller_permission',
  'caller_billing',
  'caller_policy',
  'caller_not_found',
  'caller_rate_limit',
  'output_blocked',
  'upstream_provider',
  'upstream_timeout',
  'gateway_internal',
  'ef_internal',
  'network',
  'unknown',
]);

export const VALID_ERROR_CODES: ReadonlySet<string> = new Set<string>([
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
  'pii_r2_reference',
  'pii_url_reference',
  'output_limit',
  'output_scrub_failed',
  'scope_denied',
  'input_validation',
  'unhandled_exception',
  'timeout',
  'network_error',
  'invalid_token',
  'auth_unavailable',
  'content_safety_blocked',
  'loop_detected',
  'injection_detected',
  'generation_blocked',
  'idempotency_conflict',
  'tool_scope_missing',
  'cancelled',
  'response_too_large',
  'unknown',
]);

const HTTP_CODE_RE = /^http_[1-5]\d{2}$/;

export interface ToolTelemetryDiagnostics {
  httpStatus?: number;
  errorCode?: string;
  errorOrigin?: McpErrorOrigin;
  errorClass?: McpErrorClass;
}

interface TelemetryStore {
  toolName?: string;
  failure?: ToolTelemetryDiagnostics;
}

const telemetryContext = new AsyncLocalStorage<TelemetryStore>();

/** Run an MCP tool invocation inside an isolated per-call telemetry store. */
export function runWithToolTelemetry<T>(fn: () => Promise<T>, toolName?: string): Promise<T> {
  return telemetryContext.run({ toolName }, fn);
}

/** The registered tool for this invocation, including any nested gateway calls. */
export function getInvocationToolName(): string | undefined {
  return telemetryContext.getStore()?.toolName;
}

/** Record diagnostic metadata for the active tool invocation (fail-safe no-op outside scope). */
export function recordToolFailureDiagnostic(diag: ToolTelemetryDiagnostics): void {
  const store = telemetryContext.getStore();
  if (!store) return;

  const httpStatus = sanitizeHttpStatus(diag.httpStatus);
  const errorCode = diag.errorCode !== undefined ? sanitizeErrorCode(diag.errorCode) : undefined;
  const errorOrigin =
    diag.errorOrigin && VALID_ERROR_ORIGINS.has(diag.errorOrigin) ? diag.errorOrigin : undefined;
  const errorClass =
    diag.errorClass && VALID_ERROR_CLASSES.has(diag.errorClass) ? diag.errorClass : undefined;

  store.failure = {
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(errorOrigin !== undefined ? { errorOrigin } : {}),
    ...(errorClass !== undefined ? { errorClass } : {}),
  };
}

/** Read the decisive failure diagnostics recorded for the active tool invocation. */
export function getToolFailureDiagnostic(): ToolTelemetryDiagnostics | undefined {
  return telemetryContext.getStore()?.failure;
}

/** Validate an integer HTTP status code in [100, 599]. */
export function sanitizeHttpStatus(status: unknown): number | undefined {
  if (typeof status !== 'number' || !Number.isInteger(status)) return undefined;
  if (status < 100 || status > 599) return undefined;
  return status;
}

/**
 * Normalize an error code against the closed machine-token allowlist.
 * Returns `undefined` for non-string inputs and `'unknown'` for unlisted strings
 * so free-text error messages or PII never reach telemetry.
 */
export function sanitizeErrorCode(code: unknown): string | undefined {
  if (typeof code !== 'string') return undefined;
  const normalized = code.trim().toLowerCase();
  if (!normalized) return undefined;
  if (VALID_ERROR_CODES.has(normalized) || HTTP_CODE_RE.test(normalized)) {
    return normalized;
  }
  return 'unknown';
}

/**
 * Derive non-PII `(errorType, errorClass, errorOrigin, errorCode, httpStatus)`
 * from the tool wrapper's `classifyToolError` signal plus any Edge/scanner
 * diagnostic captured during the call.
 */
export function deriveErrorClassAndOrigin(args: {
  errorType: ToolErrorCode;
  diagnostic?: ToolTelemetryDiagnostics;
}): {
  errorType: ToolErrorCode;
  errorClass: McpErrorClass;
  errorOrigin: McpErrorOrigin;
  errorCode?: string;
  httpStatus?: number;
} {
  const diag = args.diagnostic;
  const httpStatus = sanitizeHttpStatus(diag?.httpStatus);
  const errorCode = sanitizeErrorCode(diag?.errorCode);

  if (diag?.errorOrigin === 'output_scanner') {
    return {
      errorType: args.errorType,
      errorClass: 'output_blocked',
      errorOrigin: 'output_scanner',
      errorCode: errorCode ?? 'output_scrub_failed',
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }

  const errorOrigin: McpErrorOrigin =
    diag?.errorOrigin ?? (errorCode === 'input_validation' ? 'mcp_sdk' : 'mcp_server');

  if (diag?.errorClass && VALID_ERROR_CLASSES.has(diag.errorClass)) {
    return {
      errorType: args.errorType,
      errorClass: diag.errorClass,
      errorOrigin,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }

  if (errorCode === 'timeout') {
    return {
      errorType: 'upstream_error',
      errorClass: 'upstream_timeout',
      errorOrigin,
      errorCode,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }

  if (errorCode === 'network_error' || errorOrigin === 'network') {
    return {
      errorType: 'upstream_error',
      errorClass: 'network',
      errorOrigin: 'network',
      errorCode: errorCode ?? 'network_error',
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }

  if (
    errorCode === 'tool_rate_limit' ||
    errorCode === 'rate_limited' ||
    errorCode === 'daily_limit_reached' ||
    errorCode === 'upload_session_rate_limited' ||
    httpStatus === 429 ||
    args.errorType === 'rate_limited'
  ) {
    return {
      errorType: 'rate_limited',
      errorClass: 'caller_rate_limit',
      errorOrigin,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }

  if (
    errorCode === 'insufficient_credits' ||
    errorCode === 'upload_session_quota' ||
    httpStatus === 402 ||
    args.errorType === 'billing_error'
  ) {
    return {
      errorType: 'billing_error',
      errorClass: 'caller_billing',
      errorOrigin,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }

  if (
    errorCode === 'content_safety_blocked' ||
    errorCode === 'generation_blocked' ||
    errorCode === 'injection_detected' ||
    errorCode === 'loop_detected' ||
    args.errorType === 'policy_block'
  ) {
    return {
      errorType: 'policy_block',
      errorClass: 'caller_policy',
      errorOrigin,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }

  if (errorCode === 'invalid_token' || httpStatus === 401) {
    return {
      errorType: 'permission_denied',
      errorClass: 'caller_auth',
      errorOrigin,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }

  if (
    errorCode === 'project_scope_mismatch' ||
    errorCode === 'scope_denied' ||
    errorCode === 'plan_upgrade_required' ||
    errorCode === 'upload_session_project_mismatch' ||
    httpStatus === 403 ||
    args.errorType === 'permission_denied'
  ) {
    return {
      errorType: 'permission_denied',
      errorClass: 'caller_permission',
      errorOrigin,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }

  if (
    errorCode === 'post_not_found' ||
    errorCode === 'not_found' ||
    errorCode === 'upload_session_not_found' ||
    httpStatus === 404 ||
    args.errorType === 'not_found'
  ) {
    return {
      errorType: 'not_found',
      errorClass: 'caller_not_found',
      errorOrigin,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }

  if (
    errorCode === 'validation_error' ||
    errorCode === 'input_validation' ||
    errorCode === 'idempotency_conflict' ||
    errorCode === 'schedule_conflict' ||
    httpStatus === 400 ||
    httpStatus === 409 ||
    httpStatus === 422 ||
    args.errorType === 'validation_error'
  ) {
    return {
      errorType: 'validation_error',
      errorClass: 'caller_validation',
      errorOrigin,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }

  if (httpStatus !== undefined && httpStatus >= 500) {
    return {
      errorType: 'upstream_error',
      errorClass: errorOrigin === 'mcp_gateway' ? 'gateway_internal' : 'ef_internal',
      errorOrigin,
      errorCode: errorCode ?? `http_${httpStatus}`,
      httpStatus,
    };
  }

  if (args.errorType === 'upstream_error') {
    return {
      errorType: 'upstream_error',
      errorClass: 'upstream_provider',
      errorOrigin,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }

  return {
    errorType: args.errorType,
    errorClass: 'unknown',
    errorOrigin,
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  };
}
