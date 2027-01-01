/**
 * Analytics Pulse as plain data: formatting, coverage wording and the chat request.
 * Free of the DOM and of the app bridge so it can be tested directly.
 *
 * A null figure means the platform reported nothing. It is shown as "—", never as 0.
 */
export interface PulsePost {
  platform: string;
  platform_label?: string;
  title: string | null;
  views: number | null;
  engagement: number | null;
  engagement_rate: number | null;
  captured_at: string;
  published_at: string | null;
}

export interface PulsePayload {
  project_id: string;
  platform: string | null;
  days: number;
  summary: {
    views: number | null;
    engagement: number | null;
    engagement_rate: number | null;
    posts: number;
    /** All posts published in the period, with or without numbers. */
    published?: number;
  };
  coverage?: { posts: number; measured_posts: number; latest_captured_at: string | null };
  platform_totals: Array<{
    platform: string;
    platform_label?: string;
    views: number | null;
    engagement: number | null;
    posts: number;
    measured_posts?: number;
  }>;
  posts: PulsePost[];
}

export const UNAVAILABLE = '—';

const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

const known = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

export function count(value: number | null | undefined): string {
  return known(value) ? compact.format(value) : UNAVAILABLE;
}

export function percent(value: number | null | undefined): string {
  return known(value) ? `${value.toFixed(value >= 10 ? 0 : 2)}%` : UNAVAILABLE;
}

/** Bar width in percent. Zero and unknown draw nothing: no minimum sliver that reads as data. */
export function barWidth(value: number | null | undefined, max: number): number {
  if (!known(value) || value <= 0 || !(max > 0)) return 0;
  return Math.min(100, (value / max) * 100);
}

export function coverageLine(payload: PulsePayload): string {
  const total = payload.summary.published ?? payload.coverage?.posts ?? payload.posts.length;
  const measured =
    payload.coverage?.measured_posts ?? payload.posts.filter(post => known(post.views)).length;
  const latest = payload.coverage?.latest_captured_at;
  const asOf =
    latest && Number.isFinite(new Date(latest).getTime())
      ? ` · data as of ${new Date(latest).toLocaleString(undefined, {
          day: 'numeric',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit',
        })}`
      : '';
  return `${measured} of ${total} post${total === 1 ? '' : 's'} measured${asOf}`;
}

/** A post with no real title is named by its date rather than a placeholder. */
export function postName(post: PulsePost): string {
  if (post.title) return post.title;
  const at = post.published_at ?? post.captured_at;
  const date = new Date(at);
  return Number.isFinite(date.getTime())
    ? `Post from ${date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}`
    : 'Untitled post';
}

export function planNextWeekPrompt(payload: PulsePayload): string {
  const top = payload.posts
    .filter(post => known(post.views))
    .slice(0, 3)
    .map(post => `${post.platform_label ?? post.platform}: ${postName(post)}`);
  return (
    `Plan next week's content for project ${payload.project_id} from the last ${payload.days} days of analytics` +
    (top.length > 0 ? `. Top posts were ${top.join('; ')}` : '') +
    `. ${coverageLine(payload)}, so treat missing figures as unknown, not zero. ` +
    'Show me the plan first, then wait for my explicit confirmation before you save, spend credits or schedule anything.'
  );
}
