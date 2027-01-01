/**
 * The schedule service could not confirm that a post was saved: it may be on the schedule.
 *
 * It answers HTTP 503 with the code below when no destination succeeded, and marks one
 * destination `outcome: 'unknown'` when others did. Every caller here must say "check first",
 * never "failed", because a fresh request after a wrong "failed" can create a second post.
 * The words are ours: the service's own text is never relayed.
 */
export const PUBLICATION_UNCONFIRMED = 'PUBLICATION_UNCONFIRMED';

/** One destination's row in the service's answer. */
interface SendRow {
  success?: unknown;
  outcome?: unknown;
  code?: unknown;
}

/** Which destinations of an unconfirmed request may be saved, and which were refused. */
export interface UnconfirmedSave {
  unconfirmed_platforms?: string[];
  refused_platforms?: string[];
}

const PLATFORM_NAMES: ReadonlySet<string> = new Set([
  'youtube',
  'tiktok',
  'instagram',
  'twitter',
  'linkedin',
  'facebook',
  'threads',
  'bluesky',
  'pinterest',
  'reddit',
]);

/** True for a destination whose save was not confirmed. */
export function isUnconfirmedRow(row: SendRow | null | undefined): boolean {
  return (
    !!row &&
    row.success !== true &&
    (row.outcome === 'unknown' || row.code === PUBLICATION_UNCONFIRMED)
  );
}

/**
 * Reads the service's error body. Null unless it is exactly the unconfirmed answer: any other
 * 503 (an overloaded or restarting service) keeps its ordinary handling.
 */
export function readUnconfirmedSave(
  functionName: string,
  status: number,
  responseText: string
): UnconfirmedSave | null {
  if (functionName !== 'schedule-post' || status !== 503) return null;
  let body: unknown;
  try {
    body = JSON.parse(responseText);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { code, results } = body as { code?: unknown; results?: unknown };
  if (code !== PUBLICATION_UNCONFIRMED) return null;

  const unconfirmed: string[] = [];
  const refused: string[] = [];
  if (results && typeof results === 'object' && !Array.isArray(results)) {
    for (const [platform, row] of Object.entries(results as Record<string, SendRow>)) {
      // Known names only, so no other server text reaches the model.
      if (!PLATFORM_NAMES.has(platform.toLowerCase()) || !row || typeof row !== 'object') continue;
      if (isUnconfirmedRow(row)) unconfirmed.push(platform);
      else if (row.success === false) refused.push(platform);
    }
  }
  return {
    ...(unconfirmed.length > 0 ? { unconfirmed_platforms: unconfirmed } : {}),
    ...(refused.length > 0 ? { refused_platforms: refused } : {}),
  };
}

/** The first sentence, with the platform names when they are known. */
export function unconfirmedSaveFact(save: UnconfirmedSave = {}): string {
  const on = save.unconfirmed_platforms?.length
    ? ` on ${save.unconfirmed_platforms.join(', ')}`
    : '';
  const refused = save.refused_platforms?.length
    ? ` Not scheduled on ${save.refused_platforms.join(', ')}.`
    : '';
  return `The post may have been saved${on}, but the save was not confirmed.${refused}`;
}

/** What to do next, for an assistant that called schedule_post. */
export const UNCONFIRMED_SAVE_NEXT_STEP =
  'Do not send it again now, even with changed words or a new time: that could create a second ' +
  'post. Check list_recent_posts for it first, with the same project_id. If it is still not ' +
  'there after a few minutes, ask the user before scheduling it again.';

/** The error text of an unconfirmed request. */
export function unconfirmedSaveText(save?: UnconfirmedSave): string {
  return `${unconfirmedSaveFact(save)} ${UNCONFIRMED_SAVE_NEXT_STEP}`;
}

/** The unconfirmed answer carried by a failed call, or null for every other failure. */
export function unconfirmedSaveOf(failure: object | undefined): UnconfirmedSave | null {
  const { code, details } = (failure ?? {}) as { code?: unknown; details?: UnconfirmedSave };
  return code === PUBLICATION_UNCONFIRMED ? (details ?? {}) : null;
}

/**
 * True when a sent request got no answer, or the server broke on the way: the post may be
 * saved. A clear refusal (4xx) and a request that was never sent (no sign-in) are not.
 */
export function isAnswerLost(failure: object | undefined): boolean {
  const { kind, status } = (failure ?? {}) as { kind?: unknown; status?: unknown };
  return (
    kind === 'timeout' ||
    kind === 'network' ||
    kind === 'cancelled' ||
    (kind === 'http' && typeof status === 'number' && (status >= 500 || status === 408))
  );
}

/** Thrown by the command line tool, so its JSON answer says `retryable: false`. */
export class UnconfirmedSaveError extends Error {
  constructor(save: UnconfirmedSave) {
    super(
      `Publish not confirmed. ${unconfirmedSaveFact(save)} Check your schedule in Social Neuron ` +
        'before running this again: a changed command could create a second post.'
    );
    this.name = 'UnconfirmedSaveError';
  }
}
