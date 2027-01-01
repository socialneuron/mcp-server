import { normalize } from '../lib/agent-harness/normalize.js';
import { scrubPii } from '../lib/agent-harness/detectors/pii.js';

/** Display names for the views: the stored value is a lower-case id ("twitter"). */
const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  twitter: 'X',
  x: 'X',
  linkedin: 'LinkedIn',
  facebook: 'Facebook',
  threads: 'Threads',
  bluesky: 'Bluesky',
};

export function platformLabel(platform: string): string {
  const key = platform.trim().toLowerCase();
  return PLATFORM_LABELS[key] ?? (key ? key.charAt(0).toUpperCase() + key.slice(1) : platform);
}

/** "Social Post" is what the scheduler stores when a post has no title: it names nothing. */
export function realTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const title = value.trim();
  return title && !/^social post$/i.test(title) ? title : null;
}

/** "Wed 15 Jul 2026 12:00 UTC" for text answers: the server does not know the reader's zone. */
export function utcStamp(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  const day = date.toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return `${day.replace(',', '')} ${date.toISOString().slice(11, 16)} UTC`;
}

type Hide = <T>(value: T) => T;

const isRow = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const refused = (form: string) => {
  const read = normalize(form);
  const result = scrubPii(read, 'mcp_tool_output');
  return Boolean(result.blocked_reason || result.redacted);
};

/** Hides each text the scanner refuses, as it is and as JSON, where a line break doesn't end a link. */
const hideWith = (): Hide =>
  function hide<T>(value: T): T {
    if (typeof value === 'string') {
      const hidden = [value, JSON.stringify(value)].some(form => refused(form));
      return (hidden ? '[REDACTED]' : value) as T;
    }
    if (Array.isArray(value)) return value.map(item => hide(item)) as T;
    if (!isRow(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, hide(v)])) as T;
  };

/**
 * The output scanner refuses a whole answer when personal data sits inside a link or file key.
 * Hide only that value, so one item cannot hide the rest of the view.
 */
export function hidingRefused<T>(answer: (hide: Hide) => T): T {
  return answer(hideWith());
}
