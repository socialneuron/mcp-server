import { App } from '@modelcontextprotocol/ext-apps';
import {
  applyHostContext,
  createHostBridge,
  createProposalLedger,
  LOADING_TIMEOUT_MESSAGE,
  type ToolResultLike,
} from '../../shared/host-bridge';
import {
  barWidth,
  count,
  coverageLine,
  percent,
  planNextWeekPrompt,
  postName,
  type PulsePayload,
  type PulsePost,
} from './pulse';

const OPEN_TOOL = 'open_analytics_pulse';
const PLAN = 'plan';
const REFRESH_FAILED = 'Analytics could not refresh. Ask in chat to open this view again.';
const NO_BRAND = 'This dashboard has no brand. Ask in chat to open analytics for one brand.';
const HOST_ERROR = 'Analytics could not load. Ask in chat to open this view again.';

/** Why the view is empty after it had a result: no brand owns it, or the host reported an error. */
type Gone = 'no-owner' | 'error';

/** A dashboard, or `'no-owner'` for one that names no brand. Null is not a dashboard. */
type ParsedResult = PulsePayload | 'no-owner' | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * A figure as the platform reported it. Zero is a measurement and stays zero; anything
 * that is not a finite, non-negative number is unknown and stays null. Never coerced.
 */
function figure(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

const tally = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;

function pulsePost(value: unknown): PulsePost | null {
  if (!isRecord(value)) return null;
  const { platform, platform_label: label, captured_at: capturedAt } = value;
  if (typeof platform !== 'string' || !platform || typeof capturedAt !== 'string') return null;
  return {
    platform,
    ...(typeof label === 'string' && label ? { platform_label: label } : {}),
    title: stringOrNull(value.title),
    views: figure(value.views),
    engagement: figure(value.engagement),
    engagement_rate: figure(value.engagement_rate),
    captured_at: capturedAt,
    published_at: stringOrNull(value.published_at),
  };
}

function platformTotal(value: unknown): PulsePayload['platform_totals'][number] | null {
  if (!isRecord(value)) return null;
  const { platform, platform_label: label } = value;
  if (typeof platform !== 'string' || !platform) return null;
  const measured = tally(value.measured_posts);
  return {
    platform,
    ...(typeof label === 'string' && label ? { platform_label: label } : {}),
    views: figure(value.views),
    engagement: figure(value.engagement),
    posts: tally(value.posts) ?? 0,
    ...(measured === null ? {} : { measured_posts: measured }),
  };
}

function coverage(value: unknown): PulsePayload['coverage'] {
  if (!isRecord(value)) return undefined;
  const posts = tally(value.posts);
  const measured = tally(value.measured_posts);
  if (posts === null || measured === null) return undefined;
  return {
    posts,
    measured_posts: measured,
    latest_captured_at: stringOrNull(value.latest_captured_at),
  };
}

function parseResult(result: ToolResultLike): ParsedResult {
  let candidate = result.structuredContent;
  // Older hosts forward only text. The text is used only when no structured payload came.
  if (candidate == null) {
    const text = result.content?.find(block => block.type === 'text')?.text;
    if (!text) return null;
    try {
      candidate = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!isRecord(candidate)) return null;
  // Nullable payloads arrive wrapped in `{ schema_version: 2, pulse }` so already-open v1
  // views refuse them cleanly instead of crashing on null.toFixed or rendering null as 0.
  let record: Record<string, unknown> = candidate;
  if ('schema_version' in candidate || 'pulse' in candidate) {
    if (candidate.schema_version !== 2 || !isRecord(candidate.pulse)) return null;
    record = candidate.pulse;
  }
  const { project_id: projectId, days, summary, posts, platform_totals: totals } = record;
  if (
    typeof days !== 'number' ||
    !Number.isInteger(days) ||
    days < 1 ||
    days > 365 ||
    !isRecord(summary) ||
    !Array.isArray(posts) ||
    !Array.isArray(totals)
  ) {
    return null;
  }
  // A dashboard that names no brand replaces what was on screen and shows no figures.
  if (typeof projectId !== 'string' || !projectId.trim()) return 'no-owner';
  const published = tally(summary.published);
  const cleanPosts = posts.map(pulsePost).filter((post): post is PulsePost => post !== null);
  return {
    project_id: projectId,
    platform: typeof record.platform === 'string' && record.platform ? record.platform : null,
    days,
    summary: {
      views: figure(summary.views),
      engagement: figure(summary.engagement),
      engagement_rate: figure(summary.engagement_rate),
      posts: tally(summary.posts) ?? cleanPosts.length,
      ...(published === null ? {} : { published }),
    },
    coverage: coverage(record.coverage),
    platform_totals: totals
      .map(platformTotal)
      .filter((item): item is PulsePayload['platform_totals'][number] => item !== null),
    posts: cleanPosts,
  };
}

const state: {
  payload: PulsePayload | null;
  /** Set when the last result took the dashboard away. The view stays empty until a good one. */
  gone: Gone | null;
  loading: boolean;
  /** Platforms seen for the brand on screen, for the filter. Never carried to another brand. */
  platforms: Map<string, string>;
} = { payload: null, gone: null, loading: false, platforms: new Map() };

let disposed = false;
// Moves on every accepted result, every refresh and teardown. A refresh that comes back
// to a different number has been overtaken and is dropped.
let generation = 0;
// Moves on every draw, so a button from an earlier dashboard does nothing.
let drawn = 0;
let planNodes: { control: HTMLButtonElement; note: HTMLElement } | null = null;

const byId = (id: string) => document.getElementById(id);

function node(tag: string, className?: string, text?: string): HTMLElement {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function setSubtitle(message: string) {
  const subtitle = byId('subtitle');
  if (subtitle) subtitle.textContent = message;
}

function setControlsDisabled(disabled: boolean) {
  document
    .querySelectorAll<HTMLButtonElement | HTMLSelectElement>('button, select')
    .forEach(control => {
      control.disabled = disabled;
    });
}

function showPlan() {
  if (!planNodes) return;
  const status = proposals.get(PLAN);
  planNodes.note.textContent = status?.message ?? '';
  // Still off while a refresh is running, like every other control.
  planNodes.control.disabled = state.loading || Boolean(status?.pending);
}

// Declared before the bridge: a host may tear the view down inside connect().
const proposals = createProposalLedger(
  text => bridge.prefillChat(text),
  () => {
    if (!disposed) showPlan();
  }
);

/** Two dashboards are the same question when brand, period and platform all match. */
function sameQuestion(a: PulsePayload | null, b: PulsePayload): boolean {
  return (
    a !== null && a.project_id === b.project_id && a.days === b.days && a.platform === b.platform
  );
}

function adopt(payload: PulsePayload) {
  const previous = state.payload;
  generation++;
  if (previous?.project_id !== payload.project_id) state.platforms.clear();
  // A plan proposed from another brand, period or platform says nothing about this one.
  if (!sameQuestion(previous, payload)) proposals.reset();
  for (const item of payload.platform_totals) {
    state.platforms.set(item.platform, item.platform_label ?? item.platform);
  }
  if (payload.platform && !state.platforms.has(payload.platform)) {
    state.platforms.set(payload.platform, payload.platform);
  }
  state.payload = payload;
  state.gone = null;
  state.loading = false;
}

/**
 * Empty the view: no brand owns it, the host reported an error, or the host closed it.
 * The figures on screen, the plan proposed from them and any refresh still running go too.
 */
function retire(gone: Gone | null) {
  generation++;
  state.payload = null;
  state.gone = gone;
  state.loading = false;
  state.platforms.clear();
  proposals.reset();
}

const app = new App({ name: 'Analytics Pulse', version: '1.1.0' });
const bridge = createHostBridge(app, {
  onResult(result) {
    if (disposed) return false;
    if (result.isError) {
      // Before any dashboard: refuse it, so the bridge keeps its timeout guidance alive.
      if (!state.payload && !state.gone) return false;
      // After one: the host says this dashboard failed. Its figures are not left on screen.
      retire('error');
      render();
      return true;
    }
    const parsed = parseResult(result);
    // Not this view's payload: refuse it, so the bridge keeps its timeout guidance alive.
    if (!parsed) return false;
    if (parsed === 'no-owner') retire('no-owner');
    else adopt(parsed);
    render();
    return true;
  },
  onHostContext: context => applyHostContext(context),
  onTimeout() {
    if (!disposed && !state.payload && !state.gone) setSubtitle(LOADING_TIMEOUT_MESSAGE);
  },
  onTeardown() {
    disposed = true;
    retire(null);
    render();
  },
});

async function reload(next: { days?: number; platform?: string }) {
  const current = state.payload;
  if (disposed || !current || state.loading) return;
  const days = next.days ?? current.days;
  const platform = next.platform !== undefined ? next.platform : (current.platform ?? '');
  if (!Number.isInteger(days) || days < 1 || days > 365) return;
  const mine = ++generation;
  state.loading = true;
  setControlsDisabled(true);
  let loaded: PulsePayload | null = null;
  try {
    const result = await bridge.callTool(OPEN_TOOL, {
      project_id: current.project_id,
      days,
      ...(platform ? { platform } : {}),
    });
    const parsed = result.isError ? null : parseResult(result);
    // Only the brand that asked, for the period and platform that were asked for.
    if (
      parsed &&
      parsed !== 'no-owner' &&
      parsed.project_id === current.project_id &&
      parsed.days === days &&
      (parsed.platform ?? '') === platform
    ) {
      loaded = parsed;
    }
  } catch {
    loaded = null;
  }
  // Overtaken by a newer result, another brand or teardown: this answer belongs to no one.
  if (disposed || mine !== generation) return;
  if (loaded) {
    adopt(loaded);
    render();
    return;
  }
  state.loading = false;
  // The range and platform go back to the dashboard that is still on screen.
  syncControls();
  setSubtitle(REFRESH_FAILED);
}

function render() {
  drawn++;
  planNodes = null;
  const root = byId('root');
  const payload = state.payload;
  if (!payload) {
    // Before the first result the page keeps its loading copy. A view with no brand, one
    // the host failed or one it closed shows no figures from the dashboard that was there.
    if (!disposed && !state.gone) return;
    root?.replaceChildren();
    setSubtitle(state.gone === 'no-owner' ? NO_BRAND : state.gone === 'error' ? HOST_ERROR : '');
    syncControls();
    return;
  }
  if (!root) return;
  const scope = payload.platform
    ? ` · ${payload.platform_totals[0]?.platform_label ?? payload.platform}`
    : '';
  setSubtitle(
    `Posts published in the last ${payload.days} days${scope} · ${coverageLine(payload)}`
  );

  const kpis = node('section', 'kpis');
  const measured =
    payload.coverage?.measured_posts ?? payload.posts.filter(post => post.views !== null).length;
  const metrics: Array<[string, string]> = [
    ['Views', count(payload.summary.views)],
    ['Engagements', count(payload.summary.engagement)],
    ['Engagement rate', percent(payload.summary.engagement_rate)],
    [
      'Measured posts',
      `${measured} of ${payload.summary.published ?? payload.coverage?.posts ?? payload.posts.length}`,
    ],
  ];
  for (const [label, value] of metrics) {
    const card = node('div', 'card');
    card.append(node('div', 'label', label), node('div', 'value', value));
    kpis.append(card);
  }

  const sections: HTMLElement[] = [kpis];
  if (payload.posts.length === 0) {
    sections.push(
      node(
        'div',
        'card empty',
        payload.summary.published
          ? 'These posts have no numbers yet. Refresh platform analytics, or check again later.'
          : 'No posts published in this period. Try a longer range.'
      )
    );
  } else {
    const mix = node('section', 'card');
    mix.append(node('h2', undefined, 'Platform mix'));
    const maxViews = Math.max(0, ...payload.platform_totals.map(item => item.views ?? 0));
    for (const item of payload.platform_totals) {
      const row = node('div', 'bar-row');
      const track = node('div', 'bar-track');
      const bar = node('div', 'bar');
      // Zero or unknown views draw no bar at all.
      bar.style.width = `${barWidth(item.views, maxViews)}%`;
      track.append(bar);
      row.append(
        node('span', undefined, item.platform_label ?? item.platform),
        track,
        node('span', 'num', count(item.views))
      );
      mix.append(row);
    }

    const top = node('section', 'card');
    top.append(node('h2', undefined, 'Top posts'));
    const list = node('ol', 'posts');
    for (const post of payload.posts.slice(0, 5)) {
      const item = node('li');
      item.append(
        node('div', 'post-title', postName(post)),
        node(
          'div',
          'post-meta',
          `${post.platform_label ?? post.platform} · ${count(post.views)} views · ` +
            `${count(post.engagement)} engagements · ${percent(post.engagement_rate)}`
        )
      );
      list.append(item);
    }
    top.append(list);
    sections.push(mix, top);
  }

  const note = node('p', 'note');
  note.setAttribute('role', 'status');
  const cta = node('button', 'primary', 'Plan next week from this') as HTMLButtonElement;
  cta.type = 'button';
  const mine = drawn;
  cta.addEventListener('click', () => {
    // A button from an earlier dashboard proposes nothing.
    if (disposed || mine !== drawn) return;
    void proposals.send(PLAN, planNextWeekPrompt(payload));
  });
  planNodes = { control: cta, note };
  sections.push(cta, note);
  root.replaceChildren(...sections);
  syncControls();
}

function syncControls() {
  const payload = state.payload;
  document.querySelectorAll<HTMLButtonElement>('[data-days]').forEach(button => {
    button.setAttribute('aria-pressed', String(Number(button.dataset.days) === payload?.days));
  });
  const select = byId('platform') as HTMLSelectElement | null;
  if (select) {
    // Rebuilt from the brand on screen: another brand's platforms are never offered.
    for (const option of [...select.options]) {
      if (option.value && !state.platforms.has(option.value)) option.remove();
    }
    const present = new Set([...select.options].map(option => option.value));
    for (const [platform, label] of state.platforms) {
      if (present.has(platform)) continue;
      const option = document.createElement('option');
      option.value = platform;
      option.textContent = label;
      select.append(option);
    }
    select.value = payload?.platform ?? '';
  }
  // With no dashboard there is nothing to refresh, so the filters stay off.
  setControlsDisabled(state.loading || !payload);
  showPlan();
}

document.querySelectorAll<HTMLButtonElement>('[data-days]').forEach(button => {
  button.addEventListener('click', () => void reload({ days: Number(button.dataset.days) }));
});
byId('platform')?.addEventListener('change', event => {
  void reload({ platform: (event.target as HTMLSelectElement).value });
});
