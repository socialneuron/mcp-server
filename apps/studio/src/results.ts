import { h, logo, platformName } from '../../post-review/src/post.js';
import { draw, errorText, say, type Bridge, type Notice, type Result, type View } from './ui.js';

const METRICS = ['views', 'likes', 'comments', 'shares'] as const;
type Metric = (typeof METRICS)[number];
interface Stats {
  missing_metric_counts?: Record<Metric, number>;
  views: number;
  engagement: number;
  posts: number;
}
interface Total extends Stats {
  platform: string;
}
interface Payload {
  project_id: string;
  platform: string | null;
  days: number;
  summary: Stats & {
    engagement_rate: number | null;
    /** All posts published in the period, with or without numbers. */
    published?: number;
  };
  platform_totals: Total[];
  posts: Array<{
    platform: string;
    title: string | null;
    captured_at?: string;
    views: number;
    likes: number;
    comments: number;
    shares: number;
    missing_metrics?: Metric[];
    engagement_rate: number | null;
  }>;
}

const RANGES = [7, 30, 90];
/** Fewer posts than this can't tell one network from another. */
const ENOUGH = 5;
const count = (value: number) => value.toLocaleString();
const percent = (value: number) => `${value.toFixed(value >= 10 ? 0 : 2)}%`;
const many = (value: number, noun: string) => `${count(value)} ${noun}${value === 1 ? '' : 's'}`;

const metric = (value: number) => Number.isFinite(value) && value >= 0;
const validCount = (value: number) => Number.isInteger(value) && value >= 0;
const validNetwork = (value: string) =>
  typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/i.test(value);

/** Studio receives the flat, numeric v1 contract. Reject a mixed or incomplete reply as a unit. */
function read(result: Result): Payload | null {
  const data = result?.structuredContent as unknown as Payload | undefined;
  if (result?.isError || !data || typeof data.project_id !== 'string' || !data.project_id.trim())
    return null;
  const { days, platform, summary, posts, platform_totals } = data;
  if (
    !Number.isInteger(days) ||
    days < 1 ||
    days > 365 ||
    (platform !== null && !validNetwork(platform)) ||
    !summary ||
    !validCount(summary.posts) ||
    (summary.published !== undefined && !validCount(summary.published)) ||
    ![summary.views, summary.engagement].every(metric) ||
    (summary.engagement_rate !== null && !metric(summary.engagement_rate)) ||
    !Array.isArray(posts) ||
    !Array.isArray(platform_totals)
  )
    return null;
  const inScope = (name: string) =>
    validNetwork(name) && (!platform || name.toLowerCase() === platform.toLowerCase());
  if (
    !platform_totals.every(
      row =>
        row &&
        inScope(row.platform) &&
        validCount(row.posts) &&
        metric(row.views) &&
        metric(row.engagement)
    ) ||
    !posts.every(
      row =>
        row &&
        inScope(row.platform) &&
        [row.views, row.likes, row.comments, row.shares].every(metric)
    )
  )
    return null;
  return balanced(data) && coverageMatches(data) ? data : null;
}

/** V1 builds the summary and network totals from the same rows, then caps the post list. */
function balanced({ summary, platform_totals, posts }: Payload) {
  // V1 reports engagements per 100 views, rounded to two decimal places.
  const rate = summary.views ? (summary.engagement / summary.views) * 100 : 0;
  if (summary.engagement_rate === null) {
    if (!METRICS.some(key => summary.missing_metric_counts?.[key])) return false;
  } else if (summary.engagement_rate.toFixed(2) !== rate.toFixed(2)) return false;
  // Summing non-integer metrics in a different order can change the last few bits.
  const same = (sum: number, total: number) =>
    sum === total ||
    (Number.isFinite(sum) &&
      Math.abs(sum - total) <= 2 * Number.EPSILON * summary.posts * Math.max(sum, total));
  const listed = new Map<string, { posts: number; views: number; engagement: number }>();
  let measured = 0;
  let views = 0;
  let engagement = 0;
  for (const total of platform_totals) {
    const key = total.platform.toLowerCase();
    if (!total.posts || listed.has(key)) return false;
    listed.set(key, { posts: 0, views: 0, engagement: 0 });
    measured += total.posts;
    views += total.views;
    engagement += total.engagement;
  }
  if (
    measured !== summary.posts ||
    !same(views, summary.views) ||
    !same(engagement, summary.engagement)
  )
    return false;
  for (const post of posts) {
    const rows = listed.get(post.platform.toLowerCase());
    if (!rows) return false;
    rows.posts++;
    rows.views += post.views;
    rows.engagement += post.likes + post.comments + post.shares;
  }
  return platform_totals.every(total => {
    const rows = listed.get(total.platform.toLowerCase())!;
    const fits = (sum: number, value: number) =>
      same(sum, value) || (rows.posts < total.posts && sum < value);
    return (
      rows.posts <= total.posts &&
      fits(rows.views, total.views) &&
      fits(rows.engagement, total.engagement)
    );
  });
}

// The V1 numeric shape stays valid for callers with an older page. New coverage must
// reconcile across the report, the networks, and the (possibly capped) post list.
function coverageMatches({ summary, platform_totals, posts }: Payload): boolean {
  const overall = summary.missing_metric_counts;
  if (overall === undefined)
    return (
      platform_totals.every(t => t.missing_metric_counts === undefined) &&
      posts.every(p => p.missing_metrics === undefined)
    );
  const valid = (t: Stats) => {
    const m = t.missing_metric_counts;
    return (
      !!m &&
      METRICS.every(key => validCount(m[key]) && m[key] <= t.posts) &&
      (m.views < t.posts || t.views === 0) &&
      (m.likes < t.posts || m.comments < t.posts || m.shares < t.posts || t.engagement === 0)
    );
  };
  if (!valid(summary) || !platform_totals.every(valid)) return false;
  for (const post of posts) {
    const missing = post.missing_metrics;
    if (
      !Array.isArray(missing) ||
      missing.length !== new Set(missing).size ||
      !missing.every(key => METRICS.includes(key) && post[key] === 0)
    )
      return false;
  }
  for (const key of METRICS) {
    if (overall[key] !== platform_totals.reduce((sum, t) => sum + t.missing_metric_counts![key], 0))
      return false;
  }
  return platform_totals.every(total => {
    const listed = posts.filter(
      post => post.platform.toLowerCase() === total.platform.toLowerCase()
    );
    return METRICS.every(key => {
      const omitted =
        total.missing_metric_counts![key] -
        listed.filter(post => post.missing_metrics!.includes(key)).length;
      return omitted >= 0 && omitted <= total.posts - listed.length;
    });
  });
}

const names = { views: 'Views', likes: 'Likes', comments: 'Comments', shares: 'Shares' };
function disclosure(total: Stats) {
  const m = total.missing_metric_counts;
  if (!m) return null;
  const gaps = METRICS.filter(key => m[key] > 0);
  if (!gaps.length) return null;
  const description = gaps.map(key =>
    total.posts === 1
      ? names[key] + ' unavailable.'
      : names[key] + ' unavailable on ' + count(m[key]) + ' of ' + many(total.posts, 'post') + '.'
  );
  return h('p', { class: 'quiet' }, description.join(' '));
}

function displayStats(total: Stats, rate: number | null) {
  const m = total.missing_metric_counts;
  const viewsMissing = Boolean(m?.views);
  const engagementMissing = Boolean(m?.likes || m?.comments || m?.shares);
  const noViews = viewsMissing && m?.views === total.posts;
  const noEngagement =
    engagementMissing &&
    m?.likes === total.posts &&
    m.comments === total.posts &&
    m.shares === total.posts;
  return {
    viewLabel: viewsMissing && !noViews ? 'Views (partial)' : 'Views',
    views: noViews ? 'Unavailable' : count(total.views),
    average: viewsMissing
      ? 'Unavailable'
      : count(Math.round(total.views / Math.max(total.posts, 1))),
    engagementLabel: engagementMissing && !noEngagement ? 'Engagements (partial)' : 'Engagements',
    engagement: noEngagement ? 'Unavailable' : count(total.engagement),
    rate:
      rate === null || viewsMissing || engagementMissing
        ? 'Unavailable'
        : total.views
          ? percent(rate)
          : 'Not known',
  };
}

function postFigures(post: Payload['posts'][number]) {
  const missing = post.missing_metrics ?? [];
  const gaps = missing.filter(key => key !== 'views');
  const engagements = post.likes + post.comments + post.shares;
  return h(
    'span',
    { class: 'figure' },
    h('b', {}, missing.includes('views') ? 'Views unavailable' : many(post.views, 'view')),
    h(
      'small',
      {},
      gaps.length === 3
        ? 'Engagements unavailable'
        : many(engagements, gaps.length ? 'known engagement' : 'engagement')
    ),
    gaps.length > 0 &&
      gaps.length < 3 &&
      h('small', {}, gaps.map(key => names[key]).join(', ') + ' unavailable')
  );
}

function latestCapture(posts: Payload['posts']) {
  const dates = posts
    .map(({ captured_at }) => (captured_at ? Date.parse(captured_at) : NaN))
    .filter(Number.isFinite);
  if (!dates.length) return null;
  const stamp = new Date(Math.max(...dates)).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return `Latest listed capture ${stamp} UTC`;
}

export function mountResults(bridge: Bridge, root: HTMLElement): View {
  let data: Payload | null = null;
  let chosen: string | null = null;
  let busy = false;
  let notice: Notice = null;
  let disposed = false;
  let generation = 0;

  async function ask(text: string) {
    if (busy) return;
    const started = generation;
    // Busy while it sends, so a second tap can't ask for the same work twice.
    busy = true;
    notice = { text: 'Sending' };
    render();
    const answer = await say(bridge, text);
    if (disposed || started !== generation) return;
    busy = false;
    notice = answer;
    // draw follows the current focus, even if the person moved while the chat answered.
    render();
  }
  async function load(days: number) {
    if (busy || !data || days === data.days) return;
    const started = generation;
    const { project_id, platform } = data;
    busy = true;
    notice = { text: 'Loading' };
    render(`days-${days}`);
    let result: Result;
    try {
      result = (await bridge.callServerTool({
        name: 'open_analytics_pulse',
        arguments: {
          project_id,
          days,
          ...(platform ? { platform } : {}),
        },
      })) as Result;
    } catch {
      result = { isError: true };
    }
    if (disposed || started !== generation) return;
    busy = false;
    const next = read(result);
    if (
      next &&
      next.project_id === project_id &&
      next.days === days &&
      next.platform === platform
    ) {
      return show(next);
    }
    notice = {
      text: result?.isError
        ? errorText(result, 'These results could not be loaded.')
        : 'The network figures do not match this view. The previous results are still shown.',
      bad: true,
    };
    render();
  }

  const figures = (kind: string, rows: Array<[string, string]>) =>
    h(
      'dl',
      { class: kind },
      ...rows.map(([name, value]) => h('div', {}, h('dt', {}, name), h('dd', {}, value)))
    );

  function network(payload: Payload, total: Total) {
    const name = platformName(total.platform);
    const stats = displayStats(total, total.views ? (total.engagement / total.views) * 100 : 0);
    const share = payload.summary.views ? (total.views / payload.summary.views) * 100 : 0;
    return h(
      'section',
      { class: 'next' },
      h('div', { class: 'between' }, h('h2', {}, name), h('small', {}, many(total.posts, 'post'))),
      disclosure(total),
      !total.missing_metric_counts?.views &&
        h(
          'p',
          {},
          payload.platform_totals.length > 1 &&
            payload.summary.views > 0 &&
            !payload.summary.missing_metric_counts?.views
            ? `${name} brought ${percent(share)} of your views, about ${count(Math.round(total.views / Math.max(1, total.posts)))} a post.`
            : `About ${count(Math.round(total.views / Math.max(1, total.posts)))} views a post.`
        ),
      total.posts < ENOUGH &&
        h('p', { class: 'quiet' }, 'Too few posts to call a pattern yet. Post a few more first.'),
      h(
        'button',
        {
          class: 'button main',
          'aria-disabled': String(busy),
          'data-focus': 'draft',
          onclick: () =>
            void ask(
              `For the brand in this Analytics Pulse view, use only the ${name} results shown for the last ${many(payload.days, 'day')}. Note any gaps and suggest one test. Draft one ${name} post in chat only. If the brand is unclear, ask me first.`
            ),
        },
        `Draft for ${name}`
      ),
      figures('stats', [
        [stats.viewLabel, stats.views],
        [stats.engagementLabel, stats.engagement],
        ['Rate', stats.rate],
      ])
    );
  }

  function render(focus?: string) {
    if (disposed || !data) return;
    const payload = data;
    const { summary } = payload;
    const { published } = summary;
    const stats = displayStats(summary, summary.engagement_rate);
    const note = disclosure(summary);
    const status = note ? 'with analytics records' : 'measured';
    const coverage =
      published === undefined
        ? `${many(summary.posts, 'post')} ${status} · Published total unknown`
        : published < summary.posts
          ? `${many(summary.posts, 'post')} ${status} · Publication count inconsistent`
          : `${count(summary.posts)} of ${many(published, 'published post')} ${status}`;
    const most = Math.max(1, ...payload.platform_totals.map(total => total.views));
    const total =
      payload.platform_totals.find(item => item.platform === chosen) ?? payload.platform_totals[0];
    const matching = total
      ? payload.posts.filter(row => row.platform.toLowerCase() === total.platform.toLowerCase())
      : [];
    const networkName = total ? platformName(total.platform) : '';
    draw(
      root,
      [
        h(
          'div',
          { class: 'between' },
          h(
            'div',
            {},
            h('h1', {}, 'Your results'),
            h(
              'p',
              { class: 'quiet' },
              [
                payload.platform && platformName(payload.platform),
                `Last ${many(payload.days, 'day')}`,
                coverage,
                latestCapture(payload.posts),
              ]
                .filter(Boolean)
                .join(' · ')
            )
          ),
          h(
            'div',
            { class: 'segments', role: 'group', 'aria-label': 'Period' },
            ...RANGES.map(days =>
              h(
                'button',
                {
                  'aria-pressed': String(days === payload.days),
                  'aria-label': `${days}d, last ${days} days`,
                  // Keep focusable while loading. load() already guards duplicate requests.
                  'aria-disabled': String(busy),
                  'data-focus': `days-${days}`,
                  onclick: () => void load(days),
                },
                `${days}d`
              )
            )
          )
        ),
        ...(summary.posts && total
          ? [
              note,
              figures('figures', [
                [stats.viewLabel, stats.views],
                ['Views a post', stats.average],
                [stats.engagementLabel, stats.engagement],
                ['Engagement rate', stats.rate],
              ]),
              h(
                'div',
                { class: 'grid halves' },
                h(
                  'section',
                  { class: 'side' },
                  h('h2', {}, 'By network'),
                  h(
                    'div',
                    {},
                    ...payload.platform_totals.map(item =>
                      h(
                        'button',
                        {
                          class: 'bar',
                          'aria-pressed': String(item === total),
                          'data-focus': `net-${item.platform}`,
                          onclick: () => {
                            chosen = item.platform;
                            render();
                          },
                        },
                        h(
                          'span',
                          {},
                          logo(item.platform),
                          h('b', {}, platformName(item.platform)),
                          h('small', {}, many(item.posts, 'post')),
                          h(
                            'b',
                            { class: 'end' },
                            item.missing_metric_counts?.views === item.posts
                              ? 'Unavailable'
                              : count(item.views) +
                                  (item.missing_metric_counts?.views ? ' known' : '')
                          ),
                          h(
                            'span',
                            { class: 'announce-only' },
                            item.views === 1 && !item.missing_metric_counts?.views
                              ? 'view'
                              : 'views'
                          )
                        ),
                        !summary.missing_metric_counts?.views &&
                          h(
                            'span',
                            { class: 'track' },
                            h('i', { style: `width:${(item.views / most) * 100}%` })
                          )
                      )
                    )
                  )
                ),
                network(payload, total)
              ),
              h(
                'h2',
                {},
                total.missing_metric_counts?.views
                  ? `Posts on ${networkName}`
                  : `Most viewed on ${networkName}`
              ),
              ...(!matching.length
                ? [
                    h(
                      'p',
                      { class: 'quiet' },
                      `No ${networkName} posts in the returned list. The network totals can cover more posts.`
                    ),
                  ]
                : matching.length < total.posts || matching.length > 5
                  ? [
                      h(
                        'p',
                        { class: 'quiet' },
                        `Showing ${Math.min(matching.length, 5)} of ${many(total.posts, note ? 'post' : 'measured post')} from the returned list.`
                      ),
                    ]
                  : []),
              h(
                'div',
                {},
                ...matching
                  .slice(0, 5)
                  .map(post =>
                    h(
                      'div',
                      { class: 'best' },
                      h(
                        'span',
                        { class: 'rowText' },
                        h('small', {}, platformName(post.platform.toLowerCase())),
                        h('b', {}, post.title || 'Untitled post')
                      ),
                      postFigures(post)
                    )
                  )
              ),
              h(
                'details',
                { open: root.querySelector('details')?.open },
                h('summary', { 'data-focus': 'definitions' }, 'What counts towards these figures?'),
                h(
                  'p',
                  { class: 'quiet' },
                  'Figures use selected measurements for posts published in this period. Capture dates vary by post. Engagements are likes, comments and shares. ' +
                    (summary.missing_metric_counts
                      ? 'Partial totals include only reported figures. Rates require complete figures and at least one view.'
                      : 'This view can show missing figures as zero.')
                )
              ),
            ]
          : [
              h(
                'section',
                { class: 'next' },
                h('h2', {}, 'Nothing measured yet'),
                h(
                  'p',
                  {},
                  published === undefined
                    ? 'No measurements or published count were returned for this period.'
                    : published > 0
                      ? 'Your posts went out, but no measurements were returned for them yet.'
                      : `Numbers appear here after a post has gone out from a connected account.${payload.days < 90 ? ' Try a longer period first.' : ''}`
                ),
                h(
                  'button',
                  {
                    class: 'button main',
                    'aria-disabled': String(busy),
                    'data-focus': 'start',
                    onclick: () =>
                      void ask(
                        `For the brand in this Analytics Pulse view, I have no measurements for ${payload.platform ? platformName(payload.platform) : 'all networks'} in the last ${many(payload.days, 'day')}. Explain possible gaps and suggest one next step in chat only. Use only the data shown. If the brand is unclear, ask me first.`
                      ),
                  },
                  'Ask what to do next'
                )
              ),
            ]),
      ],
      notice,
      focus
    );
  }
  function show(next: Payload) {
    generation += 1;
    busy = false;
    if (
      data?.project_id !== next.project_id ||
      !next.platform_totals.some(item => item.platform === chosen)
    ) {
      chosen = null;
    }
    data = next;
    notice = null;
    render();
  }
  return {
    accept(result) {
      if (disposed) return;
      const next = read(result);
      if (next) return show(next);
      generation += 1;
      data = null;
      const text =
        result?.structuredContent && !result.isError
          ? 'The network figures are incomplete or inconsistent.'
          : errorText(result ?? {}, 'Your results could not be loaded.');
      draw(root, [], { text, bad: true });
    },
    dispose() {
      disposed = true;
      root.replaceChildren();
    },
  };
}
