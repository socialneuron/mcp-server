/**
 * RFC 9207 `iss` on authorization responses.
 *
 * ChatGPT only uses its stable, allowlisted redirect URI when the authorization
 * server advertises `authorization_response_iss_parameter_supported` AND returns
 * `iss` on every authorization response, success and error alike. The SDK's
 * /authorize handler sends its error responses with `res.redirect` and offers no
 * hook for extra parameters, so the middleware under test wraps `res.redirect`
 * for the authorization endpoint only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { createOAuthProvider } from './oauth-provider.js';
import {
  createAuthorizationResponseIssMiddleware,
  withIssParameter,
} from './authorization-response-iss.js';

const ISSUER = 'https://mcp.socialneuron.com';
const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const CONSENT_URL =
  'https://www.socialneuron.com/mcp/authorize?oauth_mode=true&client_id=c1&state=s1' +
  `&code_challenge=abc&redirect_uri=${encodeURIComponent(CHATGPT_REDIRECT)}`;

describe('withIssParameter', () => {
  it('leaves the consent-page redirect untouched — it is not an authorization response', () => {
    // code_challenge must not be mistaken for code.
    expect(withIssParameter(CONSENT_URL, ISSUER)).toBe(CONSENT_URL);
  });

  it('adds iss to an error response and keeps error and state', () => {
    const out = new URL(
      withIssParameter(
        `${CHATGPT_REDIRECT}?error=invalid_target&error_description=bad+resource&state=s1`,
        ISSUER
      )
    );
    expect(out.origin + out.pathname).toBe(CHATGPT_REDIRECT);
    expect(out.searchParams.get('error')).toBe('invalid_target');
    expect(out.searchParams.get('error_description')).toBe('bad resource');
    expect(out.searchParams.get('state')).toBe('s1');
    expect(out.searchParams.getAll('iss')).toEqual([ISSUER]);
  });

  it('adds iss to a success response carrying a code', () => {
    const out = new URL(withIssParameter(`${CHATGPT_REDIRECT}?code=abc123&state=s1`, ISSUER));
    expect(out.searchParams.get('code')).toBe('abc123');
    expect(out.searchParams.get('state')).toBe('s1');
    expect(out.searchParams.get('iss')).toBe(ISSUER);
  });

  it('adds iss on a private-use-scheme callback (native clients)', () => {
    const out = new URL(
      withIssParameter(
        'cursor://anysphere.cursor-mcp/oauth/callback?error=access_denied&state=s1',
        ISSUER
      )
    );
    expect(out.protocol).toBe('cursor:');
    expect(out.searchParams.get('error')).toBe('access_denied');
    expect(out.searchParams.get('iss')).toBe(ISSUER);
  });

  it('returns an unparsable location unchanged', () => {
    expect(withIssParameter('not a url?error=x', ISSUER)).toBe('not a url?error=x');
    expect(withIssParameter('/relative?error=x', ISSUER)).toBe('/relative?error=x');
  });
});

describe('createAuthorizationResponseIssMiddleware', () => {
  function run(path: string) {
    const original = vi.fn();
    const res = { redirect: original } as unknown as Response;
    const next = vi.fn();
    createAuthorizationResponseIssMiddleware(ISSUER)(
      { path } as Request,
      res,
      next as unknown as NextFunction
    );
    return { res, original, next };
  }

  it('adds iss through the SDK error-redirect signature res.redirect(status, url)', () => {
    const { res, original, next } = run('/authorize');
    expect(next).toHaveBeenCalledTimes(1);

    res.redirect(302, `${CHATGPT_REDIRECT}?error=invalid_target&state=s1`);

    expect(original).toHaveBeenCalledTimes(1);
    const [status, location] = original.mock.calls[0];
    expect(status).toBe(302);
    const url = new URL(location as string);
    expect(url.searchParams.get('error')).toBe('invalid_target');
    expect(url.searchParams.get('state')).toBe('s1');
    expect(url.searchParams.get('iss')).toBe(ISSUER);
  });

  it('adds iss through the single-argument signature res.redirect(url)', () => {
    const { res, original } = run('/authorize');

    res.redirect(`${CHATGPT_REDIRECT}?error=server_error&state=s1`);

    expect(original).toHaveBeenCalledTimes(1);
    expect(original.mock.calls[0]).toHaveLength(1);
    expect(new URL(original.mock.calls[0][0] as string).searchParams.get('iss')).toBe(ISSUER);
  });

  it('passes the consent-page redirect through unchanged', () => {
    const { res, original } = run('/authorize');

    res.redirect(CONSENT_URL);

    expect(original).toHaveBeenCalledWith(CONSENT_URL);
  });

  it('covers the path variants Express routes to the authorization endpoint', () => {
    for (const path of ['/authorize/', '/Authorize']) {
      const { res, original } = run(path);
      expect(res.redirect, path).not.toBe(original);
    }
  });

  it('does not touch redirects on any other path', () => {
    for (const path of [
      '/token',
      '/register',
      '/revoke',
      '/mcp',
      '/mcp/authorize',
      '/.well-known/oauth-authorization-server',
    ]) {
      const { res, original, next } = run(path);
      expect(res.redirect, path).toBe(original);
      expect(next, path).toHaveBeenCalledTimes(1);
    }
  });
});

// Wire level: the real SDK authorization handler behind the middleware, the way
// http.ts mounts them, so the assertion is on the Location header a client sees.
describe('GET /authorize wire contract', () => {
  const RESOURCE = 'https://mcp.socialneuron.com/mcp';
  const CLIENT_ID = 'iss-wire-test-client';
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const provider = createOAuthProvider({
      supabaseUrl: 'https://test.supabase.co',
      supabaseAnonKey: 'test-anon-key',
      appBaseUrl: 'https://www.socialneuron.com',
      resource: RESOURCE,
    });
    await provider.clientsStore.registerClient!({
      client_id: CLIENT_ID,
      client_name: 'ChatGPT',
      redirect_uris: [CHATGPT_REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    } as OAuthClientInformationFull);

    const app = express();
    app.use(createAuthorizationResponseIssMiddleware(ISSUER));
    app.use(mcpAuthRouter({ provider, issuerUrl: new URL(ISSUER), scopesSupported: ['mcp:read'] }));
    server = app.listen(0);
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  async function authorize(overrides: Record<string, string | undefined>) {
    const params = new URLSearchParams();
    const all: Record<string, string | undefined> = {
      client_id: CLIENT_ID,
      redirect_uri: CHATGPT_REDIRECT,
      response_type: 'code',
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
      state: 'wire-state',
      resource: RESOURCE,
      ...overrides,
    };
    for (const [key, value] of Object.entries(all)) {
      if (value !== undefined) params.set(key, value);
    }
    const res = await fetch(`${baseUrl}/authorize?${params.toString()}`, { redirect: 'manual' });
    return { status: res.status, location: new URL(res.headers.get('location') ?? 'about:blank') };
  }

  it('adds iss when the provider rejects the request (invalid_target error redirect)', async () => {
    const { status, location } = await authorize({ resource: undefined });

    expect(status).toBe(302);
    expect(location.origin + location.pathname).toBe(CHATGPT_REDIRECT);
    expect(location.searchParams.get('error')).toBe('invalid_target');
    expect(location.searchParams.get('state')).toBe('wire-state');
    expect(location.searchParams.get('iss')).toBe(ISSUER);
  });

  it("adds iss to the SDK's own parameter-validation error redirect", async () => {
    const { status, location } = await authorize({ code_challenge_method: 'plain' });

    expect(status).toBe(302);
    expect(location.origin + location.pathname).toBe(CHATGPT_REDIRECT);
    expect(location.searchParams.get('error')).toBe('invalid_request');
    expect(location.searchParams.get('iss')).toBe(ISSUER);
  });

  it('sends a valid request to the consent page without iss', async () => {
    const { status, location } = await authorize({});

    expect(status).toBe(302);
    expect(location.origin + location.pathname).toBe('https://www.socialneuron.com/mcp/authorize');
    expect(location.searchParams.get('redirect_uri')).toBe(CHATGPT_REDIRECT);
    expect(location.searchParams.has('iss')).toBe(false);
  });
});
