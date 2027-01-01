import { describe, it, expect, beforeEach } from 'vitest';
import { createMockServer, type MockServer } from '../test-setup.js';
import { registerDiscoveryTools } from './discovery.js';
import { requestContext } from '../lib/request-context.js';

describe('search_tools', () => {
  let server: MockServer;

  beforeEach(() => {
    server = createMockServer();
    registerDiscoveryTools(server as any);
  });

  it('is registered', () => {
    expect(server.getHandler('search_tools')).toBeDefined();
  });

  it('registers ChatGPT-compatible search and fetch tools', () => {
    expect(server.getHandler('search')).toBeDefined();
    expect(server.getHandler('fetch')).toBeDefined();
  });

  it('search returns structuredContent with citation URLs', async () => {
    const result = await server.getHandler('search')!({ query: 'ChatGPT connector' });
    expect(result.structuredContent.results.length).toBeGreaterThan(0);
    expect(result.structuredContent.results[0]).toHaveProperty('id');
    expect(result.structuredContent.results[0]).toHaveProperty('title');
    expect(result.structuredContent.results[0]).toHaveProperty('url');
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  });

  it('fetch returns one structured public knowledge document by id', async () => {
    const result = await server.getHandler('fetch')!({ id: 'privacy-security' });
    expect(result.structuredContent).toMatchObject({
      id: 'privacy-security',
      title: 'Connector Security and Data Minimization',
      url: expect.stringContaining('socialneuron.com'),
    });
    expect(result.structuredContent.text).toContain('not private account content');
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  });

  it('returns all tools at summary detail level by default', async () => {
    const result = await server.getHandler('search_tools')!({});
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.toolCount).toBeGreaterThanOrEqual(50);
    // summary level should have name + description
    expect(parsed.tools[0]).toHaveProperty('name');
    expect(parsed.tools[0]).toHaveProperty('description');
  });

  it('reserves expanded selection guidance for targeted summaries and full listings', async () => {
    const search = server.getHandler('search_tools')!;
    for (const options of [
      { detail: 'summary' },
      { query: 'generate_image', detail: 'summary' },
      { detail: 'full' },
    ]) {
      const result = await search(options);
      const tool = JSON.parse(result.content[0].text).tools.find(
        (t: { name: string }) => t.name === 'generate_image'
      );
      expect(tool.name).toBe('generate_image');
      if (options.query || options.detail === 'full') {
        expect(tool).toMatchObject({
          task_intent: expect.any(String),
          use_when: expect.any(String),
          avoid_when: expect.any(String),
        });
      } else {
        expect(tool).not.toHaveProperty('use_when');
      }
    }
  });

  it('filters by module', async () => {
    const result = await server.getHandler('search_tools')!({ module: 'comments' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.toolCount).toBe(5);
  });

  it('filters by scope', async () => {
    const result = await server.getHandler('search_tools')!({ scope: 'mcp:comments' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.toolCount).toBe(5);
  });

  it('filters by query', async () => {
    const result = await server.getHandler('search_tools')!({ query: 'brand' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.toolCount).toBeGreaterThanOrEqual(2);
  });

  it('filters to available tools when available_only is true', async () => {
    const result = await requestContext.run(
      {
        userId: 'user-1',
        scopes: ['mcp:read'],
        token: 'test-token',
        creditsUsed: 0,
        assetsGenerated: 0,
      },
      () =>
        server.getHandler('search_tools')!({
          module: 'planning',
          available_only: true,
          detail: 'summary',
        })
    );
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.tools.length).toBeGreaterThan(0);
    expect(parsed.tools.every((tool: { available: boolean }) => tool.available)).toBe(true);
    expect(parsed.tools.map((tool: { name: string }) => tool.name)).not.toContain(
      'plan_content_week'
    );
  });

  it('returns names only at name detail level', async () => {
    const result = await server.getHandler('search_tools')!({ detail: 'name' });
    const parsed = JSON.parse(result.content[0].text);
    expect(typeof parsed.tools[0]).toBe('string');
  });

  it('returns full info at full detail level as compact JSON', async () => {
    const result = await server.getHandler('search_tools')!({ detail: 'full', module: 'credits' });
    expect(result.content[0].text).not.toContain('\n  ');
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.tools[0]).toHaveProperty('scope');
    expect(parsed.tools[0]).toHaveProperty('module');
  });

  it('applies module, scope, and available_only filters before the 25-result cap', async () => {
    const result = await requestContext.run(
      {
        userId: 'user-1',
        scopes: ['mcp:read', 'mcp:comments'],
        token: 'test-token',
        creditsUsed: 0,
        assetsGenerated: 0,
      },
      () =>
        server.getHandler('search_tools')!({
          query: 'post content comment create generate list delete',
          module: 'comments',
          scope: 'mcp:comments',
          available_only: true,
          detail: 'name',
        })
    );
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.toolCount).toBe(5);
    expect(parsed.tools).toContain('list_comments');
    expect(parsed.tools).toContain('reply_to_comment');
  });

  it('combines module and scope filters', async () => {
    const result = await server.getHandler('search_tools')!({
      module: 'planning',
      scope: 'mcp:read',
    });
    const parsed = JSON.parse(result.content[0].text);
    // planning module has both read and write tools, filtering by read should reduce count
    expect(parsed.toolCount).toBeGreaterThanOrEqual(1);
    expect(parsed.toolCount).toBeLessThan(7);
  });

  it.each(['delete_comment', 'cancel_scheduled_post?'])(
    'returns empty results for out-of-scope destructive identifier %s with available_only',
    async query => {
      const result = await requestContext.run(
        {
          userId: 'user-1',
          scopes: ['mcp:read', 'mcp:write'],
          token: 'test-token',
          creditsUsed: 0,
          assetsGenerated: 0,
        },
        () =>
          server.getHandler('search_tools')!({
            query,
            available_only: true,
            detail: 'name',
          })
      );
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.tools).toEqual([]);
    }
  );

  it('returns empty results for reschedule_post? under HTTP read-only scope', async () => {
    const httpServer = createMockServer();
    registerDiscoveryTools(httpServer as any, 'full', { isHttpMode: true });
    const result = await requestContext.run(
      {
        userId: 'user-1',
        scopes: ['mcp:read'],
        token: 'test-token',
        creditsUsed: 0,
        assetsGenerated: 0,
      },
      () =>
        httpServer.getHandler('search_tools')!({
          query: 'reschedule_post?',
          available_only: true,
          detail: 'name',
        })
    );
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.tools).toEqual([]);
  });
});

it('hides excluded tools in OpenAI secondary discovery and rejects their knowledge IDs', async () => {
  const server = createMockServer();
  registerDiscoveryTools(
    server as unknown as Parameters<typeof registerDiscoveryTools>[0],
    'openai-review'
  );
  const result = await server.getHandler('search_tools')!({ detail: 'full' });
  const tools = JSON.parse(result.content[0].text).tools;
  expect(tools.some((t: { name: string }) => t.name === 'preview_skill')).toBe(true);
  for (const name of [
    'list_recipes',
    'get_recipe_details',
    'execute_recipe',
    'get_recipe_run_status',
    'run_skill',
  ]) {
    expect(tools.some((t: { name: string }) => t.name === name)).toBe(false);
    const doc = await server.getHandler('fetch')!({ id: `tool:${name}` });
    expect(doc.isError).toBe(true);
    const search = await server.getHandler('search')!({ query: `tool:${name}` });
    expect(
      search.structuredContent.results.some((d: { id: string }) => d.id === `tool:${name}`)
    ).toBe(false);
  }
});

describe('transport discovery hygiene', () => {
  it.each([true, false])('filters every discovery surface (HTTP: %s)', async http => {
    const server = createMockServer();
    registerDiscoveryTools(server as any, 'full', { isHttpMode: http });
    const hidden = http
      ? ['capture_screenshot', 'capture_app_page', 'render_demo_video']
      : ['open_content_calendar', 'open_analytics_pulse'];
    for (const name of hidden) {
      const tools = await server.getHandler('search_tools')!({ query: name, detail: 'full' });
      expect(JSON.parse(tools.content[0].text).tools).toEqual([]);
      const search = await server.getHandler('search')!({ query: name });
      expect(search.structuredContent.results.map((r: any) => r.id)).not.toContain(`tool:${name}`);
      const result = await server.getHandler('fetch')!({ id: `tool:${name}` });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).error_type).toBe('not_found');
    }
  });
});
