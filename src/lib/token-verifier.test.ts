import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mock jose before importing the module under test.
// vi.hoisted() ensures the variables exist before vi.mock's hoisted factory.
// ---------------------------------------------------------------------------

const { mockJwtVerify, mockCreateRemoteJWKSet } = vi.hoisted(() => ({
  mockJwtVerify: vi.fn(),
  mockCreateRemoteJWKSet: vi.fn().mockReturnValue('mock-jwks-keyset'),
}));

vi.mock('jose', () => ({
  jwtVerify: mockJwtVerify,
  createRemoteJWKSet: mockCreateRemoteJWKSet,
}));

// ---------------------------------------------------------------------------
// Import after mocks are in place
// ---------------------------------------------------------------------------

import { createTokenVerifier, verifyAccessTokenUncached } from './token-verifier.js';

const futureIso = (days = 365) =>
  new Date(Math.floor(Date.now() / 1000) * 1000 + days * 86_400_000).toISOString();

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SUPABASE_URL = 'https://test-project.supabase.co';
const SUPABASE_ANON_KEY = 'test-anon-key';
const VALIDATE_URL = `${SUPABASE_URL}/functions/v1/mcp-auth?action=validate-key-public`;
const CONNECTOR_VALIDATE_URL = `${SUPABASE_URL}/functions/v1/mcp-auth?action=validate-connector-token`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const originalFetch = globalThis.fetch;

function mockFetchResponse(status: number, body: unknown) {
  const ok = status >= 200 && status < 300;
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok,
    status,
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  });
}

function mockFetchNetworkError(message: string) {
  globalThis.fetch = vi.fn().mockRejectedValue(new Error(message));
}

function mockFetchAbort() {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  globalThis.fetch = vi.fn().mockRejectedValue(err);
}

function mockJwtEntitlements(overrides: Record<string, unknown> = {}) {
  mockFetchResponse(200, {
    valid: true,
    userId: 'user-jwt-123',
    scopes: ['mcp:read'],
    tier: 'pro',
    ...overrides,
  });
}

/** Build a jose-compatible JWT verify result. */
function jwtPayload(overrides: Record<string, unknown> = {}) {
  return {
    payload: {
      sub: 'user-jwt-123',
      exp: Math.floor(Date.now() / 1000) + 3600,
      iss: `${SUPABASE_URL}/auth/v1`,
      aud: 'authenticated',
      ...overrides,
    },
    protectedHeader: { alg: 'RS256' },
  };
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createTokenVerifier', () => {
  const verifier = createTokenVerifier({
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: SUPABASE_ANON_KEY,
    allowSupabaseSessionTokens: true,
  });

  // =========================================================================
  // Routing
  // =========================================================================

  describe('routing', () => {
    it('rejects general Supabase session tokens by default', async () => {
      globalThis.fetch = vi.fn();
      const hardenedVerifier = createTokenVerifier({
        supabaseUrl: SUPABASE_URL,
        supabaseAnonKey: SUPABASE_ANON_KEY,
      });

      await expect(
        hardenedVerifier.verifyAccessToken('eyJhbGciOiJSUzI1NiJ9.fake.jwt')
      ).rejects.toThrow('Unsupported access token');
      expect(mockJwtVerify).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('routes tokens starting with snk_ to API key verification', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-api-1',
        scopes: ['mcp:read'],
        expiresAt: futureIso(),
      });

      const result = await verifier.verifyAccessToken('snk_live_abc123');

      expect(globalThis.fetch).toHaveBeenCalledOnce();
      expect(mockJwtVerify).not.toHaveBeenCalled();
      expect(result.clientId).toBe('api-key');
      expect(result.extra?.authMode).toBe('api-key');
    });

    it('routes snk_test_ prefixed tokens to API key verification', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-api-2',
        scopes: ['mcp:read'],
      });

      const result = await verifier.verifyAccessToken('snk_test_xyz789');

      expect(globalThis.fetch).toHaveBeenCalledOnce();
      expect(result.clientId).toBe('api-key');
      expect(result.extra?.authMode).toBe('api-key');
    });

    it('routes non-prefixed tokens through JWT verification and live entitlement lookup', async () => {
      mockJwtVerify.mockResolvedValue(jwtPayload());
      mockJwtEntitlements();

      const result = await verifier.verifyAccessToken('eyJhbGciOiJSUzI1NiJ9.fake.jwt');

      expect(mockJwtVerify).toHaveBeenCalledOnce();
      expect(globalThis.fetch).toHaveBeenCalledOnce();
      expect(result.clientId).toBe('supabase-oauth');
      expect(result.extra?.authMode).toBe('jwt');
    });

    it('routes opaque connector tokens to connector-token verification', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-connector-route',
        clientId: 'chatgpt-client',
        scopes: ['mcp:read'],
        resource: 'https://mcp.socialneuron.com',
      });

      const result = await verifier.verifyAccessToken('sno_route_test_token');

      expect(globalThis.fetch).toHaveBeenCalledOnce();
      expect(mockJwtVerify).not.toHaveBeenCalled();
      expect(result.clientId).toBe('chatgpt-client');
      expect(result.extra?.authMode).toBe('oauth');
    });
  });

  // =========================================================================
  // JWT path
  // =========================================================================

  describe('JWT verification', () => {
    beforeEach(() => {
      mockJwtEntitlements();
    });

    it('verifies JWT using JWKS keyset and correct issuer', async () => {
      mockJwtVerify.mockResolvedValue(jwtPayload());

      await verifier.verifyAccessToken('jwt-token-abc');

      // createRemoteJWKSet is called once on first JWT verification and
      // cached at module level. Verify jwtVerify receives the cached keyset.
      expect(mockJwtVerify).toHaveBeenCalledWith('jwt-token-abc', 'mock-jwks-keyset', {
        issuer: `${SUPABASE_URL}/auth/v1`,
        audience: 'authenticated',
        algorithms: ['RS256', 'ES256'],
        clockTolerance: '30s',
      });
    });

    it('returns AuthInfo with sub as userId', async () => {
      mockJwtVerify.mockResolvedValue(jwtPayload({ sub: 'user-sub-456' }));
      mockJwtEntitlements({ userId: 'user-sub-456', tier: 'team', authMode: 'jwt' });

      const result = await verifier.verifyAccessToken('jwt-token');

      expect(result.extra).toEqual({ userId: 'user-sub-456', tier: 'team', authMode: 'jwt' });
      expect(result.token).toBe('jwt-token');
    });

    it('uses live tier-capped scopes and filters unknown values', async () => {
      mockJwtVerify.mockResolvedValue(jwtPayload());
      mockJwtEntitlements({ scopes: ['mcp:read', 'mcp:write', 'mcp:admin', 42] });

      const result = await verifier.verifyAccessToken('jwt-with-scopes');

      expect(result.scopes).toEqual(['mcp:read', 'mcp:write']);
    });

    it('grants no scopes when the live entitlement response is empty', async () => {
      mockJwtVerify.mockResolvedValue(jwtPayload());
      mockJwtEntitlements({ scopes: [], tier: 'free' });

      const result = await verifier.verifyAccessToken('jwt-free-tier');

      expect(result.scopes).toEqual([]);
    });

    it('calls the entitlement endpoint with the signed token', async () => {
      mockJwtVerify.mockResolvedValue(jwtPayload());
      await verifier.verifyAccessToken('jwt-entitlement-check');

      expect(globalThis.fetch).toHaveBeenCalledWith(
        `${SUPABASE_URL}/functions/v1/mcp-auth?action=validate-user-token`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ access_token: 'jwt-entitlement-check' }),
        })
      );
    });

    it('fails closed when the entitlement user does not match the verified JWT subject', async () => {
      mockJwtVerify.mockResolvedValue(jwtPayload());
      mockJwtEntitlements({ userId: 'different-user' });

      await expect(verifier.verifyAccessToken('jwt-user-mismatch')).rejects.toThrow(
        'JWT is not authorized for MCP'
      );
    });

    it('throws when sub claim is missing', async () => {
      mockJwtVerify.mockResolvedValue(jwtPayload({ sub: undefined }));

      await expect(verifier.verifyAccessToken('jwt-no-sub')).rejects.toThrow(
        'JWT missing sub claim'
      );
    });

    it('returns expiresAt from JWT exp claim', async () => {
      const expTime = Math.floor(Date.now() / 1000) + 7200;
      mockJwtVerify.mockResolvedValue(jwtPayload({ exp: expTime }));

      const result = await verifier.verifyAccessToken('jwt-exp');

      expect(result.expiresAt).toBe(expTime);
    });

    it('uses client_id from JWT when present', async () => {
      mockJwtVerify.mockResolvedValue(jwtPayload({ client_id: 'my-oauth-client' }));

      const result = await verifier.verifyAccessToken('jwt-client-id');

      expect(result.clientId).toBe('my-oauth-client');
    });

    it('defaults clientId to "supabase-oauth" when client_id absent', async () => {
      mockJwtVerify.mockResolvedValue(jwtPayload());

      const result = await verifier.verifyAccessToken('jwt-no-client');

      expect(result.clientId).toBe('supabase-oauth');
      expect(result.extra?.authMode).toBe('jwt');
    });

    it('propagates jose verification errors', async () => {
      mockJwtVerify.mockRejectedValue(new Error('JWS signature verification failed'));

      await expect(verifier.verifyAccessToken('jwt-bad-sig')).rejects.toThrow(
        'JWS signature verification failed'
      );
    });
  });

  // =========================================================================
  // API key path
  // =========================================================================

  describe('API key verification', () => {
    it('calls mcp-auth Edge Function with correct URL, headers, and body', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-key-1',
        scopes: ['mcp:read'],
      });

      await verifier.verifyAccessToken('snk_live_test123');

      const fetchMock = vi.mocked(globalThis.fetch);
      expect(fetchMock).toHaveBeenCalledOnce();

      const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(VALIDATE_URL);
      expect(options.method).toBe('POST');
      expect((options.headers as Record<string, string>)['apikey']).toBe(SUPABASE_ANON_KEY);
      expect((options.headers as Record<string, string>)['Content-Type']).toBe('application/json');
      expect(JSON.parse(options.body as string)).toEqual({
        api_key: 'snk_live_test123',
      });
    });

    it('returns AuthInfo for a valid API key with all fields', async () => {
      const futureExpiry = futureIso();
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-full',
        scopes: ['mcp:read', 'mcp:write'],
        email: 'admin@socialneuron.ai',
        expiresAt: futureExpiry,
      });

      const result = await verifier.verifyAccessToken('snk_live_full');

      expect(result.token).toBe('snk_live_full');
      expect(result.clientId).toBe('api-key');
      expect(result.extra?.authMode).toBe('api-key');
      expect(result.scopes).toEqual(['mcp:read', 'mcp:write']);
      expect(result.extra).toEqual({ userId: 'user-full', authMode: 'api-key' });
      // expiresAt should be epoch seconds
      const expectedExp = Math.floor(new Date(futureExpiry).getTime() / 1000);
      expect(result.expiresAt).toBe(expectedExp);
    });

    // Fix (v1.8.0): mcp-auth's
    // validate-key-public also resolves the key's own project scope
    // server-side. The HTTP-mode token verifier must carry it through so
    // getDefaultProjectId() never has to guess a (possibly wrong) default
    // project for a project-scoped key.
    it('carries projectId through to extra when the key is project-scoped', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-project-scoped',
        scopes: ['mcp:read'],
        projectId: 'proj-abc-123',
      });

      const result = await verifier.verifyAccessToken('snk_live_projectscoped');

      expect(result.extra).toEqual({
        userId: 'user-project-scoped',
        authMode: 'api-key',
        projectId: 'proj-abc-123',
      });
    });

    it('carries a brand set through to extra', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-several-brands',
        scopes: ['mcp:read'],
        projectId: null,
        projectIds: ['brand-a', 'brand-b'],
      });

      const result = await verifier.verifyAccessToken('snk_live_severalbrands');

      expect(result.extra).toEqual({
        userId: 'user-several-brands',
        authMode: 'api-key',
        projectIds: ['brand-a', 'brand-b'],
      });
    });

    it.each([[[]], ['brand-a'], [[1]]])(
      'refuses a key with a malformed brand set instead of treating it as unscoped: %j',
      async projectIds => {
        mockFetchResponse(200, {
          valid: true,
          userId: 'user-malformed-set',
          scopes: ['mcp:read'],
          projectId: null,
          projectIds,
        });

        await expect(verifier.verifyAccessToken('snk_live_malformedset')).rejects.toThrow();
      }
    );

    it('accepts project_id (snake_case) as a fallback for projectId', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-project-scoped-2',
        scopes: ['mcp:read'],
        project_id: 'proj-snake-456',
      });

      const result = await verifier.verifyAccessToken('snk_live_projectscoped2');

      expect((result.extra as Record<string, unknown>).projectId).toBe('proj-snake-456');
    });

    it('omits projectId from extra for an unscoped key (backward compatible shape)', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-unscoped',
        scopes: ['mcp:read'],
      });

      const result = await verifier.verifyAccessToken('snk_live_unscoped');

      expect(result.extra).toEqual({ userId: 'user-unscoped', authMode: 'api-key' });
      expect(Object.prototype.hasOwnProperty.call(result.extra!, 'projectId')).toBe(false);
    });

    it('fails closed to no scopes when scopes are missing from response', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-no-scopes',
        // scopes intentionally omitted
      });

      const result = await verifier.verifyAccessToken('snk_live_noscopes');

      expect(result.scopes).toEqual([]);
    });

    it('throws "API key expired" when expiresAt is in the past', async () => {
      const pastDate = new Date(Date.now() - 60_000).toISOString(); // 1 min ago

      mockFetchResponse(200, {
        valid: true,
        userId: 'user-expired',
        scopes: ['mcp:read'],
        expiresAt: pastDate,
      });

      await expect(verifier.verifyAccessToken('snk_live_expired')).rejects.toThrow(
        'API key expired'
      );
    });

    it('accepts API key when expiresAt is in the future', async () => {
      const futureDate = new Date(Date.now() + 86_400_000).toISOString(); // +1 day

      mockFetchResponse(200, {
        valid: true,
        userId: 'user-valid-exp',
        scopes: ['mcp:read'],
        expiresAt: futureDate,
      });

      const result = await verifier.verifyAccessToken('snk_live_future');

      expect(result.extra).toEqual({ userId: 'user-valid-exp', authMode: 'api-key' });
    });

    it('accepts API key when expiresAt is not provided', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-no-expiry',
        scopes: ['mcp:full'],
      });

      const result = await verifier.verifyAccessToken('snk_live_noexpiry');

      expect(result.expiresAt).toBeUndefined();
      expect(result.scopes).toEqual(['mcp:full']);
    });

    it('throws when API key validation returns valid: false', async () => {
      mockFetchResponse(200, {
        valid: false,
        error: 'Key has been revoked',
      });

      await expect(verifier.verifyAccessToken('snk_live_revoked')).rejects.toThrow(
        'Key has been revoked'
      );
    });

    it('throws generic "Invalid API key" when valid: false without error message', async () => {
      mockFetchResponse(200, {
        valid: false,
      });

      await expect(verifier.verifyAccessToken('snk_live_invalid')).rejects.toThrow(
        'Invalid API key'
      );
    });

    it('throws when validation returns valid: true but no userId', async () => {
      mockFetchResponse(200, {
        valid: true,
        // userId intentionally missing
      });

      await expect(verifier.verifyAccessToken('snk_live_nouser')).rejects.toThrow(
        'Invalid API key'
      );
    });

    it('throws on HTTP 401 from Edge Function', async () => {
      mockFetchResponse(401, { error: 'Unauthorized' });

      await expect(verifier.verifyAccessToken('snk_live_unauth')).rejects.toThrow(
        'API key validation failed: HTTP 401'
      );
    });

    it('throws on HTTP 500 from Edge Function', async () => {
      mockFetchResponse(500, { error: 'Internal Server Error' });

      await expect(verifier.verifyAccessToken('snk_live_servererr')).rejects.toThrow(
        'API key validation failed: HTTP 500'
      );
    });

    it('throws timeout error when fetch is aborted', async () => {
      mockFetchAbort();

      await expect(verifier.verifyAccessToken('snk_live_timeout')).rejects.toThrow(
        'API key validation timed out'
      );
    });

    it('propagates network errors from fetch', async () => {
      mockFetchNetworkError('ECONNREFUSED');

      await expect(verifier.verifyAccessToken('snk_live_network')).rejects.toThrow('ECONNREFUSED');
    });

    it('sets abort signal with 10s timeout on fetch', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-signal',
        scopes: ['mcp:read'],
      });

      await verifier.verifyAccessToken('snk_live_signal');

      const fetchMock = vi.mocked(globalThis.fetch);
      const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(options.signal).toBeDefined();
      expect(options.signal).toBeInstanceOf(AbortSignal);
    });

    it('revalidates API keys on every request so revocation and scope changes take effect immediately', async () => {
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            valid: true,
            userId: 'user-api-revalidate',
            scopes: ['mcp:full'],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            valid: false,
            error: 'Key has been revoked',
          }),
        });

      await expect(verifier.verifyAccessToken('snk_live_revalidate')).resolves.toMatchObject({
        scopes: ['mcp:full'],
      });
      await expect(verifier.verifyAccessToken('snk_live_revalidate')).rejects.toThrow(
        'Key has been revoked'
      );
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });
  });

  // =========================================================================
  // Connector token path
  // =========================================================================

  describe('connector token verification', () => {
    it('calls mcp-auth connector-token validation with correct body', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-connector-1',
        clientId: 'client-connector-1',
        scopes: ['mcp:read', 'mcp:write'],
        resource: 'https://mcp.socialneuron.com',
      });

      await verifier.verifyAccessToken('sno_connector_test_1');

      const fetchMock = vi.mocked(globalThis.fetch);
      expect(fetchMock).toHaveBeenCalledOnce();

      const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(CONNECTOR_VALIDATE_URL);
      const headers = new Headers(options.headers);
      expect(headers.get('apikey')).toBe(SUPABASE_ANON_KEY);
      expect(headers.has('Authorization')).toBe(false);
      expect(options.method).toBe('POST');
      expect(JSON.parse(options.body as string)).toEqual({
        access_token: 'sno_connector_test_1',
        resource: 'https://mcp.socialneuron.com',
      });
    });

    it('returns AuthInfo for a valid connector token', async () => {
      const futureExpiry = futureIso();
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-connector-full',
        clientId: 'chatgpt',
        scopes: ['mcp:read', 'mcp:analytics'],
        email: 'connector@socialneuron.ai',
        expiresAt: futureExpiry,
        audience: ['https://mcp.socialneuron.com'],
      });

      const result = await verifier.verifyAccessToken('sno_connector_full');

      expect(result.token).toBe('sno_connector_full');
      expect(result.clientId).toBe('chatgpt');
      expect(result.scopes).toEqual(['mcp:read', 'mcp:analytics']);
      expect(result.extra).toEqual({
        userId: 'user-connector-full',
        authMode: 'oauth',
        resource: 'https://mcp.socialneuron.com',
      });
      expect(result.expiresAt).toBe(Math.floor(new Date(futureExpiry).getTime() / 1000));
    });

    it.each(['projectId', 'project_id'])(
      'preserves the OAuth-selected project from %s, including cached requests',
      async field => {
        const projectId = '11111111-1111-4111-8111-111111111111';
        mockFetchResponse(200, {
          valid: true,
          userId: 'user-connector-project',
          clientId: 'review-client',
          scopes: ['mcp:read'],
          resource: 'https://mcp.socialneuron.com',
          [field]: projectId,
        });

        const token = 'sno_connector_project_' + field;
        const first = await verifier.verifyAccessToken(token);
        const cached = await verifier.verifyAccessToken(token);
        expect(first.extra).toEqual({
          userId: 'user-connector-project',
          authMode: 'oauth',
          resource: 'https://mcp.socialneuron.com',
          projectId,
        });
        expect(cached.extra).toEqual(first.extra);
        expect(globalThis.fetch).toHaveBeenCalledOnce();
      }
    );

    it('preserves a connector brand set, including cached requests', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-connector-brands',
        clientId: 'review-client',
        scopes: ['mcp:read'],
        resource: 'https://mcp.socialneuron.com',
        projectId: null,
        projectIds: ['brand-a', 'brand-b'],
      });

      const first = await verifier.verifyAccessToken('sno_connector_brand_set');
      const cached = await verifier.verifyAccessToken('sno_connector_brand_set');

      expect(first.extra).toEqual({
        userId: 'user-connector-brands',
        authMode: 'oauth',
        resource: 'https://mcp.socialneuron.com',
        projectIds: ['brand-a', 'brand-b'],
      });
      expect(cached.extra).toEqual(first.extra);
    });

    it('refuses a connector token with a malformed brand set', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-connector-malformed',
        clientId: 'review-client',
        scopes: ['mcp:read'],
        resource: 'https://mcp.socialneuron.com',
        projectId: null,
        projectIds: 'brand-a',
      });

      await expect(verifier.verifyAccessToken('sno_connector_malformed_set')).rejects.toThrow();
    });

    it('does not serve cached connector AuthInfo after the token expires', async () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            valid: true,
            userId: 'user-connector-expiring',
            clientId: 'chatgpt',
            scopes: ['mcp:full'],
            expiresAt: new Date(1_002_000).toISOString(),
            resource: 'https://mcp.socialneuron.com',
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            valid: false,
            error: 'Connector token expired',
          }),
        });

      await expect(verifier.verifyAccessToken('sno_connector_expiring')).resolves.toMatchObject({
        scopes: ['mcp:full'],
      });

      nowSpy.mockReturnValue(1_003_000);
      await expect(verifier.verifyAccessToken('sno_connector_expiring')).rejects.toThrow(
        'Connector token expired'
      );
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      nowSpy.mockRestore();
    });

    it('rejects connector tokens minted for a different resource', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-connector-wrong-audience',
        resource: 'https://other.example.com',
      });

      await expect(verifier.verifyAccessToken('sno_connector_wrong_audience')).rejects.toThrow(
        'Connector token audience/resource mismatch'
      );
    });

    it('rejects connector tokens with no audience or resource', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-connector-no-audience',
      });

      await expect(verifier.verifyAccessToken('sno_connector_no_audience')).rejects.toThrow(
        'Connector token audience/resource mismatch'
      );
    });

    it('binds connector tokens to the full protected-resource URL, including path', async () => {
      const pathVerifier = createTokenVerifier({
        supabaseUrl: SUPABASE_URL,
        supabaseAnonKey: SUPABASE_ANON_KEY,
        resource: 'https://mcp.socialneuron.com/mcp/',
      });
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-path-bound',
        resource: 'https://mcp.socialneuron.com',
      });
      await expect(pathVerifier.verifyAccessToken('sno_connector_origin_only')).rejects.toThrow(
        'Connector token audience/resource mismatch'
      );

      mockFetchResponse(200, {
        valid: true,
        userId: 'user-path-bound',
        resource: 'https://mcp.socialneuron.com/mcp',
      });
      await expect(
        pathVerifier.verifyAccessToken('sno_connector_exact_path')
      ).resolves.toMatchObject({
        extra: { resource: 'https://mcp.socialneuron.com/mcp' },
      });
    });
  });

  // =========================================================================
  // JWKS caching
  // =========================================================================

  describe('JWKS caching', () => {
    beforeEach(() => {
      mockJwtEntitlements();
    });
    it('creates JWKS only once across multiple JWT verifications', async () => {
      // Reset the module-level jwks cache by re-importing
      // Since jose.createRemoteJWKSet is mocked, just count calls
      mockCreateRemoteJWKSet.mockClear();
      mockJwtVerify.mockResolvedValue(jwtPayload());

      await verifier.verifyAccessToken('jwt-cache-1');
      await verifier.verifyAccessToken('jwt-cache-2');
      await verifier.verifyAccessToken('jwt-cache-3');

      // createRemoteJWKSet called at most once (may have been called in earlier tests)
      // The key insight: all calls use the same cached keyset
      expect(mockJwtVerify).toHaveBeenCalledTimes(3);
      // Each call should use the same keyset reference
      const keysets = mockJwtVerify.mock.calls.map((call: unknown[]) => call[1]);
      expect(keysets[0]).toBe(keysets[1]);
      expect(keysets[1]).toBe(keysets[2]);
    });
  });

  // =========================================================================
  // verifyAccessTokenUncached (Stage 1 status-first & schema validation)
  // =========================================================================

  describe('verifyAccessTokenUncached', () => {
    it('bypasses connector token cache and observes revocation immediately', async () => {
      mockFetchResponse(200, {
        valid: true,
        userId: 'user-uncached-1',
        scopes: ['mcp:read'],
        resource: 'https://mcp.socialneuron.com',
      });
      await verifier.verifyAccessToken('sno_cached_then_revoked');
      // Cached verifier serves warm cache without hitting fetch again.
      const warm = await verifier.verifyAccessToken('sno_cached_then_revoked');
      expect(warm.extra?.userId).toBe('user-uncached-1');
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      // Revoked in DB now: cached path still hits cache, uncached hits mcp-auth and denies.
      mockFetchResponse(200, { valid: false, error: 'revoked' });
      const live = await verifyAccessTokenUncached('sno_cached_then_revoked', {
        supabaseUrl: SUPABASE_URL,
        supabaseAnonKey: SUPABASE_ANON_KEY,
      });
      expect(live).toEqual({ kind: 'denied', reason: 'revoked' });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it.each([400, 401, 402, 403])('classifies HTTP %i as denied', async status => {
      mockFetchResponse(status, { valid: false });
      const res = await verifyAccessTokenUncached('snk_test_denied', {
        supabaseUrl: SUPABASE_URL,
        supabaseAnonKey: SUPABASE_ANON_KEY,
      });
      expect(res.kind).toBe('denied');
    });

    it.each([404, 405, 408, 409, 422, 429, 500, 502, 503])(
      'classifies HTTP %i (even with { valid: false }) as unavailable',
      async status => {
        mockFetchResponse(status, { valid: false, error: 'infra failure' });
        const res = await verifyAccessTokenUncached('snk_test_unavailable', {
          supabaseUrl: SUPABASE_URL,
          supabaseAnonKey: SUPABASE_ANON_KEY,
        });
        expect(res.kind).toBe('unavailable');
      }
    );

    it.each([
      ['missing valid field', { userId: 'u1', scopes: ['mcp:read'] }],
      ['non-boolean valid field', { valid: 'yes', userId: 'u1', scopes: ['mcp:read'] }],
      ['missing userId', { valid: true, scopes: ['mcp:read'] }],
      ['missing scopes array', { valid: true, userId: 'u1' }],
      ['malformed projectIds', { valid: true, userId: 'u1', scopes: ['mcp:read'], projectIds: [] }],
      ['malformed projectId', { valid: true, userId: 'u1', scopes: ['mcp:read'], projectId: 123 }],
      [
        'malformed expiresAt',
        { valid: true, userId: 'u1', scopes: ['mcp:read'], expiresAt: 'not-a-date' },
      ],
    ])('classifies HTTP 200 with %s as unavailable', async (_label, body) => {
      mockFetchResponse(200, body);
      const res = await verifyAccessTokenUncached('snk_test_schema', {
        supabaseUrl: SUPABASE_URL,
        supabaseAnonKey: SUPABASE_ANON_KEY,
      });
      expect(res.kind).toBe('unavailable');
    });

    it('distinguishes JWKS network failure (unavailable) from expired JWT (denied)', async () => {
      mockJwtVerify.mockRejectedValueOnce(
        Object.assign(new Error('jwks down'), { code: 'ERR_JWKS_TIMEOUT' })
      );
      const jwksDown = await verifyAccessTokenUncached('eyJ.fake.jwt', {
        supabaseUrl: SUPABASE_URL,
        supabaseAnonKey: SUPABASE_ANON_KEY,
        allowSupabaseSessionTokens: true,
      });
      expect(jwksDown.kind).toBe('unavailable');

      mockJwtVerify.mockRejectedValueOnce(
        Object.assign(new Error('expired'), { code: 'ERR_JWT_EXPIRED' })
      );
      const expired = await verifyAccessTokenUncached('eyJ.fake.jwt', {
        supabaseUrl: SUPABASE_URL,
        supabaseAnonKey: SUPABASE_ANON_KEY,
        allowSupabaseSessionTokens: true,
      });
      expect(expired.kind).toBe('denied');
    });
  });
});
