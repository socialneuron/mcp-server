/**
 * The calendar's agenda as plain data: day grouping in the reader's time zone and the
 * chat requests the view drafts. Free of the DOM and of the app bridge so it can be tested.
 *
 * The view never schedules or moves a post. Every change is a request drafted into chat,
 * where the brand, quality and approval checks run.
 */
export interface AgendaPost {
  id: string;
  platform: string;
  platform_label?: string;
  status: string;
  title: string | null;
  scheduled_at: string | null;
  published_at: string | null;
}

export interface AgendaDay {
  /** YYYY-MM-DD in the reader's time zone. */
  date: string;
  /** False for a day outside the requested week that a time-zone shift pulled in. */
  inWeek: boolean;
  posts: AgendaPost[];
}

export function timeZoneName(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function postInstant(post: AgendaPost): string | null {
  const value = post.scheduled_at ?? post.published_at;
  return value && Number.isFinite(new Date(value).getTime()) ? value : null;
}

/** YYYY-MM-DD of an instant in a time zone. */
export function localDateKey(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(iso));
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function weekDates(startDate: string): string[] {
  const start = new Date(`${startDate}T00:00:00.000Z`);
  if (!Number.isFinite(start.getTime())) return [];
  return Array.from({ length: 7 }, (_, index) => {
    const day = new Date(start);
    day.setUTCDate(start.getUTCDate() + index);
    return day.toISOString().slice(0, 10);
  });
}

export function shiftWeek(startDate: string, weeks: number): string {
  const start = new Date(`${startDate}T00:00:00.000Z`);
  start.setUTCDate(start.getUTCDate() + weeks * 7);
  return start.toISOString().slice(0, 10);
}

/**
 * Seven days of the week, each with its posts in time order. The server loads a UTC week,
 * so a post near midnight can land on a local day just outside it: that day is added
 * rather than the post being dropped or shown on the wrong day.
 */
export function groupByDay(posts: AgendaPost[], startDate: string, timeZone: string): AgendaDay[] {
  const week = weekDates(startDate);
  const byDate = new Map<string, AgendaPost[]>(week.map(date => [date, []]));
  for (const post of posts) {
    const instant = postInstant(post);
    if (!instant) continue;
    const key = localDateKey(instant, timeZone);
    byDate.set(key, [...(byDate.get(key) ?? []), post]);
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, dayPosts]) => ({
      date,
      inWeek: week.includes(date),
      posts: dayPosts.sort((a, b) => String(postInstant(a)).localeCompare(String(postInstant(b)))),
    }));
}

/** "Wed 15" for a pill, "Wednesday 15 July" for a heading. The key is a calendar date. */
export function dayLabel(date: string, style: 'pill' | 'heading'): string {
  const day = new Date(`${date}T12:00:00.000Z`);
  return day.toLocaleDateString('en-GB', {
    timeZone: 'UTC',
    weekday: style === 'pill' ? 'short' : 'long',
    day: 'numeric',
    ...(style === 'heading' ? { month: 'long' } : {}),
  });
}

export function localTime(iso: string, timeZone: string): string {
  return new Date(iso).toLocaleTimeString('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function localDateTime(iso: string, timeZone: string): string {
  return `${new Date(iso).toLocaleDateString('en-GB', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })}, ${localTime(iso, timeZone)}`;
}

const postName = (post: AgendaPost) =>
  `${post.platform_label ?? post.platform} post${post.title ? ` "${post.title}"` : ''}`;

/**
 * A request, not an action. `requestedIso` is the time the user picked in the card;
 * without one the assistant is asked to propose a slot.
 */
export function reschedulePrompt(
  post: AgendaPost,
  projectId: string,
  timeZone: string,
  requestedIso?: string | null
): string {
  const instant = postInstant(post);
  const current = instant
    ? `${localDateTime(instant, timeZone)} ${timeZone} (${instant})`
    : 'no time set';
  const target = requestedIso
    ? `to ${localDateTime(requestedIso, timeZone)} ${timeZone} (${requestedIso})`
    : 'to a better time: suggest two or three open slots';
  return (
    `Please propose a reschedule for my ${postName(post)} (post ${post.id}, project ${projectId}), ` +
    `currently ${current}, ${target}. Check the new slot for conflicts, show me the options first, ` +
    'then wait for my explicit confirmation before you move, save, spend credits or schedule anything.'
  );
}

/**
 * The platform filter to keep for a newly loaded week: dropped (back to All) when that
 * week has no post on the platform, because the filter pills are only drawn for platforms
 * present in the week and the user would otherwise be stuck on an empty, unclearable filter.
 */
export function retainedPlatformFilter(
  filter: string | null,
  posts: ReadonlyArray<{ platform: string }>
): string | null {
  if (!filter) return null;
  return posts.some(post => post.platform.toLowerCase() === filter) ? filter : null;
}

export function draftPostPrompt(date: string, projectId: string, timeZone: string): string {
  return (
    `Draft a new post for ${dayLabel(date, 'heading')} (${date}, ${timeZone}) in project ${projectId}. ` +
    'Use the brand profile and show me the draft and proposed time first, then wait for my ' +
    'explicit confirmation before you save, spend credits or schedule anything.'
  );
}
