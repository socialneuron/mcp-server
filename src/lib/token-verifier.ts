/**
 * Token verifier for the HTTP MCP server.
 * Implements OAuthTokenVerifier from the MCP SDK.
 * Supports API keys and resource-bound opaque connector access tokens.
 * Supabase application session JWTs are rejected by default because accepting
 * a general dashboard bearer token at the MCP resource widens its audience;
 * legacy self-hosted deployments can opt in explicitly while migrating.
 */
import { createHash } from 'node:crypto';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import * as jose from 'jose';
import { getAllScopes } from '../auth/scopes.js';
import { parseCredentialProjectIds } from './request-context.js';

interface TokenVerifierOptions {
  supabaseUrl: string;
  supabaseAnonKey: string;
  resource?: string;
  allowSupabaseSessionTokens?: boolean;
}

let jwks: jose.JWTVerifyGetKey | null = null;

function getJWKS(supabaseUrl: string): jose.JWTVerifyGetKey {
  if (!jwks) {
    const jwksUrl = new URL(`${supabaseUrl}/auth/v1/.well-known/jwks.json`);
    jwks = jose.createRemoteJWKSet(jwksUrl);
  }
  return jwks;
}

// Cache validated connector tokens to avoid repeated background heartbeat
// validations. Keys are sha256(token), never the plaintext bearer token.
// User-owned API keys are intentionally not cached: the normal revoke-key path
// only updates mcp-auth's database, so every API-key request must revalidate
// against mcp-auth to observe revocation and scope changes immediately.
const tokenValidationCache = new Map<string, { authInfo: AuthInfo; expiresAt: number }>();
const CONNECTOR_TOKEN_VALIDATION_CACHE_TTL_MS = 60_000;
const DEFAULT_MCP_RESOURCE = 'https://mcp.socialneuron.com';
const VALID_MCP_SCOPES = new Set(getAllScopes());

function validScopes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(
    new Set(
      value.filter(
        (scope): scope is string => typeof scope === 'string' && VALID_MCP_SCOPES.has(scope)
      )
    )
  );
}

function cacheKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Evict a token from the validation cache (used by revocation). */
export function evictFromCache(token: string): void {
  tokenValidationCache.delete(cacheKey(token));
}

async function verifyCachedOpaqueToken(
  token: string,
  validate: () => Promise<AuthInfo>,
  ttlMs: number
): Promise<AuthInfo> {
  const key = cacheKey(token);
  const cached = tokenValidationCache.get(key);
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    const tokenExpiresAtMs = cached.authInfo.expiresAt
      ? cached.authInfo.expiresAt * 1000
      : undefined;
    if (!tokenExpiresAtMs || tokenExpiresAtMs > now) {
      return cached.authInfo;
    }
  }
  if (cached) tokenValidationCache.delete(key);

  const authInfo = await validate();
  const tokenExpiresAtMs = authInfo.expiresAt ? authInfo.expiresAt * 1000 : undefined;
  const cacheExpiresAt = Math.min(Date.now() + ttlMs, tokenExpiresAtMs ?? Number.POSITIVE_INFINITY);
  if (cacheExpiresAt > Date.now()) {
    tokenValidationCache.set(key, {
      authInfo,
      expiresAt: cacheExpiresAt,
    });
  }

  if (tokenValidationCache.size > 100) {
    const now = Date.now();
    for (const [k, v] of tokenValidationCache) {
      if (v.expiresAt <= now) tokenValidationCache.delete(k);
    }
  }

  return authInfo;
}

export interface UncachedTokenVerificationResult {
  kind: 'ok' | 'denied' | 'unavailable';
  reason?: string;
  userId?: string;
  authInfo?: AuthInfo;
}

const STAGE1_DENIED_STATUSES = new Set([400, 401, 402, 403]);
const JWT_REJECTED_CODES = new Set([
  'ERR_JWT_EXPIRED',
  'ERR_JWT_CLAIM_VALIDATION_FAILED',
  'ERR_JWT_INVALID',
  'ERR_JWS_INVALID',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
]);

async function postValidationUncached(
  url: string,
  anonKey: string,
  body: Record<string, unknown>,
  requireResource?: string
): Promise<UncachedTokenVerificationResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        apikey: anonKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (response.status !== 200) {
      return {
        kind: STAGE1_DENIED_STATUSES.has(response.status) ? 'denied' : 'unavailable',
        reason: `http_${response.status}`,
      };
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      return { kind: 'unavailable', reason: 'malformed_json' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kind: 'unavailable', reason: 'malformed_json' };
    }
    const data = parsed as Record<string, unknown>;

    if (data.valid === false) {
      return {
        kind: 'denied',
        reason: typeof data.error === 'string' && data.error ? data.error : 'invalid_credential',
      };
    }

    if (
      data.valid !== true ||
      typeof data.userId !== 'string' ||
      data.userId.length === 0 ||
      !Array.isArray(data.scopes) ||
      !data.scopes.every(s => typeof s === 'string')
    ) {
      return { kind: 'unavailable', reason: 'malformed_success_schema' };
    }

    const rawProjectId = data.projectId ?? data.project_id;
    if (
      rawProjectId !== undefined &&
      rawProjectId !== null &&
      (typeof rawProjectId !== 'string' || rawProjectId.length === 0)
    ) {
      return { kind: 'unavailable', reason: 'malformed_project_id' };
    }

    let projectIds: string[] | null = null;
    try {
      projectIds = parseCredentialProjectIds(data.projectIds);
    } catch {
      return { kind: 'unavailable', reason: 'malformed_project_ids' };
    }

    let expiresAt: number | undefined;
    if (data.expiresAt !== undefined && data.expiresAt !== null) {
      if (typeof data.expiresAt !== 'string' || data.expiresAt.length === 0) {
        return { kind: 'unavailable', reason: 'malformed_expires_at' };
      }
      const parsedMs = Date.parse(data.expiresAt);
      if (!Number.isFinite(parsedMs)) {
        return { kind: 'unavailable', reason: 'malformed_expires_at' };
      }
      expiresAt = Math.floor(parsedMs / 1000);
      if (expiresAt < Math.floor(Date.now() / 1000)) {
        return { kind: 'denied', reason: 'expired' };
      }
    }

    if (requireResource !== undefined) {
      const tokenResource = data.resource ?? data.audience ?? data.aud;
      if (!audienceIncludesExpected(tokenResource, requireResource)) {
        return { kind: 'denied', reason: 'audience_mismatch' };
      }
    }

    const projectId = (rawProjectId as string | null | undefined) ?? null;
    const scopes = validScopes(data.scopes);
    return {
      kind: 'ok',
      userId: data.userId,
      authInfo: {
        token: '',
        clientId:
          typeof data.clientId === 'string' && data.clientId
            ? data.clientId
            : requireResource
              ? 'connector-oauth'
              : 'api-key',
        scopes,
        expiresAt,
        extra: {
          authMode: requireResource ? 'oauth' : 'api-key',
          userId: data.userId,
          ...(requireResource ? { resource: requireResource } : {}),
          ...(projectId ? { projectId } : {}),
          ...(projectIds ? { projectIds } : {}),
        },
      },
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { kind: 'unavailable', reason: 'timeout' };
    }
    return { kind: 'unavailable', reason: 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyAccessTokenUncached(
  token: string,
  options: Partial<TokenVerifierOptions> = {}
): Promise<UncachedTokenVerificationResult> {
  if (!token) return { kind: 'denied', reason: 'missing_token' };

  let supabaseUrl = options.supabaseUrl;
  let supabaseAnonKey = options.supabaseAnonKey;
  if (!supabaseUrl || !supabaseAnonKey) {
    const sup = await import('./supabase.js');
    supabaseUrl = supabaseUrl || sup.getSupabaseUrl();
    supabaseAnonKey = supabaseAnonKey || sup.getSupabasePublicKey(supabaseUrl);
  }
  if (!supabaseUrl || !supabaseAnonKey) {
    return { kind: 'unavailable', reason: 'auth_unconfigured' };
  }

  const allowSupabaseSessionTokens =
    options.allowSupabaseSessionTokens ?? process.env.MCP_ALLOW_SUPABASE_SESSION_TOKENS === 'true';
  const expectedResource =
    normalizeResource(
      options.resource ?? process.env.MCP_RESOURCE_URL ?? process.env.MCP_SERVER_URL
    ) ?? DEFAULT_MCP_RESOURCE;

  if (token.startsWith('snk_')) {
    const res = await postValidationUncached(
      `${supabaseUrl}/functions/v1/mcp-auth?action=validate-key-public`,
      supabaseAnonKey,
      { api_key: token }
    );
    if (res.kind === 'ok' && res.authInfo) res.authInfo.token = token;
    return res;
  }

  if (token.startsWith('sno_')) {
    const res = await postValidationUncached(
      `${supabaseUrl}/functions/v1/mcp-auth?action=validate-connector-token`,
      supabaseAnonKey,
      { access_token: token, resource: expectedResource },
      expectedResource
    );
    if (res.kind === 'ok' && res.authInfo) res.authInfo.token = token;
    return res;
  }

  if (!allowSupabaseSessionTokens) {
    return { kind: 'denied', reason: 'unsupported_token' };
  }

  let payload: jose.JWTPayload;
  try {
    const verified = await jose.jwtVerify(token, getJWKS(supabaseUrl), {
      issuer: `${supabaseUrl}/auth/v1`,
      audience: 'authenticated',
      algorithms: ['RS256', 'ES256'],
      clockTolerance: '30s',
    });
    payload = verified.payload;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code && JWT_REJECTED_CODES.has(code)) {
      return { kind: 'denied', reason: code.toLowerCase() };
    }
    return { kind: 'unavailable', reason: 'jwks_unavailable' };
  }

  const jwtSub = payload.sub;
  if (!jwtSub) {
    return { kind: 'denied', reason: 'jwt_missing_sub' };
  }

  const res = await postValidationUncached(
    `${supabaseUrl}/functions/v1/mcp-auth?action=validate-user-token`,
    supabaseAnonKey,
    { access_token: token }
  );
  if (res.kind !== 'ok' || !res.authInfo) return res;
  if (res.userId !== jwtSub) {
    return { kind: 'denied', reason: 'jwt_subject_mismatch' };
  }
  res.authInfo.token = token;
  res.authInfo.clientId = (payload.client_id as string) ?? 'supabase-oauth';
  res.authInfo.expiresAt = payload.exp;
  res.authInfo.extra = {
    ...(res.authInfo.extra ?? {}),
    authMode: 'jwt',
  };
  return res;
}

export function createTokenVerifier(options: TokenVerifierOptions) {
  const { supabaseUrl, supabaseAnonKey } = options;
  const allowSupabaseSessionTokens =
    options.allowSupabaseSessionTokens ?? process.env.MCP_ALLOW_SUPABASE_SESSION_TOKENS === 'true';
  const expectedResource =
    normalizeResource(
      options.resource ?? process.env.MCP_RESOURCE_URL ?? process.env.MCP_SERVER_URL
    ) ?? DEFAULT_MCP_RESOURCE;

  return {
    async verifyAccessTokenUncached(token: string): Promise<UncachedTokenVerificationResult> {
      return verifyAccessTokenUncached(token, options);
    },
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      // Path 1: API key (snk_live_... or snk_test_...) // gitleaks:allow
      if (token.startsWith('snk_')) {
        return verifyApiKey(token, supabaseUrl, supabaseAnonKey);
      }

      // Path 2: short-lived opaque connector token
      if (token.startsWith('sno_')) {
        return verifyCachedOpaqueToken(
          token,
          () => verifyConnectorToken(token, supabaseUrl, supabaseAnonKey, expectedResource),
          CONNECTOR_TOKEN_VALIDATION_CACHE_TTL_MS
        );
      }

      // Path 3: legacy/direct Supabase application session JWT. A general app
      // session is not resource-bound to this MCP server, so production rejects
      // it unless a self-hosted operator explicitly enables the migration path.
      if (!allowSupabaseSessionTokens) {
        throw new Error('Unsupported access token');
      }
      return verifySupabaseJwt(token, supabaseUrl, supabaseAnonKey);
    },
  };
}

function normalizeResource(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    parsed.hash = '';
    parsed.search = '';
    if (parsed.pathname !== '/') parsed.pathname = parsed.pathname.replace(/\/+$/, '');
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return value.replace(/\/$/, '');
  }
}

function audienceIncludesExpected(audience: unknown, expectedResource: string): boolean {
  if (typeof audience === 'string') {
    return normalizeResource(audience) === expectedResource;
  }
  if (Array.isArray(audience)) {
    return audience.some(item => audienceIncludesExpected(item, expectedResource));
  }
  return false;
}

async function verifySupabaseJwt(
  token: string,
  supabaseUrl: string,
  supabaseAnonKey: string
): Promise<AuthInfo> {
  const jwksKeySet = getJWKS(supabaseUrl);

  const { payload } = await jose.jwtVerify(token, jwksKeySet, {
    issuer: `${supabaseUrl}/auth/v1`,
    audience: 'authenticated',
    algorithms: ['RS256', 'ES256'],
    clockTolerance: '30s',
  });

  const userId = payload.sub;
  if (!userId) {
    throw new Error('JWT missing sub claim');
  }

  // A JWT proves identity, not product entitlement. Resolve the caller's
  // current subscription and any app_metadata downscope on the server. This
  // closes the direct-HTTP path that previously granted every signed-in user
  // mcp:read even when Free/Starter had no MCP access.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  let entitlements: {
    valid?: boolean;
    userId?: string;
    scopes?: string[];
    tier?: string;
  };
  try {
    const response = await fetch(
      `${supabaseUrl}/functions/v1/mcp-auth?action=validate-user-token`,
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          apikey: supabaseAnonKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ access_token: token }),
        signal: controller.signal,
      }
    );
    if (!response.ok) throw new Error('JWT entitlement validation unavailable');
    entitlements = (await response.json()) as typeof entitlements;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('JWT entitlement validation timed out');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }

  if (!entitlements.valid || entitlements.userId !== userId) {
    throw new Error('JWT is not authorized for MCP');
  }

  return {
    token,
    clientId: (payload.client_id as string) ?? 'supabase-oauth',
    scopes: validScopes(entitlements.scopes),
    expiresAt: payload.exp,
    extra: { userId, tier: entitlements.tier, authMode: 'jwt' },
  };
}

async function verifyApiKey(
  apiKey: string,
  supabaseUrl: string,
  supabaseAnonKey: string
): Promise<AuthInfo> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  try {
    const response = await fetch(
      `${supabaseUrl}/functions/v1/mcp-auth?action=validate-key-public`,
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          apikey: supabaseAnonKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ api_key: apiKey }),
        signal: controller.signal,
      }
    );

    clearTimeout(timer);

    if (!response.ok) {
      throw new Error(`API key validation failed: HTTP ${response.status}`);
    }

    const data = (await response.json()) as {
      valid: boolean;
      userId?: string;
      scopes?: string[];
      email?: string;
      expiresAt?: string;
      error?: string;
      // mcp-auth's validate-key-public also resolves the key's own project
      // scope server-side (server-side) — capture
      // it so getDefaultProjectId() never has to guess. Both name variants
      // for parity with the rest of the codebase's projectId/project_id split.
      projectId?: string | null;
      project_id?: string | null;
      projectIds?: unknown;
    };

    if (!data.valid || !data.userId) {
      throw new Error(data.error ?? 'Invalid API key');
    }

    const expiresAt = data.expiresAt
      ? Math.floor(new Date(data.expiresAt).getTime() / 1000)
      : undefined;

    // Reject expired API keys
    if (expiresAt && expiresAt < Math.floor(Date.now() / 1000)) {
      throw new Error('API key expired');
    }

    // Only add `projectId` to `extra` when the key actually carries a scope —
    // unscoped keys do not claim a project.
    const projectId = data.projectId ?? data.project_id ?? null;
    const extra: Record<string, unknown> = { userId: data.userId, authMode: 'api-key' };
    if (projectId) extra.projectId = projectId;
    const projectIds = parseCredentialProjectIds(data.projectIds);
    if (projectIds) extra.projectIds = projectIds;

    return {
      token: apiKey,
      clientId: 'api-key',
      scopes: validScopes(data.scopes),
      expiresAt,
      extra,
    };
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('API key validation timed out');
    }
    throw err;
  }
}

async function verifyConnectorToken(
  accessToken: string,
  supabaseUrl: string,
  supabaseAnonKey: string,
  expectedResource: string
): Promise<AuthInfo> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  try {
    const response = await fetch(
      `${supabaseUrl}/functions/v1/mcp-auth?action=validate-connector-token`,
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          apikey: supabaseAnonKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ access_token: accessToken, resource: expectedResource }),
        signal: controller.signal,
      }
    );

    if (!response.ok) {
      throw new Error(`Connector token validation failed: HTTP ${response.status}`);
    }

    const data = (await response.json()) as {
      valid: boolean;
      userId?: string;
      clientId?: string;
      projectId?: string | null;
      project_id?: string | null;
      projectIds?: unknown;
      scopes?: string[];
      email?: string;
      expiresAt?: string;
      resource?: string;
      audience?: string | string[];
      aud?: string | string[];
      error?: string;
    };

    if (!data.valid || !data.userId) {
      throw new Error(data.error ?? 'Invalid connector token');
    }

    const expiresAt = data.expiresAt
      ? Math.floor(new Date(data.expiresAt).getTime() / 1000)
      : undefined;

    if (expiresAt && expiresAt < Math.floor(Date.now() / 1000)) {
      throw new Error('Connector token expired');
    }

    const tokenResource = data.resource ?? data.audience ?? data.aud;
    if (!audienceIncludesExpected(tokenResource, expectedResource)) {
      throw new Error('Connector token audience/resource mismatch');
    }

    const projectIds = parseCredentialProjectIds(data.projectIds);

    return {
      token: accessToken,
      clientId: data.clientId ?? 'connector-oauth',
      scopes: validScopes(data.scopes),
      expiresAt,
      extra: {
        authMode: 'oauth',
        userId: data.userId,
        resource: expectedResource,
        // Preserve the server-validated OAuth consent selection, just as
        // project-scoped API keys do. HTTP request context reads extra.projectId.
        ...((data.projectId ?? data.project_id)
          ? { projectId: data.projectId ?? data.project_id }
          : {}),
        ...(projectIds ? { projectIds } : {}),
      },
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Connector token validation timed out');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
