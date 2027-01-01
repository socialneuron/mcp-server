import { readFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createContext, Script } from 'node:vm';
import { buildSync } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerContentCalendarApp } from './content-calendar.js';
import {
  draftPostPrompt,
  groupByDay,
  localDateKey,
  reschedulePrompt,
  retainedPlatformFilter,
} from '../../apps/content-calendar/src/agenda.js';
import { emptyWeekView, weekRangeLabel } from '../../apps/content-calendar/src/emptyWeek.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { requestContext } from '../lib/request-context.js';
import { getDefaultProjectId } from '../lib/supabase.js';

const mockCallEdgeFunction = vi.mocked(callEdgeFunction);
const mockGetDefaultProjectId = vi.mocked(getDefaultProjectId);

type ToolRegistration = {
  config: Record<string, any>;
  handler: (args: Record<string, unknown>, extra?: unknown) => Promise<any>;
};
type ResourceRegistration = {
  uri: string;
  config: Record<string, any>;
  handler: (...args: unknown[]) => Promise<any>;
};

function fakeServer() {
  const tools = new Map<string, ToolRegistration>();
  const resources = new Map<string, ResourceRegistration>();
  return {
    tools,
    resources,
    registerTool(name: string, config: Record<string, any>, handler: ToolRegistration['handler']) {
      tools.set(name, { config, handler });
      return {};
    },
    registerResource(
      name: string,
      uri: string,
      config: Record<string, any>,
      handler: ResourceRegistration['handler']
    ) {
      resources.set(name, { uri, config, handler });
      return {};
    },
  };
}

describe('Content Calendar MCP App server', () => {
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

  it('puts spec-shaped CSP on the UI resource, not the tool', () => {
    const server = fakeServer();
    registerContentCalendarApp(server as never);

    const tool = server.tools.get('open_content_calendar');
    expect(tool?.config._meta.ui.resourceUri).toBe('ui://content-calendar/v2/mcp-app.html');
    expect(tool?.config._meta['ui/resourceUri']).toBe('ui://content-calendar/v2/mcp-app.html');
    expect(tool?.config._meta['openai/outputTemplate']).toBe(
      'ui://content-calendar/v2/mcp-app.html'
    );
    expect(tool?.config._meta.ui.csp).toBeUndefined();
    // The view is read-only: the description must not promise direct scheduling.
    expect(tool?.config.description).toMatch(/never schedules, moves or publishes/);

    // The v1 address belonged to the editor that wrote from the card. It is not served.
    expect(server.resources.has('ui://content-calendar/v1/mcp-app.html')).toBe(false);
    const resource = server.resources.get('ui://content-calendar/v2/mcp-app.html');
    expect(resource?.config.mimeType).toBe('text/html;profile=mcp-app');
    expect(resource?.config._meta.ui.csp).toEqual({
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
    });
  });

  it.each(['true', 'false'])(
    'limits historical events to their own project and UTC week (v2=%s)',
    async flag => {
      vi.stubEnv('MCP_CALENDAR_PULSE_V2_ENABLED', flag);
      const project_id = '11111111-1111-4111-8111-111111111111';
      const post = {
        project_id,
        id: 'p',
        platform: 'twitter',
        status: 'published',
        title: 'Post',
        published_at: '2026-07-13T00:00:00Z',
        scheduled_at: '2026-07-12T08:00:00Z',
        created_at: '2026-07-15T01:00:00Z',
      };
      const posts = [
        post,
        { ...post, id: 'posted', status: 'posted' },
        { ...post, id: 'failed', status: 'failed', scheduled_at: null, published_at: null },
        { ...post, id: 'foreign', project_id: 'other' },
        { ...post, id: 'missing', project_id: null },
        {
          ...post,
          id: 'late',
          published_at: '2026-07-20T00:00:00Z',
          scheduled_at: post.created_at,
        },
      ];
      mockCallEdgeFunction.mockResolvedValueOnce({ data: { success: true, posts }, error: null });
      const server = fakeServer();
      registerContentCalendarApp(server as never);
      const response = await server.tools
        .get('open_content_calendar')!
        .handler({ project_id, start_date: '2026-07-13' });
      expect(response.structuredContent.posts.map((p: any) => p.id).sort()).toEqual([
        'failed',
        'p',
        'posted',
      ]);
      expect(mockCallEdgeFunction.mock.calls[0][1]).toMatchObject({
        statuses: expect.arrayContaining(['published', 'posted', 'failed', 'pending']),
        end_date: '2026-07-20T00:00:00.000Z',
      });
      if (flag === 'true') expect(response.content[0].text).toContain('Mon 13 Jul 2026 00:00 UTC');
    }
  );

  it('loads exactly one project/week and returns structuredContent for the app', async () => {
    mockCallEdgeFunction.mockResolvedValueOnce({
      data: {
        success: true,
        posts: [
          {
            id: '22222222-2222-4222-8222-222222222222',

            project_id: '11111111-1111-4111-8111-111111111111',
            platform: 'instagram',
            status: 'pending',
            title: 'Scheduled post',
            external_post_id: null,
            scheduled_at: '2026-07-15T12:00:00Z',
            published_at: null,
            created_at: '2026-07-14T09:00:00Z',
            access_token: 'must-not-leak',
            metadata: { provider_task_id: 'must-not-leak-either' },
          },
        ],
      },
      error: null,
    });
    const server = fakeServer();
    registerContentCalendarApp(server as never);
    const result = await requestContext.run(
      {
        userId: 'user-1',
        scopes: ['mcp:read', 'mcp:distribute'],
        token: 'test-token',
        creditsUsed: 0,
        assetsGenerated: 0,
        projectId: null,
      },
      () =>
        server.tools.get('open_content_calendar')!.handler({
          project_id: '11111111-1111-4111-8111-111111111111',
          start_date: '2026-07-13',
        })
    );

    expect(mockCallEdgeFunction).toHaveBeenCalledWith(
      'mcp-data',
      expect.objectContaining({
        action: 'scheduled-posts',
        project_id: '11111111-1111-4111-8111-111111111111',
        start_date: '2026-07-13T00:00:00.000Z',
        end_date: '2026-07-20T00:00:00.000Z',
      }),
      { timeoutMs: 15_000 }
    );
    expect(result.structuredContent).toMatchObject({
      start_date: '2026-07-13',
      project_id: '11111111-1111-4111-8111-111111111111',
      posts: [{ id: '22222222-2222-4222-8222-222222222222' }],
    });
    // The v1 editor enabled its write controls from an access list in the payload, and
    // fell back to parsing the text as JSON. Neither is offered, whatever the connection holds.
    expect(result.structuredContent).not.toHaveProperty('scopes');
    expect(server.tools.get('open_content_calendar')!.config.outputSchema).not.toHaveProperty(
      'scopes'
    );
    expect(() => JSON.parse(result.content[0].text)).toThrow();
    expect(JSON.stringify(result.structuredContent)).not.toContain('must-not-leak');
    expect(result.structuredContent.posts[0].platform_label).toBe('Instagram');
    expect(result.structuredContent.next_post).toBeNull();
    // Hosts and models without the view read one line per post.
    const lines = result.content[0].text.split('\n');
    expect(lines[0]).toBe('Loaded 1 calendar post for the week of 2026-07-13 (times in UTC).');
    expect(lines[1]).toBe('- Wed 15 Jul 2026 12:00 UTC · Instagram · pending · Scheduled post');
    expect(result.content[0].text).not.toContain('must-not-leak');
    // A week with posts never pays for the look-ahead.
    expect(mockCallEdgeFunction).toHaveBeenCalledTimes(1);
  });

  it('looks 90 days ahead from an empty week and names the next post in text and data', async () => {
    const scheduled = (id: string, scheduled_at: string) => ({
      id,
      platform: 'twitter',
      project_id: '11111111-1111-4111-8111-111111111111',

      status: 'scheduled',
      title: 'Social Post',
      scheduled_at,
      created_at: '2026-07-01T00:00:00Z',
    });
    mockCallEdgeFunction
      .mockResolvedValueOnce({ data: { success: true, posts: [] }, error: null })
      .mockResolvedValueOnce({
        data: {
          success: true,
          posts: [
            scheduled('later', '2026-08-06T09:30:00Z'),
            scheduled('sooner', '2026-07-29T09:30:00Z'),
          ],
        },
        error: null,
      });
    const server = fakeServer();
    registerContentCalendarApp(server as never);
    const result = await server.tools.get('open_content_calendar')!.handler({
      project_id: '11111111-1111-4111-8111-111111111111',
      start_date: '2026-07-13',
    });
    expect(mockCallEdgeFunction).toHaveBeenNthCalledWith(
      2,
      'mcp-data',
      expect.objectContaining({
        start_date: '2026-07-20T00:00:00.000Z',
        end_date: '2026-10-18T00:00:00.000Z',
        project_id: '11111111-1111-4111-8111-111111111111',
      }),
      { timeoutMs: 5_000 }
    );
    expect(result.structuredContent.next_post).toEqual({
      scheduled_at: '2026-07-29T09:30:00Z',
      platform: 'twitter',
      platform_label: 'X',
      week_start: '2026-07-27',
    });
    expect(result.content[0].text).toContain(
      'The next scheduled post is on Wed 29 Jul 2026 09:30 UTC (X).'
    );
  });

  it('keeps the plain empty week when the look-ahead fails, and omits the placeholder title', async () => {
    mockCallEdgeFunction
      .mockResolvedValueOnce({ data: { success: true, posts: [] }, error: null })
      .mockRejectedValueOnce(new Error('timeout'));
    const server = fakeServer();
    registerContentCalendarApp(server as never);
    const empty = await server.tools.get('open_content_calendar')!.handler({
      project_id: '11111111-1111-4111-8111-111111111111',
      start_date: '2026-07-13',
    });
    expect(empty.isError).toBeUndefined();
    expect(empty.structuredContent.next_post).toBeNull();

    mockCallEdgeFunction.mockResolvedValueOnce({
      data: {
        success: true,
        posts: [
          {
            id: 'p1',
            platform: 'twitter',
            project_id: '11111111-1111-4111-8111-111111111111',

            status: 'scheduled',
            title: 'Social Post',
            scheduled_at: '2026-07-14T08:00:00Z',
            created_at: '2026-07-01T00:00:00Z',
          },
        ],
      },
      error: null,
    });
    const titled = await server.tools.get('open_content_calendar')!.handler({
      project_id: '11111111-1111-4111-8111-111111111111',
      start_date: '2026-07-13',
    });
    expect(titled.structuredContent.posts[0].title).toBeNull();
    expect(titled.content[0].text).toContain(
      '- Tue 14 Jul 2026 08:00 UTC · X · scheduled · Untitled post'
    );
  });

  it('returns a generic user error without relaying upstream diagnostics', async () => {
    mockCallEdgeFunction.mockResolvedValueOnce({
      data: null,
      error: 'SQL connection failed at private-host.internal with key=secret',
    });
    const server = fakeServer();
    registerContentCalendarApp(server as never);
    const result = await server.tools.get('open_content_calendar')!.handler({});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('The content calendar could not load posts. Please retry.');
  });

  it('rejects calendar-normalized dates such as February 31', async () => {
    const server = fakeServer();
    registerContentCalendarApp(server as never);
    const result = await server.tools.get('open_content_calendar')!.handler({
      start_date: '2026-02-31',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('valid YYYY-MM-DD');
    expect(mockCallEdgeFunction).not.toHaveBeenCalled();
  });
});

const appEntry = (name: string) =>
  fileURLToPath(new URL('../../apps/' + name + '/src/mcp-app.ts', import.meta.url));

/** The view as it ships, minus the host SDK: one script with every local import inlined. */
function bundleView(name: string): string {
  return buildSync({
    entryPoints: [appEntry(name)],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    external: ['@modelcontextprotocol/ext-apps'],
    logLevel: 'silent',
  }).outputFiles[0].text;
}

describe('calendar view never schedules or moves a post itself', () => {
  // The shipped bundle can only call a tool by naming it. The write tools are not named.
  it('names only its own read tool in the shipped bundle', () => {
    const bundle = bundleView('content-calendar');
    expect(bundle).toContain('open_content_calendar');
    for (const writeTool of ['schedule_post', 'reschedule_post', 'schedule_content_plan']) {
      expect(bundle).not.toContain(writeTool);
    }
  });

  it('has no fixed or viewport-tall layer that would trap an inline frame', () => {
    const html = readFileSync(
      new URL('../../apps/content-calendar/mcp-app.html', import.meta.url),
      'utf8'
    );
    expect(html).not.toMatch(/position:\s*fixed|\d+vh\b|role="dialog"/);
    // Wide layout is seven flexible columns, never a fixed pixel grid.
    expect(html).toContain('repeat(7, minmax(0, 1fr))');
    expect(html).not.toMatch(/repeat\(7,\s*\d+px\)/);
  });

  const post = {
    id: 'p1',
    platform: 'twitter',
    platform_label: 'X',
    status: 'scheduled',
    title: 'Launch note',
    scheduled_at: '2026-07-15T12:00:00Z',
    published_at: null,
  };

  it('drafts a reschedule as a request that waits for approval', () => {
    const picked = reschedulePrompt(post, 'proj-1', 'Europe/London', '2026-07-16T09:00:00.000Z');
    expect(picked).toContain('X post "Launch note" (post p1, project proj-1)');
    expect(picked).toContain('Wed, 15 Jul 2026, 13:00 Europe/London (2026-07-15T12:00:00Z)');
    expect(picked).toContain('to Thu, 16 Jul 2026, 10:00 Europe/London (2026-07-16T09:00:00.000Z)');
    expect(picked).toMatch(
      /show me the options first, then wait for my explicit confirmation before you move, save, spend credits or schedule anything\.$/
    );
    expect(reschedulePrompt(post, 'proj-1', 'UTC')).toContain('suggest two or three open slots');
  });

  it('drafts a new post as a request that waits for approval', () => {
    const prompt = draftPostPrompt('2026-07-15', 'proj-1', 'Europe/London');
    expect(prompt).toContain('Wednesday 15 July (2026-07-15, Europe/London) in project proj-1');
    expect(prompt).toMatch(
      /show me the draft and proposed time first, then wait for my explicit confirmation before you save, spend credits or schedule anything\.$/
    );
  });

  it('drops a platform filter the newly loaded week cannot show, and keeps one it can', () => {
    const week = [{ platform: 'Twitter' }, { platform: 'instagram' }];
    expect(retainedPlatformFilter('twitter', week)).toBe('twitter');
    // The pills are drawn from the week's own platforms: a stale filter would be unclearable.
    expect(retainedPlatformFilter('tiktok', week)).toBeNull();
    expect(retainedPlatformFilter('twitter', [])).toBeNull();
    expect(retainedPlatformFilter(null, week)).toBeNull();
  });
});

describe('calendar agenda data', () => {
  const at = (id: string, scheduled_at: string | null) => ({
    id,
    platform: 'twitter',
    status: 'scheduled',
    title: null,
    scheduled_at,
    published_at: null,
  });

  it('groups posts by local day in time order and keeps all seven days', () => {
    const days = groupByDay(
      [at('b', '2026-07-15T18:00:00Z'), at('a', '2026-07-15T08:00:00Z'), at('no-time', null)],
      '2026-07-13',
      'UTC'
    );
    expect(days.map(day => day.date)).toEqual([
      '2026-07-13',
      '2026-07-14',
      '2026-07-15',
      '2026-07-16',
      '2026-07-17',
      '2026-07-18',
      '2026-07-19',
    ]);
    expect(days[2].posts.map(item => item.id)).toEqual(['a', 'b']);
    expect(days.every(day => day.inWeek)).toBe(true);
  });

  it('shows a late-UTC post on its local day instead of losing it', () => {
    // 23:30 UTC on Sunday is Monday morning in Tokyo: outside the requested week.
    const late = at('late', '2026-07-19T23:30:00Z');
    expect(localDateKey('2026-07-19T23:30:00Z', 'Asia/Tokyo')).toBe('2026-07-20');
    const days = groupByDay([late], '2026-07-13', 'Asia/Tokyo');
    expect(days).toHaveLength(8);
    expect(days[7]).toMatchObject({ date: '2026-07-20', inWeek: false });
    expect(days[7].posts[0].id).toBe('late');
  });

  it('describes an empty week, and offers the next post only without a platform filter', () => {
    const next = {
      scheduled_at: '2026-07-29T09:30:00Z',
      platform: 'twitter',
      week_start: '2026-07-27',
    };
    expect(emptyWeekView(null, null)).toEqual({
      kind: 'plain',
      text: "When you schedule posts, they'll appear here.",
    });
    expect(emptyWeekView(next, null)).toEqual({
      kind: 'next',
      text: 'Nothing is scheduled this week.',
      nextLine: 'Next post: Wed 29 Jul on X',
      buttonLabel: 'Show that week',
      weekStart: '2026-07-27',
    });
    expect(emptyWeekView(next, 'instagram').kind).toBe('plain');
    expect(weekRangeLabel(['2026-11-16', '2026-11-22'])).toBe('16 – 22 Nov 2026');
    expect(weekRangeLabel(['2026-11-30', '2026-12-06'])).toBe('30 Nov – 6 Dec 2026');
  });
});

describe('MCP App teardown lifecycle', () => {
  it.each(['content-calendar', 'analytics-pulse'])(
    '%s acknowledges teardown before connecting',
    name => {
      const connected = vi.fn();
      let instance: FixtureApp | undefined;
      class FixtureApp {
        onteardown?: () => unknown;
        constructor() {
          instance = this;
        }
        connect() {
          // A host can request teardown immediately after connecting.
          expect(typeof this.onteardown).toBe('function');
          expect(this.onteardown?.()).toEqual({});
          connected();
        }
      }
      const code = bundleView(name);
      const context = createContext({
        exports: {},
        module: { exports: {} },
        // The bridge arms a loading timeout; the fixture host never fires it.
        setTimeout: () => 0,
        clearTimeout: () => undefined,
        require(id: string) {
          if (id === '@modelcontextprotocol/ext-apps') return { App: FixtureApp };
          throw new Error('Unexpected app dependency: ' + id);
        },
        document: {
          addEventListener: vi.fn(),
          querySelectorAll: () => [],
          getElementById: () => null,
        },
      });
      new Script(code, { filename: name + '/mcp-app.ts' }).runInContext(context);
      expect(connected).toHaveBeenCalledOnce();
      expect(instance?.onteardown?.()).toEqual({});
    }
  );
});

describe('calendar view week navigation', () => {
  interface FakeNode {
    textContent: string;
    children: FakeNode[];
    click?: () => void;
    [key: string]: unknown;
  }
  function fakeNode(): FakeNode {
    const node: FakeNode = {
      textContent: '',
      children: [],
      className: '',
      classList: { add: () => undefined },
      setAttribute: () => undefined,
      append: (...kids: FakeNode[]) => void node.children.push(...kids),
      replaceChildren: (...kids: FakeNode[]) => void (node.children = kids),
      addEventListener: (event: string, handler: () => void) => {
        if (event === 'click') node.click = handler;
      },
    };
    return node;
  }
  const all = (node: FakeNode): FakeNode[] => [node, ...node.children.flatMap(all)];
  const settle = () => new Promise(resolve => setImmediate(resolve));

  const post = (id: string, platform: string, day: string) => ({
    id,
    platform,
    status: 'scheduled',
    title: id,
    scheduled_at: `${day}T12:00:00Z`,
    published_at: null,
  });
  const week = (start: string, posts: unknown[]) => ({
    structuredContent: { start_date: start, project_id: 'proj-1', posts },
  });

  function mountCalendar() {
    const ids: Record<string, FakeNode> = {};
    for (const id of ['root', 'subtitle', 'timezone', 'status', 'toolbar']) ids[id] = fakeNode();
    const callServerTool = vi.fn();
    let instance: { ontoolresult?: (result: unknown) => void } | undefined;
    class FixtureApp {
      callServerTool = callServerTool;
      constructor() {
        instance = this;
      }
      connect() {
        return Promise.resolve();
      }
    }
    const context = createContext({
      exports: {},
      module: { exports: {} },
      setTimeout: () => 0,
      clearTimeout: () => undefined,
      require(id: string) {
        if (id === '@modelcontextprotocol/ext-apps') return { App: FixtureApp };
        throw new Error('Unexpected app dependency: ' + id);
      },
      document: {
        addEventListener: vi.fn(),
        querySelectorAll: () => [],
        getElementById: (id: string) => ids[id] ?? null,
        createElement: () => fakeNode(),
      },
    });
    new Script(bundleView('content-calendar')).runInContext(context);
    const press = (label: string) => {
      const target = [...all(ids.toolbar), ...all(ids.root)].find(
        node => node.click && node.textContent === label
      );
      if (!target?.click) throw new Error('No button labelled ' + label);
      target.click();
    };
    const labels = () => all(ids.toolbar).map(node => node.textContent);
    return {
      ids,
      callServerTool,
      press,
      labels,
      deliver: (r: unknown) => instance?.ontoolresult?.(r),
    };
  }

  it('drops a filter the next week cannot show, instead of an empty week with no way back', async () => {
    const view = mountCalendar();
    await settle();
    view.deliver(
      week('2026-07-13', [post('a', 'twitter', '2026-07-14'), post('b', 'instagram', '2026-07-15')])
    );
    view.press('X');
    expect(view.ids.subtitle.textContent).toContain('1 post on X');

    // The next week has one platform, so no filter pills are drawn at all.
    view.callServerTool.mockResolvedValueOnce(
      week('2026-07-20', [post('c', 'instagram', '2026-07-21')])
    );
    view.press('Next ›');
    await settle();
    expect(view.labels()).not.toContain('All');
    expect(view.ids.subtitle.textContent).toMatch(/· 1 post$/);
    expect(all(view.ids.root).some(node => node.textContent === 'c')).toBe(true);
  });

  it('keeps a filter the next week can still show', async () => {
    const view = mountCalendar();
    await settle();
    const both = (start: string, day: string) =>
      week(start, [post('a' + day, 'twitter', day), post('b' + day, 'instagram', day)]);
    view.deliver(both('2026-07-13', '2026-07-14'));
    view.press('X');
    view.callServerTool.mockResolvedValueOnce(both('2026-07-20', '2026-07-21'));
    view.press('Next ›');
    await settle();
    expect(view.ids.subtitle.textContent).toContain('1 post on X');
  });

  it('keeps the navigation error on screen after the render that follows it', async () => {
    const view = mountCalendar();
    await settle();
    view.deliver(week('2026-07-13', [post('a', 'twitter', '2026-07-14')]));
    for (const failure of [
      () => view.callServerTool.mockRejectedValueOnce(new Error('offline')),
      () => view.callServerTool.mockResolvedValueOnce({ isError: true, content: [] }),
    ]) {
      failure();
      view.press('Next ›');
      await settle();
      expect(view.ids.status.textContent).toBe(
        'That week could not load. Ask in chat to open the calendar for it.'
      );
      // The week on screen is still the one that loaded.
      expect(all(view.ids.root).some(node => node.textContent === 'a')).toBe(true);
    }
    // A later success clears it.
    view.callServerTool.mockResolvedValueOnce(
      week('2026-07-20', [post('c', 'twitter', '2026-07-21')])
    );
    view.press('Next ›');
    await settle();
    expect(view.ids.status.textContent).toBe('');
  });
});

describe('Content Calendar v1 default / MCP_CALENDAR_PULSE_V2_ENABLED gating', () => {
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
    'defaults to v1 URI, descriptor, scopes payload, and text fallback when flag is %j',
    async flag => {
      if (flag === undefined) vi.stubEnv('MCP_CALENDAR_PULSE_V2_ENABLED', undefined as never);
      else vi.stubEnv('MCP_CALENDAR_PULSE_V2_ENABLED', flag);

      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          posts: [
            {
              id: '22222222-2222-4222-8222-222222222222',

              project_id: '11111111-1111-4111-8111-111111111111',
              platform: 'instagram',
              status: 'pending',
              title: 'Social Post',
              external_post_id: null,
              scheduled_at: '2026-07-15T12:00:00Z',
              published_at: null,
              created_at: '2026-07-14T09:00:00Z',
            },
          ],
        },
        error: null,
      });

      const server = fakeServer();
      registerContentCalendarApp(server as never);

      const tool = server.tools.get('open_content_calendar');
      expect(tool?.config._meta.ui.resourceUri).toBe('ui://content-calendar/v1/mcp-app.html');
      expect(tool?.config._meta['ui/resourceUri']).toBe('ui://content-calendar/v1/mcp-app.html');
      expect(tool?.config._meta['openai/outputTemplate']).toBeUndefined();
      expect(tool?.config.outputSchema).toHaveProperty('scopes');
      expect(tool?.config.outputSchema).not.toHaveProperty('next_post');
      expect(server.resources.has('ui://content-calendar/v1/mcp-app.html')).toBe(true);
      expect(server.resources.has('ui://content-calendar/v2/mcp-app.html')).toBe(false);

      const result = await requestContext.run(
        {
          userId: 'user-1',
          scopes: ['mcp:read', 'mcp:distribute'],
          token: 'test-token',
          creditsUsed: 0,
          assetsGenerated: 0,
          projectId: null,
        },
        () =>
          tool!.handler({
            project_id: '11111111-1111-4111-8111-111111111111',
            start_date: '2026-07-13',
          })
      );

      expect(result.structuredContent).toMatchObject({
        start_date: '2026-07-13',
        project_id: '11111111-1111-4111-8111-111111111111',
        scopes: ['mcp:read', 'mcp:distribute'],
        posts: [{ id: '22222222-2222-4222-8222-222222222222', title: 'Social Post' }],
      });
      expect(result.structuredContent.posts[0]).not.toHaveProperty('platform_label');
      expect(result.structuredContent).not.toHaveProperty('next_post');
      expect(result.content[0].text).toBe('Loaded 1 calendar post from 2026-07-13.');
    }
  );

  const CALENDAR_V1_URI = 'ui://content-calendar/v1/mcp-app.html';
  const CALENDAR_V2_URI = 'ui://content-calendar/v2/mcp-app.html';
  const CALENDAR_UNAVAILABLE_MARKER = 'Content Calendar app bundle missing';

  function buildCalendarHtmlFixture(version: 'v1' | 'v2'): string {
    const templateFile = version === 'v1' ? 'mcp-app.v1.html' : 'mcp-app.html';
    const entryRel = version === 'v1' ? 'src/mcp-app.v1.ts' : 'src/mcp-app.ts';
    const scriptTag = `<script type="module" src="/${entryRel}"></script>`;
    const template = readFileSync(
      new URL(`../../apps/content-calendar/${templateFile}`, import.meta.url),
      'utf8'
    );
    expect(template).toContain(scriptTag);
    const bundled = buildSync({
      entryPoints: [
        fileURLToPath(new URL(`../../apps/content-calendar/${entryRel}`, import.meta.url)),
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

  function stubPublishedCalendarHtml(files: ReadonlyMap<string, string>) {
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

  async function readCalendarResource(v2Enabled: boolean) {
    vi.stubEnv('MCP_CALENDAR_PULSE_V2_ENABLED', v2Enabled ? 'true' : (undefined as never));
    const server = fakeServer();
    registerContentCalendarApp(server as never);
    const uri = v2Enabled ? CALENDAR_V2_URI : CALENDAR_V1_URI;
    const otherUri = v2Enabled ? CALENDAR_V1_URI : CALENDAR_V2_URI;
    expect(server.resources.has(otherUri)).toBe(false);
    const resource = server.resources.get(uri);
    expect(resource).toBeDefined();
    return resource!.handler();
  }

  function assertCalendarVersionedHtml(
    version: 'v1' | 'v2',
    read: { contents: Array<{ uri: string; mimeType?: string; text: string }> },
    expectedHtml: string
  ) {
    const expectedUri = version === 'v1' ? CALENDAR_V1_URI : CALENDAR_V2_URI;
    expect(read.contents[0].uri).toBe(expectedUri);
    expect(read.contents[0].mimeType).toBe('text/html;profile=mcp-app');
    expect(read.contents[0].text).toBe(expectedHtml);
    expect(read.contents[0].text).not.toContain(CALENDAR_UNAVAILABLE_MARKER);
    if (version === 'v1') {
      expect(read.contents[0].text).toContain('permission-banner-slot');
      expect(read.contents[0].text).toContain('reschedule_post');
      expect(read.contents[0].text).not.toContain('Show that week');
      expect(read.contents[0].text).not.toContain('Draft post in chat');
    } else {
      expect(read.contents[0].text).toContain('Show that week');
      expect(read.contents[0].text).toContain('Draft post in chat');
      expect(read.contents[0].text).toContain('id="timezone"');
      expect(read.contents[0].text).not.toContain('reschedule_post');
      expect(read.contents[0].text).not.toContain('schedule_post');
      expect(read.contents[0].text).not.toContain('permission-banner-slot');
    }
  }

  it('serves built v1 HTML under v1 URI and built v2 HTML under v2 URI without mixing', async () => {
    const v1PackagedUrl = new URL(
      '../../dist/apps/content-calendar/v1/mcp-app.html',
      import.meta.url
    );
    const v2PackagedUrl = new URL(
      '../../dist/apps/content-calendar/v2/mcp-app.html',
      import.meta.url
    );

    if (process.env.MCP_VERIFY_BUILT_APP_BUNDLES === '1') {
      const v1BuiltBytes = readFileSync(
        new URL('../../apps/content-calendar/dist/v1/mcp-app.v1.html', import.meta.url)
      );
      const v2BuiltBytes = readFileSync(
        new URL('../../apps/content-calendar/dist/v2/mcp-app.html', import.meta.url)
      );
      const v1PackagedBytes = readFileSync(v1PackagedUrl);
      const v2PackagedBytes = readFileSync(v2PackagedUrl);
      expect(v1PackagedBytes.equals(v1BuiltBytes)).toBe(true);
      expect(v2PackagedBytes.equals(v2BuiltBytes)).toBe(true);
      expect(v1PackagedBytes.equals(v2PackagedBytes)).toBe(false);

      const v1Read = await readCalendarResource(false);
      const v2Read = await readCalendarResource(true);
      assertCalendarVersionedHtml('v1', v1Read, v1BuiltBytes.toString('utf8'));
      assertCalendarVersionedHtml('v2', v2Read, v2BuiltBytes.toString('utf8'));
      expect(v2Read.contents[0].text).not.toBe(v1Read.contents[0].text);
      return;
    }

    const v1Html = buildCalendarHtmlFixture('v1');
    const v2Html = buildCalendarHtmlFixture('v2');
    expect(v1Html).not.toBe(v2Html);
    const v1Path = fileURLToPath(v1PackagedUrl);
    const v2Path = fileURLToPath(v2PackagedUrl);
    const { spy, readPaths } = stubPublishedCalendarHtml(
      new Map([
        [v1Path, v1Html],
        [v2Path, v2Html],
      ])
    );
    try {
      const v1Read = await readCalendarResource(false);
      expect(readPaths).toContain(v1Path);
      expect(readPaths).not.toContain(v2Path);
      assertCalendarVersionedHtml('v1', v1Read, v1Html);

      readPaths.length = 0;
      const v2Read = await readCalendarResource(true);
      expect(readPaths).toContain(v2Path);
      expect(readPaths).not.toContain(v1Path);
      assertCalendarVersionedHtml('v2', v2Read, v2Html);
      expect(v2Read.contents[0].text).not.toBe(v1Read.contents[0].text);
    } finally {
      spy.mockRestore();
    }
  });

  it('returns unavailable HTML without cross-version fallback when a versioned bundle is missing', async () => {
    const v1Html = buildCalendarHtmlFixture('v1');
    const v2Html = buildCalendarHtmlFixture('v2');
    const v1Path = fileURLToPath(
      new URL('../../dist/apps/content-calendar/v1/mcp-app.html', import.meta.url)
    );
    const v2Path = fileURLToPath(
      new URL('../../dist/apps/content-calendar/v2/mcp-app.html', import.meta.url)
    );

    const onlyV1 = stubPublishedCalendarHtml(new Map([[v1Path, v1Html]]));
    try {
      const v2Read = await readCalendarResource(true);
      expect(v2Read.contents[0].uri).toBe(CALENDAR_V2_URI);
      expect(v2Read.contents[0].text).toContain(CALENDAR_UNAVAILABLE_MARKER);
      expect(v2Read.contents[0].text).not.toContain('permission-banner-slot');
      expect(v2Read.contents[0].text).not.toContain('reschedule_post');
      expect(v2Read.contents[0].text).not.toContain('Show that week');
      expect(v2Read.contents[0].text).not.toContain('Draft post in chat');
      expect(v2Read.contents[0].text).not.toContain('id="timezone"');
    } finally {
      onlyV1.spy.mockRestore();
    }

    const onlyV2 = stubPublishedCalendarHtml(new Map([[v2Path, v2Html]]));
    try {
      const v1Read = await readCalendarResource(false);
      expect(v1Read.contents[0].uri).toBe(CALENDAR_V1_URI);
      expect(v1Read.contents[0].text).toContain(CALENDAR_UNAVAILABLE_MARKER);
      expect(v1Read.contents[0].text).not.toContain('permission-banner-slot');
      expect(v1Read.contents[0].text).not.toContain('reschedule_post');
      expect(v1Read.contents[0].text).not.toContain('Show that week');
      expect(v1Read.contents[0].text).not.toContain('Draft post in chat');
      expect(v1Read.contents[0].text).not.toContain('id="timezone"');
    } finally {
      onlyV2.spy.mockRestore();
    }
  });
});
