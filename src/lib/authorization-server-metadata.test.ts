import { describe, expect, it, vi } from 'vitest';
import { createOAuthProvider } from './oauth-provider.js';
import {
  buildAuthorizationServerMetadata,
  issuerMatchesResourceOrigin,
  normalizeIssuerUrl,
  resolveConsistentIssuer,
} from './authorization-server-metadata.js';

const provider = createOAuthProvider({
  supabaseUrl: 'https://test.supabase.co',
  supabaseAnonKey: 'test-anon-key',
  appBaseUrl: 'https://www.socialneuron.com',
});

function build(
  env: Record<string, string | undefined> = {},
  issuerUrl = 'https://mcp.socialneuron.com',
  resourceUrl = 'https://mcp.socialneuron.com/mcp'
) {
  return buildAuthorizationServerMetadata({
    provider,
    issuerUrl,
    resourceUrl,
    serviceDocumentationUrl: 'https://socialneuron.com/for-developers',
    scopesSupported: ['mcp:full', 'mcp:read'],
    logoUri: 'https://socialneuron.com/logo-icon.png',
    env,
  });
}

describe('buildAuthorizationServerMetadata', () => {
  it('advertises the issuer without the trailing slash the SDK serialises', () => {
    // createOAuthMetadata emits issuer.href, i.e. 'https://mcp.socialneuron.com/'.
    // RFC 9207 clients compare `iss` to this value by simple string comparison.
    expect(build().issuer).toBe('https://mcp.socialneuron.com');
    expect(build({}, 'https://mcp.socialneuron.com/').issuer).toBe('https://mcp.socialneuron.com');
  });

  it('does not advertise RFC 9207 support unless OAUTH_ISS_PARAMETER_ADVERTISED is exactly "true"', () => {
    expect(build()).not.toHaveProperty('authorization_response_iss_parameter_supported');
    for (const value of ['1', 'TRUE', 'yes', 'false', '']) {
      expect(build({ OAUTH_ISS_PARAMETER_ADVERTISED: value }), value).not.toHaveProperty(
        'authorization_response_iss_parameter_supported'
      );
    }
  });

  it('advertises RFC 9207 support when OAUTH_ISS_PARAMETER_ADVERTISED is "true"', () => {
    expect(
      build({ OAUTH_ISS_PARAMETER_ADVERTISED: 'true' })
        .authorization_response_iss_parameter_supported
    ).toBe(true);
  });

  // The consent page sends `iss` = the origin of the MCP resource URL. If the
  // server's issuer differed, success and denial responses would carry a
  // different issuer from the one advertised, and RFC 9207 clients (ChatGPT,
  // and any other client that checks once it is advertised) would reject
  // every one. Fail safe: do not advertise.
  it('never advertises RFC 9207 when the issuer is not the MCP resource origin', () => {
    expect(
      build(
        { OAUTH_ISS_PARAMETER_ADVERTISED: 'true' },
        'https://auth.example.com',
        'https://mcp.socialneuron.com/mcp'
      )
    ).not.toHaveProperty('authorization_response_iss_parameter_supported');
    expect(
      build(
        { OAUTH_ISS_PARAMETER_ADVERTISED: 'true' },
        'http://localhost:8787',
        'https://mcp.socialneuron.com/mcp'
      )
    ).not.toHaveProperty('authorization_response_iss_parameter_supported');
  });

  it('keeps the SDK endpoints and the connector logo', () => {
    expect(build({ OAUTH_ISS_PARAMETER_ADVERTISED: 'true' })).toMatchObject({
      authorization_endpoint: 'https://mcp.socialneuron.com/authorize',
      token_endpoint: 'https://mcp.socialneuron.com/token',
      registration_endpoint: 'https://mcp.socialneuron.com/register',
      revocation_endpoint: 'https://mcp.socialneuron.com/revoke',
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      scopes_supported: ['mcp:full', 'mcp:read'],
      service_documentation: 'https://socialneuron.com/for-developers',
      logo_uri: 'https://socialneuron.com/logo-icon.png',
    });
  });
});

// RFC 9207 §2.4: a client must check a present `iss` even when the server does
// not advertise support. The consent page always sends the MCP resource origin,
// so the server's issuer has to be that origin, not merely un-advertised.
describe('resolveConsistentIssuer', () => {
  const resource = 'https://mcp.socialneuron.com/mcp';

  it('keeps an issuer that already is the resource origin (trailing slash normalised)', () => {
    const warn = vi.fn();
    expect(resolveConsistentIssuer('https://mcp.socialneuron.com/', resource, warn)).toBe(
      'https://mcp.socialneuron.com'
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('replaces a configured issuer that disagrees with the resource origin, loudly', () => {
    const warn = vi.fn();
    expect(resolveConsistentIssuer('https://auth.example.com', resource, warn)).toBe(
      'https://mcp.socialneuron.com'
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('https://auth.example.com');
  });

  it('leaves loopback and unparsable resource URLs alone', () => {
    const warn = vi.fn();
    expect(
      resolveConsistentIssuer('http://localhost:8787', 'http://localhost:8787/mcp', warn)
    ).toBe('http://localhost:8787');
    expect(
      resolveConsistentIssuer('https://www.socialneuron.com', 'http://127.0.0.1:3001/mcp', warn)
    ).toBe('https://www.socialneuron.com');
    expect(resolveConsistentIssuer('https://mcp.socialneuron.com', 'not a url', warn)).toBe(
      'https://mcp.socialneuron.com'
    );
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('issuerMatchesResourceOrigin', () => {
  it('compares the normalised issuer with the resource URL origin', () => {
    expect(
      issuerMatchesResourceOrigin(
        'https://mcp.socialneuron.com/',
        'https://mcp.socialneuron.com/mcp'
      )
    ).toBe(true);
    expect(
      issuerMatchesResourceOrigin('https://auth.example.com', 'https://mcp.socialneuron.com/mcp')
    ).toBe(false);
    expect(issuerMatchesResourceOrigin('https://mcp.socialneuron.com', 'not a url')).toBe(false);
  });
});

describe('normalizeIssuerUrl', () => {
  it('strips trailing slashes and leaves a bare origin alone', () => {
    expect(normalizeIssuerUrl('https://mcp.socialneuron.com/')).toBe(
      'https://mcp.socialneuron.com'
    );
    expect(normalizeIssuerUrl('https://mcp.socialneuron.com//')).toBe(
      'https://mcp.socialneuron.com'
    );
    expect(normalizeIssuerUrl('https://mcp.socialneuron.com')).toBe('https://mcp.socialneuron.com');
  });
});
