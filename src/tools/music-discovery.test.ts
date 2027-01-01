import { describe, it, expect, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerAllTools, applyScopeEnforcement } from '../lib/register-tools.js';
import { searchTools } from '../lib/tool-catalog.js';
import { TOOL_SCOPES } from '../auth/scopes.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { registerResources } from '../resources.js';
import { MUSIC_CREDIT_ESTIMATES } from '../lib/creditEstimates.js';

describe('hosted music discovery', () => {
  it.each(['full', 'openai-review'] as const)(
    'lists music with a complete schema in %s',
    async profile => {
      const server = new McpServer({
        name: 'music-discovery',
        version: 'test',
      });
      registerAllTools(server, { skipScreenshots: true, toolProfile: profile });
      const handler = (server as any).server._requestHandlers.get('tools/list');
      const result = await handler({ method: 'tools/list', params: {} }, {});
      const music = result.tools.find((tool: any) => tool.name === 'generate_music');
      expect(music).toBeDefined();
      expect(music.inputSchema.required).toEqual(expect.arrayContaining(['prompt', 'model']));
      expect(music.inputSchema.properties).toHaveProperty('project_id');
      expect(music.inputSchema.properties.model.enum).toContain('suno-v5');
      expect(music.annotations).toMatchObject({
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: true,
      });
      expect(TOOL_SCOPES.generate_music).toBe('mcp:write');
      expect(searchTools('music').map(tool => tool.name)).toContain('generate_music');
    }
  );

  it('rejects a read-only connection before music provider work', async () => {
    vi.mocked(callEdgeFunction).mockClear();
    const server = new McpServer({ name: 'music-scopes', version: 'test' });
    applyScopeEnforcement(server, () => ['mcp:read']);
    registerAllTools(server, { skipScreenshots: true });
    const tool = (server as any)._registeredTools.generate_music;
    expect(tool).toBeDefined();
    const result = await tool.handler({ prompt: 'An instrumental lullaby', model: 'suno-v4' }, {});
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).required_scope).toBe('mcp:write');
    expect(callEdgeFunction).not.toHaveBeenCalled();
  });

  it('lists music models in compact capabilities JSON matching MUSIC_CREDIT_ESTIMATES', async () => {
    const server = new McpServer({ name: 'capabilities-music', version: 'test' });
    registerResources(server);
    const handler = (server as any).server._requestHandlers.get('resources/read');
    const result = await handler(
      { method: 'resources/read', params: { uri: 'socialneuron://docs/capabilities' } },
      {}
    );
    const text = result.contents[0].text as string;
    expect(text).not.toContain('\n  ');
    const capabilities = JSON.parse(text);
    expect(capabilities.ai_models.music).toEqual(Object.keys(MUSIC_CREDIT_ESTIMATES));
  });
});
