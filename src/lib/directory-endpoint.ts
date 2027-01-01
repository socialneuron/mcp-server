import type { RequestHandler, Response } from 'express';

/**
 * A second address for the same server, offered to Claude's directory.
 *
 * The directory accepts a URL and no custom headers, so the path itself fixes
 * the tool profile. Requests are routed to the /mcp handlers with the address
 * recorded; every credential, session and challenge is then tied to it.
 * Off unless MCP_DIRECTORY_ENDPOINT is "true": the path is then a plain 404.
 */
export const DIRECTORY_MCP_PATH = '/directory/mcp';
export const DIRECTORY_METADATA_PATH = `/.well-known/oauth-protected-resource${DIRECTORY_MCP_PATH}`;

/**
 * What the directory's tools need, and all that a sign-in for it can grant. Keep
 * in step with DIRECTORY_CONNECTOR_SCOPES on the sign-in service.
 */
export const DIRECTORY_SCOPES = ['mcp:read', 'mcp:write', 'mcp:distribute'];

export type McpAddress = 'main' | 'directory';

export function directoryEndpointEnabled(env: Record<string, string | undefined>): boolean {
  return env.MCP_DIRECTORY_ENDPOINT === 'true';
}

export function directoryResourceUrl(mcpServerUrl: string): string {
  return `${new URL(mcpServerUrl).origin}${DIRECTORY_MCP_PATH}`;
}

export function mcpAddress(res: Pick<Response, 'locals'>): McpAddress {
  return res.locals.mcpAddress === 'directory' ? 'directory' : 'main';
}

export function createDirectoryRouter(enabled: boolean): RequestHandler {
  return (req, res, next) => {
    if (enabled && (req.path === DIRECTORY_MCP_PATH || req.path === `${DIRECTORY_MCP_PATH}/`)) {
      res.locals.mcpAddress = 'directory';
      const query = req.url.indexOf('?');
      req.url = `/mcp${query === -1 ? '' : req.url.slice(query)}`;
    }
    next();
  };
}

/** Where the metadata of a called resource lives; undefined means the main address. */
export function metadataPathForResource(resource: string | undefined): string | undefined {
  return resource?.endsWith(DIRECTORY_MCP_PATH) ? DIRECTORY_METADATA_PATH : undefined;
}
