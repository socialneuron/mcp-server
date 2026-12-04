import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerAllTools } from './register-tools.js';
import {
  ANTHROPIC_DIRECTORY_EXCLUDED_TOOLS,
  HIDDEN_FAILING_TOOLS,
  OPENAI_REVIEW_EXCLUDED_TOOLS,
  TOOL_PROFILES,
  isToolAllowedByProfile,
  publicToolsForProfile,
  resolveToolProfile,
} from './tool-profile.js';

describe('fetch_trends source schema', () => {
  it('removes URL and RSS sources only on openai-review', () => {
    for (const profile of ['full', 'anthropic-directory', 'openai-review'] as const) {
      const server = new McpServer({ name: 'trend-profile-test', version: '0.0.0' });
      registerAllTools(server, { skipApps: true, toolProfile: profile });
      const tools = (
        server as unknown as {
          _registeredTools: Record<string, { inputSchema: z.ZodObject; description: string }>;
        }
      )._registeredTools;
      const properties = z.toJSONSchema(tools.fetch_trends.inputSchema).properties!;
      const source = properties.source;
      if (profile === 'openai-review') {
        expect.soft(properties).not.toHaveProperty('url');
        expect.soft(tools.fetch_trends.description).not.toMatch(/rss|url|page|feed/i);
        for (const [name, property] of Object.entries(properties)) {
          expect.soft(property.description ?? '', name).not.toMatch(/rss|url|page|feed/i);
        }
      } else {
        expect(properties).toHaveProperty('url');
        expect(tools.fetch_trends.description).toBe(
          'Get current trending topics for content inspiration. Source "youtube" returns trending videos with view counts, "google_trends" returns rising search terms, "rss"/"url" extracts topics from any feed or page. Results cached 1 hour — set force_refresh=true for real-time. Feed results into generate_content or plan_content_week.'
        );
        expect(source.description).toBe(
          'Data source. "youtube" fetches trending videos, "google_trends" fetches ' +
            'daily search trends, "rss" fetches from a custom RSS feed URL, "url" ' +
            'extracts trend data from a web page.'
        );
        expect(properties.url.description).toBe(
          'Required when source is "rss" or "url". The feed or page URL to fetch.'
        );
      }
      expect(source).toMatchObject({
        enum:
          profile === 'openai-review'
            ? ['youtube', 'google_trends']
            : ['youtube', 'google_trends', 'rss', 'url'],
      });
    }
  });
});

describe('tool profiles', () => {
  it('defaults to the full product surface and rejects unknown profiles', () => {
    expect(resolveToolProfile(undefined)).toBe('full');
    expect(resolveToolProfile('full')).toBe('full');
    expect(resolveToolProfile('anthropic-directory')).toBe('anthropic-directory');
    expect(() => resolveToolProfile('typo')).toThrow(/Unsupported MCP_TOOL_PROFILE/);
  });

  it('removes prohibited media generation and broad workflow runners from Anthropic discovery', () => {
    const names = new Set(publicToolsForProfile('anthropic-directory').map(tool => tool.name));

    for (const excluded of ANTHROPIC_DIRECTORY_EXCLUDED_TOOLS) {
      expect(names.has(excluded), excluded).toBe(false);
    }

    expect(names.has('generate_content')).toBe(true);
    expect(names.has('plan_content_week')).toBe(true);
    expect(names.has('schedule_post')).toBe(true);
    expect(names.has('open_content_calendar')).toBe(true);
  });

  it('keeps excluded tools out of the MCP SDK registry', () => {
    const server = new McpServer({ name: 'profile-test', version: '0.0.0' });
    registerAllTools(server, {
      skipScreenshots: true,
      skipApps: true,
      toolProfile: 'anthropic-directory',
    });

    const registered = (server as unknown as { _registeredTools: Record<string, unknown> })
      ._registeredTools;
    expect(registered.generate_image).toBeUndefined();
    expect(registered.render_hyperframes).toBeUndefined();
    expect(registered.execute_recipe).toBeUndefined();
    expect(registered.generate_content).toBeDefined();
    expect(registered.schedule_post).toBeDefined();
  });
});

describe('OpenAI review profile', () => {
  it('excludes caller-supplied page extraction only from OpenAI review', () => {
    expect(isToolAllowedByProfile('extract_url_content', 'openai-review')).toBe(false);
    expect(isToolAllowedByProfile('extract_url_content', 'full')).toBe(true);
    expect(isToolAllowedByProfile('extract_url_content', 'anthropic-directory')).toBe(true);
  });

  it('registers honest preview and media while omitting recipe dispatch and legacy preview name', () => {
    const server = new McpServer({ name: 'openai-test', version: '0.0.0' });
    registerAllTools(server, {
      skipScreenshots: true,
      skipApps: true,
      toolProfile: resolveToolProfile('openai-review'),
    });
    const tools = (server as unknown as { _registeredTools: Record<string, unknown> })
      ._registeredTools;
    for (const name of [
      'list_recipes',
      'get_recipe_details',
      'execute_recipe',
      'get_recipe_run_status',
      'run_skill',
      'find_winning_content',
      'extract_url_content',
    ])
      expect(tools[name], name).toBeUndefined();
    for (const name of [
      'preview_skill',
      'get_niche_inspiration',
      'generate_image',
      'generate_video',
      'schedule_post',
    ])
      expect(tools[name], name).toBeDefined();
    expect(
      (tools.get_niche_inspiration as { annotations?: Record<string, unknown> })?.annotations
    ).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    const full = new Set(publicToolsForProfile('full').map(t => t.name));
    expect(full.has('run_skill')).toBe(true);
    expect(full.has('execute_recipe')).toBe(true);
    expect(publicToolsForProfile('anthropic-directory').some(t => t.name === 'preview_skill')).toBe(
      false
    );
  });
});

describe('tools hidden because they fail for every caller', () => {
  // Independent literal list: not read from HIDDEN_FAILING_TOOLS, so dropping a
  // name from the production set turns this red.
  const HIDDEN = [
    'request_upload_session',
    'wait_for_upload',
    'create_upload_url',
    'complete_upload_session',
    'render_hyperframes',
    'list_hyperframes_blocks',
    'render_demo_video',
    'run_content_pipeline',
  ];

  function offered(profile: (typeof TOOL_PROFILES)[number]): string[] {
    const server = new McpServer({ name: 'hidden-test', version: '0.0.0' });
    registerAllTools(server, { skipScreenshots: true, skipApps: true, toolProfile: profile });
    return Object.keys(
      (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools
    ).sort();
  }

  // What the profile offers when nothing is hidden, computed from the live registry.
  function offeredWithoutHiding(profile: (typeof TOOL_PROFILES)[number]): string[] {
    const saved = [...HIDDEN_FAILING_TOOLS];
    HIDDEN_FAILING_TOOLS.clear();
    try {
      return offered(profile);
    } finally {
      for (const name of saved) HIDDEN_FAILING_TOOLS.add(name);
    }
  }

  it.each(TOOL_PROFILES)('%s offers none of the hidden tools and nothing else changes', profile => {
    const now = offered(profile);
    for (const name of HIDDEN) {
      expect(now, name).not.toContain(name);
      expect(isToolAllowedByProfile(name, profile), name).toBe(false);
      expect(
        publicToolsForProfile(profile).some(t => t.name === name),
        name
      ).toBe(false);
    }
    expect(now).toEqual(offeredWithoutHiding(profile).filter(n => !HIDDEN.includes(n)));
  });
});

describe('hosted dispatch admission', () => {
  it('refuses to start when the SDK tools/call handler cannot be found', () => {
    const server = new McpServer({ name: 'dispatch-test', version: '0.0.0' });
    const handlers = (server.server as any)._requestHandlers as Map<string, unknown>;
    const get = handlers.get.bind(handlers);
    handlers.get = (key: string) => (key === 'tools/call' ? undefined : get(key));
    expect(() =>
      registerAllTools(server, { skipScreenshots: true, skipApps: true, toolProfile: 'full' })
    ).toThrow(/dispatch guard could not attach/);
  });
  it.each(TOOL_PROFILES)('rejects plumbing and local tools at dispatch for %s', async profile => {
    const server = new McpServer({ name: 'dispatch-test', version: '0.0.0' });
    registerAllTools(server, { skipScreenshots: true, skipApps: true, toolProfile: profile });
    const handler = (server.server as any)._requestHandlers.get('tools/call');
    const call = (name: string) =>
      handler({ method: 'tools/call', params: { name, arguments: {} } }, {}).then(
        (result: unknown) => JSON.stringify(result).replaceAll(name, '<n>'),
        (error: Error & { code?: number }) =>
          `throw ${error.code}:${error.message.replaceAll(name, '<n>')}`
      );
    // Hidden names fail exactly like a name that was never registered.
    const unknown = await call('definitely_not_a_tool');
    expect(unknown).toMatch(/not found/i);
    // Every name the profile hides or excludes, read from the production sets, so a
    // name added later is covered without editing this test.
    const local = new Set(['capture_screenshot', 'capture_app_page', 'render_demo_video']);
    const profileExcluded =
      profile === 'anthropic-directory'
        ? ANTHROPIC_DIRECTORY_EXCLUDED_TOOLS
        : profile === 'openai-review'
          ? OPENAI_REVIEW_EXCLUDED_TOOLS
          : new Set<string>();
    const hiddenOrExcluded = [...HIDDEN_FAILING_TOOLS, ...profileExcluded].filter(
      name => !local.has(name)
    );
    expect(hiddenOrExcluded.length).toBeGreaterThanOrEqual(HIDDEN_FAILING_TOOLS.size - 1);
    for (const name of hiddenOrExcluded) {
      expect(await call(name), name).toBe(unknown);
    }
    for (const name of local) {
      const result = await handler({ method: 'tools/call', params: { name, arguments: {} } }, {});
      const error = JSON.parse(result.content[0].text);
      expect(error.error_type).toBe('not_found');
      expect(JSON.stringify(error)).toContain(
        name === 'render_demo_video' ? 'render_template_video' : '@playwright/mcp'
      );
    }
    if (profile === 'anthropic-directory') {
      expect(await call('get_skill')).toBe(unknown);
    }
  });
});
