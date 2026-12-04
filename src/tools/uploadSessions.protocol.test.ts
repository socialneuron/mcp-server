import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerUploadSessionTools } from './uploadSessions.js';
import { applyAnnotations } from '../lib/tool-annotations.js';
import { applyScopeEnforcement, registerAllTools } from '../lib/register-tools.js';
import { buildDiscoveryCatalog, __resetDiscoveryCatalogCache } from '../lib/discovery-catalog.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { resolveProjectStrict } from '../lib/supabase.js';

const PROJECT = 'e1741b08-284b-4cc6-989a-c14e25c01a93';
const SESSION = '536f3d93-d99e-4824-bf53-4a8aa1ed2e54';
const SLOT = {
  index: 0,
  label: 'Cover',
  kind: 'image',
  max_bytes: 100000,
  status: 'empty',
  size_bytes: null,
  content_type: null,
};
const edge = vi.mocked(callEdgeFunction);
let client: Client;
let server: McpServer;
async function connect(scopes = ['mcp:full']) {
  server = new McpServer({ name: 'upload-protocol-test', version: '0' });
  applyScopeEnforcement(server, () => scopes);
  registerUploadSessionTools(server);
  applyAnnotations(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'upload-test', version: '0' });
  await Promise.all([client.connect(a), server.connect(b)]);
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveProjectStrict).mockResolvedValue({ projectId: PROJECT });
});
afterEach(async () => {
  await client?.close();
  await server?.close();
});

describe('upload tool protocol contracts', () => {
  it('omits all four upload-session plumbing tools from hosted discovery until Slice 1B', async () => {
    __resetDiscoveryCatalogCache();
    const tools = await buildDiscoveryCatalog();
    for (const name of [
      'request_upload_session',
      'wait_for_upload',
      'create_upload_url',
      'complete_upload_session',
    ]) {
      const tool = tools.find(tool => tool.name === name);
      expect(tool).toBeUndefined();
    }
  });

  it('omits upload-session tools from registerAllTools and only advertises the App URI when its resource is registered', async () => {
    for (const skipApps of [false, true]) {
      const hiddenProbe = new McpServer({ name: 'upload-hidden-test', version: '0' });
      registerAllTools(hiddenProbe, { skipApps });
      const registered = (
        hiddenProbe as unknown as {
          _registeredTools: Record<string, { _meta?: Record<string, unknown> }>;
        }
      )._registeredTools;
      expect(registered.request_upload_session).toBeUndefined();
      await hiddenProbe.close();

      const probe = new McpServer({ name: 'upload-surface-test', version: '0' });
      registerUploadSessionTools(probe, { appsAvailable: !skipApps });
      const tool = (
        probe as unknown as {
          _registeredTools: Record<string, { _meta?: Record<string, unknown> }>;
        }
      )._registeredTools.request_upload_session;
      expect(tool._meta?.['ui/resourceUri']).toBe(
        skipApps ? undefined : 'ui://upload-session/v1/mcp-app.html'
      );
      await probe.close();
    }
  });

  it('transports validated structured output, safe annotations and the browser link', async () => {
    await connect();
    const list = await client.listTools();
    const request = list.tools.find(tool => tool.name === 'request_upload_session')!;
    expect(request.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(list.tools.find(tool => tool.name === 'wait_for_upload')!.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(request.outputSchema).toBeDefined();
    edge.mockResolvedValueOnce({
      data: {
        session_id: SESSION,
        project_id: PROJECT,
        status: 'open',
        expires_at: '2026-10-06T12:20:00.000Z',
        slots: [SLOT],
        upload_url: 'https://socialneuron.com/upload-session/' + SESSION,
      },
      error: null,
    });
    const result = await client.callTool({
      name: 'request_upload_session',
      arguments: { slots: [{ label: 'Cover', kind: 'image' }] },
    });
    expect(result.isError, JSON.stringify(result)).toBe(false);
    expect(result.structuredContent).toMatchObject({ session_id: SESSION, slots: [SLOT] });
    expect(JSON.parse((result.content as Array<{ text: string }>)[0].text)).toEqual(
      result.structuredContent
    );
  });

  it.each([
    { slots: [] },
    { slots: Array.from({ length: 11 }, () => ({ label: 'Cover', kind: 'image' })) },
    { slots: [{ label: 'Cover', kind: 'image' }], ttl_minutes: 31 },
    { slots: [{ label: 'Cover', kind: 'image', max_bytes: -1 }] },
    { slots: [{ label: 'Cover', kind: 'image' }], ttl_minutes: 1.5 },
  ])('rejects invalid creation input before touching the backend (%j)', async args => {
    await connect();
    expect(
      (await client.callTool({ name: 'request_upload_session', arguments: args })).isError
    ).toBe(true);
    expect(edge).not.toHaveBeenCalled();
  });

  it('refuses write tools with read-only authority before backend invocation', async () => {
    await connect(['mcp:read']);
    for (const [name, args] of [
      ['request_upload_session', { slots: [{ label: 'Cover', kind: 'image' }] }],
      [
        'create_upload_url',
        { session_id: SESSION, slot_index: 0, content_type: 'image/png', size_bytes: 500 },
      ],
      ['complete_upload_session', { session_id: SESSION, slot_index: 0, attempt_id: PROJECT }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('mcp:write');
    }
    expect(edge).not.toHaveBeenCalled();
  });
});
