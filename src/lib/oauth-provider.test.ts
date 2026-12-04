import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import express from 'express';
import { request as httpRequest } from 'node:http';
import { revocationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/revoke.js';
import { MAX_CONNECTOR_ACCESS_TTL_SECONDS, createOAuthProvider } from './oauth-provider.js';
import { getSupabaseClient } from './supabase.js';
import { encryptClientSecret } from './secret-encryption.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  OAuthError,
  ServerError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';

// Mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const TEST_OPTIONS = {
  supabaseUrl: 'https://test.supabase.co',
  supabaseAnonKey: 'test-anon-key',
  appBaseUrl: 'https://www.socialneuron.com',
};

function makeClient(
  overrides: Partial<OAuthClientInformationFull> = {}
): OAuthClientInformationFull {
  return {
    client_id: 'test-client-123',
    client_name: 'Test Client',
    redirect_uris: ['http://localhost:6274/oauth/callback'],
    grant_types: ['authorization_code'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...overrides,
  } as OAuthClientInformationFull;
}

function makeSupabaseQuery(result: Record<string, unknown>) {
  const chain: Record<string, ReturnType<typeof vi.fn> | unknown> = {};
  for (const method of ['delete', 'lt', 'select', 'insert', 'update', 'eq', 'maybeSingle']) {
    chain[method] = vi.fn().mockReturnValue(chain);
  }
  chain.then = (resolve: (value: typeof result) => unknown) => Promise.resolve(resolve(result));
  chain.catch = vi.fn().mockReturnValue(chain);
  chain.finally = vi.fn().mockReturnValue(chain);
  return chain;
}

describe('createOAuthProvider', () => {
  const originalAllowAnyHttpsRedirect = process.env.MCP_ALLOW_ANY_HTTPS_REDIRECT;
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    mockFetch.mockReset();
  });

  afterEach(() => {
    if (originalAllowAnyHttpsRedirect === undefined) {
      delete process.env.MCP_ALLOW_ANY_HTTPS_REDIRECT;
    } else {
      process.env.MCP_ALLOW_ANY_HTTPS_REDIRECT = originalAllowAnyHttpsRedirect;
    }
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  describe('clientsStore', () => {
    it('registers and retrieves a client', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient();

      const registered = await provider.clientsStore.registerClient!(client);
      expect(registered.client_id).toBe('test-client-123');

      const retrieved = await provider.clientsStore.getClient!('test-client-123');
      expect(retrieved?.client_name).toBe('Test Client');
    });

    it('returns undefined for unknown client', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const retrieved = await provider.clientsStore.getClient!('nonexistent');
      expect(retrieved).toBeUndefined();
    });

    it('rejects and deletes a persisted client with a disallowed redirect URI', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const selectQuery = makeSupabaseQuery({
        data: {
          client_id: 'legacy-client',
          client_secret: '',
          client_secret_expires_at: 0,
          client_id_issued_at: 1,
          redirect_uris: ['https://attacker.example.com/oauth/callback'],
          client_name: 'Legacy Client',
          metadata: {},
        },
        error: null,
      });
      const deleteQuery = makeSupabaseQuery({ data: null, error: null });
      const from = vi.fn().mockReturnValueOnce(selectQuery).mockReturnValueOnce(deleteQuery);
      vi.mocked(getSupabaseClient).mockReturnValueOnce({ from } as never);

      await expect(provider.clientsStore.getClient!('legacy-client')).resolves.toBeUndefined();
      expect(deleteQuery.delete).toHaveBeenCalledTimes(1);
      expect(deleteQuery.eq).toHaveBeenCalledWith('client_id', 'legacy-client');
    });

    it('invokes .then() on last_used_at update so PostgrestBuilder executes', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const selectQuery = makeSupabaseQuery({
        data: {
          client_id: 'valid-db-client',
          client_secret: '',
          client_secret_expires_at: 0,
          client_id_issued_at: 1,
          redirect_uris: ['http://localhost:6274/oauth/callback'],
          client_name: 'Valid DB Client',
          metadata: {},
        },
        error: null,
      });
      const updateQuery = makeSupabaseQuery({ data: null, error: null });
      const thenSpy = vi.spyOn(updateQuery, 'then');
      const from = vi.fn().mockReturnValueOnce(selectQuery).mockReturnValueOnce(updateQuery);
      vi.mocked(getSupabaseClient).mockReturnValueOnce({ from } as never);

      const client = await provider.clientsStore.getClient!('valid-db-client');
      expect(client?.client_id).toBe('valid-db-client');
      expect(updateQuery.update).toHaveBeenCalledTimes(1);
      expect(updateQuery.eq).toHaveBeenCalledWith('client_id', 'valid-db-client');
      expect(thenSpy).toHaveBeenCalledTimes(1);
      expect(typeof thenSpy.mock.calls[0]?.[1]).toBe('function');
    });

    it('revalidates cached clients when the environment becomes production', async () => {
      process.env.MCP_ALLOW_ANY_HTTPS_REDIRECT = 'true';
      process.env.NODE_ENV = 'development';
      const provider = createOAuthProvider(TEST_OPTIONS);
      await provider.clientsStore.registerClient!(
        makeClient({ redirect_uris: ['https://staging.example/oauth/callback'] })
      );

      process.env.NODE_ENV = 'production';
      await expect(provider.clientsStore.getClient!('test-client-123')).resolves.toBeUndefined();
    });

    it('allows allowlisted HTTPS redirect URIs (e.g. smithery.ai)', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient({
        redirect_uris: ['https://smithery.ai/callback'],
      });

      const registered = await provider.clientsStore.registerClient!(client);
      expect(registered.client_id).toBe('test-client-123');
    });

    it('allows the Cursor (Grok Bot) custom-scheme redirect URI', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient({
        redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback'],
      });

      const registered = await provider.clientsStore.registerClient!(client);
      expect(registered.client_id).toBe('test-client-123');
    });

    it('allows the Cursor cloud agents HTTPS redirect URI', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient({
        redirect_uris: ['https://www.cursor.com/agents/mcp/oauth/callback'],
      });

      const registered = await provider.clientsStore.registerClient!(client);
      expect(registered.client_id).toBe('test-client-123');
    });

    it('rejects a lookalike cursor.com path or subdomain', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      for (const uri of [
        'https://www.cursor.com/agents/mcp/oauth/callback/extra',
        'https://evil.cursor.com.attacker.example/agents/mcp/oauth/callback',
        'https://cursor.com/agents/mcp/oauth/callback',
      ]) {
        await expect(
          provider.clientsStore.registerClient!(makeClient({ redirect_uris: [uri] }))
        ).rejects.toThrow('Redirect URI not allowed');
      }
    });

    it('rejects a lookalike cursor-scheme redirect URI', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient({
        redirect_uris: ['cursor://evil.example/oauth/callback'],
      });

      await expect(provider.clientsStore.registerClient!(client)).rejects.toThrow(
        'Redirect URI not allowed'
      );
    });

    it('rejects arbitrary (non-allowlisted) HTTPS redirect URIs', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient({
        redirect_uris: ['https://attacker.example.com/oauth/callback'],
      });

      await expect(provider.clientsStore.registerClient!(client)).rejects.toThrow(
        'Redirect URI not allowed'
      );
    });

    it('allows exact ChatGPT connector callbacks', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      for (const uri of [
        'https://chatgpt.com/connector_platform_oauth_redirect',
        'https://chatgpt.com/connector/oauth/social-neuron',
      ]) {
        const registered = await provider.clientsStore.registerClient!(
          makeClient({ redirect_uris: [uri] })
        );
        expect(registered.client_id).toBe('test-client-123');
      }
    });

    it('rejects ChatGPT callbacks with an unexpected path or query string', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      for (const uri of [
        'https://chatgpt.com/connector/oauth/attacker',
        'https://chatgpt.com/connector_platform_oauth_redirect?next=https://evil.example',
      ]) {
        await expect(
          provider.clientsStore.registerClient!(makeClient({ redirect_uris: [uri] }))
        ).rejects.toThrow('Redirect URI not allowed');
      }
    });

    it('allows Claude.ai redirect URIs', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient({
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      });

      const registered = await provider.clientsStore.registerClient!(client);
      expect(registered.client_id).toBe('test-client-123');
    });

    it('allows localhost on any port', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient({
        redirect_uris: ['http://localhost:9999/oauth/callback'],
      });

      const registered = await provider.clientsStore.registerClient!(client);
      expect(registered.client_id).toBe('test-client-123');
    });

    it('allows Codex loopback callback path on any port', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient({
        redirect_uris: ['http://127.0.0.1:53920/callback'],
      });

      const registered = await provider.clientsStore.registerClient!(client);
      expect(registered.client_id).toBe('test-client-123');
    });

    it('rejects HTTPS localhost (not an allowlisted or http-loopback callback)', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient({
        redirect_uris: ['https://localhost:6274/oauth/callback'],
      });

      await expect(provider.clientsStore.registerClient!(client)).rejects.toThrow(
        'Redirect URI not allowed'
      );
    });

    it('rejects oversized dynamic client metadata before persistence', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient({
        client_name: 'a'.repeat(513),
      });

      await expect(provider.clientsStore.registerClient!(client)).rejects.toThrow(
        'client_name exceeds 512 bytes'
      );
    });

    it('rejects excessive redirect URIs before persistence', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      // Use valid http-loopback callbacks (distinct ports) so each URI passes the
      // per-URI allowlist check and the registration fails on the count bound.
      const client = makeClient({
        redirect_uris: Array.from(
          { length: 11 },
          (_, index) => `http://localhost:${10000 + index}/oauth/callback`
        ),
      });

      await expect(provider.clientsStore.registerClient!(client)).rejects.toThrow(
        'redirect_uris exceeds 10 entries'
      );
    });

    it('rejects oversized extension metadata before persistence', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient({
        software_statement: 's'.repeat(9000),
      } as Partial<OAuthClientInformationFull>);

      await expect(provider.clientsStore.registerClient!(client)).rejects.toThrow(
        'client metadata exceeds 8192 bytes'
      );
    });

    it('refuses durable registration when the persistent store is at capacity', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const pruneQuery = makeSupabaseQuery({ data: null, error: null });
      const countQuery = makeSupabaseQuery({ data: null, error: null, count: 5000 });
      const from = vi.fn().mockReturnValueOnce(pruneQuery).mockReturnValueOnce(countQuery);
      vi.mocked(getSupabaseClient).mockReturnValueOnce({ from } as never);

      await expect(provider.clientsStore.registerClient!(makeClient())).rejects.toThrow(
        'OAuth client registration capacity reached; retry later'
      );
      expect(from).toHaveBeenCalledTimes(2);
    });
  });

  describe('authorize', () => {
    it('redirects to consent page with OAuth params', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient();
      const redirectFn = vi.fn();
      const res = { redirect: redirectFn } as unknown as import('express').Response;

      await provider.authorize(
        client,
        {
          state: 'test-state-123',
          codeChallenge: 'test-challenge',
          redirectUri: 'http://localhost:6274/oauth/callback',
          scopes: ['mcp:read', 'mcp:write'],
        },
        res
      );

      expect(redirectFn).toHaveBeenCalledTimes(1);
      const url = new URL(redirectFn.mock.calls[0][0]);
      expect(url.origin).toBe('https://www.socialneuron.com');
      expect(url.pathname).toBe('/mcp/authorize');
      expect(url.searchParams.get('oauth_mode')).toBe('true');
      expect(url.searchParams.get('client_id')).toBe('test-client-123');
      expect(url.searchParams.get('client_name')).toBe('Test Client');
      expect(url.searchParams.get('state')).toBe('test-state-123');
      expect(url.searchParams.get('code_challenge')).toBe('test-challenge');
      expect(url.searchParams.get('scope')).toBe('mcp:read mcp:write');
      expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:6274/oauth/callback');
    });
  });

  describe('challengeForAuthorizationCode', () => {
    it('throws because local PKCE is disabled', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient();

      await expect(provider.challengeForAuthorizationCode(client, 'some-code')).rejects.toThrow(
        'Local PKCE validation is disabled'
      );
    });
  });

  describe('exchangeAuthorizationCode', () => {
    it('requires code_verifier', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient();

      await expect(provider.exchangeAuthorizationCode(client, 'auth-code')).rejects.toThrow(
        'code_verifier is required'
      );
    });

    it('exchanges code for access token via mcp-auth EF', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient();

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          access_token: 'snk_test_fake_token', // gitleaks:allow (test fixture)
          scopes: ['mcp:read'],
          expires_in: 7776000,
        }),
      });

      const tokens = await provider.exchangeAuthorizationCode(
        client,
        'auth-code-state',
        'test-verifier',
        'http://localhost:6274/oauth/callback'
      );

      expect(tokens.access_token).toBe('snk_test_fake_token'); // gitleaks:allow (test fixture)
      expect(tokens.token_type).toBe('bearer');
      expect(tokens.expires_in).toBe(7776000);
      expect(tokens.scope).toBe('mcp:read');

      // Verify the EF was called correctly
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, opts] = mockFetch.mock.calls[0];
      expect(url).toBe('https://test.supabase.co/functions/v1/mcp-auth?action=exchange-key');
      expect(opts.method).toBe('POST');
      expect(opts.headers.apikey).toBe(TEST_OPTIONS.supabaseAnonKey);
      expect(opts.headers.Authorization).toBeUndefined();
      const body = JSON.parse(opts.body);
      expect(body.code_verifier).toBe('test-verifier');
      expect(body.authorization_code).toBe('auth-code-state');
      expect(body.return_token).toBe(true);
      expect(body.client_id).toBe(client.client_id);
      expect(body.redirect_uri).toBe('http://localhost:6274/oauth/callback');
    });

    it('throws on EF error response', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient();

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 403,
        json: async () => ({ error: 'PKCE verification failed' }),
      });

      await expect(
        provider.exchangeAuthorizationCode(client, 'bad-code', 'bad-verifier')
      ).rejects.toThrow('Authorization code exchange failed (HTTP 403)');
    });

    it('throws when no access_token in response', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient();

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await expect(provider.exchangeAuthorizationCode(client, 'code', 'verifier')).rejects.toThrow(
        'No access token returned'
      );
    });

    // The SDK token handler treats redirect_uri as optional, but the consent
    // page always stores one with the exchange and mcp-auth compares it
    // strictly — an omitted value was a 400 mismatch.
    describe('token request without redirect_uri', () => {
      const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';

      async function exchangeBody(client: OAuthClientInformationFull, redirectUri?: string) {
        const provider = createOAuthProvider(TEST_OPTIONS);
        mockFetch.mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            success: true,
            access_token: 'snk_test_fake_token', // gitleaks:allow (test fixture)
            scopes: ['mcp:read'],
            expires_in: 7776000,
          }),
        });
        await provider.exchangeAuthorizationCode(client, 'auth-code', 'verifier', redirectUri);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        return JSON.parse(mockFetch.mock.calls[0][1].body) as Record<string, unknown>;
      }

      it("substitutes the client's single registered redirect URI", async () => {
        const body = await exchangeBody(makeClient({ redirect_uris: [CHATGPT_REDIRECT] }));
        expect(body.redirect_uri).toBe(CHATGPT_REDIRECT);
      });

      it('does not guess when the client registered more than one redirect URI', async () => {
        const body = await exchangeBody(
          makeClient({
            redirect_uris: [CHATGPT_REDIRECT, 'https://chatgpt.com/connector/oauth/social-neuron'],
          })
        );
        expect(body).not.toHaveProperty('redirect_uri');
      });

      it('forwards an explicit redirect_uri unchanged', async () => {
        const body = await exchangeBody(
          makeClient({ redirect_uris: ['http://localhost:6274/oauth/callback'] }),
          'http://localhost:9999/oauth/callback'
        );
        expect(body.redirect_uri).toBe('http://localhost:9999/oauth/callback');
      });
    });
  });

  describe('exchangeRefreshToken', () => {
    it('exchanges refresh token via connector-token endpoint', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient();

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: 'sno_test_refreshed_token',
          refresh_token: 'refresh-next',
          scopes: ['mcp:read'],
          expires_in: 3600,
        }),
      });

      const tokens = await provider.exchangeRefreshToken(
        client,
        'refresh-token',
        ['mcp:read'],
        new URL('https://mcp.socialneuron.com')
      );

      expect(tokens.access_token).toBe('sno_test_refreshed_token');
      expect(tokens.refresh_token).toBe('refresh-next');
      expect(tokens.expires_in).toBe(3600);

      const [url, opts] = mockFetch.mock.calls[0];
      expect(url).toBe(
        'https://test.supabase.co/functions/v1/mcp-auth?action=refresh-connector-token'
      );
      expect(JSON.parse(opts.body)).toEqual({
        client_id: client.client_id,
        refresh_token: 'refresh-token',
        scopes: ['mcp:read'],
        resource: 'https://mcp.socialneuron.com',
      });
    });
  });

  describe('resource-bound production connector tokens', () => {
    const resourceOptions = {
      ...TEST_OPTIONS,
      resource: 'https://mcp.socialneuron.com/mcp',
    };

    it('fails closed when the protected resource is missing or invalid in production', () => {
      process.env.NODE_ENV = 'production';
      expect(() => createOAuthProvider(TEST_OPTIONS)).toThrow('valid HTTPS protected resource');
      expect(() =>
        createOAuthProvider({ ...TEST_OPTIONS, resource: 'http://mcp.socialneuron.com/mcp' })
      ).toThrow('valid HTTPS protected resource');
    });

    it('requires the exact protected resource during authorization', async () => {
      const provider = createOAuthProvider(resourceOptions);
      const res = { redirect: vi.fn() } as unknown as import('express').Response;

      await expect(
        provider.authorize(makeClient(), { state: 'missing-resource' }, res)
      ).rejects.toThrow('configured MCP protected resource');
      await expect(
        provider.authorize(
          makeClient(),
          { state: 'wrong-resource', resource: new URL('https://mcp.socialneuron.com') } as any,
          res
        )
      ).rejects.toThrow('configured MCP protected resource');
    });

    it('rejects legacy keys and undocumented connector scopes', async () => {
      const provider = createOAuthProvider(resourceOptions);
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            access_token: 'snk_test_legacy_oauth_token',
            scopes: ['mcp:read'],
            expires_in: 7_776_000,
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            access_token: 'sno_access_test_connector',
            refresh_token: 'sno_refresh_test_connector',
            scopes: ['mcp:read', 'mcp:internal'],
            expires_in: 3_600,
            resource: resourceOptions.resource,
          }),
        });
      const args = [
        makeClient(),
        'code',
        'verifier',
        'http://localhost:6274/oauth/callback',
        new URL(resourceOptions.resource),
      ] as const;

      await expect(provider.exchangeAuthorizationCode(...args)).rejects.toThrow('legacy API key');
      await expect(provider.exchangeAuthorizationCode(...args)).rejects.toThrow(
        'non-public MCP scope'
      );
    });
  });

  describe('revokeToken', () => {
    it.each([
      [400, 400, 'invalid_request'],
      [404, 400, 'invalid_request'],
      [401, 500, 'server_error'],
      [403, 500, 'server_error'],
      [429, 500, 'server_error'],
      [500, 500, 'server_error'],
    ])(
      'maps upstream %s to HTTP %s %s over HTTP, never echoing upstream text',
      async (status, expectedStatus, expectedError) => {
        const provider = createOAuthProvider(TEST_OPTIONS);
        vi.spyOn(provider.clientsStore, 'getClient').mockResolvedValue(makeClient());
        mockFetch.mockResolvedValueOnce(new Response('private upstream diagnostic', { status }));
        const app = express();
        app.use('/revoke', revocationHandler({ provider, rateLimit: false }));
        const server = app.listen(0, '127.0.0.1');
        await new Promise<void>(resolve => server.once('listening', resolve));
        try {
          const address = server.address() as import('node:net').AddressInfo;
          const response = await new Promise<{ status: number; body: string }>(
            (resolve, reject) => {
              const req = httpRequest(
                {
                  hostname: '127.0.0.1',
                  port: address.port,
                  path: '/revoke',
                  method: 'POST',
                  headers: { 'content-type': 'application/x-www-form-urlencoded' },
                },
                res => {
                  let body = '';
                  res.on('data', chunk => {
                    body += chunk;
                  });
                  res.on('end', () => resolve({ status: res.statusCode!, body }));
                }
              );
              req.on('error', reject);
              req.end(
                new URLSearchParams({
                  client_id: 'test-client-123',
                  token: 'sno_test_fixture',
                }).toString()
              );
            }
          );
          expect(response.status).toBe(expectedStatus);
          expect(JSON.parse(response.body).error).toBe(expectedError);
          expect(response.body).not.toContain('private upstream diagnostic');
        } finally {
          await new Promise<void>((resolve, reject) =>
            server.close(error => (error ? reject(error) : resolve()))
          );
        }
      }
    );

    it('calls revoke-by-token endpoint', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient();

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await provider.revokeToken(client, {
        token: 'snk_test_fake_token',
        token_type_hint: 'access_token',
      } as any); // gitleaks:allow (test fixture)

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, opts] = mockFetch.mock.calls[0];
      expect(url).toBe('https://test.supabase.co/functions/v1/mcp-auth?action=revoke-by-token');
      expect(opts.method).toBe('POST');
      expect(opts.headers.apikey).toBe(TEST_OPTIONS.supabaseAnonKey);
      expect(opts.headers.Authorization).toBeUndefined();
      const body = JSON.parse(opts.body);
      expect(body.token).toBe('snk_test_fake_token'); // gitleaks:allow (test fixture)
    });

    it('uses connector revocation lane for connector tokens', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient();

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await provider.revokeToken(client, {
        token: 'sno_test_fake_token',
        token_type_hint: 'access_token',
      } as any);

      const [url, opts] = mockFetch.mock.calls[0];
      expect(url).toBe(
        'https://test.supabase.co/functions/v1/mcp-auth?action=revoke-connector-token'
      );
      expect(JSON.parse(opts.body)).toMatchObject({
        token: 'sno_test_fake_token',
        client_id: client.client_id,
      });
    });

    it('throws ServerError (HTTP 500 fail-closed via MCP SDK) when revocation backend call fails', async () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      const client = makeClient();

      mockFetch.mockRejectedValueOnce(new Error('Network error'));

      await expect(
        provider.revokeToken(client, {
          token: 'snk_test_fake_token',
          token_type_hint: 'access_token',
        } as any)
      ).rejects.toThrow(ServerError); // gitleaks:allow (test fixture)
    });
  });

  describe('skipLocalPkceValidation', () => {
    it('is true (EF handles PKCE)', () => {
      const provider = createOAuthProvider(TEST_OPTIONS);
      expect(provider.skipLocalPkceValidation).toBe(true);
    });
  });
});

// #2842: envelope encryption of client_secret. Plaintext client_secret stays
// the source of truth during the dual-read window (CONTRACT is a later
// migration); these tests cover the dual-write on registerClient and the
// decrypt-preferring, never-throw read on getClient.
describe('client_secret envelope encryption (#2842)', () => {
  const TEST_ENC_KEY = Buffer.alloc(32, 5).toString('base64');
  const originalPrimaryKey = process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY;
  const originalLegacyKey = process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY_LEGACY;
  // Structurally valid v1: envelope that fails decryption under any real key
  // (garbage ciphertext/tag) — simulates a row whose encryption key has
  // rotated out entirely, with no legacy fallback configured.
  const UNDECRYPTABLE_ENC = `v1:${Buffer.from('x'.repeat(12)).toString('base64')}:${Buffer.from('y'.repeat(32)).toString('base64')}`;

  afterEach(() => {
    if (originalPrimaryKey === undefined) delete process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY;
    else process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY = originalPrimaryKey;
    if (originalLegacyKey === undefined) delete process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY_LEGACY;
    else process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY_LEGACY = originalLegacyKey;
  });

  function expectedKeyId(keyBase64: string): string {
    return crypto
      .createHash('sha256')
      .update(Buffer.from(keyBase64, 'base64'))
      .digest('hex')
      .slice(0, 8);
  }

  it('encrypts client_secret on registration when encryption is enabled', async () => {
    process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY = TEST_ENC_KEY;
    delete process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY_LEGACY;

    const provider = createOAuthProvider(TEST_OPTIONS);
    const pruneQuery = makeSupabaseQuery({ data: null, error: null });
    const countQuery = makeSupabaseQuery({ data: null, error: null, count: 0 });
    const insertQuery = makeSupabaseQuery({ data: null, error: null });
    const from = vi
      .fn()
      .mockReturnValueOnce(pruneQuery)
      .mockReturnValueOnce(countQuery)
      .mockReturnValueOnce(insertQuery);
    vi.mocked(getSupabaseClient).mockReturnValueOnce({ from } as never);

    await provider.clientsStore.registerClient!(
      makeClient({
        client_id: 'confidential-client',
        client_secret: 'super-secret-value',
        token_endpoint_auth_method: 'client_secret_post',
      })
    );

    expect(insertQuery.insert).toHaveBeenCalledTimes(1);
    const row = (insertQuery.insert as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(row.client_secret).toBe('super-secret-value'); // plaintext unchanged (transitional)
    expect(row.client_secret_enc).toMatch(/^v1:/);
    expect(row.client_secret_key_id).toBe(expectedKeyId(TEST_ENC_KEY));
  });

  it('writes a plaintext-only row when encryption is disabled', async () => {
    delete process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY;
    delete process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY_LEGACY;

    const provider = createOAuthProvider(TEST_OPTIONS);
    const pruneQuery = makeSupabaseQuery({ data: null, error: null });
    const countQuery = makeSupabaseQuery({ data: null, error: null, count: 0 });
    const insertQuery = makeSupabaseQuery({ data: null, error: null });
    const from = vi
      .fn()
      .mockReturnValueOnce(pruneQuery)
      .mockReturnValueOnce(countQuery)
      .mockReturnValueOnce(insertQuery);
    vi.mocked(getSupabaseClient).mockReturnValueOnce({ from } as never);

    await provider.clientsStore.registerClient!(
      makeClient({
        client_id: 'confidential-client-2',
        client_secret: 'another-secret',
        token_endpoint_auth_method: 'client_secret_post',
      })
    );

    const row = (insertQuery.insert as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(row.client_secret).toBe('another-secret');
    expect(row.client_secret_enc).toBeUndefined();
    expect(row.client_secret_key_id).toBeUndefined();
  });

  it('prefers client_secret_enc over plaintext on read (decrypts correctly)', async () => {
    process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY = TEST_ENC_KEY;
    delete process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY_LEGACY;

    const provider = createOAuthProvider(TEST_OPTIONS);
    const encrypted = encryptClientSecret('the-real-secret')!;
    const selectQuery = makeSupabaseQuery({
      data: {
        client_id: 'enc-client',
        client_secret: 'stale-plaintext-should-not-be-used',
        client_secret_expires_at: 0,
        client_id_issued_at: 1,
        redirect_uris: ['http://localhost:6274/oauth/callback'],
        client_name: 'Enc Client',
        metadata: {},
        client_secret_enc: encrypted.enc,
        client_secret_key_id: encrypted.keyId,
      },
      error: null,
    });
    const updateQuery = makeSupabaseQuery({ data: null, error: null });
    const from = vi.fn().mockReturnValueOnce(selectQuery).mockReturnValueOnce(updateQuery);
    vi.mocked(getSupabaseClient).mockReturnValueOnce({ from } as never);

    const retrieved = await provider.clientsStore.getClient!('enc-client');
    expect(retrieved?.client_secret).toBe('the-real-secret');
  });

  it('falls back to plaintext when client_secret_enc is null (unbackfilled row)', async () => {
    process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY = TEST_ENC_KEY;
    delete process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY_LEGACY;

    const provider = createOAuthProvider(TEST_OPTIONS);
    const selectQuery = makeSupabaseQuery({
      data: {
        client_id: 'legacy-plaintext-client',
        client_secret: 'legacy-plaintext-secret',
        client_secret_expires_at: 0,
        client_id_issued_at: 1,
        redirect_uris: ['http://localhost:6274/oauth/callback'],
        client_name: 'Legacy Plaintext Client',
        metadata: {},
        client_secret_enc: null,
        client_secret_key_id: null,
      },
      error: null,
    });
    const updateQuery = makeSupabaseQuery({ data: null, error: null });
    const from = vi.fn().mockReturnValueOnce(selectQuery).mockReturnValueOnce(updateQuery);
    vi.mocked(getSupabaseClient).mockReturnValueOnce({ from } as never);

    const retrieved = await provider.clientsStore.getClient!('legacy-plaintext-client');
    expect(retrieved?.client_secret).toBe('legacy-plaintext-secret');
  });

  it('falls back to plaintext when client_secret_enc cannot be decrypted but plaintext is present', async () => {
    process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY = TEST_ENC_KEY;
    delete process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY_LEGACY;

    const provider = createOAuthProvider(TEST_OPTIONS);
    const selectQuery = makeSupabaseQuery({
      data: {
        client_id: 'undecryptable-client',
        client_secret: 'fallback-plaintext-secret',
        client_secret_expires_at: 0,
        client_id_issued_at: 1,
        redirect_uris: ['http://localhost:6274/oauth/callback'],
        client_name: 'Undecryptable Client',
        metadata: {},
        client_secret_enc: UNDECRYPTABLE_ENC,
        client_secret_key_id: 'deadbeef',
      },
      error: null,
    });
    const updateQuery = makeSupabaseQuery({ data: null, error: null });
    const from = vi.fn().mockReturnValueOnce(selectQuery).mockReturnValueOnce(updateQuery);
    vi.mocked(getSupabaseClient).mockReturnValueOnce({ from } as never);

    const retrieved = await provider.clientsStore.getClient!('undecryptable-client');
    expect(retrieved?.client_secret).toBe('fallback-plaintext-secret');
  });

  it('treats decrypt-failure with empty plaintext as client-not-found, never throws', async () => {
    process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY = TEST_ENC_KEY;
    delete process.env.MCP_CLIENT_SECRET_ENCRYPTION_KEY_LEGACY;

    const provider = createOAuthProvider(TEST_OPTIONS);
    const selectQuery = makeSupabaseQuery({
      data: {
        client_id: 'unrecoverable-client',
        client_secret: '',
        client_secret_expires_at: 0,
        client_id_issued_at: 1,
        redirect_uris: ['http://localhost:6274/oauth/callback'],
        client_name: 'Unrecoverable Client',
        metadata: {},
        client_secret_enc: UNDECRYPTABLE_ENC,
        client_secret_key_id: 'deadbeef',
      },
      error: null,
    });
    const from = vi.fn().mockReturnValueOnce(selectQuery);
    vi.mocked(getSupabaseClient).mockReturnValueOnce({ from } as never);

    await expect(provider.clientsStore.getClient!('unrecoverable-client')).resolves.toBeUndefined();
  });
});

// RFC 6749 §5.2: a rejected grant is a 400 `invalid_grant`, never a 500
// `server_error`. The SDK token handler maps any non-OAuthError to 500, which
// tells clients (Cursor / Grok Bot) "transient, retry" — a dead refresh token
// then produces an endless refresh storm and the connector never re-prompts
// for authorization (observed 2026-09-05: /token → 500 for a bogus refresh
// token while mcp-auth returned 401).
describe('token endpoint error mapping (RFC 6749 §5.2)', () => {
  const resourceOptions = {
    ...TEST_OPTIONS,
    resource: 'https://mcp.socialneuron.com/mcp',
  };
  const resource = new URL('https://mcp.socialneuron.com/mcp');
  const DEAD_REFRESH = 'sno_refresh_deadbeefdeadbeef'; // gitleaks:allow (test fixture)

  beforeEach(() => {
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps a rejected refresh token (mcp-auth 401) to invalid_grant, not server_error', async () => {
    const provider = createOAuthProvider(resourceOptions);
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'invalid_grant' }),
    });

    const err = await provider
      .exchangeRefreshToken(makeClient(), DEAD_REFRESH, undefined, resource)
      .then(
        () => undefined,
        (e: unknown) => e
      );

    expect(err).toBeInstanceOf(InvalidGrantError);
    expect((err as OAuthError).errorCode).toBe('invalid_grant');
    expect((err as Error).message).toBe('Refresh token exchange failed (HTTP 401)');
  });

  it.each([400, 401, 403])(
    'maps a rejected authorization code (mcp-auth %i) to invalid_grant',
    async status => {
      const provider = createOAuthProvider(resourceOptions);
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status,
        json: async () => ({ error: 'OAuth client, redirect_uri, or resource mismatch' }),
      });

      const err = await provider
        .exchangeAuthorizationCode(
          makeClient(),
          'bogus-code',
          'verifier',
          'http://localhost:6274/oauth/callback',
          resource
        )
        .then(
          () => undefined,
          (e: unknown) => e
        );

      expect(err).toBeInstanceOf(InvalidGrantError);
      expect((err as Error).message).toBe(`Authorization code exchange failed (HTTP ${status})`);
    }
  );

  it('maps an mcp-auth invalid_scope rejection to invalid_scope', async () => {
    const provider = createOAuthProvider(resourceOptions);
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ error: 'invalid_scope' }),
    });

    const err = await provider
      .exchangeRefreshToken(makeClient(), DEAD_REFRESH, ['mcp:autopilot'], resource)
      .then(
        () => undefined,
        (e: unknown) => e
      );

    expect(err).toBeInstanceOf(InvalidScopeError);
    expect((err as OAuthError).errorCode).toBe('invalid_scope');
  });

  it('keeps mcp-auth rate limiting (429) retryable — never a grant rejection', async () => {
    const provider = createOAuthProvider(resourceOptions);
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 429,
      json: async () => ({ error: 'rate_limited' }),
    });

    const err = await provider
      .exchangeRefreshToken(makeClient(), DEAD_REFRESH, undefined, resource)
      .then(
        () => undefined,
        (e: unknown) => e
      );

    // mcp-auth buckets by caller IP and all connectors share the Railway egress:
    // a 4xx here would tell every other client its credential is dead.
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(OAuthError);
    expect((err as Error).message).toBe('Refresh token exchange failed (HTTP 429)');
  });

  it('keeps an mcp-auth 5xx as a retryable server error (not an OAuthError)', async () => {
    const provider = createOAuthProvider(resourceOptions);
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => {
        throw new Error('not json');
      },
    });

    const err = await provider
      .exchangeRefreshToken(makeClient(), DEAD_REFRESH, undefined, resource)
      .then(
        () => undefined,
        (e: unknown) => e
      );

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(OAuthError);
    expect((err as Error).message).toBe('Refresh token exchange failed (HTTP 502)');
  });

  it.each([
    [
      403,
      'HTML edge page (body not JSON)',
      async () => {
        throw new Error('not json');
      },
    ],
    [
      404,
      'function missing (Supabase envelope, no `error` string)',
      async () => ({ code: 404, message: 'not found' }),
    ],
  ])(
    'keeps a %i without the mcp-auth error envelope retryable (%s)',
    async (status, _label, json) => {
      const provider = createOAuthProvider(resourceOptions);
      mockFetch.mockResolvedValueOnce({ ok: false, status, json });

      const err = await provider
        .exchangeRefreshToken(makeClient(), DEAD_REFRESH, undefined, resource)
        .then(
          () => undefined,
          (e: unknown) => e
        );

      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(OAuthError);
      expect((err as Error).message).toBe(`Refresh token exchange failed (HTTP ${status})`);
    }
  );

  it('bounds the rejection body read so a stalled body cannot hang /token', async () => {
    vi.useFakeTimers();
    try {
      const provider = createOAuthProvider(resourceOptions);
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: () => new Promise<never>(() => undefined), // never settles
      });

      const pending = provider
        .exchangeAuthorizationCode(
          makeClient(),
          'code',
          'verifier',
          'http://localhost:6274/oauth/callback',
          resource
        )
        .then(
          () => undefined,
          (e: unknown) => e
        );
      await vi.advanceTimersByTimeAsync(5_000);
      const err = await pending;

      // No envelope could be read → treated as infrastructure, stays retryable.
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(OAuthError);
      expect((err as Error).message).toBe('Authorization code exchange failed (HTTP 401)');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps mcp-auth\'s transient "Exchange failed" (403, RPC error) retryable on the code path', async () => {
    const provider = createOAuthProvider(resourceOptions);
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: 'Exchange failed' }),
    });

    const err = await provider
      .exchangeAuthorizationCode(
        makeClient(),
        'code',
        'verifier',
        'http://localhost:6274/oauth/callback',
        resource
      )
      .then(
        () => undefined,
        (e: unknown) => e
      );

    // mcp-auth's exchange-key action answers a failed exchange call with the same
    // 403 it uses for a bad code. A DB blip must stay retryable, not send the user
    // back through consent (independent checker, PR #3935).
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(OAuthError);
    expect((err as Error).message).toBe('Authorization code exchange failed (HTTP 403)');
  });

  it.each(['Invalid or expired exchange', 'PKCE verification failed', 'Exchange binding mismatch'])(
    "maps mcp-auth's definitive exchange rejection %j (403, real body stream) to invalid_grant",
    async envelope => {
      const provider = createOAuthProvider(resourceOptions);
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: envelope }), { status: 403 })
      );

      const err = await provider
        .exchangeAuthorizationCode(
          makeClient(),
          'code',
          'verifier',
          'http://localhost:6274/oauth/callback',
          resource
        )
        .then(
          () => undefined,
          (e: unknown) => e
        );

      expect(err).toBeInstanceOf(InvalidGrantError);
      expect((err as Error).message).toBe('Authorization code exchange failed (HTTP 403)');
    }
  );

  it('caps the rejection body read: an oversized body is not an envelope, even if it parses', async () => {
    const provider = createOAuthProvider(resourceOptions);
    // Valid JSON carrying a terminal code, padded past the cap: only the byte cap
    // can turn this into "no envelope".
    const oversized = JSON.stringify({ error: 'invalid_grant', pad: 'x'.repeat(64 * 1024) });
    mockFetch.mockResolvedValueOnce(new Response(oversized, { status: 401 }));

    const err = await provider
      .exchangeRefreshToken(makeClient(), DEAD_REFRESH, undefined, resource)
      .then(
        () => undefined,
        (e: unknown) => e
      );

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(OAuthError);
    expect((err as Error).message).toBe('Refresh token exchange failed (HTTP 401)');
  });

  it('skips the body read entirely when content-length already exceeds the cap', async () => {
    const provider = createOAuthProvider(resourceOptions);
    const json = vi.fn(async () => ({ error: 'invalid_grant' }));
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      headers: new Headers({ 'content-length': '1000000' }),
      json,
    });

    const err = await provider
      .exchangeRefreshToken(makeClient(), DEAD_REFRESH, undefined, resource)
      .then(
        () => undefined,
        (e: unknown) => e
      );

    expect(json).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(OAuthError);
  });

  describe('minted connector-token lifetime (mcp-auth CONNECTOR_ACCESS_TTL_SECONDS = 12 h)', () => {
    const TWELVE_HOURS = 12 * 60 * 60;
    const minted = (expires_in: number) => ({
      ok: true,
      status: 200,
      json: async () => ({
        access_token: 'sno_test_minted_access', // gitleaks:allow (test fixture)
        refresh_token: 'sno_test_minted_refresh', // gitleaks:allow (test fixture)
        scopes: ['mcp:read'],
        resource: 'https://mcp.socialneuron.com/mcp',
        expires_in,
      }),
    });

    it('accepts a 12 h token on code exchange (was rejected → silent 500 since 2026-08-31)', async () => {
      const provider = createOAuthProvider(resourceOptions);
      mockFetch.mockResolvedValueOnce(minted(TWELVE_HOURS));

      const tokens = await provider.exchangeAuthorizationCode(
        makeClient(),
        'code',
        'verifier',
        'http://localhost:6274/oauth/callback',
        resource
      );

      expect(tokens.access_token).toBe('sno_test_minted_access'); // gitleaks:allow (test fixture)
      expect(tokens.expires_in).toBe(TWELVE_HOURS);
    });

    it('accepts a 12 h token on refresh', async () => {
      const provider = createOAuthProvider(resourceOptions);
      mockFetch.mockResolvedValueOnce(minted(TWELVE_HOURS));

      const tokens = await provider.exchangeRefreshToken(
        makeClient(),
        DEAD_REFRESH,
        undefined,
        resource
      );

      expect(tokens.expires_in).toBe(TWELVE_HOURS);
    });

    it.each([
      ['authorization_code', MAX_CONNECTOR_ACCESS_TTL_SECONDS + 1],
      ['refresh_token', MAX_CONNECTOR_ACCESS_TTL_SECONDS + 1],
      ['authorization_code', 0],
      ['refresh_token', Number.NaN],
    ] as const)(
      'still rejects an out-of-range lifetime on %s and logs why (%s)',
      async (grant, expiresIn) => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const provider = createOAuthProvider(resourceOptions);
        mockFetch.mockResolvedValueOnce(minted(expiresIn));

        const err = await (
          grant === 'authorization_code'
            ? provider.exchangeAuthorizationCode(
                makeClient({ client_id: 'cursor-client-2' }),
                'code',
                'verifier',
                'http://localhost:6274/oauth/callback',
                resource
              )
            : provider.exchangeRefreshToken(
                makeClient({ client_id: 'cursor-client-2' }),
                DEAD_REFRESH,
                undefined,
                resource
              )
        ).then(
          () => undefined,
          (e: unknown) => e
        );

        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(/invalid connector-token lifetime/);
        // The rejection is a 500 for the client, so the reason must be in the logs —
        // and the credential must not be.
        const line = error.mock.calls.map(c => c.map(String).join(' ')).join('\n');
        expect(line).toContain('minted-token response rejected');
        expect(line).toContain(grant);
        expect(line).toContain('cursor-client-2');
        expect(line).toContain('invalid connector-token lifetime');
        expect(line).not.toContain('sno_test_minted_access');
      }
    );
  });

  it('rejects a token request without the exact protected resource as invalid_target', async () => {
    const provider = createOAuthProvider(resourceOptions);

    const refreshErr = await provider
      .exchangeRefreshToken(makeClient(), DEAD_REFRESH, undefined, undefined)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(refreshErr).toBeInstanceOf(InvalidTargetError);

    const codeErr = await provider
      .exchangeAuthorizationCode(
        makeClient(),
        'code',
        'verifier',
        'http://localhost:6274/oauth/callback',
        new URL('https://mcp.socialneuron.com')
      )
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(codeErr).toBeInstanceOf(InvalidTargetError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects an authorization request without the exact protected resource as invalid_target', async () => {
    const provider = createOAuthProvider(resourceOptions);
    const res = { redirect: vi.fn() } as unknown as import('express').Response;

    const err = await provider.authorize(makeClient(), { state: 'missing-resource' }, res).then(
      () => undefined,
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(InvalidTargetError);
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it('logs a sanitized rejection (grant, client_id, status, error code) and never the credential', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const provider = createOAuthProvider(resourceOptions);
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'invalid_grant' }),
    });

    await provider
      .exchangeRefreshToken(
        makeClient({ client_id: 'cursor-client-1' }),
        DEAD_REFRESH,
        undefined,
        resource
      )
      .catch(() => undefined);

    expect(warn).toHaveBeenCalledTimes(1);
    const line = warn.mock.calls[0].map(String).join(' ');
    expect(line).toContain('refresh_token');
    expect(line).toContain('cursor-client-1');
    expect(line).toContain('401');
    expect(line).toContain('invalid_grant');
    expect(line).not.toContain(DEAD_REFRESH);
  });
});
