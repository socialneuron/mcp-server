import { appUiMetadata } from './ui-metadata.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MEDIA_PREVIEW_URI = 'ui://media-preview/v1/mcp-app.html';
const mimeType = 'text/html;profile=mcp-app';
/** Exact deployment-owned origin; never infer a CSP allowlist from a tool result. */
export function readMediaPreviewResourceOrigin(): string | undefined {
  const configured = process.env.MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN?.trim();
  if (!configured) return undefined;
  // The view supports only our R2 signer, including bucket-prefixed R2 hosts.
  // Match the raw origin too: URL parsing alone normalizes ports and dot paths.
  if (
    !/^https:\/\/(?:[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.)?[a-f0-9]{32}\.r2\.cloudflarestorage\.com\/?$/i.test(
      configured
    )
  ) {
    throw new Error(
      'MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN must be one exact HTTPS R2 origin without credentials, port, path, query, fragment or wildcard'
    );
  }
  return new URL(configured).origin;
}

// Imported before the HTTP listener starts, as with the UI-domain guard.
// Bad enabled configuration must not leave health green but every session broken.
if (process.env.MCP_MEDIA_PREVIEW_APP_ENABLED === 'true' && !readMediaPreviewResourceOrigin()) {
  console.warn(
    'MCP image previews are enabled without MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN; previews are unavailable, while URL signing remains enabled.'
  );
}

export function registerMediaPreviewApp(server: McpServer): void {
  const origin = readMediaPreviewResourceOrigin();
  const resourceMeta = appUiMetadata({
    resourceDomains: origin ? [origin] : [],
    connectDomains: [],
    frameDomains: [],
  });
  server.registerResource(
    MEDIA_PREVIEW_URI,
    MEDIA_PREVIEW_URI,
    {
      mimeType,
      description: 'Preview a requested existing image and renew its temporary access link.',
      _meta: resourceMeta,
    },
    async () => {
      const moduleDir = path.dirname(fileURLToPath(import.meta.url));
      const candidates = [
        path.join(moduleDir, 'apps/media-preview/mcp-app.html'),
        path.resolve(moduleDir, '../../dist/apps/media-preview/mcp-app.html'),
        path.resolve(process.cwd(), 'dist/apps/media-preview/mcp-app.html'),
      ];
      let text =
        '<!doctype html><html lang="en"><body><h1>Image preview unavailable</h1><p>Use the existing-image link returned in chat. A fresh link does not prove this host can display the image.</p></body></html>';
      for (const candidate of candidates) {
        try {
          text = await readFile(candidate, 'utf8');
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') break;
        }
      }
      return { contents: [{ uri: MEDIA_PREVIEW_URI, mimeType, text, _meta: resourceMeta }] };
    }
  );
}
