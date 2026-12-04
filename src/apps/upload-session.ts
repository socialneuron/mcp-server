import { appUiMetadata } from './ui-metadata.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const UPLOAD_SESSION_APP_URI = 'ui://upload-session/v1/mcp-app.html';
const mimeType = 'text/html;profile=mcp-app';
const csp = {
  connectDomains: ['https://media.socialneuron.com'],
  resourceDomains: [],
  frameDomains: [],
};
export function registerUploadSessionApp(server: McpServer): void {
  const resourceMeta = appUiMetadata(csp);
  server.registerResource(
    UPLOAD_SESSION_APP_URI,
    UPLOAD_SESSION_APP_URI,
    {
      mimeType,
      description:
        'Upload requested files directly to Social Neuron without sending file bytes through chat.',
      _meta: resourceMeta,
    },
    async () => {
      const moduleDir = path.dirname(fileURLToPath(import.meta.url));
      const candidates = [
        path.join(moduleDir, 'apps/upload-session/mcp-app.html'),
        path.resolve(moduleDir, '../../dist/apps/upload-session/mcp-app.html'),
        path.resolve(process.cwd(), 'dist/apps/upload-session/mcp-app.html'),
      ];
      let text =
        '<!doctype html><html lang="en"><body><h1>Upload view unavailable</h1><p>Open the upload_url returned by request_upload_session in your browser.</p></body></html>';
      for (const candidate of candidates) {
        try {
          text = await readFile(candidate, 'utf8');
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') break;
        }
      }
      return {
        contents: [{ uri: UPLOAD_SESSION_APP_URI, mimeType, text, _meta: resourceMeta }],
      };
    }
  );
}
