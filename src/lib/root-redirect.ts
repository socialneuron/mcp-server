import type { Request, Response } from 'express';

/** Where a browser landing on the bare MCP host is sent. */
export const ROOT_REDIRECT_TARGET = 'https://socialneuron.com/for-developers';

/**
 * Front door for the MCP host: GET/HEAD / returns a permanent redirect to the
 * public developer page instead of a bare 404. Register on the exact path `/`
 * only, so it never shadows /mcp, /v1/*, /.well-known/* or the OAuth routes.
 */
export function rootRedirect(_req: Request, res: Response): void {
  res.redirect(301, ROOT_REDIRECT_TARGET);
}
