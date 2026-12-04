import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerMediaPreviewApp } from './media-preview.js';
import { registerUploadSessionApp } from './upload-session.js';
import { registerContentCalendarApp } from './content-calendar.js';
import { registerAnalyticsPulseApp } from './analytics-pulse.js';

const { readFile } = vi.hoisted(() => ({ readFile: vi.fn() }));
vi.mock('node:fs/promises', () => ({ readFile, default: { readFile } }));

const registrations = [
  ['image', registerMediaPreviewApp],
  ['upload', registerUploadSessionApp],
  ['calendar', registerContentCalendarApp],
  ['analytics', registerAnalyticsPulseApp],
] as const;
const domain = 'https://plugin-ui.example.com';

function register(registerApp: (server: never) => void) {
  const registerResource = vi.fn();
  registerApp({ registerResource, registerTool: vi.fn() } as never);
  return registerResource.mock.calls[0];
}

beforeEach(() =>
  vi.stubEnv(
    'MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN',
    'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com'
  )
);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

for (const [name, registerApp] of registrations) {
  describe(`${name} UI domain`, () => {
    it.each(['bundle', 'fallback', 'unreadable'])(
      'preserves the configured origin and CSP on %s reads',
      async state => {
        vi.stubEnv('MCP_APP_UI_DOMAIN', domain);
        if (state === 'bundle') readFile.mockResolvedValue('<html>existing app</html>');
        else
          readFile.mockRejectedValue(
            Object.assign(new Error('missing'), {
              code: state === 'unreadable' ? 'EACCES' : 'ENOENT',
            })
          );
        const [, , config, handler] = register(registerApp);
        expect(config._meta.ui.domain).toBe(domain);
        const result = await handler();
        expect(result.contents).toHaveLength(1);
        expect(result.contents[0]._meta.ui.domain).toBe(domain);
        expect(result.contents[0]._meta.ui.csp).toEqual(config._meta.ui.csp);
        expect(result.contents[0].mimeType).toBe('text/html;profile=mcp-app');
      }
    );

    it.each(['', '   '])(
      'keeps local development compatible without a dedicated origin (%#)',
      async value => {
        vi.stubEnv('MCP_APP_UI_DOMAIN', value);
        readFile.mockResolvedValue('<html>existing app</html>');
        const [, , config, handler] = register(registerApp);
        expect(config._meta.ui).not.toHaveProperty('domain');
        expect((await handler()).contents[0]._meta.ui).not.toHaveProperty('domain');
      }
    );

    it.each([
      'http://plugin-ui.example.com',
      'https://plugin-ui.example.com/view',
      'https://plugin-ui.example.com?session=private',
      'https://plugin-ui.example.com#fragment',
      'https://user:' + 'password@plugin-ui.example.com',
      'https://user@plugin-ui.example.com',
      'wss://plugin-ui.example.com',
      String.raw`https://plugin-ui.example.com\view`,
      'https://plugin-ui.example.com/..',
      'not a URL',
    ])('rejects malformed origin configuration without echoing its value (%#)', value => {
      vi.stubEnv('MCP_APP_UI_DOMAIN', value);
      expect(() => register(registerApp)).toThrow(
        'MCP_APP_UI_DOMAIN must be an HTTPS origin without credentials, path, query or fragment'
      );
      try {
        register(registerApp);
      } catch (error) {
        expect(String(error)).not.toContain(value);
      }
    });
  });
}

// Import is also the startup guard: HTTP imports these resources before listening.
it('rejects bad configuration as the resource module loads, before any session', async () => {
  vi.stubEnv('MCP_APP_UI_DOMAIN', 'https://user:' + 'password@plugin-ui.example.com');
  vi.resetModules();
  await expect(import('./ui-metadata.js')).rejects.toThrow(
    'MCP_APP_UI_DOMAIN must be an HTTPS origin without credentials, path, query or fragment'
  );
});

it.each([
  'https://plugin-ui.example.com/',
  '   https://plugin-ui.example.com   ',
  'HTTPS://PLUGIN-UI.EXAMPLE.COM:443',
])('normalizes valid origin configuration (%#)', async value => {
  vi.stubEnv('MCP_APP_UI_DOMAIN', value);
  readFile.mockResolvedValue('<html>existing app</html>');
  const [, , config, handler] = register(registerMediaPreviewApp);
  expect(config._meta.ui.domain).toBe(domain);
  expect((await handler()).contents[0]._meta.ui.domain).toBe(domain);
});
