/**
 * OAuth 2.0 Authorization Server Metadata (RFC 8414) served at
 * /.well-known/oauth-authorization-server.
 *
 * Built on the SDK's createOAuthMetadata, with three deliberate differences:
 *   - `issuer` carries no trailing slash. The SDK serialises it as
 *     `issuerUrl.href` ('https://host/'), which differs from the
 *     authorization server URL in the protected-resource metadata and from the
 *     `iss` sent on authorization responses. RFC 9207 clients compare `iss` to
 *     this value by simple string comparison.
 *   - `logo_uri`, which clients use to render the connector icon during the
 *     grant flow (not part of RFC 8414; the SDK has no option for it).
 *   - `authorization_response_iss_parameter_supported` (RFC 9207), advertised
 *     only when OAUTH_ISS_PARAMETER_ADVERTISED is exactly "true" AND the issuer
 *     equals the MCP resource URL's origin. `iss` itself is always sent (see
 *     authorization-response-iss.ts); the advertisement is what makes clients
 *     require it.
 *
 * Why the origin check: the web consent page cannot read the server's config,
 * so it sends `iss` = the origin of its MCP resource URL (which must already
 * equal this server's resource URL, or no client can link). If the issuer were
 * configured differently, success and denial responses would carry a different
 * issuer from the one advertised and RFC 9207 clients would reject every one,
 * so a mismatch fails safe by not advertising.
 */
import { createOAuthMetadata } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';

export const ISS_PARAMETER_ADVERTISED_ENV = 'OAUTH_ISS_PARAMETER_ADVERTISED';

export type AuthorizationServerMetadata = OAuthMetadata & {
  logo_uri: string;
  authorization_response_iss_parameter_supported?: true;
};

/** Issuer identifiers are compared as strings; never carry a trailing slash. */
export function normalizeIssuerUrl(issuerUrl: string): string {
  return issuerUrl.replace(/\/+$/, '');
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * The issuer this server must use. The web consent page sends `iss` = the
 * origin of its MCP resource URL, which already has to equal this server's
 * resource URL or no client can link. RFC 9207 §2.4 has clients validate a
 * present `iss` whether or not support is advertised, so any other issuer would
 * make every consent-page response fail. A configured issuer that disagrees is
 * therefore replaced by the resource origin, with a warning. Loopback and
 * unparsable resource URLs (local development, or a production fallback that
 * cannot link anyway) keep the configured issuer.
 */
export function resolveConsistentIssuer(
  configuredIssuer: string,
  resourceUrl: string,
  warn: (message: string) => void = console.warn
): string {
  const issuer = normalizeIssuerUrl(configuredIssuer);
  let resource: URL;
  try {
    resource = new URL(resourceUrl);
  } catch {
    return issuer;
  }
  if (LOOPBACK_HOSTS.has(resource.hostname) || issuer === resource.origin) return issuer;
  warn(
    `[oauth] issuer ${issuer} is not the MCP resource origin ${resource.origin}; using ` +
      `${resource.origin} so metadata and every authorization response carry one issuer (RFC 9207).`
  );
  return resource.origin;
}

/** True when the (normalised) issuer is exactly the MCP resource URL's origin. */
export function issuerMatchesResourceOrigin(issuerUrl: string, resourceUrl: string): boolean {
  try {
    return normalizeIssuerUrl(issuerUrl) === new URL(resourceUrl).origin;
  } catch {
    return false;
  }
}

export function buildAuthorizationServerMetadata(options: {
  provider: OAuthServerProvider;
  issuerUrl: string;
  /** The MCP resource URL; its origin is the issuer the consent page sends. */
  resourceUrl: string;
  serviceDocumentationUrl: string;
  scopesSupported: string[];
  logoUri: string;
  env: Record<string, string | undefined>;
}): AuthorizationServerMetadata {
  const issuer = normalizeIssuerUrl(options.issuerUrl);
  const metadata = createOAuthMetadata({
    provider: options.provider,
    issuerUrl: new URL(issuer),
    serviceDocumentationUrl: new URL(options.serviceDocumentationUrl),
    scopesSupported: options.scopesSupported,
  });
  return {
    ...metadata,
    issuer,
    logo_uri: options.logoUri,
    ...(options.env[ISS_PARAMETER_ADVERTISED_ENV] === 'true' &&
    issuerMatchesResourceOrigin(issuer, options.resourceUrl)
      ? { authorization_response_iss_parameter_supported: true as const }
      : {}),
  };
}
