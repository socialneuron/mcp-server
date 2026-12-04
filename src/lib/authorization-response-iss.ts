/**
 * RFC 9207 — authorization server issuer identification.
 *
 * Every authorization response (success and error) must carry `iss`, the
 * authorization server's issuer identifier, so a client can detect mix-up
 * attacks. ChatGPT only uses its stable redirect URI when the server
 * advertises `authorization_response_iss_parameter_supported` and returns
 * `iss` on every authorization response; otherwise it falls back to a
 * per-app callback.
 *
 * This server emits authorization responses in two places:
 *   - the SDK's /authorize handler, for error redirects (`res.redirect(302, …)`
 *     with `error`, including errors thrown by our provider's `authorize`);
 *   - the web consent page, for the success (`code`) and denial redirects —
 *     it appends `iss` itself.
 * The SDK exposes no hook to add parameters to its error redirect, so the
 * middleware below wraps `res.redirect` for the authorization endpoint only.
 *
 * `iss` is added unconditionally: RFC 6749 §4.1.2 requires clients to ignore
 * unrecognised response parameters. Only the metadata advertisement is
 * gated (see authorization-server-metadata.ts).
 */
import type { RequestHandler, Response } from 'express';

/**
 * Paths Express routes to the SDK authorization handler. Express matches mount
 * paths case-insensitively and tolerates a trailing slash, so mirror that.
 */
const AUTHORIZATION_ENDPOINT_PATH = /^\/authorize\/?$/i;

/**
 * Append `iss` to an authorization response redirect. A location is an
 * authorization response only if it carries `code` or `error`; anything else
 * (e.g. the redirect to the consent page) and any unparsable or relative
 * location is returned unchanged.
 */
export function withIssParameter(location: string, issuer: string): string {
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return location;
  }
  if (!url.searchParams.has('code') && !url.searchParams.has('error')) {
    return location;
  }
  url.searchParams.set('iss', issuer);
  return url.href;
}

/**
 * Express middleware that adds `iss` to every authorization response the
 * downstream /authorize handler redirects with. Mount it before the SDK auth
 * router. Handles both `res.redirect(url)` and `res.redirect(status, url)`.
 */
export function createAuthorizationResponseIssMiddleware(issuer: string): RequestHandler {
  return (req, res, next) => {
    if (!AUTHORIZATION_ENDPOINT_PATH.test(req.path)) {
      next();
      return;
    }
    const redirect = res.redirect.bind(res) as (...args: unknown[]) => void;
    res.redirect = ((...args: unknown[]) =>
      redirect(
        ...args.map(arg => (typeof arg === 'string' ? withIssParameter(arg, issuer) : arg))
      )) as Response['redirect'];
    next();
  };
}
