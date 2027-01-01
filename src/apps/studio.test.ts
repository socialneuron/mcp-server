import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callEdgeFunction } from '../lib/edge-function.js';
import { wrapToolWithScanner } from '../lib/register-tools.js';
import { requestContext } from '../lib/request-context.js';
import { scan } from '../lib/agent-harness/scanner.js';
import { registerAnalyticsPulseApp } from './analytics-pulse.js';
import { registerContentCalendarApp } from './content-calendar.js';
import { registerMediaPreviewApp } from './media-preview.js';
import { appFolders } from './studio.js';

const PROJECT = '11111111-1111-4111-8111-111111111111';
const REFUSED = 'Book at https://example.com\nme@example.com';
type Handler = (
  args: Record<string, unknown>
) => Promise<{ structuredContent: Record<string, unknown> }>;
type Page = () => Promise<{ contents: Array<{ text: string }> }>;

const VIEWS = {
  'content-calendar': registerContentCalendarApp,
  'analytics-pulse': registerAnalyticsPulseApp,
  'media-preview': registerMediaPreviewApp,
};

function register(app: keyof typeof VIEWS) {
  const tools = new Map<string, Handler>();
  let uri = '';
  let page!: Page;
  const configs: unknown[] = [];
  VIEWS[app]({
    registerTool: (name: string, config: unknown, run: Handler) => {
      configs.push(config);
      tools.set(name, run);
    },
    registerResource: (_name: string, at: string, config: unknown, read: Page) => {
      configs.push(config);
      uri = at;
      page = read;
    },
  } as never);
  // The schemas as plain JSON, so two registrations can be compared.
  return { tools, uri, page, seal: JSON.stringify(configs) };
}
const on = () => vi.stubEnv('MCP_STUDIO_VIEWS_ENABLED', 'true');
/** Answers with the folder a page came from. `missing` folders don't exist. */
function pages(missing: string[] = []) {
  vi.spyOn(fs, 'readFile').mockImplementation(async path => {
    const app = /([a-z-]+)\/(?:v\d\/)?mcp-app\.html$/.exec(String(path))![1];
    if (missing.includes(app)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return `page of ${app}`;
  });
  syncBuiltinESMExports();
}

beforeEach(() => {
  vi.stubEnv('MCP_APP_UI_DOMAIN', 'https://studio.example.org');
  vi.mocked(callEdgeFunction).mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

describe('the Studio switch', () => {
  it.each([undefined, '', 'false', 'TRUE', '1'])('is off for %s', value => {
    if (value !== undefined) vi.stubEnv('MCP_STUDIO_VIEWS_ENABLED', value);
    expect(appFolders('content-calendar')).toEqual(['content-calendar']);
  });

  it.each(Object.keys(VIEWS) as Array<keyof typeof VIEWS>)(
    'changes only the page of %s',
    async app => {
      pages();
      const off = register(app);
      expect((await off.page()).contents[0].text).toBe(`page of ${app}`);
      on();
      const studio = register(app);
      expect((await studio.page()).contents[0].text).toBe('page of studio');
      expect([studio.uri, [...studio.tools.keys()]]).toEqual([off.uri, [...off.tools.keys()]]);
    }
  );

  it.each(['content-calendar', 'analytics-pulse'] as const)(
    'keeps the first address of %s when the newer cards are switched on too',
    async app => {
      pages();
      const first = register(app).uri;
      vi.stubEnv('MCP_CALENDAR_PULSE_V2_ENABLED', 'true');
      expect(register(app).uri).not.toBe(first);
      on();
      const studio = register(app);
      expect(studio.uri).toBe(first);
      expect((await studio.page()).contents[0].text).toBe('page of studio');
    }
  );

  it('changes what the calendar tool says about itself only when on', () => {
    const off = register('content-calendar').seal;
    for (const field of ['caption', 'media_type', 'media_key']) expect(off).not.toContain(field);
    on();
    const studio = register('content-calendar').seal;
    expect(studio).toContain('media_type');
    // The key goes to the page, so the model's description of the answer never names it.
    expect(studio).not.toContain('media_key');
    // The Studio page has neither of these, so the words must not promise them.
    for (const promise of ['filter', 'suggest a slot']) {
      expect(off).toContain(promise);
      expect(studio).not.toContain(promise);
    }
  });

  it.each(['analytics-pulse', 'media-preview'] as const)(
    'changes nothing %s says about itself',
    app => {
      const off = register(app).seal;
      on();
      expect(register(app).seal).toBe(off);
    }
  );

  it.each(Object.keys(VIEWS) as Array<keyof typeof VIEWS>)(
    'falls back to the old page of %s when the Studio file is missing',
    async app => {
      on();
      pages(['studio']);
      expect((await register(app).page()).contents[0].text).toBe(`page of ${app}`);
    }
  );
});

describe('pictures in the Studio calendar', () => {
  const ORIGIN = `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`;
  const row = {
    id: 'p1',
    project_id: PROJECT,
    platform: 'Instagram',
    status: 'scheduled',
    scheduled_at: '2026-07-14T09:00:00Z',
    created_at: '2026-07-14T09:00:00Z',
    media_key: 'org_1/user_2/a.png',
  };
  const open = async () => {
    vi.mocked(callEdgeFunction).mockResolvedValueOnce({
      data: { success: true, posts: [row] },
      error: null,
    });
    const { tools, page } = register('content-calendar');
    const result = await tools.get('open_content_calendar')!({
      project_id: PROJECT,
      start_date: '2026-07-13',
    });
    return {
      asked: vi.mocked(callEdgeFunction).mock.calls.at(-1)![1].include_media_key,
      model: JSON.stringify(result.structuredContent),
      page: (result as { _meta?: unknown })._meta,
      from: ((await page()).contents[0] as never as { _meta: { ui: { csp: object } } })._meta.ui
        .csp,
    };
  };
  const none = { connectDomains: [], resourceDomains: [], frameDomains: [] };

  it('are asked for only with the switch on and our storage named', async () => {
    pages();
    vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', ORIGIN);
    const off = await open();
    expect(off).toMatchObject({ asked: undefined, from: none });
    expect(off.page).toBeUndefined();
    on();
    const studio = await open();
    expect(studio.model).not.toContain(row.media_key);
    expect(studio).toMatchObject({
      asked: true,
      page: { media_keys: { p1: row.media_key } },
      from: { ...none, resourceDomains: [ORIGIN] },
    });
    vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', '');
    expect(await open()).toMatchObject({ asked: undefined, from: none });
  });
});

describe('the person’s own ID in a file key', () => {
  // The last twelve characters read as a phone number.
  const own = 'aaaaaaaa-bbbb-4ccc-8ddd-a1234567890b';
  const media_key = `org_personal/user_${own}/images/a.png`;
  const open = async (userId: string, captions = ['New cups are in']) => {
    vi.stubEnv('MCP_TRANSPORT', 'http');
    vi.stubEnv(
      'MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN',
      `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`
    );
    on();
    vi.mocked(callEdgeFunction).mockResolvedValueOnce({
      data: {
        success: true,
        posts: captions.map((caption, index) => ({
          id: `p${index + 1}`,
          project_id: PROJECT,
          platform: 'Instagram',
          status: 'scheduled',
          scheduled_at: '2026-07-14T09:00:00Z',
          created_at: '2026-07-14T09:00:00Z',
          caption,
          ...(index ? {} : { media_key }),
        })),
      },
      error: null,
    });
    const { tools } = register('content-calendar');
    const store = {
      userId,
      scopes: ['mcp:read'],
      token: 'validated',
      creditsUsed: 0,
      assetsGenerated: 0,
      projectId: null,
    };
    // Through the scanner, as every answer goes out: it can still refuse the whole of it.
    const run = wrapToolWithScanner('open_content_calendar', tools.get('open_content_calendar')!);
    return (await requestContext.run(store, () =>
      run({ project_id: PROJECT, start_date: '2026-07-13' })
    )) as {
      isError?: boolean;
      structuredContent: { posts: object[] };
      _meta?: { media_keys: object };
    };
  };
  const keys = async (userId: string) => (await open(userId))._meta!.media_keys;

  it('hides user-scoped file keys whose digits match a phone pattern (strict public scanner boundary)', async () => {
    vi.stubEnv('SCANNER_AUTHENTICATED_R2_USER_NAMESPACE_V1', 'true');
    expect(await keys(own)).toEqual({ p1: '[REDACTED]' });
  });
  it.each(['New cups are in…', 'Our Brand™ cups', 'Two  spaces'])(
    'hides the refused key and keeps the week open when another post says "%s"',
    async caption => {
      vi.stubEnv('SCANNER_AUTHENTICATED_R2_USER_NAMESPACE_V1', 'true');
      const result = await open(own, ['Plain words', caption]);
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent.posts).toHaveLength(2);
      expect(result._meta!.media_keys).toEqual({ p1: '[REDACTED]' });
    }
  );
  it('stays consistent across callers when scanner flag changes', async () => {
    vi.stubEnv('SCANNER_AUTHENTICATED_R2_USER_NAMESPACE_V1', 'true');
    expect(await keys('bbbbbbbb-bbbb-4ccc-8ddd-bbbbbbbbbbbb')).toEqual({ p1: '[REDACTED]' });
    vi.stubEnv('SCANNER_AUTHENTICATED_R2_USER_NAMESPACE_V1', 'false');
    expect(await keys(own)).toEqual({ p1: '[REDACTED]' });
  });
});

describe('what the Studio calendar gets', () => {
  const post = {
    id: '22222222-2222-4222-8222-222222222222',
    project_id: PROJECT,
    platform: 'Instagram',
    status: 'scheduled',
    title: 'Morning',
    caption: 'We open at 7.',
    media_type: 'IMAGE',
    has_media: true,
    scheduled_at: '2026-07-14T09:00:00Z',
    created_at: '2026-07-14T09:00:00Z',
  };
  const open = async (posts: unknown[]) => {
    vi.mocked(callEdgeFunction).mockResolvedValueOnce({
      data: { success: true, posts },
      error: null,
    });
    return register('content-calendar').tools.get('open_content_calendar')!({
      project_id: PROJECT,
      start_date: '2026-07-13',
    });
  };

  it('is the start of the caption and the media type, only when on', async () => {
    const [off] = (await open([post])).structuredContent.posts as Array<object>;
    expect(off).not.toHaveProperty('caption');
    expect(off).not.toHaveProperty('media_type');
    on();
    expect((await open([post])).structuredContent.posts).toMatchObject([
      { caption: 'We open at 7.', media_type: 'IMAGE' },
    ]);
  });

  it('hides only the text the output scanner would refuse', async () => {
    on();
    const result = await open([post, { ...post, id: 'p2', caption: REFUSED }]);
    expect(
      scan(JSON.stringify(result), { mode: 'sanitize', source: 'mcp_tool_output' }).passed
    ).toBe(true);
    expect(result.structuredContent.posts).toMatchObject([
      { caption: 'We open at 7.' },
      { caption: '[REDACTED]', title: 'Morning' },
    ]);
  });
});

it('hides only the title the output scanner would refuse in the results', async () => {
  on();
  const row = (id: string, title: string) => ({
    post_id: id,
    platform: 'youtube',
    views: 10,
    captured_at: '2026-07-14T10:00:00Z',
    posts: { title, platform: 'youtube', published_at: null },
  });
  vi.mocked(callEdgeFunction).mockResolvedValueOnce({
    data: { success: true, basis: 'published', rows: [row('a', 'Fine'), row('b', REFUSED)] },
    error: null,
  });
  const result = await register('analytics-pulse').tools.get('open_analytics_pulse')!({
    project_id: PROJECT,
  });
  expect(scan(JSON.stringify(result), { mode: 'sanitize', source: 'mcp_tool_output' }).passed).toBe(
    true
  );
  expect(
    (result.structuredContent.posts as Array<{ title: string }>).map(post => post.title)
  ).toEqual(['Fine', '[REDACTED]']);
});

describe('versioned Studio resources', () => {
  it.each(Object.keys(VIEWS) as Array<keyof typeof VIEWS>)(
    'uses a separate cache address for %s only after opt-in',
    async app => {
      pages();
      const old = register(app);
      vi.stubEnv('MCP_STUDIO_VERSIONED_RESOURCES_ENABLED', 'true');
      expect(register(app).uri).toBe(old.uri);
      on();
      const next = register(app);
      expect(next.uri).toBe('ui://' + app + '/v1/studio-1/mcp-app.html');
      expect((await next.page()).contents[0].text).toBe('page of studio');
      vi.stubEnv('MCP_STUDIO_VERSIONED_RESOURCES_ENABLED', 'false');
      expect(register(app).uri).toBe(old.uri);
    }
  );
  it.each(Object.keys(VIEWS) as Array<keyof typeof VIEWS>)(
    'never serves the old %s file at the new address',
    async app => {
      on();
      vi.stubEnv('MCP_STUDIO_VERSIONED_RESOURCES_ENABLED', 'true');
      pages(['studio']);
      const text = (await register(app).page()).contents[0].text;
      expect(text).not.toContain('page of');
      expect(text).toMatch(/unavailable|could not|try again/i);
    }
  );
});

it.each(['studio', 'release'])(
  'requires an explicit HTTPS origin for %s host metadata',
  async mode => {
    const { appUiMetadata } = await import('./ui-metadata.js');
    const csp = { connectDomains: [], resourceDomains: [], frameDomains: [] };
    vi.stubEnv('MCP_TRANSPORT', 'http');
    vi.stubEnv('MCP_APP_UI_DOMAIN', '  ');
    if (mode === 'studio') on();
    else vi.stubEnv('MCP_APPS_RELEASE_MODE', 'true');
    expect(() => appUiMetadata(csp)).toThrow(/MCP_APP_UI_DOMAIN/);
    expect(appUiMetadata(csp, { uiDomain: false }).ui.domain).toBeUndefined();
    vi.stubEnv('MCP_APP_UI_DOMAIN', 'https://studio.example.org/');
    expect(appUiMetadata(csp).ui.domain).toBe('https://studio.example.org');
  }
);

it('lets self-hosted production HTTP start without a UI domain until Studio is enabled', async () => {
  const { requireAppUiDomain } = await import('./ui-metadata.js');
  vi.stubEnv('MCP_TRANSPORT', 'http');
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('MCP_APP_UI_DOMAIN', undefined);
  vi.stubEnv('MCP_STUDIO_VIEWS_ENABLED', 'false');
  vi.stubEnv('MCP_APPS_RELEASE_MODE', undefined);
  expect(requireAppUiDomain()).toBeUndefined();
  on();
  expect(() => requireAppUiDomain()).toThrow(/MCP_APP_UI_DOMAIN/);
  vi.stubEnv('MCP_APP_UI_DOMAIN', 'http://studio.example.org');
  expect(() => requireAppUiDomain()).toThrow(/HTTPS origin/);
});
