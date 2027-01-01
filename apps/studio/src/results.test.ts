// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mountResults } from './results.js';
import type { Result } from './ui.js';

const project = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const tiktok = { platform: 'tiktok', posts: 1, views: 6, engagement: 1 };
const instagram = { platform: 'instagram', posts: 2, views: 14, engagement: 2 };
const post = (platform: string, title: string, views: number, captured_at: string) => ({
  platform,
  title,
  views,
  captured_at,
  likes: 1,
  comments: 0,
  shares: 0,
  engagement_rate: 10,
});
function sample(overrides: Record<string, unknown> = {}): Result {
  return {
    structuredContent: {
      project_id: project,
      platform: null,
      days: 30,
      summary: { views: 20, engagement: 3, engagement_rate: 15, posts: 3, published: 5 },
      platform_totals: [instagram, tiktok],
      posts: [
        post('Instagram', 'At the lake', 10, '2026-12-18T07:30:00Z'),
        post('TikTok', 'Up the hill', 6, '2026-12-21T19:00:00Z'),
        post('Instagram', 'In the park', 4, '2026-12-16T12:00:00Z'),
      ],
      ...overrides,
    },
  };
}

function setup(initial: Result = sample()) {
  const root = document.createElement('main');
  document.body.append(root);
  const bridge = { callServerTool: vi.fn(), sendMessage: vi.fn(), openLink: vi.fn() };
  const view = mountResults(bridge, root);
  view.accept(initial);
  const click = (id: string) => {
    const node = root.querySelector<HTMLButtonElement>('[data-focus="' + id + '"]')!;
    node.focus();
    node.click();
  };
  const titles = () => Array.from(root.querySelectorAll('.best .rowText b'), b => b.textContent);
  return { root, bridge, click, titles, view };
}

afterEach(() => document.body.replaceChildren());

it('separates measured posts from all published posts and dates the newest displayed capture in UTC', () => {
  const { root, titles, click } = setup();
  expect(root.textContent).toContain('3 of 5 published posts measured');
  expect(root.textContent).toContain('21 Dec 2026');
  expect(titles()).toEqual(['At the lake', 'In the park']);
  click('net-tiktok');
  expect(titles()).toEqual(['Up the hill']);
  expect(root.textContent).toContain('Most viewed on TikTok');
});

it('does not turn missing published totals into complete coverage, or missing top rows into zero', () => {
  const { root, titles, click } = setup(
    sample({
      summary: { views: 20, engagement: 3, engagement_rate: 15, posts: 3 },
      posts: [post('Instagram', 'Only returned row', 10, 'unknown')],
    })
  );
  expect(root.textContent).toContain('3 posts measured');
  expect(root.textContent).toContain('Published total unknown');
  expect(root.textContent).not.toMatch(/Invalid Date|3 of 3/);
  click('net-tiktok');
  expect(titles()).toEqual([]);
  expect(root.textContent).toContain('No TikTok posts in the returned list');
});

it.each([
  ['project', { project_id: other, days: 7 }],
  ['period', { days: 90 }],
  ['network', { days: 7, platform: 'tiktok' }],
  ['malformed metrics', { days: 7, summary: { posts: 1, views: null } }],
])('keeps the current screen and keyboard focus when a response changes %s', async (_, change) => {
  const { root, bridge, click, titles } = setup();
  bridge.callServerTool.mockResolvedValueOnce(sample({ ...change, posts: [] }));
  click('days-7');
  await vi.waitFor(() => expect(root.querySelector('.notice.warn')).toBeTruthy());
  expect(titles()).toEqual(['At the lake', 'In the park']);
  expect(root.querySelector('[aria-pressed="true"][data-focus="days-30"]')).toBeTruthy();
  expect(document.activeElement?.getAttribute('data-focus')).toBe('days-7');
});

it('retains focus in flight, on success and on refusal, with one read per period change', async () => {
  const { root, bridge, click } = setup();
  let finish!: (v: Result) => void;
  bridge.callServerTool.mockReturnValueOnce(
    new Promise(resolve => {
      finish = resolve;
    })
  );
  click('days-7');
  expect(document.activeElement?.getAttribute('data-focus')).toBe('days-7');
  click('days-7');
  expect(bridge.callServerTool).toHaveBeenCalledTimes(1);
  expect(bridge.callServerTool).toHaveBeenCalledWith({
    name: 'open_analytics_pulse',
    arguments: { project_id: project, days: 7 },
  });
  finish(sample({ days: 7 }));
  await vi.waitFor(() =>
    expect(root.querySelector('[aria-pressed="true"][data-focus="days-7"]')).toBeTruthy()
  );
  expect(document.activeElement?.getAttribute('data-focus')).toBe('days-7');
  bridge.callServerTool.mockRejectedValueOnce(Error('offline'));
  click('days-90');
  await vi.waitFor(() => expect(root.querySelector('.notice.warn')).toBeTruthy());
  expect(document.activeElement?.getAttribute('data-focus')).toBe('days-90');
});

it('rejects rows outside a scoped network and does not drop its platform on navigation', async () => {
  const { root, bridge, click, titles } = setup(
    sample({
      platform: 'instagram',
      platform_totals: [instagram],
      summary: { views: 14, engagement: 2, engagement_rate: 14.29, posts: 2 },
      posts: [post('Instagram', 'At the lake', 10, '2026-12-20T12:00:00Z')],
    })
  );
  bridge.callServerTool.mockResolvedValueOnce(sample({ days: 7, platform: 'instagram' }));
  click('days-7');
  expect(bridge.callServerTool).toHaveBeenCalledWith({
    name: 'open_analytics_pulse',
    arguments: { project_id: project, days: 7, platform: 'instagram' },
  });
  await vi.waitFor(() => expect(root.querySelector('.notice.warn')).toBeTruthy());
  expect(titles()).toEqual(['At the lake']);
});

it('resets the network on a new brand and ignores a late result from the previous brand', async () => {
  const { root, view, bridge, click, titles } = setup();
  click('net-tiktok');
  let finish!: (v: Result) => void;
  bridge.callServerTool.mockReturnValueOnce(
    new Promise(resolve => {
      finish = resolve;
    })
  );
  click('days-7');
  view.accept(
    sample({
      project_id: other,
      posts: [post('instagram', 'New brand', 4, '2026-12-21T08:00:00Z')],
    })
  );
  finish(sample({ days: 7 }));
  await Promise.resolve();
  expect(root.querySelector('[aria-pressed="true"][data-focus="net-instagram"]')).toBeTruthy();
  expect(titles()).toEqual(['New brand']);
  expect(root.textContent).not.toContain('At the lake');
});

it.each([true, false])(
  'keeps chat requests within the displayed brand, period and network, measured=%s',
  measured => {
    const { bridge, click } = setup(
      measured
        ? sample()
        : sample({
            platform: 'tiktok',
            summary: { posts: 0, published: 2, views: 0, engagement: 0, engagement_rate: 0 },
            platform_totals: [],
            posts: [],
          })
    );
    if (measured) click('net-tiktok');
    click(measured ? 'draft' : 'start');
    expect(bridge.callServerTool).not.toHaveBeenCalled();
    expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
    const text = bridge.sendMessage.mock.calls[0][0].content[0].text;
    expect(text).toMatch(/TikTok/);
    expect(text).toMatch(/30 days/);
    expect(text).toMatch(/brand/);
    expect(text).not.toContain(project);
    expect(text).not.toMatch(/refresh|generate|schedule|publish now/i);
  }
);

it('does not infer network share from zero views or display impossible publication coverage', () => {
  const { root } = setup(
    sample({
      summary: { views: 0, engagement: 3, engagement_rate: 0, posts: 3, published: 2 },
      platform_totals: [
        { ...instagram, views: 0 },
        { ...tiktok, views: 0 },
      ],
      posts: [],
    })
  );
  expect(root.textContent).not.toContain('3 of 2');
  expect(root.textContent).not.toMatch(/% of your views/);
  expect(root.textContent).toContain('Publication count inconsistent');
});

it.each(['draft', 'start'])(
  'keeps %s focusable while sending and never takes focus back from the host',
  async action => {
    const { root, bridge, click } = setup(
      action === 'draft'
        ? sample()
        : sample({
            summary: { posts: 0, views: 0, engagement: 0, engagement_rate: 0 },
            posts: [],
            platform_totals: [],
          })
    );
    const outside = document.createElement('button');
    document.body.append(outside);
    let finish!: (value: Result) => void;
    bridge.sendMessage.mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve;
      })
    );
    click(action);
    const pending = document.activeElement?.getAttribute('data-focus');
    click(action);
    expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
    outside.focus();
    finish({ isError: action === 'draft' });
    await vi.waitFor(() => expect(root.querySelector('.notice')?.textContent).not.toBe('Sending'));
    expect(document.activeElement).toBe(outside);
    expect(pending).toBe(action);
  }
);

it.each(['draft', 'days-7'])(
  'respects a move to the definitions while %s is pending',
  async action => {
    const { root, bridge, click } = setup();
    let finish!: (value: Result) => void;
    const request = action === 'draft' ? bridge.sendMessage : bridge.callServerTool;
    request.mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve;
      })
    );
    click(action);
    const summary = root.querySelector('summary')!;
    summary.focus();
    summary.click();
    expect(root.querySelector('details')?.open).toBe(true);
    finish(sample({ days: 7 }));
    await vi.waitFor(() =>
      expect(root.querySelector('.notice')?.textContent).not.toMatch(/Sending|Loading/)
    );
    expect(document.activeElement).toBe(root.querySelector('summary'));
    expect(root.querySelector('details')?.open).toBe(true);
  }
);

it.each([
  ['missing network', { platform_totals: [instagram] }],
  ['summary rate', { summary: { views: 20, engagement: 3, engagement_rate: 45, posts: 3 } }],
  ['views', { platform_totals: [{ ...instagram, views: 17 }, tiktok] }],
  ['engagement', { platform_totals: [{ ...instagram, engagement: 4 }, tiktok] }],
  ['measured count', { platform_totals: [{ ...instagram, posts: 3 }, tiktok] }],
  [
    'an empty network',
    {
      platform_totals: [
        instagram,
        tiktok,
        { platform: 'youtube', posts: 0, views: 0, engagement: 0 },
      ],
    },
  ],
  [
    'duplicate platform',
    { platform_totals: [instagram, { ...tiktok, platform: 'Instagram' }], posts: [] },
  ],
  ['orphaned post', { posts: [post('Twitter', 'Other network', 3, '2026-12-31')] }],
  [
    'too many listed posts',
    { posts: [post('tiktok', 'A', 2, '2026-12-31'), post('TikTok', 'B', 4, '2026-12-30')] },
  ],
  ['impossible subset', { posts: [post('Instagram', 'Larger than total', 15, '2026-12-31')] }],
  [
    'complete subset with inconsistent figures',
    { posts: [post('TikTok', 'Smaller than total', 2, '2026-12-31')] },
  ],
])('rejects an inconsistent breakdown (%s) and keeps the previous period', async (_, change) => {
  const { root, bridge, click, titles } = setup();
  bridge.callServerTool.mockResolvedValueOnce(sample({ days: 7, ...change }));
  click('days-7');
  await vi.waitFor(() => expect(root.querySelector('.notice')?.textContent).not.toBe('Loading'));
  expect(root.querySelector('.notice.warn')?.textContent).toMatch(/network figures/i);
  expect(root.querySelector('[data-focus="days-30"]')?.getAttribute('aria-pressed')).toBe('true');
  expect(titles()).toEqual(['At the lake', 'In the park']);
});

it('does not repeat contradictory fallback text, and accepts a capped mixed-case Twitter list on a later reply', () => {
  const { root, view, titles } = setup({
    ...sample({ platform_totals: [] }),
    content: [{ type: 'text', text: 'No posts published.' }],
  });
  expect(root.textContent).not.toContain('No posts published.');
  expect(root.textContent).toMatch(/network figures/i);
  view.accept(
    sample({
      platform: 'twitter',
      summary: { posts: 120, published: 125, views: 1200, engagement: 120, engagement_rate: 10 },
      platform_totals: [{ platform: 'twitter', posts: 120, views: 1200, engagement: 120 }],
      posts: Array.from({ length: 100 }, (_, i) =>
        post(i % 2 ? 'Twitter' : 'TWITTER', 'Post ' + i, 10, '2026-12-31')
      ),
    })
  );
  expect(root.textContent).toContain('120 of 125 published posts measured');
  expect(root.textContent).toContain('Most viewed on X');
  expect(titles()).toHaveLength(5);
});

const counts = { views: 0, likes: 0, comments: 0, shares: 0 };
const partial = { ...counts, shares: 1 };
function coveredSample() {
  const raw = sample().structuredContent as {
    summary: {
      views: number;
      engagement: number;
      engagement_rate: number;
      posts: number;
      missing_metric_counts?: typeof counts;
    };
    platform_totals: Array<typeof tiktok & { missing_metric_counts?: typeof counts }>;
    posts: Array<ReturnType<typeof post> & { missing_metrics?: string[] }>;
  };
  raw.summary.missing_metric_counts = partial;
  raw.platform_totals = [
    { ...instagram, missing_metric_counts: partial },
    { ...tiktok, missing_metric_counts: counts },
  ];
  raw.posts = raw.posts.map((entry, i) => ({
    ...entry,
    missing_metrics: i === 0 ? ['shares'] : [],
  }));
  return raw;
}
function figures(root: HTMLElement, selector: string) {
  return Object.fromEntries(
    Array.from(root.querySelectorAll(selector + ' dt'), node => [
      node.textContent,
      node.nextElementSibling?.textContent,
    ])
  );
}
it.each(['likes', 'comments', 'shares'])(
  'displays unavailable rates with a null rate and missing %s',
  key => {
    const missing = { ...counts, [key]: 1 };
    const entry = {
      ...post('instagram', 'Partial', 100, '2026-12-18T07:30:00Z'),
      likes: 4,
      comments: 1,
      shares: 0,
      [key]: 0,
      missing_metrics: [key],
      engagement_rate: null,
    };
    const total = {
      posts: 1,
      views: 100,
      engagement: entry.likes + entry.comments + entry.shares,
      missing_metric_counts: missing,
    };
    const { root } = setup(
      sample({
        summary: { ...total, engagement_rate: null },
        platform_totals: [{ ...total, platform: 'instagram' }],
        posts: [entry],
      })
    );
    expect(figures(root, '.figures')['Engagement rate']).toBe('Unavailable');
    expect(figures(root, '.stats').Rate).toBe('Unavailable');
    expect(root.textContent).not.toMatch(/\b(5|10)%/);
  }
);
it('shows the missing share count prominently and suppresses only the affected engagement rates', () => {
  const { root, click } = setup({ structuredContent: coveredSample() });
  expect(root.textContent).toContain('Shares unavailable on 1 of 3 posts');
  expect(figures(root, '.figures')).toMatchObject({
    Views: '20',
    'Views a post': '7',
    'Engagements (partial)': '3',
    'Engagement rate': 'Unavailable',
  });
  expect(root.querySelector('.next')?.textContent).toContain('Shares unavailable on 1 of 2 posts');
  expect(figures(root, '.stats')).toMatchObject({
    'Engagements (partial)': '2',
    Rate: 'Unavailable',
  });
  expect(root.querySelector('.best .figure')?.textContent).toContain('1 known engagement');
  expect(root.querySelector('.best .figure')?.textContent).toContain('Shares unavailable');
  expect(root.querySelector('details')?.textContent).not.toMatch(/missing figures as zero/i);
  click('net-tiktok');
  expect(figures(root, '.stats')).toMatchObject({ Engagements: '1', Rate: '17%' });
  expect(root.querySelector('.next')?.textContent).not.toContain('Shares unavailable');
  expect(figures(root, '.figures')['Engagement rate']).toBe('Unavailable');
});
it('does not turn unreported views into a ranking, an average or a zero', () => {
  const data = coveredSample();
  data.summary = {
    views: 6,
    engagement: 3,
    engagement_rate: 50,
    posts: 3,
    missing_metric_counts: { ...counts, views: 2 },
  };
  data.platform_totals[0] = {
    ...instagram,
    views: 0,
    missing_metric_counts: { ...counts, views: 2 },
  };
  data.posts = data.posts.map(entry =>
    entry.platform === 'Instagram' ? { ...entry, views: 0, missing_metrics: ['views'] } : entry
  );
  const { root, click } = setup({ structuredContent: data });
  expect(figures(root, '.figures')).toMatchObject({
    'Views (partial)': '6',
    'Views a post': 'Unavailable',
    Engagements: '3',
    'Engagement rate': 'Unavailable',
  });
  expect(figures(root, '.stats')).toMatchObject({ Views: 'Unavailable', Rate: 'Unavailable' });
  expect(root.querySelector('.best .figure')?.textContent).toContain('Views unavailable');
  expect(root.textContent).not.toMatch(/Most viewed|0 views a post|brought .*of your views/);
  expect(root.querySelector('[data-focus="net-instagram"] .end')?.textContent).toBe('Unavailable');
  click('net-tiktok');
  expect(root.textContent).not.toContain('100% of your views');
  expect(figures(root, '.stats').Rate).toBe('17%');
});
it('distinguishes all metrics unavailable from a measured zero and preserves legacy explanations', () => {
  const raw = coveredSample();
  const none = { views: 1, likes: 1, comments: 1, shares: 1 };
  const make = (missing: typeof counts) =>
    sample({
      summary: {
        posts: 1,
        views: 0,
        engagement: 0,
        engagement_rate: 0,
        missing_metric_counts: missing,
      },
      platform_totals: [
        {
          platform: 'instagram',
          posts: 1,
          views: 0,
          engagement: 0,
          missing_metric_counts: missing,
        },
      ],
      posts: [
        {
          ...raw.posts[0],
          likes: 0,
          views: 0,
          engagement_rate: 0,
          missing_metrics: Object.keys(missing).filter(k => missing[k as keyof typeof missing]),
        },
      ],
    });
  const { root, view } = setup(make(none));
  expect(figures(root, '.figures')).toMatchObject({
    Views: 'Unavailable',
    Engagements: 'Unavailable',
    'Engagement rate': 'Unavailable',
  });
  expect(root.querySelector('.best')?.textContent).not.toMatch(/0 views|0 engagements/);
  expect(root.textContent).not.toContain('1 post measured');
  view.accept(make(counts));
  expect(figures(root, '.figures')).toMatchObject({ Views: '0', Engagements: '0' });
  expect(root.querySelector('.best')?.textContent).toContain('0 views');
  expect(root.textContent).not.toMatch(/partial|Shares unavailable/);
  view.accept(sample());
  expect(root.querySelector('details')?.textContent).toMatch(/missing figures as zero/);
});
it('accepts missing counts from unlisted rows but refuses inconsistent or malformed coverage', () => {
  const raw = coveredSample();
  raw.posts = raw.posts.slice(1);
  const { root, view } = setup({ structuredContent: raw });
  expect(root.textContent).toContain('Shares unavailable on 1 of 3 posts');
  for (const change of [
    (d: typeof raw) => {
      d.summary.missing_metric_counts = { ...counts };
    },
    (d: typeof raw) => {
      d.platform_totals[0].missing_metric_counts = { ...counts, shares: 3 };
    },
    (d: typeof raw) => {
      d.posts[0].missing_metrics = ['shares'];
    },
    (d: typeof raw) => {
      d.posts[1].missing_metrics = ['shares', 'shares'];
    },
    (d: typeof raw) => {
      d.posts[1].missing_metrics = ['views'];
    },
    (d: typeof raw) => {
      delete d.posts[0].missing_metrics;
    },
    (d: typeof raw) => {
      delete d.summary.missing_metric_counts;
    },
    (d: typeof raw) => {
      d.posts[0].missing_metrics = ['not-a-metric'];
    },
  ]) {
    const bad = structuredClone(raw);
    change(bad);
    view.accept({ structuredContent: bad });
    expect(root.textContent).toMatch(/incomplete or inconsistent/i);
  }
});

it('names the unit and status of each network total for screen readers', () => {
  const { root, view } = setup();
  const label = () => {
    const control = root.querySelector<HTMLElement>('[data-focus="net-instagram"]')!;
    expect(control.hasAttribute('aria-label')).toBe(false);
    return Array.from(
      control.querySelectorAll('b, small, .announce-only'),
      el => el.textContent
    ).join(' ');
  };
  const visible = () =>
    [...root.querySelectorAll('[data-focus="net-instagram"] b, [data-focus="net-instagram"] small')]
      .map(n => n.textContent)
      .join(' ');
  expect(label()).toBe('Instagram 2 posts 14 views');
  expect(label()).toContain(visible());
  const data = coveredSample();
  data.summary = {
    views: 6,
    engagement: 3,
    engagement_rate: 50,
    posts: 3,
    missing_metric_counts: { ...counts, views: 2 },
  };
  data.platform_totals[0] = {
    ...instagram,
    views: 0,
    missing_metric_counts: { ...counts, views: 2 },
  };
  data.posts = data.posts.map(entry =>
    entry.platform === 'Instagram' ? { ...entry, views: 0, missing_metrics: ['views'] } : entry
  );
  view.accept({ structuredContent: data });
  expect(label()).toBe('Instagram 2 posts Unavailable views');
  expect(label()).toContain(visible());
});
