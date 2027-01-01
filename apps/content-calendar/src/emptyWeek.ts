/**
 * The calendar's empty week, as plain data: what it says and which week its button opens.
 * Kept free of the DOM and of the app bridge so it can be tested directly.
 */
export interface NextPost {
  scheduled_at: string;
  platform: string;
  week_start: string;
}

export type EmptyWeekView =
  | { kind: 'plain'; text: string }
  | { kind: 'next'; text: string; nextLine: string; buttonLabel: string; weekStart: string };

export const PLATFORM_NAMES: Record<string, string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  twitter: 'X',
  linkedin: 'LinkedIn',
  facebook: 'Facebook',
  threads: 'Threads',
  bluesky: 'Bluesky',
};

/** "16 – 22 Nov 2026", or "30 Nov – 6 Dec 2026" across a month end. Dates are UTC days. */
export function weekRangeLabel(dates: string[]): string {
  if (dates.length === 0) return '';
  const first = new Date(`${dates[0]}T00:00:00.000Z`);
  const last = new Date(`${dates[dates.length - 1]}T00:00:00.000Z`);
  const month = (d: Date) => d.toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });
  const sameMonth = first.getUTCMonth() === last.getUTCMonth();
  return `${first.getUTCDate()}${sameMonth ? '' : ` ${month(first)}`} – ${last.getUTCDate()} ${month(last)} ${last.getUTCFullYear()}`;
}

/** "X", "YouTube": the stored value is a lower-case id ("twitter"). */
export function platformName(platform: string): string {
  return PLATFORM_NAMES[platform.toLowerCase()] ?? platform;
}

/**
 * With a platform filter on, the next post (found across all platforms) is not offered: it may be
 * on another platform, and the week it opens would look empty again under the filter.
 */
export function emptyWeekView(
  nextPost: NextPost | null | undefined,
  platformFilter: string | null | undefined
): EmptyWeekView {
  const next = platformFilter ? null : nextPost;
  if (!next) return { kind: 'plain', text: "When you schedule posts, they'll appear here." };
  const day = new Date(next.scheduled_at).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
  return {
    kind: 'next',
    text: 'Nothing is scheduled this week.',
    nextLine: `Next post: ${day} on ${platformName(next.platform)}`,
    buttonLabel: 'Show that week',
    weekStart: next.week_start,
  };
}
