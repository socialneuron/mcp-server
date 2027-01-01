import { appFolders, studioResourceUri } from './studio.js';
import { appUiMetadata, type AppUiOptions } from './ui-metadata.js';
import { PREVIEW_ORIGIN, privateImagesEnabled } from '../lib/private-image.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MEDIA_PREVIEW_URI = 'ui://media-preview/v1/mcp-app.html';
// Hosts cache the HTML and its CSP by resource URI. A private-image session
// must never reuse the R2-only card (or vice versa on rollback).
export function mediaPreviewUri(origin: string | undefined) {
  return studioResourceUri(
    origin && privateImagesEnabled() ? 'ui://media-preview/v2/mcp-app.html' : MEDIA_PREVIEW_URI
  );
}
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

export function registerMediaPreviewApp(server: McpServer, options?: AppUiOptions): void {
  registerStudioResource(server, 'media-preview', options);
}

/** Generation only reads status and, on explicit request, previews the finished media.
 * Give it its own cache identity but the same restricted image policy as Media Preview. */
export function registerGenerationProgressApp(server: McpServer, options?: AppUiOptions): string {
  return registerStudioResource(server, 'generation-progress', options);
}

function registerStudioResource(
  server: McpServer,
  view: 'media-preview' | 'generation-progress',
  options?: AppUiOptions
): string {
  const origin = readMediaPreviewResourceOrigin();
  const mediaUri = mediaPreviewUri(origin);
  const progress = view === 'generation-progress';
  const privateSession = !!origin && privateImagesEnabled();
  const uri = progress
    ? 'ui://generation-progress/' + (privateSession ? 'v2' : 'v1') + '/mcp-app.html'
    : mediaUri;
  const resourceMeta = appUiMetadata(
    {
      resourceDomains: origin ? [origin, ...(privateSession ? [PREVIEW_ORIGIN] : [])] : [],
      connectDomains: [],
      frameDomains: [],
    },
    options
  );
  server.registerResource(
    uri,
    uri,
    {
      mimeType,
      description: progress
        ? 'Follow a generation job and preview its finished media.'
        : 'Preview an image and renew its temporary access link.',
      _meta: resourceMeta,
    },
    async () => {
      const moduleDir = path.dirname(fileURLToPath(import.meta.url));
      const candidates = (progress ? ['studio'] : appFolders('media-preview')).flatMap(app => [
        path.join(moduleDir, `apps/${app}/mcp-app.html`),
        path.resolve(moduleDir, `../../dist/apps/${app}/mcp-app.html`),
        path.resolve(process.cwd(), `dist/apps/${app}/mcp-app.html`),
      ]);
      let text = progress
        ? '<!doctype html><html lang="en"><body><h1>Check the job in chat</h1><p>Ask for the status of the existing job. Do not restart it.</p></body></html>'
        : '<!doctype html><html lang="en"><body><h1>Image preview unavailable</h1><p>Use the image link returned in chat. A fresh link does not prove this host can display the image.</p></body></html>';
      for (const candidate of candidates) {
        try {
          text = await readFile(candidate, 'utf8');
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') break;
        }
      }
      return { contents: [{ uri, mimeType, text, _meta: resourceMeta }] };
    }
  );
  return uri;
}
