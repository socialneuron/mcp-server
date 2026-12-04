import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMockServer } from '../test-setup.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { applyScopeEnforcement, wrapToolWithScanner } from '../lib/register-tools.js';
import { MEDIA_PREVIEW_URI, registerMediaPreviewApp } from '../apps/media-preview.js';
import { registerMediaTools } from './media.js';

const SIGNED_URL = `https://${'a'.repeat(32)}.r2.cloudflarestorage.com/media/sample.png?X-Amz-Signature=${'b'.repeat(64)}`;
const mockEdge = vi.mocked(callEdgeFunction);
const fetchMock = vi.fn<typeof fetch>();
let handler: NonNullable<ReturnType<ReturnType<typeof createMockServer>['getHandler']>>;

function signed(url = SIGNED_URL, key = 'owned/sample.png') {
  mockEdge.mockResolvedValueOnce({
    data: { signedUrl: url, key, expiresIn: 3600, expiresAt: '2026-10-23T03:00:00.000Z' },
    error: null,
  });
}
function register(appsAvailable = true) {
  const server = createMockServer();
  registerMediaTools(server as never, { appsAvailable });
  handler = server.getHandler('get_media_url')!;
  return server;
}
async function preview() {
  return handler({ r2_key: 'owned/sample.png', include_preview: true, response_format: 'json' });
}
beforeEach(() => {
  vi.clearAllMocks();
  mockEdge.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('MCP_MEDIA_PREVIEW_APP_ENABLED', 'true');
  vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', new URL(SIGNED_URL).origin);
  register();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('stored image preview contract', () => {
  it('provides structured view data after ownership signing without fetching image bytes', async () => {
    signed();
    const result = await preview();
    expect(result.structuredContent).toMatchObject({
      signed_url: SIGNED_URL,
      r2_key: 'owned/sample.png',
      expires_at: '2026-10-23T03:00:00.000Z',
      preview: { status: 'available', rendering_verified: false },
    });
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    expect(result.content).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockEdge).toHaveBeenCalledExactlyOnceWith(
      'get-signed-url',
      { r2Key: 'owned/sample.png', operation: 'get' },
      { timeoutMs: 10_000 }
    );
  });

  it('accepts a bucket-prefixed R2 URL returned by the ownership signer', async () => {
    const bucketUrl = SIGNED_URL.replace('https://', 'https://review-media.');
    vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', new URL(bucketUrl).origin);
    register();
    signed(bucketUrl);
    const result = await preview();
    expect(result.structuredContent.preview.status).toBe('available');
    expect(result.structuredContent.signed_url).toBe(bucketUrl);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps URL-only requests out of the image view and explains asset retention', async () => {
    signed();
    const result = await handler({ r2_key: 'owned/sample.png' });
    expect(result.structuredContent.preview.status).toBe('not_requested');
    expect(result.content[0].text).toContain('does not delete the stored media');
    expect(result.content[0].text).toContain('does not confirm that a host rendered');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([undefined, 'false'])(
    'ships disabled without an enabled rollout flag (%s)',
    async flag => {
      vi.stubEnv('MCP_MEDIA_PREVIEW_APP_ENABLED', flag);
      const server = register();
      signed();
      expect((await preview()).structuredContent.preview).toMatchObject({
        status: 'unavailable',
        reason: 'disabled',
      });
      const config = server.registerTool.mock.calls.find(call => call[0] === 'get_media_url')?.[1];
      expect(config?._meta).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('does not advertise an app for a transport without apps', async () => {
    const server = register(false);
    signed();
    expect((await preview()).structuredContent.preview.status).toBe('unavailable');
    expect(
      server.registerTool.mock.calls.find(call => call[0] === 'get_media_url')?.[1]._meta
    ).toBeUndefined();
  });

  it('does not supply view data after ownership signing is refused', async () => {
    mockEdge.mockResolvedValueOnce({ data: null, error: 'Access denied' });
    const result = await preview();
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    'https://example.com/image.png',
    SIGNED_URL.replace('.com/', '.com.evil.test/'),
    SIGNED_URL.replace('https://', 'https://nested.bucket.'),
    SIGNED_URL.replace('https://', 'https://-bucket.'),
    SIGNED_URL + '#fragment',
    'http://127.0.0.1/image.png',
    SIGNED_URL.replace('.com/', '.com:8443/'),
    SIGNED_URL.replace('https://', 'https://user:password@'),
  ])('does not authorize the view to load an unexpected signing destination', async url => {
    signed(url);
    expect((await preview()).structuredContent.preview).toMatchObject({
      status: 'unavailable',
      reason: 'unsupported_source',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['owned/movie.mp4', 'owned/vector.svg', 'owned/unknown'])(
    'does not authorize a non-raster asset (%s)',
    async key => {
      signed(SIGNED_URL, key);
      expect((await preview()).structuredContent.preview.status).toBe('unavailable');
    }
  );

  it('never authorizes a temporary provider fallback for the view', async () => {
    mockEdge.mockResolvedValueOnce({ data: null, error: 'No durable media' });
    mockEdge.mockResolvedValueOnce({
      data: {
        success: true,
        job: { status: 'completed', result_url: 'https://provider.example/image.png' },
      },
      error: null,
    });
    const result = await handler({
      job_id: '11111111-1111-4111-8111-111111111111',
      include_preview: true,
      response_format: 'json',
    });
    expect(result.structuredContent).toMatchObject({
      ephemeral: true,
      r2_key: null,
      preview: { status: 'unavailable', reason: 'storage_pending' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([SIGNED_URL, SIGNED_URL.replace('https://', 'https://review-media.')])(
    'keeps the entire structured result subject to the existing scanner (%s)',
    async url => {
      vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', new URL(url).origin);
      register();
      signed(url);
      const result = await preview();
      result.content.push({ type: 'text', text: 'Contact fixture.person@example.com' });
      const sanitized = await wrapToolWithScanner('get_media_url', async () => result)({});
      expect(sanitized.isError).toBe(false);
      expect(sanitized.structuredContent.preview.status).toBe('available');
      expect(sanitized.structuredContent.signed_url).toBe(url);
      expect(JSON.stringify(sanitized)).not.toContain('fixture.person@example.com');
    }
  );

  it('delivers app metadata and structured data through a read-scoped MCP session', async () => {
    signed();
    const server = new McpServer({ name: 'media-preview-fixture', version: '1.0.0' });
    applyScopeEnforcement(server, () => ['mcp:read']);
    registerMediaTools(server, { appsAvailable: true });
    const client = new Client({ name: 'preview-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const tool = (await client.listTools()).tools.find(tool => tool.name === 'get_media_url');
      expect(tool?._meta).toMatchObject({
        'ui/resourceUri': MEDIA_PREVIEW_URI,
        ui: { resourceUri: MEDIA_PREVIEW_URI },
      });
      const result = await client.callTool({
        name: 'get_media_url',
        arguments: { r2_key: 'owned/sample.png', include_preview: true },
      });
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        preview: { status: 'available', rendering_verified: false },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('exact media preview resource origin', () => {
  it.each([undefined, '', '   '])(
    'keeps signing usable but fails preview closed without an origin (%#)',
    async value => {
      vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', value);
      register();
      signed();
      expect((await preview()).structuredContent).toMatchObject({
        signed_url: SIGNED_URL,
        preview: { status: 'unavailable', reason: 'unconfigured' },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it.each([
    SIGNED_URL.replace('a'.repeat(32), 'c'.repeat(32)),
    SIGNED_URL.replace('https://', 'https://another-bucket.'),
  ])(
    'rejects an independently valid but unconfigured R2 origin on initial and refresh calls (%#)',
    async otherUrl => {
      signed(otherUrl);
      expect((await preview()).structuredContent.preview).toMatchObject({
        status: 'unavailable',
        reason: 'unsupported_source',
      });
      signed();
      expect((await preview()).structuredContent.preview.status).toBe('available');
      signed(otherUrl);
      expect((await preview()).structuredContent.preview.status).toBe('unavailable');
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('preserves ownership signing for URL-only requests on another stored origin', async () => {
    const otherUrl = SIGNED_URL.replace('a'.repeat(32), 'c'.repeat(32));
    signed(otherUrl);
    const result = await handler({ r2_key: 'owned/sample.png', include_preview: false });
    expect(result.structuredContent).toMatchObject({
      signed_url: otherUrl,
      preview: { status: 'not_requested' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retains the registration origin for the life of a session', async () => {
    vi.stubEnv(
      'MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN',
      new URL(SIGNED_URL.replace('a'.repeat(32), 'c'.repeat(32))).origin
    );
    signed();
    expect((await preview()).structuredContent.preview.status).toBe('available');
  });
});

it('keeps the unconfigured preview explicit and URL signing usable over MCP', async () => {
  vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', undefined);
  signed();
  const server = new McpServer({ name: 'unconfigured-preview-fixture', version: '1.0.0' });
  applyScopeEnforcement(server, () => ['mcp:read']);
  registerMediaTools(server, { appsAvailable: true });
  registerMediaPreviewApp(server);
  const client = new Client({ name: 'unconfigured-preview-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    expect(
      (await client.listTools()).tools.find(t => t.name === 'get_media_url')?._meta
    ).toMatchObject({
      ui: { resourceUri: MEDIA_PREVIEW_URI },
    });
    expect((await client.listResources()).resources.some(r => r.uri === MEDIA_PREVIEW_URI)).toBe(
      true
    );
    const resource = await client.readResource({ uri: MEDIA_PREVIEW_URI });
    expect(resource.contents[0]._meta).toMatchObject({
      ui: { csp: { resourceDomains: [], connectDomains: [], frameDomains: [] } },
    });
    const response = await client.callTool({
      name: 'get_media_url',
      arguments: { r2_key: 'owned/sample.png', include_preview: true },
    });
    expect(response.isError).toBe(false);
    expect(response.structuredContent).toMatchObject({
      signed_url: SIGNED_URL,
      preview: { status: 'unavailable', reason: 'unconfigured' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.close();
  }
});
