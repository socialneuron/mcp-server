/**
 * Wire-level contract for the /token endpoint (RFC 6749 §5.2).
 *
 * Drives the real SDK `mcpAuthRouter` over HTTP with the production provider
 * and a stubbed mcp-auth Edge Function, so the assertion is on what an MCP
 * client (Claude, Cursor, Grok Bot) actually receives — not on a thrown class.
 *
 * Regression: 2026-09-05 a bogus refresh token produced `500 server_error`
 * (clients retried forever and never re-prompted for authorization).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { createOAuthProvider } from './oauth-provider.js';

const realFetch = globalThis.fetch;
const efFetch = vi.fn();
const SUPABASE_URL = 'https://test.supabase.co';
const RESOURCE = 'https://mcp.socialneuron.com/mcp';
const CLIENT_ID = 'cursor-wire-test-client';

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  // Route only the mcp-auth Edge Function calls to the stub; everything else
  // (our own loopback server) uses the real fetch.
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return new URL(url).origin === SUPABASE_URL ? efFetch(url, init) : realFetch(input, init);
  });

  const provider = createOAuthProvider({
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: 'test-anon-key',
    appBaseUrl: 'https://www.socialneuron.com',
    resource: RESOURCE,
  });
  await provider.clientsStore.registerClient!({
    client_id: CLIENT_ID,
    client_name: 'Cursor',
    redirect_uris: ['http://localhost:8787/callback'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  } as OAuthClientInformationFull);

  const app = express();
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL('https://mcp.socialneuron.com'),
      scopesSupported: ['mcp:read', 'mcp:write'],
    })
  );
  server = app.listen(0);
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  efFetch.mockReset();
});

async function postToken(form: Record<string, string>) {
  const res = await realFetch(`${baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  return {
    status: res.status,
    body: (await res.json()) as { error?: string; access_token?: string; expires_in?: number },
  };
}

describe('POST /token wire contract', () => {
  it('answers 400 invalid_grant when mcp-auth rejects a refresh token', async () => {
    efFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'invalid_grant' }),
    });

    const { status, body } = await postToken({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: 'sno_refresh_wiretestdeadbeef', // gitleaks:allow (test fixture)
      resource: RESOURCE,
    });

    expect(status).toBe(400);
    expect(body.error).toBe('invalid_grant');
  });

  it('answers 400 invalid_grant when mcp-auth rejects an authorization code', async () => {
    efFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ error: 'OAuth client, redirect_uri, or resource mismatch' }),
    });

    const { status, body } = await postToken({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      code: 'bogus-code',
      code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      redirect_uri: 'http://localhost:8787/callback',
      resource: RESOURCE,
    });

    expect(status).toBe(400);
    expect(body.error).toBe('invalid_grant');
  });

  it('keeps 500 server_error when mcp-auth answers a transient "Exchange failed" (403) on code exchange', async () => {
    efFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: 'Exchange failed' }),
    });

    const { status, body } = await postToken({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      code: 'bogus-code',
      code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      redirect_uri: 'http://localhost:8787/callback',
      resource: RESOURCE,
    });

    // mcp-auth uses this envelope for a failed RPC call (transient), so the client
    // must keep the code and retry rather than restart authorization.
    expect(status).toBe(500);
    expect(body.error).toBe('server_error');
  });

  // Regression: mcp-auth issues 12 h connector access tokens (its
  // CONNECTOR_ACCESS_TTL_SECONDS, raised from 1 h on 2026-08-31 for agent-fleet
  // clients). The provider capped accepted lifetimes at 1 h, so every OAuth
  // login since then minted a token server-side and then answered the client
  // with 500 server_error — "authorization didn't finish" — with nothing logged.
  const CONNECTOR_ACCESS_TTL_SECONDS = 12 * 60 * 60;
  const mintedPair = {
    access_token: 'sno_wire_access_deadbeef', // gitleaks:allow (test fixture)
    refresh_token: 'sno_refresh_wire_deadbeef', // gitleaks:allow (test fixture)
    scopes: ['mcp:read'],
    resource: RESOURCE,
    expires_in: CONNECTOR_ACCESS_TTL_SECONDS,
  };

  it('answers 200 with the tokens when mcp-auth mints a 12 h connector token on code exchange', async () => {
    efFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => mintedPair });

    const { status, body } = await postToken({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      code: 'wire-code',
      code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      redirect_uri: 'http://localhost:8787/callback',
      resource: RESOURCE,
    });

    expect(status).toBe(200);
    expect(body).toMatchObject({
      access_token: mintedPair.access_token,
      refresh_token: mintedPair.refresh_token,
      token_type: 'bearer',
      expires_in: CONNECTOR_ACCESS_TTL_SECONDS,
    });
  });

  it('answers 200 with the tokens when mcp-auth rotates to a 12 h connector token on refresh', async () => {
    efFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => mintedPair });

    const { status, body } = await postToken({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: 'sno_refresh_wire_previous', // gitleaks:allow (test fixture)
      resource: RESOURCE,
    });

    expect(status).toBe(200);
    expect(body).toMatchObject({
      access_token: mintedPair.access_token,
      expires_in: CONNECTOR_ACCESS_TTL_SECONDS,
    });
  });

  it('keeps 500 server_error when mcp-auth itself fails (retryable)', async () => {
    efFetch.mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => {
        throw new Error('not json');
      },
    });

    const { status, body } = await postToken({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: 'sno_refresh_wiretestdeadbeef', // gitleaks:allow (test fixture)
      resource: RESOURCE,
    });

    expect(status).toBe(500);
    expect(body.error).toBe('server_error');
  });
});
