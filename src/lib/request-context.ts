/**
 * Per-request context using AsyncLocalStorage.
 * In HTTP mode, multiple users share the same process.
 * This provides per-request userId and scopes without changing tool files.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type RequestAuthMode = 'api-key' | 'oauth' | 'jwt';

interface RequestContext {
  /** Provenance set only after credential validation; never inferred from scopes. */
  authMode?: RequestAuthMode;
  userId: string;
  scopes: string[];
  /** The authenticated API key / OAuth token for this request (used by callEdgeFunction). */
  token: string;
  /** Per-request credit tracking for HTTP mode budget isolation. */
  creditsUsed: number;
  /** Per-request asset count for HTTP mode budget isolation. */
  assetsGenerated: number;
  /**
   * Which public surface invoked this request: 'mcp-http' | 'rest' | 'cli'.
   * Absent for stdio MCP (no per-request store); resolveSurface() falls back to
   * the MCP_TRANSPORT marker there. Telemetry attribution only.
   */
  surface?: string;
  /**
   * The calling API key's OWN project scope, resolved server-side during
   * key/token validation (never a client-side guess). Null for unscoped
   * keys/tokens. Fix (v1.8.0): a project-scoped key calling a tool that
   * doesn't take a project_id argument (e.g. get_credit_balance) previously
   * fell through to getDefaultProjectId()'s "most recently created project"
   * lookup, which can legitimately differ from the key's own scope on a
   * multi-project account — producing a false PROJECT_SCOPE_MISMATCH.
   * Carrying the key's real scope per-request (safe for multi-user HTTP
   * mode via AsyncLocalStorage) lets getDefaultProjectId() prefer it over
   * the guess.
   */
  projectId: string | null;
  /**
   * The brands this credential may act on, from server-side validation. Absent
   * or null means no set: fall back to `projectId`. With several brands, a
   * write must name one; nothing here may pick it.
   */
  projectIds?: string[] | null;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

/**
 * Reads the `projectIds` field of a validation response. A present but malformed
 * value throws: reading it as "no set" would treat a scoped credential as unscoped.
 */
export function parseCredentialProjectIds(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every(id => typeof id === 'string' && id.length > 0)
  ) {
    throw new Error('Credential validation returned a malformed project scope');
  }
  return Array.from(new Set(value as string[]));
}

export function getRequestUserId(): string | null {
  return requestContext.getStore()?.userId ?? null;
}

export function getRequestScopes(): string[] | null {
  return requestContext.getStore()?.scopes ?? null;
}

export function getRequestToken(): string | null {
  return requestContext.getStore()?.token ?? null;
}

export function getRequestSurface(): string | null {
  return requestContext.getStore()?.surface ?? null;
}

export function getRequestProjectId(): string | null {
  return requestContext.getStore()?.projectId ?? null;
}

export function getRequestProjectIds(): string[] | null {
  return requestContext.getStore()?.projectIds ?? null;
}

/**
 * Best-effort surface attribution for telemetry. Prefers the per-request value
 * (set by the HTTP /mcp route → mcp-http, the /v1 REST route → rest, and the
 * CLI → cli), then falls back to the process transport marker for stdio MCP,
 * which has no per-request store.
 */
export function resolveSurface(): string {
  const ctx = getRequestSurface();
  if (ctx) return ctx;
  const transport = process.env.MCP_TRANSPORT;
  if (transport === 'stdio') return 'mcp-stdio';
  if (transport === 'http') return 'mcp-http';
  return 'cli';
}

/** Null means no HTTP context; unknown means a context without validated provenance. */
export function getRequestAuthMode(): RequestAuthMode | 'unknown' | null {
  const context = requestContext.getStore();
  return context ? (context.authMode ?? 'unknown') : null;
}
