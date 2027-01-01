import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { finiteMetric, registerAnalyticsPulseApp } from './analytics-pulse.js';
import {
  barWidth,
  count,
  coverageLine,
  percent,
  planNextWeekPrompt,
  postName,
  type PulsePayload,
} from '../../apps/analytics-pulse/src/pulse.js';
import { readFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { callEdgeFunction } from '../lib/edge-function.js';
import { getDefaultProjectId } from '../lib/supabase.js';

const mockCallEdgeFunction = vi.mocked(callEdgeFunction);
const mockGetDefaultProjectId = vi.mocked(getDefaultProjectId);

function fakeServer() {
  const tools = new Map<string, any>();
  const resources = new Map<string, any>();
  return {
    tools,
    resources,
    registerTool(name: string, config: unknown, handler: unknown) {
      tools.set(name, { config, handler });
      return {};
    },
    registerResource(name: string, uri: string, config: unknown, handler: unknown) {
      resources.set(name, { uri, config, handler });
      return {};
    },
  };
}

describe('Analytics Pulse MCP App server', () => {
  beforeEach(() => {
    vi.stubEnv('MCP_STUDIO_VIEWS_ENABLED', '');
    vi.stubEnv('MCP_STUDIO_VERSIONED_RESOURCES_ENABLED', '');
    vi.stubEnv('MCP_STUDIO_PULSE_COVERAGE_ENABLED', '');
    vi.stubEnv('MCP_APPS_RELEASE_MODE', '');
    vi.stubEnv('MCP_OPENAI_ONBOARDING_V2_ENABLED', '');
    vi.stubEnv('MCP_MEDIA_PREVIEW_APP_ENABLED', '');
    vi.clearAllMocks();
    vi.stubEnv('MCP_CALENDAR_PULSE_V2_ENABLED', 'true');
    mockGetDefaultProjectId.mockResolvedValue('11111111-1111-4111-8111-111111111111');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('registers a versioned, network-denied app resource', () => {
    const server = fakeServer();
    registerAnalyticsPulseApp(server as never);
    const tool = server.tools.get('open_analytics_pulse');
    expect(tool.config._meta.ui.resourceUri).toBe('ui://analytics-pulse/v2/mcp-app.html');
    expect(tool.config._meta['ui/resourceUri']).toBe('ui://analytics-pulse/v2/mcp-app.html');
    expect(tool.config._meta['openai/outputTemplate']).toBe('ui://analytics-pulse/v2/mcp-app.html');
    expect(tool.config._meta.ui.csp).toBeUndefined();
    // The v1 page formatted every figure as a number. It is not served this payload.
    expect(server.resources.has('ui://analytics-pulse/v1/mcp-app.html')).toBe(false);
    const resource = server.resources.get('ui://analytics-pulse/v2/mcp-app.html');
    expect(resource.config.mimeType).toBe('text/html;profile=mcp-app');
    expect(resource.config._meta.ui.csp).toEqual({
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
    });
  });

  it('scopes analytics to one project and returns only app-safe fields', async () => {
    mockCallEdgeFunction.mockResolvedValueOnce({
      data: {
        success: true,
        basis: 'published',
        published_posts: 1,
        rows: [
          {
            id: 'private-analytics-id',
            post_id: 'private-post-id',
            platform: 'youtube',
            views: 100,
            likes: 10,
            comments: 2,
            shares: 3,
            captured_at: '2026-07-14T10:00:00Z',
            provider_token: 'must-not-leak',
            posts: {
              title: 'Public title',
              platform: 'youtube',
              published_at: '2026-07-13T10:00:00Z',
              content_history: { prompt: 'must-not-leak' },
            },
          },
          {
            id: 'older-private-analytics-id',
            post_id: 'private-post-id',
            platform: 'youtube',
            views: 40,
            likes: 4,
            comments: 1,
            shares: 0,
            captured_at: '2026-07-13T10:00:00Z',
            posts: {
              title: 'Public title',
              platform: 'youtube',
              published_at: '2026-07-13T10:00:00Z',
            },
          },
        ],
      },
      error: null,
    });
    const server = fakeServer();
    registerAnalyticsPulseApp(server as never);
    const result = await server.tools.get('open_analytics_pulse').handler({
      project_id: '11111111-1111-4111-8111-111111111111',
      days: 30,
    });

    expect(mockCallEdgeFunction).toHaveBeenCalledWith(
      'mcp-data',
      expect.objectContaining({
        action: 'analytics',
        project_id: '11111111-1111-4111-8111-111111111111',
        days: 30,
        window: 'published',
        limit: 100,
        latestOnly: true,
      }),
      { timeoutMs: 15_000 }
    );
    expect(result.structuredContent).toMatchObject({
      summary: { views: 100, engagement: 15, engagement_rate: 15, posts: 1 },
      coverage: { posts: 1, measured_posts: 1, latest_captured_at: '2026-07-14T10:00:00Z' },
      platform_totals: [{ platform: 'youtube', platform_label: 'YouTube', views: 100, posts: 1 }],
      posts: [
        {
          platform: 'youtube',
          platform_label: 'YouTube',
          title: 'Public title',
          engagement: 15,
          engagement_rate: 15,
        },
      ],
    });
    // Hosts without the view get the summary and the top posts as text.
    expect(result.content[0].text.split('\n')).toEqual([
      'Posts published in the last 30 days: 1. 100 views, 15 engagements, 15% engagement rate.',
      'Coverage: 1 of 1 post measured; data as of Tue 14 Jul 2026 10:00 UTC.',
      'Top posts:',
      '1. YouTube · Public title · 100 views · 15 engagements · 15% rate',
    ]);
    expect(JSON.stringify(result.structuredContent)).not.toMatch(
      /private-analytics-id|older-private-analytics-id|private-post-id|must-not-leak/
    );
  });

  it('keeps missing, null and negative figures as null instead of reporting 0', async () => {
    const row = (post_id: string, platform: string, metrics: Record<string, unknown>) => ({
      post_id,
      platform,
      captured_at: '2026-07-14T10:00:00Z',
      posts: { title: 'Social Post', published_at: '2026-07-13T10:00:00Z' },
      ...metrics,
    });
    mockCallEdgeFunction.mockResolvedValueOnce({
      data: {
        success: true,
        basis: 'published',
        rows: [
          row('measured', 'twitter', { views: 200, likes: 10, comments: 0, shares: 0 }),
          row('zero', 'twitter', { views: 0, likes: 0, comments: 0, shares: 0 }),
          row('missing', 'instagram', { views: null, likes: undefined, comments: -4 }),
          row('likes-only', 'instagram', { likes: 50 }),
        ],
      },
      error: null,
    });
    const server = fakeServer();
    registerAnalyticsPulseApp(server as never);
    const result = await server.tools.get('open_analytics_pulse').handler({
      project_id: '11111111-1111-4111-8111-111111111111',
    });
    // Unsafe nullable payload is wrapped in the v2 envelope so an already-open v1 Pulse
    // client refuses it cleanly instead of crashing in percent(null.toFixed) or formatting null as 0.
    expect(result.structuredContent.schema_version).toBe(2);
    expect(result.structuredContent).not.toHaveProperty('summary');
    expect(result.structuredContent).not.toHaveProperty('posts');
    expect(result.structuredContent).not.toHaveProperty('platform_totals');
    const data = result.structuredContent.pulse;
    const byViews = (views: number | null, engagement: number | null) =>
      data.posts.find((post: any) => post.views === views && post.engagement === engagement);
    // A real zero stays zero; an absent figure stays absent.
    expect(byViews(0, 0)).toMatchObject({ likes: 0, engagement_rate: null });
    expect(byViews(null, null)).toMatchObject({
      likes: null,
      comments: null,
      shares: null,
      engagement_rate: null,
    });
    expect(byViews(null, 50)).toMatchObject({ likes: 50, comments: null, engagement_rate: null });
    // Unmeasured posts sort after measured ones, including a measured zero.
    expect(data.posts.map((post: any) => post.views)).toEqual([200, 0, null, null]);
    expect(data.posts[0].title).toBeNull();
    expect(data.coverage).toMatchObject({ posts: 4, measured_posts: 2 });
    // Partial engagement counts cannot support an overall rate.
    expect(data.summary).toEqual({ views: 200, engagement: 60, engagement_rate: null, posts: 4 });
    expect(data.platform_totals).toEqual([
      {
        platform: 'twitter',
        platform_label: 'X',
        views: 200,
        engagement: 10,
        posts: 2,
        measured_posts: 2,
      },
      {
        platform: 'instagram',
        platform_label: 'Instagram',
        views: null,
        engagement: 50,
        posts: 2,
        measured_posts: 0,
      },
    ]);
    expect(result.content[0].text).toContain('Coverage: 2 of 4 posts measured');
    expect(result.content[0].text).toContain('unavailable views');
    // The schema the host validates against accepts the versioned nullable envelope,
    // and rejects placing nullable metrics directly at top level.
    const schema = z.object(server.tools.get('open_analytics_pulse').config.outputSchema);
    expect(schema.safeParse(result.structuredContent).success).toBe(true);
    expect(schema.safeParse(data).success).toBe(false);
  });

  it('reports every figure as unavailable when nothing was measured', async () => {
    mockCallEdgeFunction.mockResolvedValueOnce({
      data: {
        success: true,
        basis: 'published',
        rows: [{ post_id: 'a', platform: 'tiktok', captured_at: '2026-07-14T10:00:00Z' }],
      },
      error: null,
    });
    const server = fakeServer();
    registerAnalyticsPulseApp(server as never);
    const result = await server.tools.get('open_analytics_pulse').handler({
      project_id: '11111111-1111-4111-8111-111111111111',
    });
    expect(result.structuredContent.schema_version).toBe(2);
    expect(result.structuredContent.pulse.summary).toEqual({
      views: null,
      engagement: null,
      engagement_rate: null,
      posts: 1,
    });
    expect(result.content[0].text).toContain(
      'unavailable views, unavailable engagements, unavailable engagement rate.'
    );
  });

  it('guards literal v1 Pulse readers from nullable payloads while keeping compatible records intact', async () => {
    // Literal v1 payloadFromResult and numeric formatters from the previously shipped v1 bundle.
    type LegacyPayload = {
      project_id: string;
      platform: string | null;
      days: number;
      summary: { views: number; engagement: number; engagement_rate: number; posts: number };
      platform_totals: Array<{
        platform: string;
        views: number;
        engagement: number;
        posts: number;
      }>;
      posts: Array<{
        platform: string;
        title: string | null;
        views: number;
        likes: number;
        comments: number;
        shares: number;
        engagement_rate: number;
      }>;
    };
    function legacyV1PayloadFromResult(result: {
      structuredContent?: unknown;
      content?: Array<{ type: string; text?: string }>;
    }): LegacyPayload | null {
      if (result.structuredContent && typeof result.structuredContent === 'object') {
        const payload = result.structuredContent as Partial<LegacyPayload>;
        if (
          typeof payload.project_id === 'string' &&
          typeof payload.days === 'number' &&
          payload.summary &&
          Array.isArray(payload.posts) &&
          Array.isArray(payload.platform_totals)
        ) {
          return payload as LegacyPayload;
        }
      }
      const text = result.content?.find(block => block.type === 'text')?.text;
      if (!text) return null;
      try {
        const parsed = JSON.parse(text) as Partial<LegacyPayload>;
        return typeof parsed.project_id === 'string' && Array.isArray(parsed.posts)
          ? (parsed as LegacyPayload)
          : null;
      } catch {
        return null;
      }
    }
    const legacyPercent = (value: number) => `${value.toFixed(value >= 10 ? 0 : 2)}%`;

    const server = fakeServer();
    registerAnalyticsPulseApp(server as never);
    const schema = z.object(server.tools.get('open_analytics_pulse').config.outputSchema);
    const handler = server.tools.get('open_analytics_pulse').handler;

    // 1. Compatible record (all numeric metrics present): stays flat and renders in v1 without error.
    mockCallEdgeFunction.mockResolvedValueOnce({
      data: {
        success: true,
        basis: 'published',
        rows: [
          {
            post_id: 'p-measured',
            platform: 'youtube',
            views: 100,
            likes: 10,
            comments: 2,
            shares: 3,
            captured_at: '2026-07-14T10:00:00Z',
            posts: { title: 'Measured', published_at: '2026-07-13T10:00:00Z' },
          },
        ],
      },
      error: null,
    });
    const compatible = await handler({ project_id: '11111111-1111-4111-8111-111111111111' });
    expect(schema.safeParse(compatible.structuredContent).success).toBe(true);
    expect(compatible.structuredContent).not.toHaveProperty('schema_version');
    expect(compatible.structuredContent).not.toHaveProperty('pulse');
    const v1Accepted = legacyV1PayloadFromResult(compatible);
    expect(v1Accepted).not.toBeNull();
    expect(legacyPercent(v1Accepted!.summary.engagement_rate)).toBe('15%');
    expect(legacyPercent(v1Accepted!.posts[0].engagement_rate)).toBe('15%');

    // 2. Unsafe nullable cases: empty period, zero-view null rate, partial missing sub-metric.
    const unsafeCases = [
      { label: 'empty period', rows: [] },
      {
        label: 'zero views with null engagement_rate',
        rows: [
          {
            post_id: 'p-zero',
            platform: 'twitter',
            views: 0,
            likes: 0,
            comments: 0,
            shares: 0,
            captured_at: '2026-07-14T10:00:00Z',
            posts: { title: 'Zero', published_at: '2026-07-13T10:00:00Z' },
          },
        ],
      },
      {
        label: 'partial missing comments on otherwise measured post',
        rows: [
          {
            post_id: 'p-partial',
            platform: 'instagram',
            views: 100,
            likes: 5,
            comments: null,
            shares: 0,
            captured_at: '2026-07-14T10:00:00Z',
            posts: { title: 'Partial', published_at: '2026-07-13T10:00:00Z' },
          },
        ],
      },
    ];
    for (const testCase of unsafeCases) {
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true, basis: 'published', rows: testCase.rows },
        error: null,
      });
      const result = await handler({ project_id: '11111111-1111-4111-8111-111111111111' });
      expect(schema.safeParse(result.structuredContent).success, testCase.label).toBe(true);
      expect(result.structuredContent.schema_version, testCase.label).toBe(2);
      expect(result.structuredContent.pulse, testCase.label).toBeDefined();
      // Literal v1 reader refuses every unsafe nullable payload cleanly (no crash, no null->0).
      expect(legacyV1PayloadFromResult(result), testCase.label).toBeNull();
      // Literal v1 reload() contract: rejects before mutating state.payload or calling render().
      const v1State: {
        payload: LegacyPayload | null;
        loading: boolean;
        subtitle: string;
        renders: number;
      } = {
        payload: v1Accepted,
        loading: true,
        subtitle: '30-day project performance',
        renders: 0,
      };
      try {
        const parsed = legacyV1PayloadFromResult(result);
        if (!parsed || result.isError) throw new Error('invalid_result');
        v1State.payload = parsed;
        v1State.loading = false;
        v1State.renders += 1;
      } catch {
        v1State.loading = false;
        v1State.subtitle = 'Analytics could not refresh. Please retry.';
      }
      expect(v1State.payload, testCase.label).toBe(v1Accepted);
      expect(v1State.loading, testCase.label).toBe(false);
      expect(v1State.renders, testCase.label).toBe(0);
      expect(v1State.subtitle, testCase.label).toBe('Analytics could not refresh. Please retry.');
      // Human-readable text summary remains intact.
      expect(result.content[0].text, testCase.label).toContain(
        'Posts published in the last 30 days'
      );
    }
  });

  it('passes real MCP SDK outputSchema validation for both compatible flat and guarded v2 nullable results', async () => {
    const server = new McpServer({ name: 'pulse-test', version: '0.0.0' });
    registerAnalyticsPulseApp(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'pulse-client', version: '1.0.0' }, { capabilities: {} });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    try {
      // Compatible flat result passes SDK output validation.
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          basis: 'published',
          rows: [
            {
              post_id: 'p1',
              platform: 'youtube',
              views: 50,
              likes: 5,
              comments: 0,
              shares: 0,
              captured_at: '2026-07-14T10:00:00Z',
              posts: { title: 'Measured', published_at: '2026-07-13T10:00:00Z' },
            },
          ],
        },
        error: null,
      });
      const flat = await client.callTool({
        name: 'open_analytics_pulse',
        arguments: { project_id: '11111111-1111-4111-8111-111111111111' },
      });
      expect(flat.isError).not.toBe(true);
      expect((flat.structuredContent as Record<string, unknown>).summary).toMatchObject({
        views: 50,
        engagement: 5,
        engagement_rate: 10,
      });

      // Guarded nullable result passes SDK output validation.
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          basis: 'published',
          rows: [
            {
              post_id: 'p2',
              platform: 'instagram',
              views: null,
              likes: 12,
              captured_at: '2026-07-14T10:00:00Z',
              posts: { title: 'Unmeasured', published_at: '2026-07-13T10:00:00Z' },
            },
          ],
        },
        error: null,
      });
      const guarded = await client.callTool({
        name: 'open_analytics_pulse',
        arguments: { project_id: '11111111-1111-4111-8111-111111111111' },
      });
      expect(guarded.isError).not.toBe(true);
      expect(guarded.structuredContent).toMatchObject({
        schema_version: 2,
        pulse: {
          project_id: '11111111-1111-4111-8111-111111111111',
          summary: { views: null, engagement: 12, engagement_rate: null, posts: 1 },
        },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each([
    [null, null],
    [undefined, null],
    ['', null],
    ['   ', null],
    ['\t\n', null],
    [[], null],
    [[7], null],
    [{}, null],
    ['abc', null],
    [-1, null],
    [Number.NaN, null],
    [true, null],
    [0, 0],
    ['12', 12],
    [7.5, 7.5],
  ])('finiteMetric(%j) is %j', (input, expected) => {
    expect(finiteMetric(input)).toBe(expected);
  });

  const row = (n: number, publishedAt: string | null) => ({
    post_id: `post-${n}`,
    platform: 'youtube',
    views: 10,
    likes: 0,
    comments: 0,
    shares: 0,
    captured_at: new Date().toISOString(),
    posts: { title: `Post ${n}`, platform: 'youtube', published_at: publishedAt },
  });
  const open = async (data: unknown) => {
    mockCallEdgeFunction.mockResolvedValueOnce({ data, error: null } as never);
    const server = fakeServer();
    registerAnalyticsPulseApp(server as never);
    return server.tools.get('open_analytics_pulse').handler({ days: 30 });
  };

  it('counts posts still without numbers, and totals more posts than it lists', async () => {
    const now = new Date().toISOString();
    const result = await open({
      success: true,
      basis: 'published',
      published_posts: 125,
      rows: Array.from({ length: 120 }, (_, n) => row(n, now)),
    });
    expect(result.structuredContent.summary).toMatchObject({
      views: 1200,
      posts: 120,
      published: 125,
    });
    expect(result.structuredContent.posts).toHaveLength(100);
    expect(result.content[0].text).toContain('Posts published in the last 30 days: 125.');
    expect(result.content[0].text).toContain('Coverage: 120 of 125 posts measured');
  });

  it('leaves out older posts when the backend still selects by capture time', async () => {
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const result = await open({
      success: true,
      rows: [row(1, daysAgo(3)), row(2, daysAgo(45)), row(3, null)],
    });
    expect(result.structuredContent.summary).toMatchObject({ views: 10, posts: 1 });
    expect(result.structuredContent.posts.map((post: { title: string }) => post.title)).toEqual([
      'Post 1',
    ]);
  });

  it('does not relay upstream diagnostics', async () => {
    mockCallEdgeFunction.mockResolvedValueOnce({
      data: null,
      error: 'database secret at internal.example',
    });
    const server = fakeServer();
    registerAnalyticsPulseApp(server as never);
    const result = await server.tools.get('open_analytics_pulse').handler({});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'The analytics dashboard could not load data. Please retry.'
    );
  });
});

describe('Analytics Pulse view data', () => {
  const payload: PulsePayload = {
    project_id: 'proj-1',
    platform: null,
    days: 30,
    summary: { views: 200, engagement: null, engagement_rate: null, posts: 2 },
    coverage: { posts: 2, measured_posts: 1, latest_captured_at: null },
    platform_totals: [],
    posts: [
      {
        platform: 'twitter',
        platform_label: 'X',
        title: 'Launch note',
        views: 200,
        engagement: 10,
        engagement_rate: 5,
        captured_at: '2026-07-14T10:00:00Z',
        published_at: null,
      },
      {
        platform: 'instagram',
        platform_label: 'Instagram',
        title: null,
        views: null,
        engagement: null,
        engagement_rate: null,
        captured_at: '2026-07-14T10:00:00Z',
        published_at: '2026-07-13T10:00:00Z',
      },
    ],
  };

  it('renders an unavailable figure as a dash, and a real zero as 0', () => {
    expect(count(null)).toBe('—');
    expect(count(undefined)).toBe('—');
    expect(percent(null)).toBe('—');
    expect(count(0)).toBe('0');
    expect(percent(0)).toBe('0.00%');
    expect(percent(15)).toBe('15%');
  });

  it('draws no bar for zero or unknown views', () => {
    expect(barWidth(0, 200)).toBe(0);
    expect(barWidth(null, 200)).toBe(0);
    expect(barWidth(50, 0)).toBe(0);
    expect(barWidth(1, 200)).toBe(0.5);
    expect(barWidth(200, 200)).toBe(100);
  });

  it('states coverage, names untitled posts by date, and drafts an approval-gated plan request', () => {
    expect(coverageLine(payload)).toBe('1 of 2 posts measured');
    expect(postName(payload.posts[1])).toBe('Post from 13 Jul');
    const prompt = planNextWeekPrompt(payload);
    expect(prompt).toContain('project proj-1 from the last 30 days');
    expect(prompt).toContain('Top posts were X: Launch note.');
    expect(prompt).not.toContain('Instagram');
    expect(prompt).toContain('treat missing figures as unknown, not zero');
    expect(prompt).toMatch(
      /Show me the plan first, then wait for my explicit confirmation before you save, spend credits or schedule anything\.$/
    );
  });

  it('ships a wrapping layout with no table and no forced minimum width', () => {
    const html = readFileSync(
      new URL('../../apps/analytics-pulse/mcp-app.html', import.meta.url),
      'utf8'
    );
    expect(html).not.toMatch(/<table|min-width:\s*\d{3,}px|overflow-x:\s*auto|\d+vh\b/);
    expect(html.match(/data-days="/g)).toHaveLength(3);
  });
});

describe('Analytics Pulse v1 default / MCP_CALENDAR_PULSE_V2_ENABLED gating', () => {
  beforeEach(() => {
    vi.stubEnv('MCP_STUDIO_VIEWS_ENABLED', '');
    vi.stubEnv('MCP_STUDIO_VERSIONED_RESOURCES_ENABLED', '');
    vi.stubEnv('MCP_STUDIO_PULSE_COVERAGE_ENABLED', '');
    vi.stubEnv('MCP_APPS_RELEASE_MODE', '');
    vi.stubEnv('MCP_OPENAI_ONBOARDING_V2_ENABLED', '');
    vi.stubEnv('MCP_MEDIA_PREVIEW_APP_ENABLED', '');
    vi.clearAllMocks();
    mockGetDefaultProjectId.mockResolvedValue('11111111-1111-4111-8111-111111111111');
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, '', 'false', '1', 'TRUE'])(
    'defaults to v1 URI, descriptor, legacy numeric schema/payload, and text fallback when flag is %j',
    async flag => {
      if (flag === undefined) vi.stubEnv('MCP_CALENDAR_PULSE_V2_ENABLED', undefined as never);
      else vi.stubEnv('MCP_CALENDAR_PULSE_V2_ENABLED', flag);

      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          basis: 'published',
          rows: [
            {
              post_id: 'p-missing',
              platform: 'instagram',
              views: null,
              likes: 10,
              captured_at: '2026-07-14T10:00:00Z',
              posts: { title: 'Social Post', published_at: '2026-07-13T10:00:00Z' },
            },
          ],
        },
        error: null,
      });

      const server = fakeServer();
      registerAnalyticsPulseApp(server as never);

      const tool = server.tools.get('open_analytics_pulse');
      expect(tool.config._meta.ui.resourceUri).toBe('ui://analytics-pulse/v1/mcp-app.html');
      expect(tool.config._meta['ui/resourceUri']).toBe('ui://analytics-pulse/v1/mcp-app.html');
      expect(tool.config._meta['openai/outputTemplate']).toBeUndefined();
      expect(tool.config.outputSchema).not.toHaveProperty('schema_version');
      expect(tool.config.outputSchema).not.toHaveProperty('coverage');
      expect(server.resources.has('ui://analytics-pulse/v1/mcp-app.html')).toBe(true);
      expect(server.resources.has('ui://analytics-pulse/v2/mcp-app.html')).toBe(false);

      const result = await tool.handler({
        project_id: '11111111-1111-4111-8111-111111111111',
        days: 30,
      });
      expect(result.structuredContent).toEqual({
        project_id: '11111111-1111-4111-8111-111111111111',
        platform: null,
        days: 30,
        summary: { views: 0, engagement: 10, engagement_rate: 0, posts: 1 },
        platform_totals: [{ platform: 'instagram', views: 0, engagement: 10, posts: 1 }],
        posts: [
          {
            platform: 'instagram',
            title: 'Social Post',
            views: 0,
            likes: 10,
            comments: 0,
            shares: 0,
            engagement_rate: 0,
            captured_at: '2026-07-14T10:00:00Z',
            published_at: '2026-07-13T10:00:00Z',
          },
        ],
      });
      expect(result.content[0].text).toBe(
        'Posts published in the last 30 days: 1. With numbers so far: 1, totalling 0 views.'
      );
    }
  );

  it('counts published posts and drops older ones in v1 as well', async () => {
    vi.stubEnv('MCP_CALENDAR_PULSE_V2_ENABLED', 'false');
    const server = fakeServer();
    registerAnalyticsPulseApp(server as never);
    const { handler } = server.tools.get('open_analytics_pulse');
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const row = (n: number, publishedAt: string) => ({
      post_id: `post-${n}`,
      platform: 'youtube',
      views: 10,
      captured_at: daysAgo(0),
      posts: { title: `Post ${n}`, published_at: publishedAt },
    });

    mockCallEdgeFunction.mockResolvedValueOnce({
      data: {
        success: true,
        basis: 'published',
        published_posts: 125,
        rows: Array.from({ length: 120 }, (_, n) => row(n, daysAgo(1))),
      },
      error: null,
    });
    const full = await handler({ days: 30 });
    expect(full.structuredContent.summary).toMatchObject({ posts: 120, published: 125 });
    expect(full.structuredContent.posts).toHaveLength(100);
    expect(full.content[0].text).toBe(
      'Posts published in the last 30 days: 125. With numbers so far: 120, totalling 1,200 views.'
    );

    mockCallEdgeFunction.mockResolvedValueOnce({
      data: { success: true, rows: [row(1, daysAgo(3)), row(2, daysAgo(45))] },
      error: null,
    });
    const older = await handler({ days: 30 });
    expect(older.structuredContent.summary).toMatchObject({ views: 10, posts: 1 });
  });

  const ANALYTICS_V1_URI = 'ui://analytics-pulse/v1/mcp-app.html';
  const ANALYTICS_V2_URI = 'ui://analytics-pulse/v2/mcp-app.html';
  const ANALYTICS_UNAVAILABLE_MARKER = 'Analytics Pulse unavailable';

  function buildAnalyticsHtmlFixture(version: 'v1' | 'v2'): string {
    const templateFile = version === 'v1' ? 'mcp-app.v1.html' : 'mcp-app.html';
    const entryRel = version === 'v1' ? 'src/mcp-app.v1.ts' : 'src/mcp-app.ts';
    const scriptTag = `<script type="module" src="/${entryRel}"></script>`;
    const template = readFileSync(
      new URL(`../../apps/analytics-pulse/${templateFile}`, import.meta.url),
      'utf8'
    );
    expect(template).toContain(scriptTag);
    const bundled = buildSync({
      entryPoints: [
        fileURLToPath(new URL(`../../apps/analytics-pulse/${entryRel}`, import.meta.url)),
      ],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      external: ['@modelcontextprotocol/ext-apps'],
      logLevel: 'silent',
    }).outputFiles[0].text;
    return template.replace(scriptTag, () => `<script type="module">${bundled}</script>`);
  }

  function stubPublishedAnalyticsHtml(files: ReadonlyMap<string, string>) {
    const realReadFile = fsPromises.readFile.bind(fsPromises);
    const readPaths: string[] = [];
    const spy = vi.spyOn(fsPromises, 'readFile').mockImplementation(((
      target: Parameters<typeof fsPromises.readFile>[0],
      options?: Parameters<typeof fsPromises.readFile>[1]
    ) => {
      if (typeof target === 'string') {
        readPaths.push(target);
        if (files.has(target)) return Promise.resolve(files.get(target)!);
        if (target.endsWith('/mcp-app.html') || target.endsWith('\\mcp-app.html')) {
          return Promise.reject(Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' }));
        }
      }
      return realReadFile(target, options as never);
    }) as typeof fsPromises.readFile);
    return { spy, readPaths };
  }

  async function readAnalyticsResource(v2Enabled: boolean) {
    vi.stubEnv('MCP_CALENDAR_PULSE_V2_ENABLED', v2Enabled ? 'true' : (undefined as never));
    const server = fakeServer();
    registerAnalyticsPulseApp(server as never);
    const uri = v2Enabled ? ANALYTICS_V2_URI : ANALYTICS_V1_URI;
    const otherUri = v2Enabled ? ANALYTICS_V1_URI : ANALYTICS_V2_URI;
    expect(server.resources.has(otherUri)).toBe(false);
    const resource = server.resources.get(uri);
    expect(resource).toBeDefined();
    return resource.handler();
  }

  function assertAnalyticsVersionedHtml(
    version: 'v1' | 'v2',
    read: { contents: Array<{ uri: string; mimeType?: string; text: string }> },
    expectedHtml: string
  ) {
    const expectedUri = version === 'v1' ? ANALYTICS_V1_URI : ANALYTICS_V2_URI;
    expect(read.contents[0].uri).toBe(expectedUri);
    expect(read.contents[0].mimeType).toBe('text/html;profile=mcp-app');
    expect(read.contents[0].text).toBe(expectedHtml);
    expect(read.contents[0].text).not.toContain(ANALYTICS_UNAVAILABLE_MARKER);
    if (version === 'v1') {
      expect(read.contents[0].text).toContain('table-wrap');
      expect(read.contents[0].text).not.toContain('Plan next week');
      expect(read.contents[0].text).not.toContain('class="segmented"');
    } else {
      expect(read.contents[0].text).toContain('Plan next week from this');
      expect(read.contents[0].text).toContain('class="segmented"');
      expect(read.contents[0].text).not.toContain('table-wrap');
    }
  }

  it('serves built v1 HTML under v1 URI and built v2 HTML under v2 URI without mixing', async () => {
    const v1PackagedUrl = new URL(
      '../../dist/apps/analytics-pulse/v1/mcp-app.html',
      import.meta.url
    );
    const v2PackagedUrl = new URL(
      '../../dist/apps/analytics-pulse/v2/mcp-app.html',
      import.meta.url
    );

    if (process.env.MCP_VERIFY_BUILT_APP_BUNDLES === '1') {
      const v1BuiltBytes = readFileSync(
        new URL('../../apps/analytics-pulse/dist/v1/mcp-app.v1.html', import.meta.url)
      );
      const v2BuiltBytes = readFileSync(
        new URL('../../apps/analytics-pulse/dist/v2/mcp-app.html', import.meta.url)
      );
      const v1PackagedBytes = readFileSync(v1PackagedUrl);
      const v2PackagedBytes = readFileSync(v2PackagedUrl);
      expect(v1PackagedBytes.equals(v1BuiltBytes)).toBe(true);
      expect(v2PackagedBytes.equals(v2BuiltBytes)).toBe(true);
      expect(v1PackagedBytes.equals(v2PackagedBytes)).toBe(false);

      const v1Read = await readAnalyticsResource(false);
      const v2Read = await readAnalyticsResource(true);
      assertAnalyticsVersionedHtml('v1', v1Read, v1BuiltBytes.toString('utf8'));
      assertAnalyticsVersionedHtml('v2', v2Read, v2BuiltBytes.toString('utf8'));
      expect(v2Read.contents[0].text).not.toBe(v1Read.contents[0].text);
      return;
    }

    const v1Html = buildAnalyticsHtmlFixture('v1');
    const v2Html = buildAnalyticsHtmlFixture('v2');
    expect(v1Html).not.toBe(v2Html);
    const v1Path = fileURLToPath(v1PackagedUrl);
    const v2Path = fileURLToPath(v2PackagedUrl);
    const { spy, readPaths } = stubPublishedAnalyticsHtml(
      new Map([
        [v1Path, v1Html],
        [v2Path, v2Html],
      ])
    );
    try {
      const v1Read = await readAnalyticsResource(false);
      expect(readPaths).toContain(v1Path);
      expect(readPaths).not.toContain(v2Path);
      assertAnalyticsVersionedHtml('v1', v1Read, v1Html);

      readPaths.length = 0;
      const v2Read = await readAnalyticsResource(true);
      expect(readPaths).toContain(v2Path);
      expect(readPaths).not.toContain(v1Path);
      assertAnalyticsVersionedHtml('v2', v2Read, v2Html);
      expect(v2Read.contents[0].text).not.toBe(v1Read.contents[0].text);
    } finally {
      spy.mockRestore();
    }
  });

  it('returns unavailable HTML without cross-version fallback when a versioned bundle is missing', async () => {
    const v1Html = buildAnalyticsHtmlFixture('v1');
    const v2Html = buildAnalyticsHtmlFixture('v2');
    const v1Path = fileURLToPath(
      new URL('../../dist/apps/analytics-pulse/v1/mcp-app.html', import.meta.url)
    );
    const v2Path = fileURLToPath(
      new URL('../../dist/apps/analytics-pulse/v2/mcp-app.html', import.meta.url)
    );

    const onlyV1 = stubPublishedAnalyticsHtml(new Map([[v1Path, v1Html]]));
    try {
      const v2Read = await readAnalyticsResource(true);
      expect(v2Read.contents[0].uri).toBe(ANALYTICS_V2_URI);
      expect(v2Read.contents[0].text).toContain(ANALYTICS_UNAVAILABLE_MARKER);
      expect(v2Read.contents[0].text).not.toContain('table-wrap');
      expect(v2Read.contents[0].text).not.toContain('Plan next week from this');
      expect(v2Read.contents[0].text).not.toContain('class="segmented"');
    } finally {
      onlyV1.spy.mockRestore();
    }

    const onlyV2 = stubPublishedAnalyticsHtml(new Map([[v2Path, v2Html]]));
    try {
      const v1Read = await readAnalyticsResource(false);
      expect(v1Read.contents[0].uri).toBe(ANALYTICS_V1_URI);
      expect(v1Read.contents[0].text).toContain(ANALYTICS_UNAVAILABLE_MARKER);
      expect(v1Read.contents[0].text).not.toContain('table-wrap');
      expect(v1Read.contents[0].text).not.toContain('Plan next week from this');
      expect(v1Read.contents[0].text).not.toContain('class="segmented"');
    } finally {
      onlyV2.spy.mockRestore();
    }
  });
});

describe('Studio V1 metric coverage', () => {
  beforeEach(() => vi.stubEnv('MCP_APP_UI_DOMAIN', 'https://studio.example.org'));
  const project = '11111111-1111-4111-8111-111111111111';
  const complete = { views: 0, likes: 0, comments: 0, shares: 0 };
  const row = (index: number, fields: Record<string, unknown> = {}) => ({
    post_id: 'post-' + index,
    platform: 'youtube',
    captured_at: '2026-12-30T10:00:00Z',
    posts: { title: 'Sample ' + index, published_at: '2026-12-29T08:00:00Z' },
    views: 10,
    likes: 1,
    comments: 0,
    shares: 0,
    ...fields,
  });
  function reply(rows: unknown[]) {
    mockCallEdgeFunction.mockResolvedValueOnce({
      data: { success: true, basis: 'published', rows },
      error: null,
    });
  }
  function register(studio: string | undefined, coverage: string | undefined) {
    vi.stubEnv('MCP_STUDIO_VIEWS_ENABLED', studio);
    vi.stubEnv('MCP_STUDIO_PULSE_COVERAGE_ENABLED', coverage);
    vi.stubEnv('MCP_CALENDAR_PULSE_V2_ENABLED', 'false');
    const server = fakeServer();
    registerAnalyticsPulseApp(server as never);
    return server.tools.get('open_analytics_pulse');
  }
  afterEach(() => vi.unstubAllEnvs());

  it('keeps the original descriptor, text and numeric rows unless both switches are explicitly enabled', async () => {
    const payload = [row(1, { shares: null })];
    const baseline = register(undefined, undefined);
    reply(payload);
    const result = await baseline.handler({ project_id: project });
    const signature = (tool: { config: { outputSchema: z.ZodRawShape } }) =>
      z.toJSONSchema(z.object(tool.config.outputSchema));
    for (const [s, c] of [
      ['true', undefined],
      ['true', 'false'],
      ['true', '1'],
      ['true', 'TRUE'],
      [undefined, 'true'],
      ['false', 'true'],
    ]) {
      const off = register(s, c);
      reply(payload);
      expect(await off.handler({ project_id: project })).toEqual(result);
      expect(signature(off)).toEqual(signature(baseline));
    }
    const on = register('true', 'true');
    expect(signature(on)).not.toEqual(signature(baseline));
    expect(on.config._meta).toEqual(baseline.config._meta);
    expect(result.structuredContent.posts[0].shares).toBe(0);
  });
  it.each(['likes', 'comments', 'shares'])(
    'withholds both rates in JSON and structured data without %s',
    async key => {
      const on = register('true', 'true');
      for (const missing of [null, undefined]) {
        reply([row(1, { views: 100, likes: 4, comments: 1, shares: 0, [key]: missing })]);
        const result = await on.handler({ project_id: project, response_format: 'json' });
        expect(result.structuredContent.summary.engagement_rate).toBeNull();
        expect(result.structuredContent.posts[0].engagement_rate).toBeNull();
        expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
      }
    }
  );
  it('counts missing shares on the latest 9 of 34 snapshots and preserves genuine zeros through the SDK', async () => {
    vi.stubEnv('MCP_STUDIO_VIEWS_ENABLED', 'true');
    vi.stubEnv('MCP_STUDIO_PULSE_COVERAGE_ENABLED', 'true');
    vi.stubEnv('MCP_CALENDAR_PULSE_V2_ENABLED', 'true');
    const server = new McpServer({ name: 'pulse-coverage', version: '1.0.0' });
    registerAnalyticsPulseApp(server);
    const client = new Client({ name: 'fixture', version: '1.0.0' });
    const [c, s] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(c), server.connect(s)]);
      const descriptor = (await client.listTools()).tools.find(
        t => t.name === 'open_analytics_pulse'
      );
      expect(descriptor?._meta?.['ui/resourceUri']).toBe('ui://analytics-pulse/v1/mcp-app.html');
      const rows = Array.from({ length: 34 }, (_, i) =>
        row(i, { platform: i < 9 ? 'YouTube' : 'instagram', shares: i < 9 ? null : 0 })
      );
      reply([row(0, { shares: 100, captured_at: '2026-12-29T11:00:00Z' }), ...rows]);
      const out = await client.callTool({
        name: 'open_analytics_pulse',
        arguments: { project_id: project },
      });
      expect(out.isError).not.toBe(true);
      const data = out.structuredContent as {
        summary: unknown;
        platform_totals: unknown[];
        posts: unknown[];
      };
      expect(data.summary).toEqual({
        views: 340,
        engagement: 34,
        engagement_rate: null,
        posts: 34,
        missing_metric_counts: { ...complete, shares: 9 },
      });
      expect(data.platform_totals).toEqual([
        {
          platform: 'instagram',
          views: 250,
          engagement: 25,
          posts: 25,
          missing_metric_counts: complete,
        },
        {
          platform: 'youtube',
          views: 90,
          engagement: 9,
          posts: 9,
          missing_metric_counts: { ...complete, shares: 9 },
        },
      ]);
      expect(data.posts[0]).toMatchObject({
        shares: 0,
        missing_metrics: ['shares'],
        engagement_rate: null,
      });
      expect(data.posts[33]).toMatchObject({ shares: 0, missing_metrics: [], engagement_rate: 10 });
      expect(out.content).toMatchObject([
        {
          text: expect.stringMatching(
            /Shares unavailable on 9 of 34 posts.*partial.*rate.*unavailable/i
          ),
        },
      ]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
  it('distinguishes an unknown published count from zero, even with a measured or empty set', async () => {
    const on = register('true', 'true');
    reply([row(1)]);
    const measured = await on.handler({ project_id: project });
    expect(measured.structuredContent.summary).not.toHaveProperty('published');
    expect(measured.content[0].text).toMatch(/Published total unknown.*1, totalling 10 views/i);
    expect(measured.content[0].text).not.toContain('last 30 days: 1.');
    reply([]);
    const unknown = await on.handler({ project_id: project });
    expect(unknown.content[0].text).toMatch(/Published total unknown.*No analytics records/i);
    expect(unknown.content[0].text).not.toContain('0 views');
    for (const published_posts of [0, 2]) {
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true, basis: 'published', published_posts, rows: [] },
        error: null,
      });
      const known = await on.handler({ project_id: project });
      expect(known.structuredContent.summary.published).toBe(published_posts);
      expect(known.content[0].text).toContain(
        'last 30 days: ' + published_posts + '. No analytics records'
      );
      expect(known.content[0].text).not.toMatch(/unknown|0 views/i);
    }
  });
  it('counts unlisted posts before the cap and discloses a missing denominator in the text', async () => {
    const on = register('true', 'true');
    reply([...Array.from({ length: 100 }, (_, i) => row(i)), row(100, { views: null })]);
    const result = await on.handler({ project_id: project });
    const data = result.structuredContent;
    expect(data.posts).toHaveLength(100);
    expect(
      data.posts.every((item: { missing_metrics: string[] }) => item.missing_metrics.length === 0)
    ).toBe(true);
    expect(data.summary).toMatchObject({
      posts: 101,
      views: 1000,
      missing_metric_counts: { ...complete, views: 1 },
    });
    expect(data.platform_totals[0].missing_metric_counts).toEqual({ ...complete, views: 1 });
    expect(result.content[0].text).toMatch(
      /1,000 known views.*Views unavailable on 1 of 101 posts.*rate.*unavailable/i
    );
  });
  it('does not describe all-missing metrics as measured zeros and keeps a real zero explicit', async () => {
    const on = register('true', 'true');
    reply([row(1, { views: undefined, likes: null, comments: -1, shares: '   ' })]);
    const unknown = await on.handler({ project_id: project });
    expect(unknown.structuredContent.posts[0]).toMatchObject({
      views: 0,
      likes: 0,
      comments: 0,
      shares: 0,
      missing_metrics: ['views', 'likes', 'comments', 'shares'],
    });
    expect(unknown.content[0].text).toMatch(/views unavailable/i);
    expect(unknown.content[0].text).not.toMatch(/\b0 views\b|with numbers so far: 1/i);
    reply([row(2, { views: '0', likes: 0, comments: 0, shares: 0 })]);
    const zero = await on.handler({ project_id: project });
    expect(zero.structuredContent.posts[0].missing_metrics).toEqual([]);
    expect(zero.content[0].text).toContain('totalling 0 views.');
    expect(zero.content[0].text).not.toMatch(/partial|unavailable/i);
  });
});
