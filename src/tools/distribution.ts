import { toolError } from '../lib/tool-error.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { callEdgeFunction } from '../lib/edge-function.js';
import { sanitizeError } from '../lib/sanitize-error.js';
import { checkRateLimit } from '../lib/rate-limit.js';
import { validateUrlForSSRF } from '../lib/ssrf.js';
import {
  getDefaultProjectId,
  getDefaultUserId,
  resolveProjectForConnectedAccountTool,
  resolveProjectStrict,
} from '../lib/supabase.js';
import { evaluateQuality } from '../lib/quality.js';
import type {
  SchedulePostResult,
  ConnectedAccount,
  PostRecord,
  PostingSlot,
  ResponseEnvelope,
} from '../types/index.js';
import { MCP_VERSION } from '../lib/version.js';
import { resolveConnectedAccountRouting } from '../lib/connected-account-routing.js';

/** Convert snake_case keys to camelCase (one level deep) */
function snakeToCamel(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    const camelKey = key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    result[camelKey] = value;
  }
  return result;
}

/** Convert platform_metadata from MCP snake_case to EF camelCase */
function convertPlatformMetadata(
  meta: Record<string, Record<string, unknown>> | undefined
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const converted: Record<string, unknown> = {};
  for (const [platform, fields] of Object.entries(meta)) {
    converted[platform] = snakeToCamel(fields as Record<string, unknown>);
  }
  return converted;
}

/** Map MCP lowercase platform names to DB capitalized convention */
const PLATFORM_CASE_MAP: Record<string, string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  twitter: 'Twitter',
  // 'x' is the platform's current branding but connected_account_routing.ts
  // (and the DB convention) still key on 'Twitter' — keep both aliases
  // resolving to the same case so schedule_content_plan's platform:'x' posts
  // don't fall through to an undefined binding (F8, 2026-07-15).
  x: 'Twitter',
  linkedin: 'LinkedIn',
  facebook: 'Facebook',
  threads: 'Threads',
  bluesky: 'Bluesky',
};

/**
 * Whether the TikTok Content Posting API audit has been approved.
 *
 * Pre-audit, Direct Post (`video.publish` scope) is rate-limited to
 * 5 users/24h with forced SELF_ONLY privacy — external SN users will
 * silently fail. The MCP `schedule_post` tool auto-flips TikTok targets
 * to `use_inbox: true` while this is false, mirroring the Composer's
 * `defaultTikTokInboxMode()` helper in `constants/platform/capabilities.ts`.
 *
 * The audit was approved around 2026-05-30. Operators can set
 * TIKTOK_AUDIT_APPROVED=false to restore the inbox-mode fail-safe.
 */
const TIKTOK_AUDIT_APPROVED = !['false', '0', 'no'].includes(
  (process.env.TIKTOK_AUDIT_APPROVED ?? '').toLowerCase()
);

/**
 * Platforms that are NOT live for posting today. MCP `schedule_post`
 * rejects these with a clear blocker message before invoking the EF.
 *
 * Mirror of the registry in `constants/platform/capabilities.ts`
 * (PlatformCapability.posting.live === false). Update both files when
 * platform availability changes:
 *   - LinkedIn is NOT in this set: personal-profile posting is live
 *     (registry posting.live true since 2026-06). Page posting
 *     needs the Community Management API and is not offered.
 *   - Pinterest: Coming Soon — no direct OAuth wired.
 *   - Reddit: research-only via fetch-reddit-trends; no posting API.
 *
 * Threads + Instagram + Facebook are NOT in this set even though their
 * `posting.live === false` in the registry — they're tester-mode while
 * Meta App Review is pending. The schedule-post EF will reject for
 * non-tester users at the connection layer.
 */
const MCP_NOT_LIVE_FOR_POSTING = new Set(['Pinterest', 'Reddit']);

/**
 * LinkedIn link-card (article) posts are not published yet. A LinkedIn post
 * carrying an article field is refused before anything is scheduled, never
 * sent without its link. Same words as the schedule-post service; keep the
 * two strings identical.
 */
export const LINKEDIN_LINK_CARD_UNSUPPORTED_TEXT =
  "LinkedIn link-card posts aren't supported yet. Put the link in the post text instead.";
/** Same words as the schedule-post service. */
export const LINKEDIN_VISIBILITY_INVALID_TEXT =
  'LinkedIn visibility must be PUBLIC or CONNECTIONS.';
const LINKEDIN_VISIBILITY_VALUES = new Set(['PUBLIC', 'CONNECTIONS']);

/** platform_metadata keys schedule_post understands; others are dropped, as before. */
export const SCHEDULE_POST_METADATA_KEYS = new Set([
  'tiktok',
  'youtube',
  'facebook',
  'instagram',
  'threads',
  'bluesky',
  'linkedin',
  'twitter',
]);

function presentValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return typeof value === 'string' ? value.trim().length > 0 : true;
}

/** A LinkedIn metadata field name compared without case, `_` or `-`. */
function linkedinFieldKey(field: string): string {
  return field.toLowerCase().replace(/[_-]/g, '');
}

/**
 * Fold every spelling of the LinkedIn key (`linkedin`, `LinkedIn`, ...) into
 * `linkedin`. Any LinkedIn field whose name starts with "article" (compared
 * without case, `_` or `-`: `article_url`, `articleUrl`, `article_title`, ...)
 * with a non-blank value is refused with LINKEDIN_LINK_CARD_UNSUPPORTED_TEXT;
 * a blank one is dropped. `visibility` (PUBLIC or CONNECTIONS, any case) is
 * matched the same way and sent upper-case; any other value is refused, never
 * defaulted to public. With `knownKeysOnly`, keys schedule_post does not know
 * are dropped, as its schema always did.
 *
 * Errors (a link-card field, two different visibilities, an unknown
 * visibility, a non-object entry) are returned only when the post targets
 * LinkedIn (`targetsLinkedIn`); for any other target the LinkedIn entry is
 * unused and is dropped instead.
 */
export function normalizeLinkedInMetadata(
  platformMetadata: unknown,
  {
    knownKeysOnly = false,
    targetsLinkedIn = true,
  }: { knownKeysOnly?: boolean; targetsLinkedIn?: boolean } = {}
): { metadata: Record<string, Record<string, unknown>> | undefined } | { error: string } {
  if (!isPlainRecord(platformMetadata)) return { metadata: undefined };
  const out: Record<string, Record<string, unknown>> = {};
  const linkedinEntries: Record<string, unknown>[] = [];
  let entryError: string | undefined;
  for (const [key, value] of Object.entries(platformMetadata)) {
    if (key.toLowerCase() === 'linkedin') {
      if (value === undefined || value === null) continue;
      if (!isPlainRecord(value)) {
        entryError = 'platform_metadata.linkedin must be an object.';
        continue;
      }
      linkedinEntries.push(value);
      continue;
    }
    if (knownKeysOnly && !SCHEDULE_POST_METADATA_KEYS.has(key)) continue;
    out[key] = value as Record<string, unknown>;
  }
  const fail = (error: string) => (targetsLinkedIn ? { error } : { metadata: out });
  if (entryError) return fail(entryError);
  if (linkedinEntries.length === 0) return { metadata: out };
  const visibilities: unknown[] = [];
  const linkedin: Record<string, unknown> = {};
  for (const entry of linkedinEntries) {
    for (const [field, value] of Object.entries(entry)) {
      const key = linkedinFieldKey(field);
      if (key.startsWith('article')) {
        if (presentValue(value)) return fail(LINKEDIN_LINK_CARD_UNSUPPORTED_TEXT);
        continue;
      }
      if (key === 'visibility') {
        if (presentValue(value)) {
          visibilities.push(typeof value === 'string' ? value.trim().toUpperCase() : value);
        }
        continue;
      }
      if (!knownKeysOnly) linkedin[field] = value;
    }
  }
  const distinct = [...new Set(visibilities)];
  if (distinct.length > 1) {
    return fail('platform_metadata.linkedin has more than one different visibility; send it once.');
  }
  if (distinct.length === 1) {
    const visibility = distinct[0];
    if (!(typeof visibility === 'string' && LINKEDIN_VISIBILITY_VALUES.has(visibility))) {
      return fail(LINKEDIN_VISIBILITY_INVALID_TEXT);
    }
    linkedin.visibility = visibility;
  }
  out.linkedin = linkedin;
  return { metadata: out };
}

/**
 * platform_metadata exactly as the schedule_post schema parsed it before
 * LinkedIn posting was live: only the keys schedule_post knows, with the exact
 * `linkedin` key reduced to its `article_url` (every other LinkedIn field, and
 * any other spelling of the key, was stripped). The default idempotency key of
 * a post that does not target LinkedIn is derived from this, so it is
 * byte-identical to the key from before LinkedIn support and a retry across
 * the upgrade collapses into the first request. Pure.
 */
export function preLinkedInKeyMetadata(
  platformMetadata: unknown
): Record<string, Record<string, unknown>> | undefined {
  if (!isPlainRecord(platformMetadata)) return undefined;
  const out: Record<string, Record<string, unknown>> = {};
  for (const [key, value] of Object.entries(platformMetadata)) {
    if (!SCHEDULE_POST_METADATA_KEYS.has(key)) continue;
    if (key === 'linkedin') {
      if (!isPlainRecord(value)) continue;
      out.linkedin =
        typeof value.article_url === 'string' ? { article_url: value.article_url } : {};
      continue;
    }
    out[key] = value as Record<string, unknown>;
  }
  return out;
}

const PLAN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ApprovalRefusal = {
  post_id: string;
  reason: 'approval_snapshot_missing' | 'approval_snapshot_mismatch';
  fields: string[];
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** undefined, null and '' compare equal; everything else compares trimmed. */
/** Plan post fields beyond caption, title and media_url that change what publishes. */
const PLAN_POST_PUBLISH_FIELDS = [
  'media_urls',
  'r2_key',
  'r2_keys',
  'job_id',
  'job_ids',
  'media_type',
  'platform_metadata',
] as const;

const PLANNER_MEDIA_TYPES: Record<string, ScheduleMediaType | undefined> = {
  image: 'IMAGE',
  video: 'VIDEO',
  carousel: 'CAROUSEL_ALBUM',
  'text-only': undefined,
};

const PLAN_POST_PUBLISH_SHAPE = {
  media_urls: z.array(z.string()).min(1).max(10).nullish(),
  r2_key: z.string().nullish(),
  r2_keys: z.array(z.string()).min(1).max(10).nullish(),
  job_id: z.string().nullish(),
  job_ids: z.array(z.string()).min(1).max(10).nullish(),
  media_type: z
    .enum(['IMAGE', 'VIDEO', 'CAROUSEL_ALBUM', 'image', 'video', 'carousel', 'text-only'])
    .nullish()
    .describe(
      'Upper-case values set the type. Planner values are a hint when the file gives none.'
    ),
  platform_metadata: z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .nullish()
    .describe('Same fields as schedule_post platform_metadata, for this post only.'),
};

const StoredPlanPostPublishFields = z.object({
  media_url: z.string().nullish(),
  ...PLAN_POST_PUBLISH_SHAPE,
});

/** Stored nulls become absent; a planner label becomes a hint, and only with media present. */
function planPostMediaInput(
  fields: z.infer<typeof StoredPlanPostPublishFields>
): PublishMediaInput {
  const hasMedia = Boolean(
    fields.media_url ||
    fields.r2_key ||
    fields.job_id ||
    fields.media_urls?.length ||
    fields.r2_keys?.length ||
    fields.job_ids?.length
  );
  const type = fields.media_type ?? undefined;
  const planner = type !== undefined && type in PLANNER_MEDIA_TYPES;
  return {
    media_url: fields.media_url ?? undefined,
    media_urls: fields.media_urls ?? undefined,
    r2_key: fields.r2_key ?? undefined,
    r2_keys: fields.r2_keys ?? undefined,
    job_id: fields.job_id ?? undefined,
    job_ids: fields.job_ids ?? undefined,
    media_type: hasMedia && !planner ? (type as ScheduleMediaType | undefined) : undefined,
    media_type_hint: hasMedia && planner ? PLANNER_MEDIA_TYPES[type as string] : undefined,
  };
}

/** Applies a reviewer's edit, so every field approval compares can actually change. */
export function applyApprovedEdit<T extends Record<string, unknown>>(
  post: T,
  edited: Record<string, unknown>
): T {
  const next: Record<string, unknown> = { ...post };
  for (const field of ['caption', 'title', 'platform', 'media_url', 'schedule_at'] as const) {
    if (typeof edited[field] === 'string') next[field] = edited[field];
  }
  if (Array.isArray(edited.hashtags)) next.hashtags = edited.hashtags.map(String);
  for (const field of PLAN_POST_PUBLISH_FIELDS) {
    if (edited[field] !== undefined && edited[field] !== null) next[field] = edited[field];
  }
  return next as T;
}

/** A blocked URL or unknown type needs a different request; anything else may be retried. */
function isFinalMediaError(message: string): boolean {
  return /^(Media URL blocked|media_type is required)/.test(message);
}

/** Backend text reaches the caller: drop control characters and cap the length. */
function cappedBackendMessage(message: string, max = 300): string {
  // eslint-disable-next-line no-control-regex
  const clean = message.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

function planPostPublishFields(post: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const field of PLAN_POST_PUBLISH_FIELDS) {
    if (post[field] !== undefined && post[field] !== null) fields[field] = post[field];
  }
  return fields;
}

/** Empty for a post using only the original fields, so its retry key doesn't change. */
function planPostPublishFieldsHash(post: Record<string, unknown>): string {
  const fields = planPostPublishFields(post);
  if (typeof fields.media_type === 'string' && fields.media_type in PLANNER_MEDIA_TYPES) {
    delete fields.media_type;
  }
  if (Object.keys(fields).length === 0) return '';
  return createHash('sha256')
    .update(JSON.stringify(sortKeysDeep(fields)))
    .digest('hex')
    .slice(0, 16);
}

function approvalText(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim();
}

/** Trimmed, one leading '#' stripped, order kept. undefined/null/'' → []. */
function approvalHashtags(value: unknown): string[] {
  if (value === undefined || value === null || value === '') return [];
  const tags = Array.isArray(value) ? value : [value];
  return tags.map(tag => approvalText(tag).replace(/^#/, '').trim());
}

function sameApprovalInstant(approved: unknown, current: unknown): boolean {
  const left = approvalText(approved);
  const right = approvalText(current);
  if (left === right) return true;
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  return Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs === rightMs;
}

/**
 * Compare a post about to be scheduled with what its approval row recorded.
 * The approved snapshot is the post as submitted for review, overlaid with
 * the reviewer's (possibly partial) edit. A row without a recorded snapshot
 * cannot prove what was approved, so it fails closed.
 */
export function checkApprovalSnapshot(
  post: Record<string, unknown>,
  originalPost: unknown,
  editedPost: unknown
): Omit<ApprovalRefusal, 'post_id'> | null {
  if (!isPlainRecord(originalPost) || Object.keys(originalPost).length === 0) {
    return { reason: 'approval_snapshot_missing', fields: [] };
  }
  const snapshot: Record<string, unknown> = {
    ...originalPost,
    ...(isPlainRecord(editedPost) ? editedPost : {}),
  };
  const fields: string[] = [];
  for (const field of ['caption', 'title', 'media_url'] as const) {
    if (approvalText(snapshot[field]) !== approvalText(post[field])) fields.push(field);
  }
  if (approvalText(snapshot.platform).toLowerCase() !== approvalText(post.platform).toLowerCase()) {
    fields.push('platform');
  }
  const approvedTags = approvalHashtags(snapshot.hashtags);
  const currentTags = approvalHashtags(post.hashtags);
  if (
    approvedTags.length !== currentTags.length ||
    approvedTags.some((tag, index) => tag !== currentTags[index])
  ) {
    fields.push('hashtags');
  }
  if (
    approvalText(snapshot.schedule_at) !== '' &&
    !sameApprovalInstant(snapshot.schedule_at, post.schedule_at)
  ) {
    fields.push('schedule_at');
  }
  // Approval covers what publishes, so a changed key, job or metadata must refuse.
  const approvedFields = planPostPublishFields(snapshot);
  const currentFields = planPostPublishFields(post);
  for (const field of PLAN_POST_PUBLISH_FIELDS) {
    if (
      JSON.stringify(sortKeysDeep(approvedFields[field] ?? null)) !==
      JSON.stringify(sortKeysDeep(currentFields[field] ?? null))
    ) {
      fields.push(field);
    }
  }
  return fields.length > 0 ? { reason: 'approval_snapshot_mismatch', fields } : null;
}

function formatApprovalRefusal(refusal: ApprovalRefusal): string {
  return `[REFUSED] ${refusal.post_id} → ${refusal.reason}${
    refusal.fields.length > 0 ? ` (${refusal.fields.join(', ')})` : ''
  }`;
}

function asEnvelope<T>(data: T): ResponseEnvelope<T> {
  return {
    _meta: {
      version: MCP_VERSION,
      timestamp: new Date().toISOString(),
    },
    data,
  };
}

/**
 * Never relay an Edge Function object wholesale. The backend is allowed to add
 * internal fields without turning them into part of the public MCP/REST/SDK
 * contract (most importantly OAuth token material and provider diagnostics).
 */
function publicConnectedAccount(value: unknown): ConnectedAccount | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.id !== 'string' ||
    typeof row.platform !== 'string' ||
    typeof row.status !== 'string' ||
    typeof row.created_at !== 'string'
  ) {
    return null;
  }
  return {
    id: row.id,
    platform: row.platform,
    status: row.status,
    ...(typeof row.effective_status === 'string' ? { effective_status: row.effective_status } : {}),
    username: typeof row.username === 'string' ? row.username : null,
    created_at: row.created_at,
    ...(typeof row.updated_at === 'string' || row.updated_at === null
      ? { updated_at: row.updated_at as string | null }
      : {}),
    ...(typeof row.expires_at === 'string' || row.expires_at === null
      ? { expires_at: row.expires_at as string | null }
      : {}),
    ...(typeof row.has_refresh_token === 'boolean'
      ? { has_refresh_token: row.has_refresh_token }
      : {}),
    ...(typeof row.project_id === 'string' || row.project_id === null
      ? { project_id: row.project_id as string | null }
      : {}),
    ...(row.connection_rail === 'bridge' || row.connection_rail === 'native'
      ? { connection_rail: row.connection_rail }
      : {}),
    ...(typeof row.upgrade_available === 'boolean'
      ? { upgrade_available: row.upgrade_available }
      : {}),
  };
}

// #4524: the Instagram first-comment outcome the publish paths record.
const FIRST_COMMENT_STATUSES = ['posted', 'truncated', 'failed'] as const;
const FIRST_COMMENT_ERROR_CODES = [
  'rate_limited',
  'permission',
  'not_found',
  'network',
  'unknown',
] as const;

/** A listed post, plus the markers for a publish whose outcome is unknown. */
type ListedPostRecord = PostRecord & { outcome?: 'unknown'; may_be_live?: true };

// The worker stamps `ambiguous_publish:` when the platform may have published
// the post. Match only at the start (after optional `Error:` / `[tag]` prefixes),
// so an ordinary failure that merely mentions the word is not flagged.
const OUTCOME_UNKNOWN_REASON = /^(?:\s*(?:error:|\[[^\]]*\]))*\s*ambiguous_publish:/i;

function hasUnknownOutcome(row: Record<string, unknown>): boolean {
  if (row.status !== 'failed') return false;
  // The hosted server computes the marker itself and never sends the reason.
  if (row.outcome === 'unknown' && row.may_be_live === true) return true;
  const meta =
    row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? (row.metadata as Record<string, unknown>)
      : {};
  return [row.failure_reason, meta.error].some(
    reason => typeof reason === 'string' && OUTCOME_UNKNOWN_REASON.test(reason)
  );
}

function publicPostRecord(value: unknown): ListedPostRecord | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.id !== 'string' ||
    typeof row.platform !== 'string' ||
    typeof row.status !== 'string' ||
    typeof row.created_at !== 'string'
  ) {
    return null;
  }
  const nullableString = (field: string): string | null =>
    typeof row[field] === 'string' ? (row[field] as string) : null;
  const firstCommentStatus = FIRST_COMMENT_STATUSES.find(s => s === row.first_comment_status);
  const firstCommentErrorCode =
    firstCommentStatus === 'failed'
      ? FIRST_COMMENT_ERROR_CODES.find(c => c === row.first_comment_error_code)
      : undefined;
  return {
    id: row.id,
    platform: row.platform,
    status: row.status,
    title: nullableString('title'),
    external_post_id: nullableString('external_post_id'),
    published_at: nullableString('published_at'),
    scheduled_at: nullableString('scheduled_at'),
    created_at: row.created_at,
    ...(firstCommentStatus ? { first_comment_status: firstCommentStatus } : {}),
    ...(firstCommentErrorCode ? { first_comment_error_code: firstCommentErrorCode } : {}),
    ...(hasUnknownOutcome(row) ? { outcome: 'unknown' as const, may_be_live: true as const } : {}),
  };
}

function firstCommentNote(post: PostRecord): string | null {
  if (post.first_comment_status === 'failed') {
    return `first comment failed${post.first_comment_error_code ? ` (${post.first_comment_error_code})` : ''}`;
  }
  if (post.first_comment_status === 'truncated') return 'first comment truncated';
  return null;
}

const OUTCOME_UNKNOWN_CODE = 'POSSIBLE_DUPLICATE_OUTCOME_UNKNOWN';
const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * The server refuses a same-content resend when an earlier post's outcome is
 * unknown (HTTP 409). Turn that refusal into the next steps for the assistant
 * instead of a generic failure. Returns null for every other error.
 */
function describeOutcomeUnknownRefusal(
  error: string | null,
  failure: object | undefined
): string | null {
  if (!error) return null;
  const fields = (failure ?? {}) as { code?: unknown; details?: unknown };
  if (!error.startsWith(OUTCOME_UNKNOWN_CODE) && fields.code !== OUTCOME_UNKNOWN_CODE) {
    return null;
  }
  const message = error.replace(new RegExp(`^${OUTCOME_UNKNOWN_CODE}:?\\s*`), '').trim();
  const details =
    fields.details && typeof fields.details === 'object'
      ? (fields.details as Record<string, unknown>)
      : {};
  const earlierPostId =
    typeof details.earlier_post_id === 'string' && UUID_IN_TEXT.test(details.earlier_post_id)
      ? details.earlier_post_id
      : (message.match(UUID_IN_TEXT)?.[0] ?? null);
  return [
    'Not sent: an earlier post with the same content has an unknown outcome and may already be live.',
    message ? `Server message: ${message}` : null,
    earlierPostId ? `Earlier post id: ${earlierPostId}` : null,
    'Check the platform for that post before posting again, and ask the user whether it is there. ' +
      'Only if the user confirms it is not there, call schedule_post again with confirm_resend_after_unknown=true.',
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

type ScheduleMediaType = 'IMAGE' | 'VIDEO' | 'CAROUSEL_ALBUM';

/**
 * The schedule service answers 409 idempotency_key_reused when a request
 * arrives under a key it has already received with a different body (for
 * example, a retry whose media URL was re-signed or rehosted). That earlier
 * request may still be pending, or it was accepted or refused, so changing
 * this one to get past the refusal, or resending it under a new key while
 * the first is still in progress, could post twice.
 */
export const IDEMPOTENCY_KEY_REUSED_TEXT =
  'A request with this key was already received and may still be in progress, or it was ' +
  'accepted or refused. Do not resend it now, with this key or a new one. Check ' +
  'list_recent_posts in a few minutes; if the post still is not there, ask the user before ' +
  'scheduling it again.';

function describeKeyReusedRefusal(
  error: string | null,
  failure: object | undefined
): string | null {
  if (!error) return null;
  const fields = (failure ?? {}) as { code?: unknown };
  return fields.code === 'idempotency_key_reused' || /\bidempotency_key_reused\b/.test(error)
    ? IDEMPOTENCY_KEY_REUSED_TEXT
    : null;
}

/** An answer about a post that already exists under the request's own key. */
const REUSED_KEY_ANSWER = /^\s*(?:POSSIBLE_DUPLICATE_OUTCOME_UNKNOWN:?\s*)?EARLIER_ATTEMPT_/;
const FULL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The refusal code as a whole token at the start of the error text. */
const EXACT_RESEND_REFUSAL = /^POSSIBLE_DUPLICATE_OUTCOME_UNKNOWN(?=:|\s|$)/;

/** The server's code: the failure's own field, else the token that starts the error text. */
function server409Code(error: string | null | undefined, failure: object | undefined): string {
  const code = (failure as { code?: unknown } | undefined)?.code;
  if (typeof code === 'string') return code;
  return /^\s*([A-Za-z][A-Za-z0-9_]{2,63})(?=:|\s|$)/.exec(error ?? '')?.[1] ?? '';
}

/**
 * ONE classifier for an HTTP 409 from the schedule service, used by both plan paths.
 * - `same_content`: the same-content refusal, and only that: the exact code, as a field or as
 *   the whole first token of the error text, and NOT an answer about a post that already uses
 *   this request's own key (those start EARLIER_ATTEMPT_, with or without the code in front).
 * - `refused`: every other 409, whatever its code (a reused-key answer, a code newer than this
 *   client, no code, an unreadable body). No 409 code is a plain retry on a plan path.
 * - null: not an HTTP 409.
 */
export function classifySchedule409(
  error: string | null | undefined,
  failure: object | undefined
): 'same_content' | 'refused' | null {
  const answer = failure as { kind?: unknown; status?: unknown; code?: unknown } | undefined;
  if (answer?.kind !== 'http' || answer.status !== 409) return null;
  const code = server409Code(error, failure);
  const reusedKey = REUSED_KEY_ANSWER.test(error ?? '') || code.startsWith('EARLIER_ATTEMPT_');
  const exact = answer.code === OUTCOME_UNKNOWN_CODE || EXACT_RESEND_REFUSAL.test(error ?? '');
  return exact && !reusedKey ? 'same_content' : 'refused';
}

/**
 * THE sentence of every look-first row and note of a plan answer: a post for which what became of
 * an earlier or this run's send is not known. It is the same on every row and in every run, names no
 * platform and no cause, and is true whatever happened: it never says that something was or was not
 * sent.
 */
export const LOOK_FIRST_SENTENCE =
  'A send of this post may already be live. Do not run this plan again until the person has ' +
  'looked at what is already scheduled or published for this content.';

/** The one plan-level note of an answer that holds a look-first row. */
export const LOOK_FIRST_NOTE =
  'A post in this run may already be live. Do not run this plan again until the person has ' +
  'looked at what is already scheduled or published for this content.';

/**
 * A plan post the server refused because an earlier post with the SAME CONTENT may already be
 * live: the stored fact, the one sentence, and the earlier post id when the server gives a full
 * uuid. It gives no way to resend. Returns null for everything else.
 */
export function planResendRefusalText(
  error: string | null | undefined,
  failure: object | undefined
): string | null {
  if (classifySchedule409(error, failure) !== 'same_content') return null;
  const details = (failure as { details?: unknown } | undefined)?.details;
  const id =
    details && typeof details === 'object'
      ? (details as Record<string, unknown>).earlier_post_id
      : undefined;
  return (
    'The server refused this send: an earlier post with the same content has an unknown outcome. ' +
    LOOK_FIRST_SENTENCE +
    (typeof id === 'string' && FULL_UUID.test(id) ? ` Earlier post id: ${id}` : '')
  );
}

/**
 * The note of a stored-plan answer whose sends were accepted but whose outcome the server could not
 * record. The accepted posts still count as scheduled; the note makes the answer look-first.
 */
export const SETTLE_UNCONFIRMED_NOTE = `The server could not confirm these posts just now. ${LOOK_FIRST_SENTENCE}`;

/**
 * The verdicts the settle service answers for each submitted post result.
 * `settled` is the only one that accepts a scheduled post; every other one refuses it.
 */
export const SETTLE_ACCEPTING_VERDICTS: readonly string[] = ['settled'];
export const SETTLE_REFUSING_VERDICTS: readonly string[] = [
  'failure_recorded',
  'conflict_already_settled',
  'rejected_unverified',
  'rejected_reused_failed',
  'claim_lost',
  'not_claimed',
  'unknown_post',
];

/**
 * Whether a plan post is PROVEN scheduled. The one check every path goes through: a claim answer
 * that says the post is already scheduled (`already_settled`, `changed`), a stored send, an
 * unsaved send, and the settlement of a stored send.
 * - `scheduled`: a post id that is a uuid, and (when a settlement was asked for) the matching
 *   verdict for this post is an accepting one.
 * - `unconfirmed`: a usable post id, but the settlement verdict for it is missing, belongs to
 *   another post, or is not one this client knows. The post still counts; the answer looks first.
 * - `not_proven`: anything else, including a refusing verdict and any error while reading.
 * Fields are read with typeof; nothing unknown is turned into text.
 */
export type ScheduledProof =
  | { kind: 'scheduled'; postId: string }
  | { kind: 'unconfirmed'; postId: string }
  | { kind: 'not_proven' };
export function scheduledProof(input: {
  postId: unknown;
  settle?: { planPostId: string; verdict: unknown };
}): ScheduledProof {
  try {
    const postId = input.postId;
    if (typeof postId !== 'string' || !PLAN_UUID_RE.test(postId)) return { kind: 'not_proven' };
    if (input.settle === undefined) return { kind: 'scheduled', postId };
    const verdict = input.settle.verdict;
    const matching =
      isPlainRecord(verdict) &&
      typeof verdict.post_id === 'string' &&
      verdict.post_id === input.settle.planPostId;
    const result = matching && typeof verdict.result === 'string' ? verdict.result : undefined;
    if (result !== undefined && SETTLE_ACCEPTING_VERDICTS.includes(result)) {
      return { kind: 'scheduled', postId };
    }
    if (result !== undefined && SETTLE_REFUSING_VERDICTS.includes(result)) {
      return { kind: 'not_proven' };
    }
    return { kind: 'unconfirmed', postId };
  } catch {
    return { kind: 'not_proven' };
  }
}

/** A claim answer that says the post is already scheduled but names no usable post id. */
export const SCHEDULED_WITHOUT_ID_TEXT = `The server reports this post as already scheduled but named no usable post id. ${LOOK_FIRST_SENTENCE}`;

/** What a post stopped by its own media check says beside a look-first row: the fix, no rerun. */
export function planMediaStoppedWords(final: boolean): string {
  return final
    ? 'The media of this post cannot be used. Fix the media.'
    : 'The media of this post could not be prepared.';
}

/** A send whose answer was lost (no answer, a timeout, a throw): this run's own send may be live. */
export const SEND_OUTCOME_UNKNOWN_TEXT = `The outcome of this send is not known. ${LOOK_FIRST_SENTENCE}`;

/**
 * The code that starts the error text the client relays (`CODE: message`, or a lone `CODE`), or
 * null. The adapter keeps only a few codes as a field, so this is where most server codes survive.
 * Only the token is read; the message after it is never shown.
 */
function leadingCodeToken(error: string | null | undefined): string | null {
  return /^\s*([A-Za-z][A-Za-z0-9_]{2,63})(?=:|\s*$)/.exec(error ?? '')?.[1] ?? null;
}

/** A server code token, or null when it is not a plain token (never echoes other text). */
function sendToken(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) ? value : null;
}

/**
 * The words of EVERY plan send that the connector made and that did not come back with a post:
 * whatever the status, the body or the code, the send's outcome is not known to this client, so
 * the row is look-first. It states facts only: the server's code token and HTTP status when it
 * gave them, then the one sentence. The server's own message (and any retry advice in it) is
 * never shown. A same-content refusal keeps its own words and the earlier post id.
 */
export function planSendFailedText(
  error: string | null | undefined,
  failure: object | undefined
): string {
  const sameContent = planResendRefusalText(error, failure);
  if (sameContent !== null) return sameContent;
  const answer = failure as { kind?: unknown; status?: unknown; code?: unknown } | undefined;
  if (answer?.kind === 'http' && typeof answer.status === 'number') {
    const status = Math.trunc(answer.status);
    // The time refusal of an unsaved plan: its code as a field or as the first token of the text.
    const slotPassed =
      answer.code === 'PLAN_SLOT_PASSED' || /^\s*PLAN_SLOT_PASSED(?=:|\s|$)/.test(error ?? '');
    const code = sendToken(answer.code) ?? leadingCodeToken(error);
    return (
      `The server answered ${code ? `${code} (HTTP ${status})` : `HTTP ${status}`}. ` +
      (slotPassed ? `${SLOT_PASSED_FACT} ` : '') +
      LOOK_FIRST_SENTENCE
    );
  }
  return SEND_OUTCOME_UNKNOWN_TEXT;
}

/**
 * The stored fact of a post whose time is too close or gone, on both plan paths. No retime advice:
 * a new time is a new key, so following it beside a send that may be live could post twice.
 */
export const SLOT_PASSED_FACT = 'Its planned time is less than five minutes away or has passed.';

/** The error type of a failed plan send, from the code recorded for it (never from its text). */
export function planSendErrorType(
  code: string
): 'safety' | 'platform_policy' | 'rate_limit' | 'unknown' {
  if (code === 'RATE_LIMITED') return 'rate_limit';
  if (code === 'SAFETY_BLOCKED') return 'safety';
  if (code === 'REFUSED') return 'platform_policy';
  return 'unknown';
}

/**
 * A plan-level note, typed where it is created. `text` is what is shown when no look-first row or
 * note stands. `fact` is the part that is a stored fact (no advice to run again, no server text);
 * it is what stays beside a look-first row. null when the note is advice only. `lookFirst` marks a
 * note that is itself about a post that may be live: it makes the whole answer look-first.
 */
export type PlanNote = { text: string; fact: string | null; lookFirst?: true };

/** What a never-attempted row (a deferral, a held-back post) says beside a look-first row. */
export function lookFirstElsewhereText(kind: string | undefined): string {
  return `This run did not confirm a send for this post (${kind ?? 'unknown'}). ${LOOK_FIRST_SENTENCE}`;
}

/**
 * THE look-first rule of a plan answer, decided ONCE, after every post has its row, on both plan
 * paths. It reads no text to decide.
 *
 * `plain` holds the rows that were never attempted (the server deferred them, the connector held
 * them back, or its own checks stopped them before any send), each with the words it shows when a
 * look-first row stands. EVERY other failed row is look-first, so a path added later that does not
 * register its row fails closed.
 *
 * When any failed row is look-first, or any note is marked look-first: every failed row is not
 * retryable; a plain row shows its stored words (a fix, never "run again"); a look-first row whose
 * text lacks the one sentence is replaced by fixed words; the notes become the one fixed note and
 * the fact of each note. Returns true when the answer is look-first.
 */
export function applyLookFirstRule(
  rows: Array<{ success: boolean; error?: string; error_type?: string; retryable?: boolean }>,
  notes: PlanNote[],
  plain: ReadonlyMap<object, string>
): boolean {
  const lookFirst =
    rows.some(row => !row.success && !plain.has(row)) || notes.some(note => note.lookFirst);
  if (!lookFirst) return false;
  for (const row of rows) {
    if (row.success) continue;
    row.retryable = false;
    const words = plain.get(row);
    if (words !== undefined) row.error = words;
    else if (!(row.error ?? '').includes(LOOK_FIRST_SENTENCE)) {
      row.error = lookFirstElsewhereText(row.error_type);
    }
  }
  if (notes.length > 0) {
    const facts = notes.flatMap(note => (note.fact ? [{ text: note.fact, fact: note.fact }] : []));
    notes.splice(0, notes.length, { text: LOOK_FIRST_NOTE, fact: LOOK_FIRST_NOTE }, ...facts);
  }
  return true;
}

/**
 * The stored fact about a plan post that is already scheduled in a form that differs from what
 * this request would send, in words. No advice. ONE sentence for every case, and it asserts no
 * edit: the claim service answers `changed` also when only the requested account differs from
 * the one the post was scheduled with (the stored plan post is then identical), it hashes the
 * account together with the content, and it reports only the time when both the time and the
 * content differ. So nothing is said about which part differs, or why.
 */
export const SCHEDULED_POST_DIFFERS_FACT =
  'the scheduled post differs from what this request would send';

const VIDEO_FILE_EXTENSIONS = new Set(['mp4', 'mov', 'm4v', 'webm', 'avi', 'mkv', 'mpeg', 'mpg']);
const IMAGE_FILE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'heic']);

function mediaTypeFromPath(value: string): ScheduleMediaType | null {
  try {
    const pathname = value.startsWith('http') ? new URL(value).pathname : value;
    const extension = pathname.split('.').pop()?.toLowerCase();
    if (!extension) return null;
    if (VIDEO_FILE_EXTENSIONS.has(extension)) return 'VIDEO';
    if (IMAGE_FILE_EXTENSIONS.has(extension)) return 'IMAGE';
  } catch {
    return null;
  }
  return null;
}

function inferScheduleMediaType(
  explicit: ScheduleMediaType | undefined,
  singleCandidates: Array<string | undefined>,
  collectionCandidates: Array<string[] | undefined>
): ScheduleMediaType | null {
  if (explicit) return explicit;
  const populatedCollection = collectionCandidates.find(
    (values): values is string[] => Array.isArray(values) && values.length > 0
  );
  if (populatedCollection) {
    if (populatedCollection.length > 1) return 'CAROUSEL_ALBUM';
    for (const values of collectionCandidates) {
      if (!values || values.length !== 1) continue;
      const inferred = mediaTypeFromPath(values[0]);
      if (inferred) return inferred;
    }
    return null;
  }
  for (const value of singleCandidates) {
    if (typeof value !== 'string' || value.length === 0) continue;
    const inferred = mediaTypeFromPath(value);
    if (inferred) return inferred;
  }
  return null;
}

async function validatePublishMediaUrl(url: string): Promise<string | null> {
  try {
    if (new URL(url).protocol !== 'https:') {
      return 'Media URLs must use HTTPS.';
    }
  } catch {
    return 'Media URL is invalid.';
  }
  const check = await validateUrlForSSRF(url);
  return check.isValid ? null : check.error || 'Media URL failed safety validation.';
}

function accountEffectiveStatus(account: ConnectedAccount): string {
  return account.effective_status || account.status;
}

/**
 * A URL is "already persisted" if it carries an S3/R2 signature — those are
 * produced by our own get-signed-url EF and point at R2. Rehosting them
 * would be wasteful (we'd fetch our own CDN back into R2).
 */
/**
 * Rehost a caller-supplied media URL into R2 so posts survive scheduling
 * delays and work on platforms that require byte-upload (X, LinkedIn, YouTube,
 * Bluesky). Returns the R2-hosted signed URL plus the durable key, or an
 * error string if SSRF validation or the upload EF fails.
 */
async function rehostExternalUrl(
  mediaUrl: string,
  projectId: string | undefined
): Promise<{ signedUrl: string; r2Key: string } | { error: string; blocked?: boolean }> {
  // Async DNS-resolving validation closes the first-hop DNS-rebinding gap.
  // upload-to-r2 also revalidates every redirect before fetching bytes.
  const ssrf = await validateUrlForSSRF(mediaUrl);
  if (!ssrf.isValid) {
    return { error: ssrf.error ?? 'URL rejected by SSRF check', blocked: true };
  }

  const { data, error } = await callEdgeFunction<{
    success: boolean;
    url: string;
    key: string;
    size: number;
    contentType: string;
  }>('upload-to-r2', { url: ssrf.sanitizedUrl ?? mediaUrl, projectId }, { timeoutMs: 60_000 });

  if (error || !data?.key || !data?.url) {
    // A domain the storage service refuses won't change on retry.
    return {
      error: error ?? 'upload-to-r2 returned no key',
      ...(error && /domain not allowed/i.test(error) ? { blocked: true } : {}),
    };
  }

  return { signedUrl: data.url, r2Key: data.key };
}

export interface PublishMediaInput {
  media_url?: string;
  media_urls?: string[];
  r2_key?: string;
  r2_keys?: string[];
  job_id?: string;
  job_ids?: string[];
  media_type?: ScheduleMediaType;
  /** Used only when the type can't be read from the media itself. */
  media_type_hint?: ScheduleMediaType;
  auto_rehost?: boolean;
}

type SingleMediaSelector =
  { kind: 'media_url' | 'r2_key'; value: string } | { kind: 'job_id'; value: string };

type CollectionMediaSelector =
  { kind: 'media_urls' | 'r2_keys'; value: string[] } | { kind: 'job_ids'; value: string[] };

/**
 * Derive a deterministic, non-ephemeral media identity for `schedule_post`
 * idempotency hashing. Mirrors `resolvePublishMedia` channel precedence
 * (`media_url > r2_key > job_id` and `media_urls > r2_keys > job_ids`) using
 * stable caller-supplied selectors so retries collapse even when signed URLs
 * rotate across `get-signed-url` / `upload-to-r2` calls.
 */
export function stableMediaKeyInput(
  input: Pick<
    PublishMediaInput,
    'media_url' | 'media_urls' | 'r2_key' | 'r2_keys' | 'job_id' | 'job_ids'
  >
): unknown {
  const { media_url, media_urls, r2_key, r2_keys, job_id, job_ids } = input;

  const single: SingleMediaSelector | null = media_url
    ? { kind: 'media_url', value: media_url }
    : r2_key
      ? { kind: 'r2_key', value: r2_key }
      : job_id
        ? { kind: 'job_id', value: job_id }
        : null;

  const collection: CollectionMediaSelector | null =
    media_urls && media_urls.length > 0
      ? { kind: 'media_urls', value: media_urls }
      : r2_keys && r2_keys.length > 0 && !media_urls
        ? { kind: 'r2_keys', value: r2_keys }
        : job_ids && job_ids.length > 0 && !media_urls && !r2_keys
          ? { kind: 'job_ids', value: job_ids }
          : null;

  if (!single && !collection) return null;
  if (single && !collection) {
    return single.kind === 'job_id' ? { jobId: single.value } : single.value;
  }
  if (!single && collection) {
    return collection.kind === 'job_ids' ? { jobIds: collection.value } : collection.value;
  }
  return {
    single: { [single!.kind]: single!.value },
    collection: { [collection!.kind]: collection!.value },
  };
}

/**
 * Derive the `schedule-post` idempotency key for `schedule_post`.
 * Explicit caller keys pass through verbatim; otherwise hashes the logical
 * request using stable media selectors rather than ephemeral signed URLs.
 */
export function buildSchedulePostIdempotencyKey(params: {
  explicitKey?: string;
  projectId: string;
  platforms: string[];
  caption?: string;
  title?: string;
  media: Pick<
    PublishMediaInput,
    'media_url' | 'media_urls' | 'r2_key' | 'r2_keys' | 'job_id' | 'job_ids'
  >;
  scheduleAt?: string;
  platformMetadata?: Record<string, Record<string, unknown>>;
  confirmResendAfterUnknown?: boolean;
}): string {
  if (params.explicitKey) return params.explicitKey;
  return createHash('sha256')
    .update(
      JSON.stringify({
        projectId: params.projectId,
        // Sorted: platform order must not vary the retry key.
        platforms: [...params.platforms].sort(),
        caption: params.caption ?? '',
        title: params.title ?? '',
        media: stableMediaKeyInput(params.media),
        scheduleAt: params.scheduleAt ?? null,
        // The server ledger hashes platform metadata, so a corrected
        // field (e.g. TikTok privacy_status after a refusal) must
        // derive a new key. Key order is normalised.
        // For a post that does not target LinkedIn this is the
        // pre-LinkedIn shape (see above), so the key is unchanged too.
        platformMetadata: sortKeysDeep(params.platformMetadata ?? null),
        // A confirmed resend is a different logical request from the
        // earlier attempt, so it must not collapse into it.
        ...(params.confirmResendAfterUnknown ? { confirmResendAfterUnknown: true } : {}),
      })
    )
    .digest('hex')
    .slice(0, 64);
}

/**
 * One media path for every publish route: resolves owned keys and jobs, stores
 * temporary URLs, infers the type and validates each final URL.
 */
async function resolvePublishMedia(
  input: PublishMediaInput,
  projectId: string | undefined,
  surface: 'single' | 'plan' = 'single'
): Promise<
  | { error: string; blocked?: boolean }
  | { mediaUrl?: string; mediaUrls?: string[]; mediaType: ScheduleMediaType | null }
> {
  const { media_url, media_urls, r2_key, r2_keys, job_id, job_ids, media_type, auto_rehost } =
    input;
  let jobIsFinal = false;
  let keyIsFinal = false;
  let resolvedMediaUrl = media_url;
  let resolvedMediaUrls = media_urls;
  // Trust R2 provenance only when this process obtained the signed URL by
  // resolving an owned R2 key. A caller can append X-Amz-Signature to any
  // host, so the query parameter alone is never an authenticity signal.
  let resolvedMediaUrlIsTrustedR2 = false;
  let resolvedMediaUrlsAreTrustedR2 = (media_urls ?? []).map(() => false);

  const signR2Key = async (key: string): Promise<string | null> => {
    // Strip r2:// prefix if present (job result_urls use this format)
    const cleanKey = key.startsWith('r2://') ? key.slice(5) : key;
    const { data: signData, error: signError } = await callEdgeFunction<{
      signedUrl?: string;
      url?: string;
    }>('get-signed-url', { r2Key: cleanKey, operation: 'get' }, { timeoutMs: 10_000 });
    const signedUrl = signData?.signedUrl ?? signData?.url ?? null;
    // A refusal or a missing key won't change on retry; a transport failure might.
    if (!signedUrl && (!signError || /40[34]|forbidden|not found|denied/i.test(signError))) {
      keyIsFinal = true;
    }
    return signedUrl;
  };

  const resolveJobId = async (jid: string): Promise<{ url: string; trustedR2: boolean } | null> => {
    const { data: jobData } = await callEdgeFunction<{
      success: boolean;
      job?: { result_url: string | null; status: string };
    }>('mcp-data', { action: 'job-status', jobId: jid }, { timeoutMs: 10_000 });
    const resultUrl = jobData?.job?.result_url;
    if (!resultUrl) {
      // A retry can't help a job that has ended without a result.
      if (['failed', 'cancelled', 'canceled'].includes(jobData?.job?.status ?? '')) {
        jobIsFinal = true;
      }
      return null;
    }
    // R2 keys don't start with http — sign them
    if (!resultUrl.startsWith('http')) {
      const signed = await signR2Key(resultUrl);
      return signed ? { url: signed, trustedR2: true } : null;
    }
    return { url: resultUrl, trustedR2: false };
  };

  try {
    if (r2_key && !resolvedMediaUrl) {
      const signed = await signR2Key(r2_key);
      if (!signed) {
        return {
          error: `Failed to sign media key. Verify the key exists and you have access.`,
          blocked: keyIsFinal,
        };
      }
      resolvedMediaUrl = signed;
      resolvedMediaUrlIsTrustedR2 = true;
    } else if (job_id && !resolvedMediaUrl && !r2_key) {
      const resolved = await resolveJobId(job_id);
      if (!resolved) {
        return {
          error: `Job ${job_id} has no result URL. It may still be processing — use check_status first.`,
          blocked: jobIsFinal,
        };
      }
      resolvedMediaUrl = resolved.url;
      resolvedMediaUrlIsTrustedR2 = resolved.trustedR2;
    }

    if (r2_keys && r2_keys.length > 0 && !resolvedMediaUrls) {
      const signed = await Promise.all(r2_keys.map(signR2Key));
      const failIdx = signed.findIndex(s => !s);
      if (failIdx !== -1) {
        return {
          error: `Failed to sign media key at index ${failIdx}. Verify the key exists and you have access.`,
          blocked: keyIsFinal,
        };
      }
      resolvedMediaUrls = signed as string[];
      resolvedMediaUrlsAreTrustedR2 = signed.map(() => true);
    } else if (job_ids && job_ids.length > 0 && !resolvedMediaUrls && !r2_keys) {
      const resolved = await Promise.all(job_ids.map(resolveJobId));
      const failIdx = resolved.findIndex(r => !r);
      if (failIdx !== -1) {
        return {
          error: `Job ${job_ids[failIdx]} has no result URL. Use check_status to verify completion.`,
          blocked: jobIsFinal,
        };
      }
      const resolvedJobs = resolved as Array<{ url: string; trustedR2: boolean }>;
      resolvedMediaUrls = resolvedJobs.map(item => item.url);
      resolvedMediaUrlsAreTrustedR2 = resolvedJobs.map(item => item.trustedR2);
    }

    // --- Persist caller-supplied temporary URLs ---
    // Keeps scheduled posts alive past ephemeral-URL expiry and feeds
    // byte-upload platforms (X, LinkedIn, YouTube, Bluesky). Fires for
    // any URL that is not already R2-signed, regardless of source —
    // this covers caller-supplied media_url(s) AND kie.ai / other
    // generators whose job_id result_url is a raw ephemeral URL rather
    // than a persisted R2 key. URLs already bearing X-Amz-Signature
    // (signed by our get-signed-url EF) are skipped.
    // Only URLs signed from an owned R2 key above may skip rehosting.
    const shouldRehost = auto_rehost !== false;
    if (shouldRehost && resolvedMediaUrl && !resolvedMediaUrlIsTrustedR2) {
      const rehost = await rehostExternalUrl(resolvedMediaUrl, projectId);
      if ('error' in rehost) {
        return {
          error:
            surface === 'plan'
              ? `Failed to persist media URL into R2: ${rehost.error}. ` +
                `Try upload_media first and pass r2_key instead.`
              : `Failed to persist media URL into R2: ${rehost.error}. ` +
                `Try upload_media first and pass r2_key instead, or set auto_rehost=false ` +
                `if you're sure the URL is publicly durable and every target platform ` +
                `accepts URL ingest.`,
          blocked: rehost.blocked,
        };
      }
      resolvedMediaUrl = rehost.signedUrl;
      resolvedMediaUrlIsTrustedR2 = true;
    }

    if (shouldRehost && resolvedMediaUrls && resolvedMediaUrls.length > 0) {
      const rehosted = await Promise.all(
        resolvedMediaUrls.map((u, index) =>
          resolvedMediaUrlsAreTrustedR2[index]
            ? Promise.resolve({ signedUrl: u, r2Key: '' })
            : rehostExternalUrl(u, projectId)
        )
      );
      const failIdx = rehosted.findIndex(r => 'error' in r);
      if (failIdx !== -1) {
        const failed = rehosted[failIdx] as { error: string; blocked?: boolean };
        return {
          error:
            `Failed to persist media_urls[${failIdx}] into R2: ${failed.error}. ` +
            (surface === 'plan'
              ? `Try upload_media first and pass r2_keys instead.`
              : `Try upload_media first and pass r2_keys instead, or set auto_rehost=false.`),
          blocked: failed.blocked,
        };
      }
      resolvedMediaUrls = (rehosted as { signedUrl: string; r2Key: string }[]).map(
        r => r.signedUrl
      );
      resolvedMediaUrlsAreTrustedR2 = resolvedMediaUrls.map(() => true);
    }
  } catch (resolveErr) {
    return { error: `Failed to resolve media: ${sanitizeError(resolveErr)}` };
  }

  const hasResolvedMedia = Boolean(
    resolvedMediaUrl || (resolvedMediaUrls && resolvedMediaUrls.length > 0)
  );
  const inferredMediaType = inferScheduleMediaType(
    media_type,
    [resolvedMediaUrl, r2_key],
    [resolvedMediaUrls, r2_keys]
  );
  const resolvedMediaType = inferredMediaType ?? input.media_type_hint ?? null;
  if (hasResolvedMedia && !resolvedMediaType) {
    return {
      error:
        'media_type is required when the media format cannot be inferred from a file extension. ' +
        'Set IMAGE, VIDEO, or CAROUSEL_ALBUM explicitly.',
    };
  }

  // Validate every final media URL even when auto_rehost=false. Otherwise
  // the persistence opt-out would also become an SSRF-validation bypass.
  const finalUrls = [resolvedMediaUrl, ...(resolvedMediaUrls ?? [])].filter(
    (value): value is string => typeof value === 'string' && value.length > 0
  );
  for (const url of finalUrls) {
    const validationError = await validatePublishMediaUrl(url);
    if (validationError) {
      return { error: `Media URL blocked: ${validationError}` };
    }
  }

  return {
    mediaUrl: resolvedMediaUrl,
    mediaUrls: resolvedMediaUrls,
    mediaType: resolvedMediaType,
  };
}

/**
 * Publishing defaults for every route. TikTok goes to inbox mode until the audit
 * is approved, and each platform gets its native AI disclosure unless the caller
 * set the field.
 */
function applyPublishDefaults(
  platforms: string[],
  metadata: Record<string, Record<string, unknown>> | undefined
): {
  metadata: Record<string, Record<string, unknown>> | undefined;
  tiktokAutoInboxApplied: boolean;
} {
  let normalized = metadata;
  let tiktokAutoInboxApplied = false;
  if (!TIKTOK_AUDIT_APPROVED && platforms.includes('TikTok')) {
    const tiktokMeta = normalized?.tiktok;
    if (!(tiktokMeta && 'use_inbox' in tiktokMeta)) {
      normalized = {
        ...(normalized ?? {}),
        tiktok: { ...(tiktokMeta ?? {}), use_inbox: true },
      };
      tiktokAutoInboxApplied = true;
    }
  }
  const defaultAiDisclosure = (platformKey: string, field: string): void => {
    const existing = normalized?.[platformKey];
    if (existing && existing[field] !== undefined) return;
    normalized = {
      ...(normalized ?? {}),
      [platformKey]: { ...(existing ?? {}), [field]: true },
    };
  };
  if (platforms.includes('TikTok')) defaultAiDisclosure('tiktok', 'is_ai_generated');
  if (platforms.includes('Instagram')) defaultAiDisclosure('instagram', 'is_ai_generated');
  if (platforms.includes('YouTube')) defaultAiDisclosure('youtube', 'contains_synthetic_media');
  if (platforms.includes('Twitter')) defaultAiDisclosure('twitter', 'is_ai_generated');
  return { metadata: normalized, tiktokAutoInboxApplied };
}

// ---------------------------------------------------------------------------
// Stored-plan claim path
//
// When the server supports it, each post of a stored plan is claimed before it
// is sent. The claim returns the key, the time and the exact content to send,
// so a retry of the same plan cannot post twice and what goes out is what the
// server recorded. The helpers below are pure; the handler wires them up.
// ---------------------------------------------------------------------------

/** The server takes at most this many entries per claim or settle call. */
export const PLAN_CLAIM_BATCH = 10;
/** A key is not used with less than this left before its send-by time. */
export const PLAN_SEND_BY_MARGIN_MS = 5_000;
/**
 * Every error code this tool records for a send. `final` codes say plainly
 * that nothing was scheduled; the others keep the key so a later run can find
 * a post that did land.
 */
export const PLAN_SEND_CODES = {
  final: ['RATE_LIMITED', 'REFUSED', 'SAFETY_BLOCKED', 'QUALITY_GATE', 'MEDIA_FINAL'],
  open: ['SEND_OUTCOME_UNKNOWN', 'SEND_WINDOW_MISSED', 'MEDIA_UNAVAILABLE'],
} as const;
const PLAN_SLOT_DEFAULT_UTC_HOUR = 10;
const PLAN_SLOT_STAGGER_MS = 2 * 60 * 60 * 1000;

export type PlanSlotSource = 'schedule_at' | 'suggested_local_time' | 'default_10utc';
export type PlanSlot =
  | { slot: string; slot_source: PlanSlotSource }
  | { unresolved: 'no_planned_date' | 'suggested_time_unresolved' | 'invalid_schedule_at' };

type PlanTiming = { startDate?: string; endDate?: string; timezone?: string };

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function validTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return value;
  } catch {
    return undefined;
  }
}

/** Dates and time zone of a plan: the top level wins, then its `data` object. */
export function planTiming(plan: Record<string, unknown> | undefined): PlanTiming {
  const field = (name: string): unknown =>
    plan?.[name] !== undefined
      ? plan[name]
      : isPlainRecord(plan?.data)
        ? plan.data[name]
        : undefined;
  const adapter = field('adapter');
  const zone =
    isPlainRecord(adapter) && adapter.timezone !== undefined ? adapter.timezone : field('timezone');
  const start = field('start_date');
  const end = field('end_date');
  return {
    ...(isCalendarDate(start) ? { startDate: start } : {}),
    ...(isCalendarDate(end) ? { endDate: end } : {}),
    ...(validTimeZone(zone) ? { timezone: validTimeZone(zone) } : {}),
  };
}

/** A post's own date when it is inside the plan's range, else start date + (day - 1). */
function planPostDate(post: Record<string, unknown>, timing: PlanTiming): string | undefined {
  const date = post.date;
  if (
    isCalendarDate(date) &&
    (!timing.startDate || date >= timing.startDate) &&
    (!timing.endDate || date <= timing.endDate)
  ) {
    return date;
  }
  const day = post.day;
  if (timing.startDate && typeof day === 'number' && Number.isInteger(day) && day >= 1) {
    const derived = new Date(Date.parse(`${timing.startDate}T00:00:00Z`) + (day - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    if (!timing.endDate || derived <= timing.endDate) return derived;
  }
  return undefined;
}

function timeZoneOffsetMs(timeZone: string, utcMs: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find(part => part.type === type)?.value);
  return (
    Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour') % 24,
      get('minute'),
      get('second')
    ) - utcMs
  );
}

/** Wall-clock time on a date in a time zone, as UTC milliseconds. */
function zonedTimeToUtcMs(date: string, hour: number, minute: number, timeZone: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const local = Date.UTC(y, m - 1, d, hour, minute);
  const first = local - timeZoneOffsetMs(timeZone, local);
  return local - timeZoneOffsetMs(timeZone, first);
}

/**
 * The time each post of a stored plan is claimed for, by post id. Pure, and
 * computed over the full post list in stored order, so a post's time never
 * depends on which other posts are approved or already sent.
 *  - a post with a schedule time uses exactly that time;
 *  - else its planned date at its suggested local time in the plan's time zone;
 *  - else its planned date at 10:00 UTC (a second post of the same platform at
 *    the same instant moves two hours later).
 * A post whose time cannot be worked out is reported, never guessed.
 */
export function planClaimSlots(
  posts: Array<Record<string, unknown>>,
  timing: PlanTiming
): Map<string, PlanSlot> {
  const slots = new Map<string, PlanSlot>();
  const used = new Map<string, Set<number>>();
  for (const post of posts) {
    const id = typeof post.id === 'string' ? post.id : undefined;
    if (!id) continue;
    if (typeof post.schedule_at === 'string' && post.schedule_at !== '') {
      // A time written without a zone is read as UTC, as the server reads it,
      // whatever the zone of the machine this runs on.
      const zoneless = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(post.schedule_at);
      const ms = Date.parse(zoneless ? `${post.schedule_at}Z` : post.schedule_at);
      slots.set(
        id,
        Number.isFinite(ms)
          ? { slot: new Date(ms).toISOString(), slot_source: 'schedule_at' }
          : { unresolved: 'invalid_schedule_at' }
      );
      continue;
    }
    const date = planPostDate(post, timing);
    if (!date) {
      slots.set(id, { unresolved: 'no_planned_date' });
      continue;
    }
    const brief = isPlainRecord(post.draft_brief) ? post.draft_brief : undefined;
    const suggested = brief?.suggested_local_time;
    if (typeof suggested === 'string' && suggested !== '') {
      const match = /^(\d{1,2}):(\d{2})$/.exec(suggested);
      if (!match || Number(match[1]) > 23 || Number(match[2]) > 59 || !timing.timezone) {
        slots.set(id, { unresolved: 'suggested_time_unresolved' });
        continue;
      }
      const ms = zonedTimeToUtcMs(date, Number(match[1]), Number(match[2]), timing.timezone);
      slots.set(id, { slot: new Date(ms).toISOString(), slot_source: 'suggested_local_time' });
      continue;
    }
    let ms = Date.parse(`${date}T00:00:00Z`) + PLAN_SLOT_DEFAULT_UTC_HOUR * 3_600_000;
    const platform = String(post.platform ?? '').toLowerCase();
    const taken = used.get(platform) ?? new Set<number>();
    while (taken.has(ms)) ms += PLAN_SLOT_STAGGER_MS;
    taken.add(ms);
    used.set(platform, taken);
    slots.set(id, { slot: new Date(ms).toISOString(), slot_source: 'default_10utc' });
  }
  return slots;
}

/**
 * Is the claim feature absent for this account? Two exact answers count: the
 * server's own "switched off" code, and the answer of a server that does not
 * have the feature at all (it cannot have handed out a key, so there is
 * nothing to protect). Any other failure, including "could not tell whether
 * it is on", is a real failure and must not fall back to sending without a
 * claim, because that could post twice.
 */
export function planClaimFeatureAbsent(
  error: string | null | undefined,
  failure: { kind?: string; status?: number; code?: string } | undefined
): boolean {
  if (failure?.kind !== 'http') return false;
  if (failure.status === 503 && failure.code === 'plan_schedule_disabled') return true;
  return failure.status === 400 && failure.code === undefined && error === 'Unknown action';
}

/**
 * The claim answers whose words may say "run again": the post was not looked at in this run
 * (on the server, entries past the batch size are `deferred`, `batch_limit`, before any read of
 * the post). Following them changes nothing in the post, so the
 * next run hands the same post to the same claim decision; they never mint a key outside it.
 * EVERY other answer, and any answer this client does not know, is LOOK-FIRST: the server decides
 * it before, or without, a check that no earlier send or claim of the post exists (validation,
 * approvals and accounts are decided before the earlier-send checks; a released claim is followed
 * by a fresh key on a later run). Moving a reason onto this list needs the server line as evidence.
 */
export const PLAIN_RERUN_REASONS: readonly string[] = ['batch_limit'];

/** True for every claim answer except an already-settled post and a PLAIN_RERUN_REASONS deferral. */
export function planClaimLookFirst(result: Record<string, unknown>): boolean {
  const kind = String(result.result ?? '');
  if (kind === 'already_settled') return false;
  const reason = typeof result.reason === 'string' ? result.reason : '';
  return !(kind === 'deferred' && PLAIN_RERUN_REASONS.includes(reason));
}

/** The row a plan answer shows for a post the server did not hand a key for. */
export function planClaimRow(
  entry: { post_id: string; platform: string },
  result: Record<string, unknown>
): {
  id: string;
  platform: string;
  success: false;
  state: 'not_sent';
  error: string;
  error_type: 'platform_policy';
  retryable: boolean;
} {
  return {
    id: entry.post_id,
    platform: entry.platform,
    success: false,
    state: 'not_sent',
    error: planClaimReasonText(result),
    error_type: 'platform_policy',
    // only a deferral on PLAIN_RERUN_REASONS is a plain rerun
    retryable: !planClaimLookFirst(result),
  };
}

/** The reasons planClaimReasonText has words for (a test sorts every one into a list). */
export const PLAN_CLAIM_KNOWN_REASONS: readonly string[] = [
  'prior_post_failed',
  'send_deadline_passed',
  'retry_after_failure_wait',
  'slot_passed',
  'slot_passed_released',
  'slot_mismatch',
  'slot_rule_mismatch',
  'slot_outside_planned_date',
  'no_planned_date',
  'invalid_timezone',
  'approval_stale',
  'approval_snapshot_missing',
  'approval_rejected',
  'awaiting_approval',
  'post_status_blocked',
  'approval_changes_platform',
  'invalid_entry',
  'invalid_schedule_at',
  'garbled_state_reset',
  'claim_unverified',
  'claim_changed',
  'invalid_slot',
  'invalid_slot_source',
  'batch_limit',
  'duplicate_post_id',
  'approvals_unavailable',
  'claimed_elsewhere',
  'web_result_unresolved',
  'untracked_posts_exist',
  'account_conflict',
  'account_unavailable',
  'account_unresolved',
  'lookup_unavailable',
  'claim_state_inconsistent',
  'platform_mismatch',
  'unknown_post',
];

/** A server token, or fixed words when it is not a plain token (never echoes other text). */
function claimToken(value: string): string {
  return /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : 'an answer this tool has no words for';
}

/**
 * The stored fact of a claim answer, in words. No advice and no claim that anything was or was not
 * sent: every reason except a plain deferral is followed by LOOK_FIRST_SENTENCE.
 */
export function planClaimFact(result: Record<string, unknown>): string {
  const kind = String(result.result ?? '');
  const reason = typeof result.reason === 'string' ? result.reason : '';
  if (kind === 'in_flight') {
    return "An earlier attempt holds this post's claim.";
  }
  if (kind === 'state_reset') return 'Its damaged scheduling record was reset.';
  if (kind === 'unknown_post') return 'The stored plan has no post with this id for this platform.';
  if (kind === 'changed') {
    const fields = Array.isArray(result.fields) ? result.fields.map(String).join(', ') : '';
    return `The post differs from the server's record of it${fields ? ` (${fields})` : ''}.`;
  }
  const facts: Record<string, string> = {
    prior_post_failed:
      'An earlier send of this post failed or was cancelled; sending it again needs your confirmation.',
    send_deadline_passed: 'The send window of an earlier claim of this post closed.',
    retry_after_failure_wait: 'An earlier attempt for this post recorded a failure.',
    // The server refuses when the slot is less than five minutes away (SLOT_LEAD_MS).
    slot_passed: SLOT_PASSED_FACT,
    slot_passed_released:
      'The server found no post under the earlier key and released the claim. It issued no key ' +
      'for this post in this run.',
    slot_mismatch: 'The post is already recorded for a different time.',
    slot_rule_mismatch: 'Its planned time does not match the plan.',
    slot_outside_planned_date: 'Its time falls outside its planned date.',
    no_planned_date: 'It has no planned date.',
    invalid_timezone: 'The plan has no valid time zone for its suggested time.',
    approval_stale: 'Its approval no longer matches the post.',
    approval_snapshot_missing: 'It has no approval record to check against.',
    approval_rejected: 'It was rejected in review.',
    awaiting_approval: 'It is still waiting for approval.',
    post_status_blocked: 'Its status in the plan does not allow sending.',
    approval_changes_platform: 'Its approved edit names a different platform.',
    invalid_entry: 'The request for this post was not accepted.',
    invalid_schedule_at: 'Its schedule time is not a valid date.',
    garbled_state_reset: 'Its damaged scheduling record was reset.',
    claim_unverified: 'The server could not confirm its record of this post.',
    claim_changed: 'The plan changed while this post was being recorded.',
    invalid_slot: 'The time asked for this post was not accepted.',
    invalid_slot_source: 'The time asked for this post was not accepted.',
    batch_limit: 'This post was not processed in this run.',
    duplicate_post_id: 'The plan holds this post id more than once.',
    approvals_unavailable: 'Approvals could not be read.',
    claimed_elsewhere: 'Another run holds this post.',
    web_result_unresolved: 'A send from the app is still being confirmed for this post.',
    untracked_posts_exist: 'Posts already exist for this plan that are not recorded against it.',
    account_conflict: 'The plan names different accounts for this platform.',
    account_unavailable: 'The chosen account is not connected or not usable.',
    account_unresolved: 'No single account could be chosen for this post.',
    lookup_unavailable: 'The server could not check existing posts for this post.',
    claim_state_inconsistent: 'The stored scheduling record for this post is damaged.',
    platform_mismatch: 'The post is stored for a different platform.',
    unknown_post: 'The stored plan has no post with this id.',
  };
  return (
    facts[reason] ??
    `The server issued no key for this post (${claimToken(reason || kind || 'no reason given')}).`
  );
}

/** The words of a post the server did not hand a key for. */
export function planClaimReasonText(result: Record<string, unknown>): string {
  if (String(result.result ?? '') === 'already_settled') {
    return 'Already scheduled by an earlier run; not sent again.';
  }
  if (!planClaimLookFirst(result)) return 'Not processed in this run. Run again to continue.';
  return `${planClaimFact(result)} ${LOOK_FIRST_SENTENCE}`;
}

/**
 * The error code recorded for a send that did not succeed. A code the server
 * treats as final is used only when the publisher clearly refused before
 * anything was scheduled; every unclear outcome is recorded as unknown, which
 * keeps the key so a later run can find a post that did land.
 */
export function planSendFailureCode(
  error: string | null | undefined,
  failure: { kind?: string; status?: number } | undefined
): string {
  if (failure?.kind !== 'http') return 'SEND_OUTCOME_UNKNOWN';
  if (failure.status === 429) return 'RATE_LIMITED';
  // Not signed in or not allowed: the request never reached the publisher.
  if (failure.status === 401 || failure.status === 403) return 'REFUSED';
  if (failure.status === 400 || failure.status === 422) {
    return (error ?? '').toLowerCase().includes('safety') ? 'SAFETY_BLOCKED' : 'REFUSED';
  }
  return 'SEND_OUTCOME_UNKNOWN';
}

export function registerDistributionTools(server: McpServer): void {
  // ---------------------------------------------------------------------------
  // schedule_post
  // ---------------------------------------------------------------------------
  server.tool(
    'schedule_post',
    'Publish or schedule a post to connected social platforms. Needs a connected account for each target platform (see `list_connected_accounts`). A platform that is not connected needs a one-time browser connection on socialneuron.com (`start_platform_connection`, then `wait_for_connection`); it is not another OAuth in Claude. For Instagram carousels: use media_type=CAROUSEL_ALBUM with 2-10 media_urls. For YouTube: title is required. schedule_at uses ISO 8601 (e.g. "2026-03-20T14:00:00Z") — omit to post immediately. Pass project_id whenever the account has more than one brand/project — see the project_id field for what happens if you omit it on a multi-brand account.',
    {
      media_url: z
        .string()
        .optional()
        .describe(
          'URL of the media file to post. Any public HTTPS URL works, including temporary ' +
            'generator URLs. The service persists temporary media before posting so scheduled ' +
            'posts remain available. Set auto_rehost=false ' +
            'to skip. Not needed if media_urls, r2_key, or job_id is provided.'
        ),
      media_urls: z
        .array(z.string().url())
        .min(2)
        .max(10)
        .optional()
        .describe(
          'Array of 2-10 image URLs for carousel posts. Same rehosting rules as media_url — ' +
            'ephemeral URLs are persisted automatically. Use with media_type=CAROUSEL_ALBUM.'
        ),
      r2_key: z
        .string()
        .optional()
        .describe(
          'Durable media key from upload_media. Resolved at post time so it survives scheduling delays. ' +
            'Alternative to media_url.'
        ),
      r2_keys: z
        .array(z.string())
        .min(2)
        .max(10)
        .optional()
        .describe('Array of durable media keys for carousel posts. Alternative to media_urls.'),
      job_id: z
        .string()
        .optional()
        .describe(
          'Async job ID from generate_image/generate_video. Resolves the completed media. ' +
            'Alternative to media_url/r2_key.'
        ),
      job_ids: z
        .array(z.string())
        .min(2)
        .max(10)
        .optional()
        .describe(
          'Array of async job IDs for carousel posts. Each resolves to stored media. Alternative to media_urls/r2_keys.'
        ),
      confirm_resend_after_unknown: z
        .boolean()
        .optional()
        .describe(
          'Set to true ONLY after the user has checked the platform and confirmed the earlier post is not there, and never on your own initiative. Needed only when a resend was refused because an earlier post with the same content has an unknown outcome and may be live.'
        ),
      platform_metadata: z
        .object({
          tiktok: z
            .object({
              privacy_status: z
                .enum([
                  'PUBLIC_TO_EVERYONE',
                  'MUTUAL_FOLLOW_FRIENDS',
                  'FOLLOWER_OF_CREATOR',
                  'SELF_ONLY',
                ])
                .optional()
                .describe('Required unless useInbox=true. Who can view the video.'),
              enable_duet: z.boolean().optional(),
              enable_comment: z.boolean().optional(),
              enable_stitch: z.boolean().optional(),
              is_ai_generated: z.boolean().optional(),
              brand_content: z.boolean().optional(),
              brand_organic: z.boolean().optional(),
              use_inbox: z
                .boolean()
                .optional()
                .describe('Post to TikTok inbox/draft instead of direct publish.'),
              ai_disclosure_delegated: z
                .boolean()
                .optional()
                .describe(
                  "Required (must be true) when use_inbox=true and the content is AI-generated (is_ai_generated is not explicitly false) and media is video, not a photo. TikTok's inbox video upload accepts no caption and no AI-content flag at all, so setting this confirms you (or the end user) will manually enable TikTok's own \"AI-generated content\" toggle in-app before publishing from the draft. Not required for photo posts — TikTok's photo endpoint carries the caption into inbox mode. Omitting it when required returns code tiktok_inbox_ai_ack_required."
                ),
            })
            .optional()
            .describe(
              'TikTok posting metadata. Three server-enforced compliance rules (schedule-post returns a structured error if violated — fix the field and retry, do NOT treat as a server failure): ' +
                '(1) privacy_status is REQUIRED unless use_inbox=true. Omitting both returns code TIKTOK_PRIVACY_LEVEL_REQUIRED: "TikTok requires a privacy level to be selected. Please choose a privacy level before posting." ' +
                '(2) brand_content=true cannot combine with privacy_status="SELF_ONLY". That combination returns code TIKTOK_BRANDED_SELF_ONLY_CONFLICT: "Branded content visibility cannot be set to private on TikTok. Please select a different privacy level." ' +
                "(3) use_inbox=true with AI-generated video requires ai_disclosure_delegated=true (see that field). A 422 with code tiktok_inbox_ai_ack_required means TikTok's inbox upload cannot carry the disclosure automatically — either set ai_disclosure_delegated=true, or set use_inbox=false so Direct Post transmits it."
            ),
          youtube: z
            .object({
              title: z.string().optional().describe('Video title (required for YouTube).'),
              description: z.string().optional(),
              privacy_status: z.enum(['public', 'unlisted', 'private']).optional(),
              category_id: z.string().optional(),
              tags: z.array(z.string()).optional(),
              made_for_kids: z.boolean().optional(),
              notify_subscribers: z.boolean().optional(),
              contains_synthetic_media: z
                .boolean()
                .optional()
                .describe(
                  'YouTube altered-or-synthetic-content disclosure. Defaults to true for MCP posts; set false explicitly for verified non-AI media.'
                ),
            })
            .optional(),
          facebook: z
            .object({
              page_id: z.string().optional().describe('Facebook Page ID to post to.'),
              audience: z.string().optional(),
            })
            .optional(),
          instagram: z
            .object({
              location: z.string().optional(),
              collaborators: z.array(z.string()).optional(),
              cover_timestamp: z.number().optional(),
              share_to_feed: z.boolean().optional(),
              first_comment: z.string().optional(),
              is_ai_generated: z.boolean().optional(),
            })
            .optional(),
          threads: z.object({}).passthrough().optional(),
          bluesky: z
            .object({
              content_labels: z.array(z.string()).optional(),
            })
            .optional(),
          linkedin: z
            .object({
              article_url: z
                .string()
                .nullable()
                .optional()
                .describe(
                  'Not supported yet: a LinkedIn post carrying a link card (article_url or article_title) is refused. Put the link in the post text instead.'
                ),
              // Any type is accepted here: a LinkedIn post refuses anything but
              // PUBLIC or CONNECTIONS in the handler, and a post for another
              // platform drops it unused, as the schema always did.
              visibility: z
                .unknown()
                .optional()
                .describe(
                  'Who can see the post: PUBLIC (anyone on LinkedIn, the default when omitted) or CONNECTIONS (1st-degree connections only). Other values are refused.'
                ),
            })
            // Other spellings (for example articleUrl, article_title) reach the
            // handler, which refuses any link-card field without regard to case.
            .catchall(z.unknown())
            .optional()
            .describe(
              'LinkedIn metadata. The key is matched without regard to case (linkedin or LinkedIn).'
            ),
          twitter: z
            .object({
              is_ai_generated: z
                .boolean()
                .optional()
                .describe(
                  'X (Twitter) AI self-disclosure. Forwarded to X as made_with_ai on POST /2/tweets. Defaults to true for MCP posts; explicit false is honoured only for allowlisted first-party accounts — everyone else is coerced to true server-side (EU AI Act Art 50 fail-closed contract).'
                ),
              paid_partnership: z
                .boolean()
                .optional()
                .describe(
                  'Set true for sponsored, affiliate, or branded campaign content. Forwarded to X as paid_partnership and persisted on posts.metadata.paid_partnership.'
                ),
              disclosure: z
                .union([
                  z.string(),
                  z
                    .object({
                      label: z.string().optional(),
                      text: z.string().optional(),
                      source: z.string().optional(),
                      required: z.boolean().optional(),
                    })
                    .passthrough(),
                ])
                .optional()
                .describe(
                  'Campaign disclosure metadata for X posts. String values become disclosure.text; object values persist to posts.metadata.disclosure.'
                ),
              disclosure_text: z.string().optional(),
              disclosure_label: z.string().optional(),
            })
            .passthrough()
            .optional(),
        })
        // Other keys reach the handler, which keeps any spelling of LinkedIn
        // (for example "LinkedIn") and drops the rest, as before.
        .catchall(z.unknown())
        .optional()
        .describe(
          'Platform-specific metadata. Example: {"tiktok":{"privacy_status":"PUBLIC_TO_EVERYONE"}, "youtube":{"title":"My Video"}, "linkedin":{"visibility":"CONNECTIONS"}}'
        ),
      media_type: z
        .enum(['IMAGE', 'VIDEO', 'CAROUSEL_ALBUM'])
        .optional()
        .describe(
          'Media type. Set to CAROUSEL_ALBUM with media_urls for Instagram carousels. ' +
            'Default: auto-detected from media_url.'
        ),
      caption: z.string().optional().describe('Post caption/description text.'),
      platforms: z
        .array(
          z.enum([
            'youtube',
            'tiktok',
            'instagram',
            'twitter',
            'linkedin',
            'facebook',
            'threads',
            'bluesky',
          ])
        )
        .min(1)
        .describe(
          'Target platforms (array). Each must have an active connection (see list_connected_accounts). Values: youtube, tiktok, instagram, twitter, linkedin, facebook, threads, bluesky.'
        ),
      title: z
        .string()
        .optional()
        .describe('Post title (used by YouTube and some other platforms).'),
      hashtags: z
        .array(z.string())
        .optional()
        .describe(
          'Hashtags to append to caption. Include or omit the "#" prefix — both work. Example: ["ai", "contentcreator"] or ["#ai", "#contentcreator"].'
        ),
      schedule_at: z
        .string()
        .optional()
        .describe(
          'ISO 8601 UTC datetime for scheduled posting (e.g. "2026-03-20T14:00:00Z"). Omit to post immediately. Must be in the future.'
        ),
      scheduled_at: z
        .string()
        .optional()
        .describe(
          'Alias of schedule_at (reschedule_post uses this spelling). If both are set, schedule_at wins.'
        ),
      project_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          'Social Neuron brand/project ID to associate this post with. REQUIRED when the account ' +
            'has multiple brands/projects — omitting it only auto-resolves when there is exactly ' +
            "one accessible project. list_connected_accounts shows each brand's project_id and " +
            'whether the platform is connected for that brand.'
        ),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
      attribution: z
        .boolean()
        .optional()
        .describe('If true, appends "Created with Social Neuron" to the caption. Default: false.'),
      account_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          'Connected account ID to post from. Optional when the resolved project has exactly ' +
            'one active account for the target platform — it is auto-bound. Required (with a ' +
            'clear error listing candidates) when multiple accounts exist for the same platform. ' +
            'Use list_connected_accounts to find the right ID. The account must be active and ' +
            'bound to the exact project_id.'
        ),
      account_ids: z
        .record(z.string(), z.string().uuid())
        .optional()
        .describe(
          'Per-platform account IDs when posting to multiple platforms. ' +
            'Example: {"twitter": "abc123", "instagram": "def456"}. ' +
            'Use list_connected_accounts with the same project_id to find IDs.'
        ),
      auto_rehost: z
        .boolean()
        .optional()
        .describe(
          'Whether to persist temporary media_url/media_urls before posting. ' +
            'Default: true. Set to false only if you know the source URL will outlive the ' +
            'scheduling window and every target platform supports URL ingest.'
        ),
      idempotency_key: z
        .string()
        .regex(/^[a-zA-Z0-9_-]{8,128}$/)
        .optional()
        .describe(
          'Stable 8-128 character retry key (letters, numbers, underscore, hyphen). ' +
            'Reuse the same key when retrying the same publish request to prevent duplicate posts.'
        ),
    },
    async ({
      media_url,
      media_urls,
      media_type,
      caption,
      platforms,
      title,
      hashtags,
      schedule_at,
      scheduled_at,
      project_id,
      response_format,
      attribution,
      auto_rehost,
      r2_key,
      r2_keys,
      job_id,
      job_ids,
      platform_metadata,
      account_id,
      account_ids,
      idempotency_key,
      confirm_resend_after_unknown,
    }) => {
      const format = response_format ?? 'text';
      // #2601: `scheduled_at` used to be silently STRIPPED (schema only knew
      // `schedule_at`), so a future-time request published immediately. Accept
      // both spellings and hard-error on an unusable time — an immediate post
      // is worse than an error when the caller asked for a future one.
      const effectiveScheduleAt = schedule_at ?? scheduled_at;
      if (effectiveScheduleAt !== undefined) {
        const parsed = new Date(effectiveScheduleAt);
        if (Number.isNaN(parsed.getTime())) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `schedule_at is not a parseable ISO 8601 datetime: "${effectiveScheduleAt}". Refusing to publish immediately.`,
              },
            ],
            isError: true,
          };
        }
        if (parsed.getTime() < Date.now() - 60_000) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `schedule_at is in the past (${parsed.toISOString()}). Refusing to publish immediately — omit schedule_at to post now.`,
              },
            ],
            isError: true,
          };
        }
      }
      if ((!caption || caption.trim().length === 0) && (!title || title.trim().length === 0)) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Either caption or title is required.',
            },
          ],
          isError: true,
        };
      }
      const linkedinMetadata = normalizeLinkedInMetadata(platform_metadata, {
        knownKeysOnly: true,
        targetsLinkedIn: platforms.some(p => p.toLowerCase() === 'linkedin'),
      });
      if ('error' in linkedinMetadata) {
        return {
          content: [{ type: 'text' as const, text: `Cannot post — ${linkedinMetadata.error}` }],
          isError: true,
        };
      }
      // Publishing must never infer brand scope from connected-account state.
      // Omission is safe only when the caller has exactly one accessible project.
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return {
          content: [
            {
              type: 'text' as const,
              text:
                projectResolution.error ??
                'A project_id is required for publishing. Configure an explicit project or use an API key that is scoped to exactly one project.',
            },
          ],
          isError: true,
        };
      }
      const resolvedProjectId = projectResolution.projectId;
      const projectAutoResolvedNote = projectResolution.autoResolvedNote;
      if (account_id && account_ids) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Pass either account_id or account_ids, not both.',
            },
          ],
          isError: true,
        };
      }
      if (account_id && platforms.length !== 1) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'account_id is valid only for a single target platform. Use account_ids for multi-platform publishing.',
            },
          ],
          isError: true,
        };
      }
      const userId = await getDefaultUserId();
      const rateLimit = checkRateLimit('posting', `schedule_post:${userId}`);
      if (!rateLimit.allowed) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Rate limit exceeded. Retry in ~${rateLimit.retryAfter}s.`,
            },
          ],
          isError: true,
        };
      }

      // --- Resolve R2 keys / job IDs to signed URLs ---
      const resolvedMedia = await resolvePublishMedia(
        { media_url, media_urls, r2_key, r2_keys, job_id, job_ids, media_type, auto_rehost },
        resolvedProjectId
      );
      if ('error' in resolvedMedia) {
        return {
          content: [{ type: 'text' as const, text: resolvedMedia.error }],
          isError: true,
        };
      }
      const {
        mediaUrl: resolvedMediaUrl,
        mediaUrls: resolvedMediaUrls,
        mediaType: resolvedMediaType,
      } = resolvedMedia;

      // Normalize platform names to DB convention (capitalized) before sending
      const normalizedPlatforms = platforms.map(p => PLATFORM_CASE_MAP[p.toLowerCase()] || p);

      // Parity contract (Phase 0.C.3): reject not-live platforms before
      // any EF call. Mirrors Composer's validatePostingRequest path so
      // the AI agent gets a clear error instead of a downstream EF
      // failure. Update MCP_NOT_LIVE_FOR_POSTING and the
      // constants/platform/capabilities.ts registry together.
      const blockedPlatforms = normalizedPlatforms.filter(p => MCP_NOT_LIVE_FOR_POSTING.has(p));
      if (blockedPlatforms.length > 0) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Cannot post — these platforms are not live for posting yet: ${blockedPlatforms.join(', ')}. They are listed as Coming Soon in the Channels surface; remove them from the platforms array and retry.`,
            },
          ],
          isError: true,
        };
      }

      let requestedAccountIds: Record<string, string> | undefined;
      if (account_id) {
        requestedAccountIds = { [normalizedPlatforms[0]]: account_id };
      } else if (account_ids) {
        requestedAccountIds = account_ids;
      }
      const routing = await resolveConnectedAccountRouting({
        projectId: resolvedProjectId,
        platforms: normalizedPlatforms,
        requestedAccountIds,
      });
      if (routing.error || !routing.connectedAccountIds) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Cannot post — ${routing.error ?? 'exact connected-account routing could not be established.'}`,
            },
          ],
          isError: true,
        };
      }

      // Optional viral attribution (opt-in only, default false)
      let finalCaption = caption;
      if (attribution && finalCaption) {
        finalCaption = `${finalCaption}\n\nCreated with Social Neuron`;
      }

      // TikTok inbox mode and AI disclosure defaults, shared with plan scheduling.
      // use_inbox=false and an explicit disclosure value remain the caller's choice.
      // A post that does not target LinkedIn sends (and keys on) its metadata in
      // exactly the shape it had before LinkedIn support (preLinkedInKeyMetadata),
      // so the request body, and the server ledger's hash of it, match the
      // pre-upgrade request byte for byte.
      const targetsLinkedIn = normalizedPlatforms.some(p => p.toLowerCase() === 'linkedin');
      const { metadata: normalizedPlatformMetadata, tiktokAutoInboxApplied } = applyPublishDefaults(
        normalizedPlatforms,
        targetsLinkedIn ? linkedinMetadata.metadata : preLinkedInKeyMetadata(platform_metadata)
      );

      // Strict boolean: only a user-confirmed resend carries the key at all.
      const confirmResend = confirm_resend_after_unknown === true;

      const scheduleBody: Record<string, unknown> = {
        mediaUrl: resolvedMediaUrl,
        mediaUrls: resolvedMediaUrls,
        mediaType: resolvedMediaType ?? undefined,
        caption: finalCaption,
        platforms: normalizedPlatforms,
        title,
        hashtags,
        scheduledAt: effectiveScheduleAt,
        projectId: resolvedProjectId,
        project_id: resolvedProjectId,
        connectedAccountIds: routing.connectedAccountIds,
        ...(confirmResend ? { confirmResendAfterUnknown: true } : {}),
        ...(normalizedPlatformMetadata
          ? {
              platformMetadata: convertPlatformMetadata(normalizedPlatformMetadata),
            }
          : {}),
        // Attribution is assigned by the authenticated gateway. Visual QA
        // attestations are server-produced evidence and are deliberately not
        // accepted from an MCP caller.
      };
      // P1-8 (2026-07-15 review): ALWAYS send an idempotency key. A 30s
      // client timeout followed by an agent retry used to mint a second
      // live publish; a stable key derived from the logical request makes
      // retries collapse server-side (the EF already supports it).
      // LinkedIn uses the same default key as every other platform (its
      // audience varies it through platformMetadata).
      const idempotencyKey = buildSchedulePostIdempotencyKey({
        explicitKey: idempotency_key,
        projectId: resolvedProjectId,
        platforms: normalizedPlatforms,
        caption: finalCaption,
        title,
        media: { media_url, media_urls, r2_key, r2_keys, job_id, job_ids },
        scheduleAt: effectiveScheduleAt,
        platformMetadata: normalizedPlatformMetadata,
        confirmResendAfterUnknown: confirmResend,
      });
      const { data, error, failure } = await callEdgeFunction<SchedulePostResult>(
        'schedule-post',
        { ...scheduleBody, idempotencyKey },
        { timeoutMs: 30_000 }
      );

      const outcomeUnknownRefusal =
        describeOutcomeUnknownRefusal(error, failure) ?? describeKeyReusedRefusal(error, failure);
      if (outcomeUnknownRefusal) {
        return {
          content: [{ type: 'text' as const, text: outcomeUnknownRefusal }],
          isError: true,
        };
      }

      if (error) {
        const timeoutHint = /tim(ed)? ?out/i.test(String(error))
          ? ' The request may still have completed server-side — check list_recent_posts before retrying. Retrying with identical inputs is safe: the idempotency key collapses duplicates.'
          : '';
        return {
          content: [
            {
              type: 'text' as const,
              text: `Failed to schedule post: ${error}${timeoutHint}`,
            },
          ],
          isError: true,
        };
      }

      if (!data) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Post scheduling returned no response.',
            },
          ],
          isError: true,
        };
      }

      const isPlainObject = (value: unknown): value is Record<string, unknown> =>
        value !== null && typeof value === 'object' && !Array.isArray(value);
      const isValidScheduleEntry = (entry: unknown): boolean => {
        if (!isPlainObject(entry) || typeof entry.success !== 'boolean') return false;
        if (entry.jobId !== undefined && typeof entry.jobId !== 'string') return false;
        if (entry.postId !== undefined && typeof entry.postId !== 'string') return false;
        if (entry.error !== undefined && typeof entry.error !== 'string') return false;
        if (entry.aiDisclosure !== undefined) {
          if (!isPlainObject(entry.aiDisclosure)) return false;
          if (!isPlainObject(entry.aiDisclosure.platform_flags)) return false;
          if (
            typeof entry.aiDisclosure.c2pa_status !== 'string' ||
            entry.aiDisclosure.c2pa_status.trim().length === 0
          ) {
            return false;
          }
          const flags = entry.aiDisclosure.platform_flags;
          if (flags.native_flag_name !== null && typeof flags.native_flag_name !== 'string') {
            return false;
          }
          if (flags.native_flag_value !== null && typeof flags.native_flag_value !== 'boolean') {
            return false;
          }
          if (typeof flags.caption_disclosure_added !== 'boolean') {
            return false;
          }
          if (
            flags.caption_label_decision !== undefined &&
            flags.caption_label_decision !== null &&
            (typeof flags.caption_label_decision !== 'string' ||
              !['caption-applied', 'suppressed-native-covers', 'delegated-to-user'].includes(
                flags.caption_label_decision
              ))
          ) {
            return false;
          }
        }
        return true;
      };
      const hasValidScheduledAt =
        typeof data.scheduledAt === 'string' && data.scheduledAt.trim().length > 0;
      const isValidStructure =
        typeof data.success === 'boolean' &&
        isPlainObject(data.results) &&
        Object.values(data.results).every(isValidScheduleEntry);

      if (!isValidStructure || (data.success && !hasValidScheduledAt)) {
        return toolError(
          'upstream_error',
          'Post scheduling response was incomplete or malformed. Check list_recent_posts before retrying — the post may already have been scheduled server-side; retrying with identical inputs collapses duplicates via the idempotency key.'
        );
      }

      const responseData = projectAutoResolvedNote
        ? { ...data, project_auto_resolved: projectAutoResolvedNote }
        : data;

      const lines: string[] = [
        data.success ? 'Post scheduled successfully.' : 'Post scheduling had errors.',
        `Scheduled for: ${hasValidScheduledAt ? data.scheduledAt : 'not scheduled'}`,
      ];
      if (projectAutoResolvedNote) {
        lines.push('', `Note: ${projectAutoResolvedNote}`);
      }
      if (tiktokAutoInboxApplied) {
        lines.push(
          '',
          'TikTok routed to inbox/draft mode (Direct Post is rate-limited to 5 users/24h until Content Posting API audit approves). The user must open the TikTok app to publish from drafts.'
        );
      }
      lines.push('', 'Platform results:');

      for (const [platform, result] of Object.entries(data.results)) {
        if (result.success) {
          const idParts = [
            result.jobId ? `jobId=${result.jobId}` : '',
            result.postId ? `postId=${result.postId}` : '',
          ].filter(Boolean);
          lines.push(
            idParts.length > 0
              ? `  ${platform}: OK (${idParts.join(', ')})`
              : `  ${platform}: OK (receipt IDs unavailable)`
          );
          // Disclosure receipt (pilot feedback 2026-07-28): spell out where the
          // AI disclosure went so `aiDisclosureAdded: false` is never mistaken
          // for "no disclosure happened".
          const receipt = result.aiDisclosure;
          if (receipt) {
            const flags = receipt.platform_flags;
            const nativePart = flags.native_flag_name
              ? `native flag ${flags.native_flag_name}=${
                  flags.native_flag_value === null ? 'not transmitted' : flags.native_flag_value
                }`
              : 'no native flag on this platform';
            // 'delegated-to-user' (2026-08-11) is a distinct outcome from
            // "not appended" — the caption was never transmittable at all
            // (TikTok inbox video), so the generic "already present, opted
            // out, or covered by the native flag" explanation would be
            // false on this path. Read caption_label_decision FIRST.
            const captionPart =
              flags.caption_label_decision === 'delegated-to-user'
                ? 'caption/AI label NOT sent — TikTok inbox mode carries neither; enable TikTok\'s own "AI-generated content" toggle in-app before publishing from the draft'
                : flags.caption_label_decision === 'suppressed-native-covers'
                  ? 'caption label suppressed — a native platform flag already discloses AI'
                  : flags.caption_disclosure_added
                    ? 'caption label appended'
                    : 'caption label not appended (already present, opted out, or covered by the native flag)';
            lines.push(
              `    AI disclosure: ${nativePart}; ${captionPart}; c2pa=${receipt.c2pa_status ?? 'unknown'}`
            );
          }
        } else {
          lines.push(`  ${platform}: FAILED - ${result.error || 'Unknown error'}`);
        }
      }

      const structuredContent = hasValidScheduledAt ? asEnvelope(responseData) : undefined;
      if (format === 'json') {
        const envelope = asEnvelope(responseData);
        return {
          ...(structuredContent ? { structuredContent } : {}),
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(envelope, null, 2),
            },
          ],
          isError: !data.success,
        };
      }
      return {
        ...(structuredContent ? { structuredContent } : {}),
        content: [{ type: 'text' as const, text: lines.join('\n') }],
        isError: !data.success,
      };
    }
  );

  // ---------------------------------------------------------------------------
  // reschedule_post
  // ---------------------------------------------------------------------------
  server.tool(
    'reschedule_post',
    "Move an existing pending or scheduled post to a new future time without creating a duplicate. Pass project_id for the post's brand. expected_scheduled_at is recommended: it prevents overwriting a change made in another client after the calendar was loaded.",
    {
      post_id: z.string().uuid().describe('Post ID returned by list_recent_posts.'),
      project_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          'Brand/project ID that owns the post. May be omitted only when exactly one project is accessible.'
        ),
      scheduled_at: z
        .string()
        .datetime({ offset: true })
        .describe('New future publish time as an ISO 8601 datetime with timezone.'),
      expected_scheduled_at: z
        .string()
        .datetime({ offset: true })
        .optional()
        .describe(
          'Optional current schedule timestamp. If it changed since you read it, the update is rejected instead of silently overwriting it.'
        ),
      response_format: z.enum(['text', 'json']).default('text'),
    },
    async ({ post_id, project_id, scheduled_at, expected_scheduled_at, response_format }) => {
      const next = new Date(scheduled_at);
      if (!Number.isFinite(next.getTime()) || next.getTime() <= Date.now()) {
        return toolError(
          'validation_error',
          'scheduled_at must be a valid future ISO datetime with timezone.'
        );
      }
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return toolError(
          'validation_error',
          projectResolution.error ?? 'An explicit project_id is required.'
        );
      }
      const resolvedProjectId = projectResolution.projectId;

      const userId = await getDefaultUserId();
      const rateLimit = checkRateLimit('posting', `reschedule_post:${userId}`);
      if (!rateLimit.allowed) {
        return toolError(
          'rate_limited',
          `Rate limit exceeded. Retry in ~${rateLimit.retryAfter}s.`
        );
      }

      const {
        data: result,
        error,
        failure,
      } = await callEdgeFunction<{
        success: boolean;
        error?: string;
        status?: string;
        post_id?: string;
        project_id?: string;
        previous_scheduled_at?: string | null;
        scheduled_at?: string;
        current_scheduled_at?: string | null;
      }>('mcp-data', {
        action: 'reschedule-scheduled-post',
        post_id,
        projectId: resolvedProjectId,
        project_id: resolvedProjectId,
        scheduled_at: next.toISOString(),
        ...(expected_scheduled_at
          ? { expected_scheduled_at: new Date(expected_scheduled_at).toISOString() }
          : {}),
      });

      if (error || !result?.success) {
        const httpCode =
          failure?.kind === 'http'
            ? failure.status === 401 || failure.status === 403
              ? 'permission_denied'
              : failure.status === 404
                ? 'not_found'
                : failure.status === 400
                  ? 'validation_error'
                  : undefined
            : undefined;
        const code = httpCode ?? result?.error ?? error ?? 'reschedule_failed';
        const recovery =
          code === 'publishing_in_progress'
            ? 'The worker has already started publishing this post.'
            : code === 'schedule_conflict'
              ? `The schedule changed in another client${result?.current_scheduled_at ? ` to ${result.current_scheduled_at}` : ''}; refresh the calendar before retrying.`
              : code === 'not_found'
                ? 'The post was not found in this project.'
                : code === 'not_reschedulable'
                  ? `This post can no longer be rescheduled${result?.status ? ` (status: ${result.status})` : ''}.`
                  : 'The post could not be rescheduled.';
        return toolError(
          code === 'not_found'
            ? 'not_found'
            : /permission|forbidden|scope/.test(code)
              ? 'permission_denied'
              : [
                    'validation_error',
                    'publishing_in_progress',
                    'schedule_conflict',
                    'not_reschedulable',
                  ].includes(code)
                ? 'validation_error'
                : 'upstream_error',
          recovery
        );
      }

      const publicResult = {
        success: true,
        post_id: result.post_id ?? post_id,
        project_id: result.project_id ?? resolvedProjectId,
        previous_scheduled_at: result.previous_scheduled_at ?? null,
        scheduled_at: result.scheduled_at ?? next.toISOString(),
      };
      const structuredContent = asEnvelope(publicResult);
      return {
        structuredContent,
        content: [
          {
            type: 'text' as const,
            text:
              response_format === 'json'
                ? JSON.stringify(structuredContent, null, 2)
                : `Post ${publicResult.post_id} rescheduled to ${publicResult.scheduled_at}.`,
          },
        ],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // list_connected_accounts
  // ---------------------------------------------------------------------------
  server.tool(
    'list_connected_accounts',
    'Check which social platforms have active OAuth connections for posting. schedule_post takes account ids from this list (and picks the account itself when a platform has only one). Pass project_id to list the accounts for a specific brand/project, then pass the returned account id as account_id/account_ids when posting. If a platform is missing or expired, the user needs to reconnect at socialneuron.com/settings/connections. project_id is REQUIRED unless the account/API key has exactly one project — an account with multiple brands/projects and no project_id gets a validation_error listing every project_id to retry with; do not guess, use the value from that error.',
    {
      project_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          'Brand/project ID to scope connected accounts. Required for any account with more than one project — omitting it only auto-resolves when there is exactly one accessible project. Use the same project_id when calling schedule_post.'
        ),
      include_all: z
        .boolean()
        .optional()
        .describe('If true, include expired or inactive accounts as well as usable accounts.'),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async ({ project_id, include_all, response_format }) => {
      const format = response_format ?? 'text';
      const projectResolution = await resolveProjectForConnectedAccountTool(project_id);
      if (!projectResolution.projectId) {
        return {
          content: [
            {
              type: 'text' as const,
              text:
                projectResolution.error ??
                'A project_id is required to list connected accounts. Configure an explicit project or use an API key scoped to exactly one project.',
            },
          ],
          isError: true,
        };
      }
      const resolvedProjectId = projectResolution.projectId;
      const projectAutoResolvedNote = projectResolution.autoResolvedNote;

      // Route through mcp-data EF (works with API key via gateway)
      const { data: result, error: efError } = await callEdgeFunction<{
        success: boolean;
        accounts: ConnectedAccount[];
        error?: string;
      }>('mcp-data', {
        action: 'connected-accounts',
        projectId: resolvedProjectId,
        project_id: resolvedProjectId,
        ...(include_all ? { includeAll: true } : {}),
      });

      if (efError || !result?.success) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Failed to list connected accounts: ${efError || result?.error || 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }

      const parsedAccounts = (result.accounts ?? [])
        .map(publicConnectedAccount)
        .filter((account): account is ConnectedAccount => account !== null);
      if (parsedAccounts.some(account => account.project_id !== resolvedProjectId)) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Connected-account project attestation failed. No account inventory was returned.',
            },
          ],
          isError: true,
        };
      }
      const accounts = parsedAccounts;

      if (accounts.length === 0) {
        if (format === 'json') {
          const structuredContent = asEnvelope({
            accounts: [],
            ...(projectAutoResolvedNote ? { project_auto_resolved: projectAutoResolvedNote } : {}),
          });
          return {
            structuredContent,
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(structuredContent, null, 2),
              },
            ],
          };
        }
        return {
          structuredContent: asEnvelope({
            accounts: [],
            ...(projectAutoResolvedNote ? { project_auto_resolved: projectAutoResolvedNote } : {}),
          }),
          content: [
            {
              type: 'text' as const,
              text:
                'No connected social media accounts found. Connect platforms ' +
                'in Social Neuron Settings > Connections.' +
                (projectAutoResolvedNote ? `\n\nNote: ${projectAutoResolvedNote}` : ''),
            },
          ],
        };
      }

      const lines: string[] = [
        `${accounts.length} connected account(s) for project ${resolvedProjectId}:`,
        '',
      ];

      for (const account of accounts as ConnectedAccount[]) {
        const name = account.username || '(unnamed)';
        const platformLower = account.platform.toLowerCase();
        const project = account.project_id
          ? `project_id=${account.project_id}`
          : 'project_id=unassigned';
        const status = accountEffectiveStatus(account);
        // Bridge connections keep working as-is; the upgrade note is a nudge,
        // never a disconnection. Reconnect = start_platform_connection.
        const railNote = account.upgrade_available
          ? ' | rail=bridge — reconnect to upgrade to the native rail (start_platform_connection); the bridge keeps working until then'
          : account.connection_rail === 'bridge'
            ? ' | rail=bridge'
            : '';
        lines.push(
          `  ${platformLower}: ${name} | id=${account.id} | ${project} | status=${status} (connected ${account.created_at.split('T')[0]})${railNote}`
        );
      }
      if (projectAutoResolvedNote) {
        lines.push('', `Note: ${projectAutoResolvedNote}`);
      }

      const structuredContent = asEnvelope({
        accounts,
        ...(projectAutoResolvedNote ? { project_auto_resolved: projectAutoResolvedNote } : {}),
      });

      if (format === 'json') {
        return {
          structuredContent,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(structuredContent, null, 2),
            },
          ],
        };
      }

      return {
        structuredContent,
        content: [{ type: 'text' as const, text: lines.join('\n') }],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // list_recent_posts
  // ---------------------------------------------------------------------------
  server.tool(
    'list_recent_posts',
    'List recent published and scheduled posts with status, platform, title, and timestamps. Use to check what has been posted before planning new content, or to find post IDs for fetch_analytics. Filter by platform or status to narrow results.',
    {
      project_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          "Brand/project ID to scope posts. Defaults to the authenticated key's project or the account default."
        ),
      platform: z
        .enum([
          'youtube',
          'tiktok',
          'instagram',
          'twitter',
          'linkedin',
          'facebook',
          'threads',
          'bluesky',
        ])
        .optional()
        .describe('Filter to a specific platform.'),
      status: z
        .enum(['draft', 'scheduled', 'published', 'failed'])
        .optional()
        .describe('Filter by post status.'),
      days: z
        .number()
        .min(1)
        .max(90)
        .optional()
        .describe('Number of days to look back. Defaults to 7. Max 90.'),
      limit: z
        .number()
        .min(1)
        .max(50)
        .optional()
        .describe('Maximum number of posts to return. Defaults to 20.'),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async ({ project_id, platform, status, days, limit, response_format }) => {
      const format = response_format ?? 'text';
      const lookbackDays = days ?? 7;
      // 1g (2026-07-17 sweep): standardized missing-project error — list the
      // user's projects so agents can retry with an explicit project_id.
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return {
          content: [
            {
              type: 'text' as const,
              text:
                projectResolution.error ??
                'project_id is required. Configure an explicit project or use an API key scoped to exactly one project.',
            },
          ],
          isError: true,
        };
      }
      const resolvedProjectId = projectResolution.projectId;

      // Route through mcp-data EF (works with API key via gateway)
      const { data: result, error: efError } = await callEdgeFunction<{
        success: boolean;
        posts: Array<{
          id: string;
          platform: string;
          status: string;
          title: string | null;
          external_post_id: string | null;
          published_at: string | null;
          scheduled_at: string | null;
          created_at: string;
        }>;
        error?: string;
      }>('mcp-data', {
        action: 'recent-posts',
        days: lookbackDays,
        limit: limit ?? 20,
        projectId: resolvedProjectId,
        project_id: resolvedProjectId,
        ...(platform ? { platform } : {}),
        ...(status ? { status } : {}),
      });

      if (efError || !result?.success) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Failed to list posts: ${efError || result?.error || 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }

      const rows = (result.posts ?? [])
        .map(publicPostRecord)
        .filter((post): post is ListedPostRecord => post !== null);

      if (rows.length === 0) {
        if (format === 'json') {
          const structuredContent = asEnvelope({ posts: [] });
          return {
            structuredContent,
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(structuredContent, null, 2),
              },
            ],
          };
        }
        return {
          structuredContent: asEnvelope({ posts: [] }),
          content: [
            {
              type: 'text' as const,
              text: `No posts found in the last ${lookbackDays} days${platform ? ` on ${platform}` : ''}${status ? ` with status "${status}"` : ''}.`,
            },
          ],
        };
      }

      const posts = rows;
      const structuredContent = asEnvelope({ posts });
      if (format === 'json') {
        return {
          structuredContent,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(structuredContent, null, 2),
            },
          ],
        };
      }

      const statusIcon: Record<string, string> = {
        published: '[OK]',
        scheduled: '[SCHEDULED]',
        draft: '[DRAFT]',
        failed: '[FAILED]',
      };

      const lines: string[] = [
        `Recent Posts (last ${lookbackDays} days${platform ? `, ${platform}` : ''}${status ? `, ${status}` : ''}):`,
        `${posts.length} post(s) found.`,
        '',
      ];

      for (const post of posts) {
        const icon = statusIcon[post.status] ?? `[${post.status.toUpperCase()}]`;
        const title = post.title || '(untitled)';
        const date = post.published_at
          ? post.published_at.split('T')[0]
          : post.scheduled_at
            ? `scheduled ${post.scheduled_at.split('T')[0]}`
            : post.created_at.split('T')[0];

        let line = `  ${icon} [${post.platform}] ${title} (${date})`;
        if (post.external_post_id) {
          line += ` | ext: ${post.external_post_id}`;
        }
        const commentNote = firstCommentNote(post);
        if (commentNote) {
          line += ` | ${commentNote}`;
        }
        if (post.outcome === 'unknown') {
          line += ` | OUTCOME UNKNOWN: this post may already be live on ${post.platform}. Check ${post.platform} before posting the same content again, and only resend if the user confirms it is not there.`;
        }
        lines.push(line);
      }

      return {
        structuredContent,
        content: [{ type: 'text' as const, text: lines.join('\n') }],
      };
    }
  );

  // ── find_next_slots ─────────────────────────────────────────────────
  const PREFERRED_HOURS: Record<string, number[]> = {
    youtube: [14, 16, 18],
    tiktok: [10, 14, 18, 21],
    instagram: [11, 14, 17, 20],
    twitter: [9, 12, 15, 18],
    linkedin: [8, 10, 12, 17],
    facebook: [9, 13, 16, 19],
    threads: [11, 14, 17],
    bluesky: [10, 14, 18],
  };

  server.tool(
    'find_next_slots',
    "Find optimal posting time slots for one brand/project based on preferred posting times and that project's existing schedule. Returns non-conflicting slots sorted by engagement score.",
    {
      project_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          'Brand/project ID used for conflict detection. Omit only when exactly one project is accessible.'
        ),
      platforms: z
        .array(
          z.enum([
            'youtube',
            'tiktok',
            'instagram',
            'twitter',
            'linkedin',
            'facebook',
            'threads',
            'bluesky',
          ])
        )
        .min(1),
      count: z.number().min(1).max(20).default(7).describe('Number of slots to find'),
      start_after: z.string().optional().describe('ISO datetime, defaults to now'),
      min_gap_hours: z
        .number()
        .min(1)
        .max(24)
        .default(4)
        .describe('Minimum gap between posts on same platform'),
      response_format: z.enum(['text', 'json']).default('text'),
    },
    async ({ project_id, platforms, count, start_after, min_gap_hours, response_format }) => {
      try {
        const projectResolution = await resolveProjectStrict(project_id);
        if (!projectResolution.projectId) {
          return toolError(
            'permission_denied',
            projectResolution.error ?? 'Project access denied.'
          );
        }
        const resolvedProjectId = projectResolution.projectId;
        const startDate = start_after ? new Date(start_after) : new Date();
        if (!Number.isFinite(startDate.getTime())) {
          return {
            content: [{ type: 'text' as const, text: 'start_after must be a valid ISO datetime.' }],
            isError: true,
          };
        }
        const endDate = new Date(startDate.getTime() + 7 * 24 * 60 * 60 * 1000);

        // Get existing scheduled posts
        const { data: postsResult, error: postsError } = await callEdgeFunction<{
          success: boolean;
          posts: Array<{
            platform: string;
            scheduled_at: string | null;
            published_at: string | null;
          }>;
        }>('mcp-data', {
          action: 'scheduled-posts',
          start_date: startDate.toISOString(),
          end_date: endDate.toISOString(),
          statuses: ['pending', 'scheduled', 'draft'],
          projectId: resolvedProjectId,
          project_id: resolvedProjectId,
        });
        if (postsError) {
          return toolError(
            'upstream_error',
            'Could not read the project schedule. Retry before selecting a posting slot.'
          );
        }
        const existingPosts = postsResult?.posts ?? [];

        const gapMs = min_gap_hours * 60 * 60 * 1000;
        const candidates: PostingSlot[] = [];

        for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
          const date = new Date(startDate.getTime() + dayOffset * 24 * 60 * 60 * 1000);
          const dayOfWeek = date.getUTCDay();

          for (const platform of platforms) {
            const hours = PREFERRED_HOURS[platform] ?? [12, 16];
            for (let hourIdx = 0; hourIdx < hours.length; hourIdx++) {
              const slotDate = new Date(date);
              slotDate.setUTCHours(hours[hourIdx], 0, 0, 0);

              if (slotDate <= startDate) continue;

              const hasConflict = (existingPosts ?? []).some((post: any) => {
                if (String(post.platform).toLowerCase() !== platform) return false;
                const postTime = new Date(post.scheduled_at ?? post.published_at).getTime();
                return Math.abs(postTime - slotDate.getTime()) < gapMs;
              });

              let engagementScore = hours.length - hourIdx;
              if (dayOfWeek >= 2 && dayOfWeek <= 4) engagementScore += 1;

              candidates.push({
                platform,
                datetime: slotDate.toISOString(),
                day_of_week: dayOfWeek,
                hour: hours[hourIdx],
                engagement_score: engagementScore,
                conflict: hasConflict,
              });
            }
          }
        }

        const slots = candidates
          .filter(s => !s.conflict)
          .sort((a, b) => b.engagement_score - a.engagement_score)
          .slice(0, count);

        const conflictsAvoided = candidates.filter(s => s.conflict).length;

        if (response_format === 'json') {
          const structuredContent = asEnvelope({
            slots,
            total_candidates: candidates.length,
            conflicts_avoided: conflictsAvoided,
          });
          return {
            structuredContent,
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(structuredContent, null, 2),
              },
            ],
            isError: false,
          };
        }

        const lines: string[] = [];
        lines.push(`Found ${slots.length} optimal slots (${conflictsAvoided} conflicts avoided):`);
        lines.push('');
        lines.push('Datetime (UTC)           | Platform   | Score');
        lines.push('-------------------------+------------+------');
        for (const s of slots) {
          const dt = s.datetime.replace('T', ' ').slice(0, 19);
          lines.push(`${dt.padEnd(25)}| ${s.platform.padEnd(11)}| ${s.engagement_score}`);
        }

        return {
          structuredContent: asEnvelope({
            slots,
            total_candidates: candidates.length,
            conflicts_avoided: conflictsAvoided,
          }),
          content: [{ type: 'text' as const, text: lines.join('\n') }],
          isError: false,
        };
      } catch (err) {
        const message = sanitizeError(err);
        return {
          content: [{ type: 'text' as const, text: `Failed to find slots: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // ── schedule_content_plan ───────────────────────────────────────────
  server.tool(
    'schedule_content_plan',
    'Schedule all posts in a content plan. Optionally auto-assigns time slots and runs quality checks before scheduling. Supports dry-run mode.',
    {
      plan: z
        .object({
          project_id: z.string().uuid().optional(),
          account_ids: z
            .record(z.string(), z.string().uuid())
            .optional()
            .describe('Exact connected-account ID per platform.'),
          posts: z.array(
            z.object({
              id: z.string(),
              caption: z.string(),
              platform: z.string(),
              connected_account_id: z.string().uuid().optional(),
              title: z.string().optional(),
              media_url: z.string().optional(),
              ...PLAN_POST_PUBLISH_SHAPE,
              schedule_at: z.string().optional(),
              date: z
                .string()
                .nullish()
                .describe('Planned calendar day, YYYY-MM-DD. Used when schedule_at is absent.'),
              day: z
                .number()
                .int('day must be a whole number, for example 1')
                .nullish()
                .describe(
                  'Planned day number in the plan (1 = start_date). Used when date is absent.'
                ),
              draft_brief: z
                .record(z.string(), z.unknown())
                .nullish()
                .describe('Planner brief. suggested_local_time (HH:MM) sets the posting time.'),
              hashtags: z.array(z.string()).optional(),
            })
          ),
        })
        .passthrough()
        .optional(),
      project_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          'Exact brand/project ID. Defaults only when the authenticated user has one project.'
        ),
      account_ids: z
        .record(z.string(), z.string().uuid())
        .optional()
        .describe('Exact connected-account ID per platform for every post in the plan.'),
      plan_id: z
        .string()
        .uuid()
        .optional()
        .describe('Persisted content plan ID from content_plans table'),
      auto_slot: z
        .boolean()
        .default(true)
        .describe('Auto-assign time slots for posts without schedule_at'),
      dry_run: z.boolean().default(false).describe('Preview without actually scheduling'),
      response_format: z.enum(['text', 'json']).default('text'),
      enforce_quality: z
        .boolean()
        .default(true)
        .describe('When true, block scheduling for posts that fail quality checks.'),
      quality_threshold: z
        .number()
        .int()
        .min(0)
        .max(35)
        .optional()
        .describe('Optional quality threshold override. Defaults to project setting or 26.'),
      batch_size: z
        .number()
        .int()
        .min(1)
        .max(10)
        .default(4)
        .describe('Concurrent schedule calls per platform batch.'),
      idempotency_seed: z
        .string()
        .max(128)
        .optional()
        .describe('Optional stable seed used when building idempotency keys.'),
    },
    async ({
      plan,
      plan_id,
      project_id,
      account_ids,
      auto_slot,
      dry_run,
      response_format,
      enforce_quality,
      quality_threshold,
      batch_size,
      idempotency_seed,
    }) => {
      try {
        // Zod applies this default over the MCP transport, but unit/direct
        // callers invoke handlers without parsing. Keep runtime behaviour safe
        // and deterministic at the actual batching boundary too.
        const effectiveBatchSize = batch_size ?? 4;
        let workingPlan = plan;
        // One persisted-plan identity: the request plan_id, else the plan's
        // embedded plan_id (the same id the idempotency key falls back to).
        // Approvals are always looked up by this id, so omitting the outer
        // plan_id cannot skip them.
        const embeddedPlanId = (plan as Record<string, unknown> | undefined)?.plan_id;
        let inlinePlanId: string | undefined;
        if (embeddedPlanId !== undefined && embeddedPlanId !== null && embeddedPlanId !== '') {
          if (typeof embeddedPlanId !== 'string' || !PLAN_UUID_RE.test(embeddedPlanId.trim())) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text:
                    'invalid_plan_id: plan.plan_id must be the UUID of a persisted plan. ' +
                    'Omit it to schedule an unsaved inline plan.',
                },
              ],
              isError: true,
            };
          }
          inlinePlanId = embeddedPlanId.trim();
        }
        if (plan_id && inlinePlanId && plan_id.toLowerCase() !== inlinePlanId.toLowerCase()) {
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  `plan_id_conflict: plan_id ${plan_id} and plan.plan_id ${inlinePlanId} name ` +
                  'different plans. Send one plan id.',
              },
            ],
            isError: true,
          };
        }
        let effectivePlanId = plan_id ?? inlinePlanId;
        let effectiveProjectId: string | undefined = project_id;
        let storedPlanStatus: string | undefined;
        let projectAutoResolvedNote: string | undefined;
        let approvalSummary:
          | {
              total: number;
              eligible: number;
              skipped: number;
              refused: number;
            }
          | undefined;

        if (!workingPlan && plan_id) {
          const { data: planResult, error: planError } = await callEdgeFunction<{
            success: boolean;
            plan: {
              id: string;
              project_id?: string;
              status?: string;
              plan_payload: Record<string, unknown>;
            } | null;
          }>('mcp-data', { action: 'get-content-plan', plan_id });

          if (planError) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Failed to load content plan: ${planError}`,
                },
              ],
              isError: true,
            };
          }

          const stored = planResult?.plan;
          if (!stored?.plan_payload) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `No content plan found for plan_id=${plan_id}`,
                },
              ],
              isError: true,
            };
          }

          const payload = stored.plan_payload as Record<string, unknown>;
          const postsFromPayload = Array.isArray(payload.posts)
            ? payload.posts
            : Array.isArray((payload.data as Record<string, unknown> | undefined)?.posts)
              ? ((payload.data as Record<string, unknown>).posts as unknown[])
              : null;

          if (!postsFromPayload) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Stored plan ${plan_id} has no posts array.`,
                },
              ],
              isError: true,
            };
          }

          workingPlan = {
            ...(payload as Record<string, unknown>),
            posts: postsFromPayload,
          } as typeof plan;
          effectivePlanId = stored.id;
          storedPlanStatus = stored.status;
          if (effectiveProjectId && stored.project_id && effectiveProjectId !== stored.project_id) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `project_id ${effectiveProjectId} does not own plan ${plan_id}.`,
                },
              ],
              isError: true,
            };
          }
          effectiveProjectId = stored.project_id ?? effectiveProjectId;
        }

        if (!workingPlan) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'Provide either `plan` (inline) or `plan_id` (persisted) to schedule content.',
              },
            ],
            isError: true,
          };
        }

        const planProjectId = (workingPlan as Record<string, unknown>).project_id;
        if (
          effectiveProjectId &&
          typeof planProjectId === 'string' &&
          planProjectId.length > 0 &&
          effectiveProjectId !== planProjectId
        ) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Conflicting project_id values were supplied for the plan (${planProjectId}) and request (${effectiveProjectId}).`,
              },
            ],
            isError: true,
          };
        }
        if (!effectiveProjectId && typeof planProjectId === 'string' && planProjectId.length > 0) {
          effectiveProjectId = planProjectId;
        }
        if (!effectiveProjectId) {
          const projectResolution = await resolveProjectStrict();
          effectiveProjectId = projectResolution.projectId;
          projectAutoResolvedNote = projectResolution.autoResolvedNote;
          if (!effectiveProjectId) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text:
                    projectResolution.error ??
                    'A project_id is required to schedule a content plan. Configure an explicit project or use an API key scoped to exactly one project.',
                },
              ],
              isError: true,
            };
          }
        }

        // The plan's full post list in stored order, kept for the claim path's
        // times: they are worked out before approvals filter the list.
        const allPlanPosts = workingPlan.posts.slice();

        // If plan approvals exist for this plan, only approved/edited posts are eligible.
        if (effectivePlanId) {
          const { data: approvalsResult, error: approvalsError } = await callEdgeFunction<{
            success: boolean;
            items: Array<{
              post_id: string;
              status: string;
              original_post?: Record<string, unknown> | null;
              edited_post?: Record<string, unknown> | null;
            }>;
          }>('mcp-data', {
            action: 'list-plan-approvals',
            plan_id: effectivePlanId,
          });

          if (approvalsError) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Failed to load plan approvals: ${approvalsError}`,
                },
              ],
              isError: true,
            };
          }

          // Fail CLOSED (2026-07-15 review P1-7): a non-success response or a
          // renamed/missing items field used to collapse to [] and skip the
          // approval gate entirely — every post scheduled with no approval.
          if (approvalsResult?.success !== true || !Array.isArray(approvalsResult.items)) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text:
                    `Could not verify plan approvals for ${effectivePlanId} — the approvals ` +
                    'lookup returned an unexpected response. Refusing to schedule unverified ' +
                    'posts; retry, or review the plan in the app.',
                },
              ],
              isError: true,
            };
          }
          const approvals = approvalsResult.items;
          if (storedPlanStatus === 'in_review' && approvals.length === 0) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text:
                    `Stored plan ${effectivePlanId} is in_review but has no owner approval records. ` +
                    'Refusing to schedule until its approval rows can be verified.',
                },
              ],
              isError: true,
            };
          }
          if (approvals.length > 0) {
            // Approvals bind the STORED plan. An inline plan would be checked
            // against the approval rows while publishing content nobody
            // reviewed, so it is refused rather than silently swapped out.
            if (plan) {
              return {
                content: [
                  {
                    type: 'text' as const,
                    text:
                      `inline_plan_not_allowed_with_approvals: plan ${effectivePlanId} has ` +
                      'approval records, so it can only be scheduled from the stored plan. ' +
                      'Call schedule_content_plan again with plan_id only (omit plan).',
                  },
                ],
                isError: true,
              };
            }

            type ApprovalRow = {
              post_id: string;
              status: 'pending' | 'approved' | 'rejected' | 'edited';
              original_post?: Record<string, unknown> | null;
              edited_post?: Record<string, unknown> | null;
            };

            const approvedMap = new Map<string, ApprovalRow>();
            for (const row of approvals as ApprovalRow[]) {
              if (row.status === 'approved' || row.status === 'edited') {
                approvedMap.set(row.post_id, row);
              }
            }

            if (approvedMap.size === 0) {
              return {
                content: [
                  {
                    type: 'text' as const,
                    text: `Plan ${effectivePlanId} has approval items, but none are approved/edited.`,
                  },
                ],
                isError: true,
              };
            }

            const approvedPosts = workingPlan.posts
              .filter(post => approvedMap.has(post.id))
              .map(post => {
                const approval = approvedMap.get(post.id);
                if (
                  approval?.status === 'edited' &&
                  approval.edited_post &&
                  typeof approval.edited_post === 'object'
                ) {
                  return applyApprovedEdit(post, approval.edited_post as Record<string, unknown>);
                }
                return post;
              });

            if (approvedPosts.length === 0) {
              return {
                content: [
                  {
                    type: 'text' as const,
                    text: `Plan ${effectivePlanId} has approvals, but none match plan post IDs.`,
                  },
                ],
                isError: true,
              };
            }

            // Runs before auto_slot so a slot assigned below is never compared.
            // Any refusal withholds the WHOLE batch: scheduling the rest with
            // auto-assigned slots would re-send them under new idempotency
            // keys when the plan is retried after the fix.
            const approvalRefusals: ApprovalRefusal[] = [];
            for (const post of approvedPosts) {
              const approval = approvedMap.get(post.id);
              const refusal = checkApprovalSnapshot(
                post as Record<string, unknown>,
                approval?.original_post,
                approval?.edited_post
              );
              if (refusal) approvalRefusals.push({ post_id: post.id, ...refusal });
            }

            approvalSummary = {
              total: approvals.length,
              eligible: approvedPosts.length - approvalRefusals.length,
              skipped: Math.max(0, workingPlan.posts.length - approvedPosts.length),
              refused: approvalRefusals.length,
            };

            if (approvalRefusals.length > 0) {
              const refusalText =
                `Plan ${effectivePlanId}: nothing was scheduled — ${approvalRefusals.length} ` +
                'approved post(s) differ from what was approved or have no approval snapshot. ' +
                'Restore them to the approved content, then retry.';
              return {
                content: [
                  {
                    type: 'text' as const,
                    text:
                      response_format === 'json'
                        ? JSON.stringify(
                            asEnvelope({
                              ...(dry_run ? { dry_run: true } : {}),
                              plan_id: effectivePlanId,
                              approvals: approvalSummary,
                              refused: approvalRefusals,
                              posts: [],
                              summary: { total_posts: 0, scheduled: 0, failed: 0 },
                              error: refusalText,
                            }),
                            null,
                            2
                          )
                        : [
                            ...(dry_run ? ['DRY RUN — no posts would be scheduled.'] : []),
                            refusalText,
                            ...approvalRefusals.map(formatApprovalRefusal),
                          ].join('\n'),
                  },
                ],
                // A dry run only previews; it reports refusals without failing.
                isError: !dry_run,
              };
            }

            workingPlan = {
              ...workingPlan,
              posts: approvedPosts,
            };
          }
        }

        // Claim-path times, from the plan's own dates. Worked out here, before
        // auto_slot below writes its tomorrow-based times onto the posts.
        // A plan that was never saved takes its times from the same rule.
        if (!effectivePlanId) {
          const seen = new Set<string>();
          const repeated = new Set<string>();
          for (const post of allPlanPosts) {
            if (seen.has(post.id)) repeated.add(post.id);
            seen.add(post.id);
          }
          if (repeated.size > 0) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text:
                    `Nothing was scheduled: more than one post has the id ${[...repeated].map(id => `"${id}"`).join(', ')}. ` +
                    'Give every post its own id, then run again.',
                },
              ],
              isError: true,
            };
          }
        }
        const planClaimSlotById = (() => {
          const current = new Map(workingPlan.posts.map(post => [post.id, post]));
          return planClaimSlots(
            allPlanPosts.map(
              post => (current.get(post.id) ?? post) as unknown as Record<string, unknown>
            ),
            planTiming(workingPlan as unknown as Record<string, unknown>)
          );
        })();

        // Auto-assign sequential slots for posts missing schedule_at
        if (auto_slot) {
          const platformNextSlot: Record<string, Date> = {};
          const tomorrow = new Date();
          tomorrow.setDate(tomorrow.getDate() + 1);
          tomorrow.setUTCHours(10, 0, 0, 0);

          for (const post of workingPlan.posts) {
            if (!post.schedule_at) {
              if (!effectivePlanId) {
                // A plan that was never saved keeps each post's own planned
                // date. A post with no usable date stays without a time and is
                // reported as not scheduled, never moved to "tomorrow".
                const planned = planClaimSlotById.get(post.id);
                if (planned && 'slot' in planned) post.schedule_at = planned.slot;
                continue;
              }
              const platform = post.platform.toLowerCase();
              if (!platformNextSlot[platform]) {
                platformNextSlot[platform] = new Date(tomorrow);
              }
              post.schedule_at = platformNextSlot[platform].toISOString();
              platformNextSlot[platform] = new Date(
                platformNextSlot[platform].getTime() + 4 * 60 * 60 * 1000
              );
            }
          }
        }

        let effectiveQualityThreshold = quality_threshold ?? 26;
        let customBannedTerms: string[] = [];
        let brandAvoidPatterns: string[] = [];
        if (effectiveProjectId) {
          // Fail CLOSED (2026-07-15 review P1-7): a swallowed transport error or
          // non-success response used to silently fall back to default safety
          // config (threshold 26, no banned terms, no brand avoid patterns) —
          // the brand's own guardrails vanished exactly when the platform
          // hiccuped. A brand with no custom settings still returns
          // success:true with defaults; only a real failure blocks.
          const { data: safetyResult, error: safetyError } = await callEdgeFunction<{
            success: boolean;
            quality_threshold?: number;
            custom_banned_terms: string[];
            brand_avoid_patterns: string[];
          }>('mcp-data', {
            action: 'content-safety-settings',
            project_id: effectiveProjectId,
          });

          if (safetyError || safetyResult?.success !== true) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text:
                    "Could not load this brand's content-safety settings " +
                    `(${safetyError || 'unexpected response'}). Refusing to schedule with ` +
                    'default safety config — retry in a moment.',
                },
              ],
              isError: true,
            };
          }

          if (safetyResult.quality_threshold !== undefined) {
            const parsedThreshold = Number(safetyResult.quality_threshold);
            if (Number.isFinite(parsedThreshold)) {
              effectiveQualityThreshold = Math.max(0, Math.min(35, Math.trunc(parsedThreshold)));
            }
          }
          customBannedTerms = safetyResult.custom_banned_terms ?? [];
          brandAvoidPatterns = safetyResult.brand_avoid_patterns ?? [];
        }

        // Quality check all posts
        const postsWithResults = workingPlan.posts.map(post => {
          const quality = evaluateQuality({
            caption: post.caption,
            title: post.title,
            platforms: [post.platform],
            threshold: effectiveQualityThreshold,
            brandAvoidPatterns,
            customBannedTerms,
          });
          return {
            ...post,
            quality: {
              score: quality.total,
              max_score: quality.maxTotal,
              passed: quality.passed,
              blockers: quality.blockers,
            },
          };
        });
        const qualityPassed = postsWithResults.filter(post => post.quality.passed).length;
        const qualitySummary = {
          total_posts: postsWithResults.length,
          passed: qualityPassed,
          failed: postsWithResults.length - qualityPassed,
          avg_score:
            postsWithResults.length > 0
              ? Number(
                  (
                    postsWithResults.reduce((sum, post) => sum + post.quality.score, 0) /
                    postsWithResults.length
                  ).toFixed(2)
                )
              : 0,
        };

        if (dry_run) {
          const passed = qualitySummary.passed;
          if (effectivePlanId) {
            try {
              await callEdgeFunction('mcp-data', {
                action: 'update-plan-status',
                plan_id: effectivePlanId,
                quality_summary: qualitySummary,
              });
            } catch {
              // Non-fatal in dry-run path
            }
          }

          if (response_format === 'json') {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify(
                    asEnvelope({
                      dry_run: true,
                      plan_id: effectivePlanId,
                      approvals: approvalSummary,
                      posts: postsWithResults,
                      summary: {
                        total_posts: workingPlan.posts.length,
                        passed,
                        failed: workingPlan.posts.length - passed,
                      },
                    }),
                    null,
                    2
                  ),
                },
              ],
              isError: false,
            };
          }

          const lines: string[] = [];
          lines.push(`DRY RUN — ${workingPlan.posts.length} posts reviewed:`);
          if (effectivePlanId) lines.push(`Plan ID: ${effectivePlanId}`);
          if (approvalSummary) {
            lines.push(
              `Approvals: ${approvalSummary.eligible}/${approvalSummary.total} eligible (${approvalSummary.skipped} skipped)`
            );
          }
          lines.push('');
          for (const p of postsWithResults) {
            const icon = p.quality.passed ? '[PASS]' : '[FAIL]';
            lines.push(
              `${icon} ${p.id} | ${p.platform} | Quality: ${p.quality.score}/35 | ${p.schedule_at ?? 'No slot'}`
            );
            if (p.quality.blockers.length > 0) {
              for (const b of p.quality.blockers) lines.push(`       - ${b}`);
            }
          }
          lines.push('');
          lines.push(`Summary: ${passed}/${workingPlan.posts.length} passed quality check`);

          return {
            content: [{ type: 'text' as const, text: lines.join('\n') }],
            isError: false,
          };
        }

        const embeddedAccountIds =
          ((workingPlan as Record<string, unknown>).account_ids as
            Record<string, string> | undefined) ?? {};
        for (const [platform, accountId] of Object.entries(account_ids ?? {})) {
          if (embeddedAccountIds[platform] && embeddedAccountIds[platform] !== accountId) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Conflicting account_ids values were supplied for ${platform}.`,
                },
              ],
              isError: true,
            };
          }
        }
        const requestedPlanAccountIds: Record<string, string> = {
          ...embeddedAccountIds,
          ...(account_ids ?? {}),
        };
        for (const post of workingPlan.posts) {
          if (!post.connected_account_id) continue;
          const key = post.platform.toLowerCase() === 'x' ? 'twitter' : post.platform.toLowerCase();
          const existing = requestedPlanAccountIds[key];
          if (existing && existing !== post.connected_account_id) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text:
                    `Plan contains conflicting connected_account_id values for ${post.platform}. ` +
                    'Use separate plans when scheduling the same platform through different accounts.',
                },
              ],
              isError: true,
            };
          }
          requestedPlanAccountIds[key] = post.connected_account_id;
        }
        const planPlatforms = Array.from(new Set(workingPlan.posts.map(post => post.platform)));
        // Same refusal as schedule_post, before any account or media work.
        const blockedPlanPlatforms = planPlatforms
          .map(platform => PLATFORM_CASE_MAP[platform.toLowerCase()] ?? platform)
          .filter(platform => MCP_NOT_LIVE_FOR_POSTING.has(platform));
        if (blockedPlanPlatforms.length > 0) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Cannot schedule plan — these platforms are not live for posting yet: ${blockedPlanPlatforms.join(', ')}. Remove those posts and retry.`,
              },
            ],
            isError: true,
          };
        }
        // Stored plan: claim each post before sending it, when the server
        // supports that. `absent` means it does not, and the code below runs
        // exactly as before.
        if (effectivePlanId) {
          const claimPlanId = effectivePlanId;
          const claimId = randomUUID();
          type ClaimRow = {
            id: string;
            platform: string;
            success: boolean;
            state: 'scheduled' | 'already_scheduled' | 'not_sent' | 'failed';
            post_id?: string;
            job_id?: string;
            /** True when the post is already scheduled in a form that differs from this request. */
            scheduled_post_differs?: true;
            error?: string;
            error_type?:
              'quality' | 'safety' | 'platform_policy' | 'rate_limit' | 'transport' | 'unknown';
            retryable?: boolean;
          };
          const rows: ClaimRow[] = [];
          const notes: PlanNote[] = [];
          // The PLAIN rows, each with its words beside a look-first row: a post that was never
          // attempted (a plain deferral, a batch held back here, or one this tool's own checks
          // stopped before any send). EVERY other failed row is look-first (decided once, after
          // the last batch, by applyLookFirstRule), so a path added later fails closed.
          const plain = new Map<object, string>();
          // Set when recording the outcome of any batch failed.
          let settleFailed = false;
          let outstanding: unknown[] = [];
          // The server takes a batch of ten, but a key must be used within a
          // short window, so no more is claimed than is sent at once.
          const claimBatch = Math.max(1, Math.min(PLAN_CLAIM_BATCH, effectiveBatchSize));
          const fallbackSlot = (): string => {
            const tomorrow = new Date(Date.now() + 86_400_000);
            tomorrow.setUTCHours(PLAN_SLOT_DEFAULT_UTC_HOUR, 0, 0, 0);
            return tomorrow.toISOString();
          };
          const entries: Array<{
            post_id: string;
            platform: string;
            slot: string;
            slot_source: PlanSlotSource;
            connected_account_id?: string;
          }> = [];
          for (const post of postsWithResults) {
            if (enforce_quality && !post.quality.passed) {
              const qualityRow: ClaimRow = {
                id: post.id,
                platform: post.platform,
                success: false,
                state: 'failed',
                error:
                  post.quality.blockers.length > 0
                    ? `Quality gate failed: ${post.quality.blockers.join('; ')}`
                    : `Quality gate failed: ${post.quality.score}/35`,
                error_type: 'quality',
                retryable: false,
              };
              rows.push(qualityRow);
              plain.set(qualityRow, qualityRow.error as string);
              continue;
            }
            const planned = planClaimSlotById.get(post.id);
            if (
              planned &&
              'unresolved' in planned &&
              planned.unresolved === 'invalid_schedule_at'
            ) {
              const timeRow: ClaimRow = {
                id: post.id,
                platform: post.platform,
                success: false,
                state: 'not_sent',
                error: 'Its schedule time is not a valid date. Fix the time, then run again.',
                error_type: 'platform_policy',
                retryable: false,
              };
              rows.push(timeRow);
              plain.set(timeRow, 'Its schedule time is not a valid date. Fix the time.');
              continue;
            }
            const accountKey =
              post.platform.toLowerCase() === 'x' ? 'twitter' : post.platform.toLowerCase();
            const accountId = post.connected_account_id ?? requestedPlanAccountIds[accountKey];
            entries.push({
              post_id: post.id,
              platform: post.platform,
              // A post whose time cannot be worked out here is still put to
              // the server, which rules on it against the stored plan: it
              // accepts only a time on the post's own planned date. The
              // auto_slot time is never used on this path.
              ...(planned && 'slot' in planned
                ? { slot: planned.slot, slot_source: planned.slot_source }
                : {
                    slot: fallbackSlot(),
                    // Asked under the rule the post is stored for, so the
                    // server names the real cause (for example a plan with
                    // no time zone for a suggested local time).
                    slot_source:
                      planned &&
                      'unresolved' in planned &&
                      planned.unresolved === 'suggested_time_unresolved'
                        ? ('suggested_local_time' as const)
                        : ('default_10utc' as const),
                  }),
              ...(accountId ? { connected_account_id: accountId } : {}),
            });
          }

          let featureAbsent = false;
          let stopped: string | undefined;
          // A batch never put to the server, because an earlier claim call of this run failed:
          // never attempted, so plain (and always beside that look-first batch).
          const heldBack = (batch: typeof entries): void => {
            for (const entry of batch) {
              const row: ClaimRow = {
                id: entry.post_id,
                platform: entry.platform,
                success: false,
                state: 'not_sent',
                error: 'Not processed in this run. Run again to continue.',
                error_type: 'transport',
                retryable: true,
              };
              rows.push(row);
              plain.set(row, lookFirstElsewhereText(row.error_type));
            }
          };
          // A claim answer that says "already scheduled" with no usable post id: not proven, so it
          // is a look-first row (never registered as plain).
          const scheduledWithoutId = (entry: (typeof entries)[number]): ClaimRow => ({
            id: entry.post_id,
            platform: entry.platform,
            success: false,
            state: 'failed',
            error: SCHEDULED_WITHOUT_ID_TEXT,
            error_type: 'unknown',
            retryable: false,
          });
          // A post the server handed no usable key for: look-first (an earlier send may be open).
          const notSent = (batch: typeof entries, fact: string): void => {
            for (const entry of batch) {
              rows.push({
                id: entry.post_id,
                platform: entry.platform,
                success: false,
                state: 'not_sent',
                error: `${fact} ${LOOK_FIRST_SENTENCE}`,
                error_type: 'transport',
                retryable: false,
              });
            }
          };

          for (let at = 0; at < entries.length; at += claimBatch) {
            const batch = entries.slice(at, at + claimBatch);
            if (stopped) {
              heldBack(batch);
              continue;
            }
            type ClaimAnswer = Awaited<
              ReturnType<
                typeof callEdgeFunction<{
                  success?: boolean;
                  results?: unknown;
                  outstanding?: unknown;
                }>
              >
            >;
            // An earlier batch may already be sent, so a throw here must not end the answer:
            // it is a failed claim, and this batch and every later one are reported like one.
            let claim: ClaimAnswer;
            try {
              claim = await callEdgeFunction<{
                success?: boolean;
                results?: unknown;
                outstanding?: unknown;
              }>(
                'mcp-data',
                {
                  action: 'plan-schedule-claim',
                  plan_id: claimPlanId,
                  claim_id: claimId,
                  posts: batch,
                },
                { timeoutMs: 30_000 }
              );
            } catch {
              claim = { data: null, error: 'claim call threw', failure: { kind: 'network' } };
            }
            if (claim.error || claim.failure) {
              if (at === 0 && planClaimFeatureAbsent(claim.error, claim.failure)) {
                featureAbsent = true;
                break;
              }
              stopped =
                claim.failure?.kind === 'http' && claim.failure.code === 'plan_busy'
                  ? 'The plan is being changed by another request.'
                  : 'The server could not record this post before sending.';
              notSent(batch, stopped);
              continue;
            }
            const claimResults = claim.data?.results;
            if (claim.data?.success !== true || !Array.isArray(claimResults)) {
              stopped = 'The server gave an unexpected answer when recording this post.';
              notSent(batch, stopped);
              continue;
            }
            if (Array.isArray(claim.data.outstanding)) outstanding = claim.data.outstanding;
            const byId = new Map<string, Record<string, unknown>>();
            for (const raw of claimResults) {
              if (isPlainRecord(raw) && typeof raw.post_id === 'string') byId.set(raw.post_id, raw);
            }

            // A post already recorded for another time keeps that time: the
            // server names it, and the post is asked for once more at it.
            const retimed = batch.flatMap(entry => {
              const result = byId.get(entry.post_id);
              const recorded =
                result?.result === 'refused' &&
                result.reason === 'slot_mismatch' &&
                typeof result.slot === 'string'
                  ? Date.parse(result.slot)
                  : NaN;
              return Number.isFinite(recorded)
                ? [{ ...entry, slot: new Date(recorded).toISOString() }]
                : [];
            });
            if (retimed.length > 0) {
              // A throw is a failed second ask: the first answer stays in place.
              let again: ClaimAnswer;
              try {
                again = await callEdgeFunction<{
                  success?: boolean;
                  results?: unknown;
                  outstanding?: unknown;
                }>(
                  'mcp-data',
                  {
                    action: 'plan-schedule-claim',
                    plan_id: claimPlanId,
                    claim_id: claimId,
                    posts: retimed,
                  },
                  { timeoutMs: 30_000 }
                );
              } catch {
                again = { data: null, error: 'claim call threw', failure: { kind: 'network' } };
              }
              // A failed second ask leaves the first answer (not sent) in place.
              if (
                !again.error &&
                again.data?.success === true &&
                Array.isArray(again.data.results)
              ) {
                if (Array.isArray(again.data.outstanding)) outstanding = again.data.outstanding;
                for (const raw of again.data.results) {
                  if (isPlainRecord(raw) && typeof raw.post_id === 'string') {
                    byId.set(raw.post_id, raw);
                  }
                }
              }
            }

            type Granted = {
              entry: (typeof entries)[number];
              key: string;
              slot: string;
              sendBy: number;
              send: Record<string, unknown>;
              accountId: string;
            };
            const granted: Granted[] = [];
            for (const entry of batch) {
              const result = byId.get(entry.post_id);
              if (!result) {
                notSent([entry], 'The server gave no answer for this post.');
                continue;
              }
              const kind = String(result.result ?? '');
              if (kind === 'claimed' || kind === 'stale_claim_taken_over') {
                const send = isPlainRecord(result.send) ? result.send : undefined;
                const sendBy =
                  typeof result.send_by === 'string' ? Date.parse(result.send_by) : NaN;
                const slotMs = typeof result.slot === 'string' ? Date.parse(result.slot) : NaN;
                if (
                  typeof result.key !== 'string' ||
                  result.key === '' ||
                  !Number.isFinite(slotMs) ||
                  !Number.isFinite(sendBy) ||
                  !send ||
                  typeof send.caption !== 'string' ||
                  typeof send.platform !== 'string' ||
                  typeof send.connected_account_id !== 'string' ||
                  send.connected_account_id === ''
                ) {
                  notSent([entry], 'The server answer for this post was incomplete.');
                  continue;
                }
                granted.push({
                  entry,
                  key: result.key,
                  slot: result.slot as string,
                  sendBy,
                  send,
                  accountId: send.connected_account_id,
                });
                continue;
              }
              // "changed" with a scheduled post id: the post went out earlier in a form that
              // differs from this request. It is scheduled, not waiting.
              if (kind === 'changed' && result.post_id_scheduled !== undefined) {
                const proof = scheduledProof({ postId: result.post_id_scheduled });
                if (proof.kind !== 'scheduled') {
                  rows.push(scheduledWithoutId(entry));
                  continue;
                }
                rows.push({
                  id: entry.post_id,
                  platform: entry.platform,
                  success: true,
                  state: 'already_scheduled',
                  post_id: proof.postId,
                  scheduled_post_differs: true,
                });
                const versionFact = `${entry.post_id}: already scheduled; ${SCHEDULED_POST_DIFFERS_FACT}.`;
                notes.push({
                  text: `${versionFact} To change it, edit or cancel the scheduled post.`,
                  fact: versionFact,
                });
                continue;
              }
              if (kind === 'already_settled') {
                const proof = scheduledProof({ postId: result.post_id_scheduled });
                rows.push(
                  proof.kind === 'scheduled'
                    ? {
                        id: entry.post_id,
                        platform: entry.platform,
                        success: true,
                        state: 'already_scheduled',
                        post_id: proof.postId,
                      }
                    : scheduledWithoutId(entry)
                );
                continue;
              }
              const claimRow: ClaimRow = planClaimRow(entry, result);
              rows.push(claimRow);
              if (!planClaimLookFirst(result)) {
                plain.set(claimRow, lookFirstElsewhereText(claimRow.error_type));
              }
            }

            type SettleEntry =
              | { post_id: string; platform: string; outcome: 'success'; scheduled_post_id: string }
              | { post_id: string; platform: string; outcome: 'failure'; error_code: string };
            const sendOne = async (
              grant: Granted
            ): Promise<{ row: ClaimRow; settle: SettleEntry }> => {
              const { entry } = grant;
              const fail = (
                code: string,
                error: string,
                error_type: ClaimRow['error_type'],
                retryable: boolean,
                state: ClaimRow['state'] = 'failed'
              ) => ({
                row: {
                  id: entry.post_id,
                  platform: entry.platform,
                  success: false,
                  state,
                  error,
                  error_type,
                  retryable,
                } satisfies ClaimRow,
                settle: {
                  post_id: entry.post_id,
                  platform: entry.platform,
                  outcome: 'failure' as const,
                  error_code: code,
                },
              });
              // Stopped by this tool's own checks before any send: never attempted, so plain.
              const stoppedHere = (failed: ReturnType<typeof fail>, words: string) => {
                plain.set(failed.row, words);
                return failed;
              };
              const windowClosed = () => Date.now() >= grant.sendBy - PLAN_SEND_BY_MARGIN_MS;
              const windowText = `The send window of this run's claim closed before the send. ${LOOK_FIRST_SENTENCE}`;
              if (windowClosed()) {
                return fail('SEND_WINDOW_MISSED', windowText, 'transport', false, 'not_sent');
              }
              // The quality and brand rules are applied to the text that is
              // sent, which is the server's record, not this tool's copy.
              if (enforce_quality) {
                const sendQuality = evaluateQuality({
                  caption: String(grant.send.caption),
                  title: typeof grant.send.title === 'string' ? grant.send.title : undefined,
                  platforms: [String(grant.send.platform)],
                  threshold: effectiveQualityThreshold,
                  brandAvoidPatterns,
                  customBannedTerms,
                });
                if (!sendQuality.passed) {
                  const words =
                    sendQuality.blockers.length > 0
                      ? `Quality gate failed: ${sendQuality.blockers.join('; ')}`
                      : `Quality gate failed: ${sendQuality.total}/35`;
                  return stoppedHere(fail('QUALITY_GATE', words, 'quality', false), words);
                }
              }
              const parsedFields = StoredPlanPostPublishFields.safeParse(grant.send);
              if (!parsedFields.success) {
                const fields = [...new Set(parsedFields.error.issues.map(i => String(i.path[0])))];
                const words = `Invalid media fields on this plan post: ${fields.join(', ')}.`;
                return stoppedHere(fail('MEDIA_FINAL', words, 'platform_policy', false), words);
              }
              // The recorded post is what is sent, so its LinkedIn metadata
              // (link card, audience) is checked here, before any media is stored.
              const sendMetadata = normalizeLinkedInMetadata(parsedFields.data.platform_metadata, {
                targetsLinkedIn: String(grant.send.platform).toLowerCase() === 'linkedin',
              });
              if ('error' in sendMetadata) {
                const words = sendMetadata.error;
                return stoppedHere(fail('MEDIA_FINAL', words, 'platform_policy', false), words);
              }
              const media = await resolvePublishMedia(
                planPostMediaInput(parsedFields.data),
                effectiveProjectId,
                'plan'
              );
              if ('error' in media) {
                const final = media.blocked === true || isFinalMediaError(media.error);
                return stoppedHere(
                  fail(
                    final ? 'MEDIA_FINAL' : 'MEDIA_UNAVAILABLE',
                    cappedBackendMessage(media.error),
                    final ? 'platform_policy' : 'transport',
                    !final
                  ),
                  planMediaStoppedWords(final)
                );
              }
              if (windowClosed()) {
                return fail('SEND_WINDOW_MISSED', windowText, 'transport', false, 'not_sent');
              }
              const sendPlatform =
                PLATFORM_CASE_MAP[String(grant.send.platform).toLowerCase()] ??
                String(grant.send.platform);
              // Defaults only fill fields the recorded post leaves out (the
              // AI-content labels and the TikTok inbox rule); a recorded value
              // is never replaced.
              // A recorded post that does not target LinkedIn is sent as before
              // LinkedIn support (its metadata unchanged), so the body matches.
              const { metadata: publishMetadata } = applyPublishDefaults(
                [sendPlatform],
                sendPlatform === 'LinkedIn'
                  ? sendMetadata.metadata
                  : (parsedFields.data.platform_metadata as
                      Record<string, Record<string, unknown>> | undefined)
              );
              const { data, error, failure } = await callEdgeFunction<SchedulePostResult>(
                'schedule-post',
                {
                  platforms: [sendPlatform],
                  caption: grant.send.caption,
                  title: grant.send.title ?? undefined,
                  mediaUrl: media.mediaUrl,
                  mediaUrls: media.mediaUrls,
                  mediaType: media.mediaType ?? undefined,
                  scheduledAt: grant.slot,
                  hashtags: grant.send.hashtags ?? undefined,
                  ...(publishMetadata
                    ? { platformMetadata: convertPlatformMetadata(publishMetadata) }
                    : {}),
                  ...(effectiveProjectId
                    ? { projectId: effectiveProjectId, project_id: effectiveProjectId }
                    : {}),
                  // Exactly the account the server recorded; never worked out again here.
                  connectedAccountIds: { [sendPlatform]: grant.accountId },
                  planId: claimPlanId,
                  idempotencyKey: grant.key,
                },
                { timeoutMs: 30_000 }
              );
              if (error || !data?.success) {
                // The send was made: whatever came back, its outcome is not known here, so the
                // row is look-first (never registered as plain) and never retryable.
                const code = planSendFailureCode(error, failure);
                return fail(
                  code,
                  planSendFailedText(error, failure),
                  planSendErrorType(code),
                  false
                );
              }
              const firstKey = Object.keys(data.results ?? {})[0];
              const sent = firstKey ? data.results[firstKey] : undefined;
              const proof = scheduledProof({ postId: sent?.postId });
              if (proof.kind !== 'scheduled') {
                // The send answered OK but named no usable post: its outcome is unknown.
                return {
                  row: {
                    id: entry.post_id,
                    platform: entry.platform,
                    success: false,
                    state: 'failed',
                    error: `The send answered without a post id. ${LOOK_FIRST_SENTENCE}`,
                    error_type: 'unknown',
                    retryable: false,
                  },
                  settle: {
                    post_id: entry.post_id,
                    platform: entry.platform,
                    outcome: 'failure',
                    error_code: 'SEND_OUTCOME_UNKNOWN',
                  },
                };
              }
              return {
                row: {
                  id: entry.post_id,
                  platform: entry.platform,
                  success: true,
                  state: 'scheduled',
                  post_id: proof.postId,
                  ...(typeof sent?.jobId === 'string' ? { job_id: sent.jobId } : {}),
                },
                settle: {
                  post_id: entry.post_id,
                  platform: entry.platform,
                  outcome: 'success',
                  scheduled_post_id: proof.postId,
                },
              };
            };

            const settles: SettleEntry[] = [];
            const settleRow = new Map<SettleEntry, ClaimRow>();
            for (let s = 0; s < granted.length; s += effectiveBatchSize) {
              const outcomes = await Promise.all(
                granted.slice(s, s + effectiveBatchSize).map(grant =>
                  sendOne(grant).catch(() => ({
                    row: {
                      id: grant.entry.post_id,
                      platform: grant.entry.platform,
                      success: false,
                      state: 'failed',
                      error: SEND_OUTCOME_UNKNOWN_TEXT,
                      error_type: 'unknown',
                      retryable: false,
                    } satisfies ClaimRow,
                    settle: {
                      post_id: grant.entry.post_id,
                      platform: grant.entry.platform,
                      outcome: 'failure' as const,
                      error_code: 'SEND_OUTCOME_UNKNOWN',
                    },
                  }))
                )
              );
              for (const outcome of outcomes) {
                rows.push(outcome.row);
                settles.push(outcome.settle);
                settleRow.set(outcome.settle, outcome.row);
              }
            }
            if (settles.length > 0) {
              // Recording the outcome never triggers another send. The sends are already made, so
              // a throw here is a settle that failed: the answer still comes back, look-first.
              type SettleAnswer = {
                data: { success?: boolean; results?: unknown; outstanding?: unknown } | null;
                error: string | null;
              };
              let settled: SettleAnswer;
              try {
                settled = await callEdgeFunction<{
                  success?: boolean;
                  results?: unknown;
                  outstanding?: unknown;
                }>(
                  'mcp-data',
                  {
                    action: 'plan-schedule-settle',
                    plan_id: claimPlanId,
                    claim_id: claimId,
                    results: settles,
                  },
                  { timeoutMs: 30_000 }
                );
              } catch {
                settled = { data: null, error: 'settle call threw' };
              }
              if (settled.error || settled.data?.success !== true) {
                // The note is chosen after the LAST batch, from all results (see below).
                settleFailed = true;
              } else {
                if (Array.isArray(settled.data.outstanding)) outstanding = settled.data.outstanding;
                // The server has the last word on each post. Each submitted result is matched with
                // its own verdict by post id, and only scheduledProof decides what it proves.
                const answers = Array.isArray(settled.data.results) ? settled.data.results : [];
                for (const entry of settles) {
                  const row = settleRow.get(entry);
                  if (!row) continue;
                  const answer = answers.find(
                    a =>
                      isPlainRecord(a) &&
                      typeof a.post_id === 'string' &&
                      a.post_id === entry.post_id
                  );
                  const verdictText =
                    isPlainRecord(answer) && typeof answer.result === 'string' ? answer.result : '';
                  if (entry.outcome === 'success') {
                    const proof = scheduledProof({
                      postId: entry.scheduled_post_id,
                      settle: { planPostId: entry.post_id, verdict: answer },
                    });
                    if (proof.kind === 'unconfirmed') {
                      // Accepted with a usable id, but no recognised verdict: it still counts,
                      // and the answer says the server could not confirm it.
                      settleFailed = true;
                    } else if (proof.kind === 'not_proven') {
                      // The server has no live post for it (it failed, was cancelled,
                      // or could not be matched). It is never reported as scheduled.
                      row.success = false;
                      row.state = 'failed';
                      row.error = `The send was accepted but the server could not confirm a live scheduled post (${claimToken(verdictText || 'no answer')}). ${LOOK_FIRST_SENTENCE}`;
                      row.error_type = 'unknown';
                      row.retryable = false;
                      delete row.post_id;
                      delete row.job_id;
                    }
                    continue;
                  }
                  // A failure was submitted. A verdict of `settled` means the send landed after
                  // all; it counts only when its post id is proven.
                  if (verdictText === 'settled') {
                    const proof = scheduledProof({
                      postId: isPlainRecord(answer) ? answer.post_id_scheduled : undefined,
                      settle: { planPostId: entry.post_id, verdict: answer },
                    });
                    if (proof.kind === 'scheduled') {
                      row.success = true;
                      row.state = 'already_scheduled';
                      row.post_id = proof.postId;
                      delete row.error;
                      delete row.error_type;
                      delete row.retryable;
                    } else {
                      settleFailed = true;
                    }
                  } else if (verdictText === 'failure_recorded') {
                    // recorded as asked: nothing to change
                  } else if (SETTLE_REFUSING_VERDICTS.includes(verdictText)) {
                    // The server holds no accepted result for this post: look-first.
                    const fact = `${entry.post_id}: the server did not accept this run's result for the post.`;
                    notes.push({ text: fact, fact, lookFirst: true });
                  } else {
                    // No verdict, or one this client does not know: not recorded.
                    settleFailed = true;
                  }
                }
              }
            }
          }

          // With nothing to claim and nothing held back here, the code below
          // runs and sends nothing either; a post held back here is reported
          // now so it never reaches a send without a claim.
          if (!featureAbsent && (entries.length > 0 || rows.some(r => r.state === 'not_sent'))) {
            const scheduled = rows.filter(row => row.state === 'scheduled').length;
            const alreadyScheduled = rows.filter(row => row.state === 'already_scheduled').length;
            const failed = rows.filter(row => !row.success).length;
            try {
              await callEdgeFunction('mcp-data', {
                action: 'update-plan-status',
                plan_id: claimPlanId,
                quality_summary: qualitySummary,
                schedule_summary: {
                  total_posts: workingPlan.posts.length,
                  scheduled: scheduled + alreadyScheduled,
                  failed,
                },
              });
            } catch {
              // Non-fatal; the server records each post's outcome itself.
            }
            if (settleFailed) {
              // The posts sent in that batch may be live and the server holds no record of it:
              // look-first for the whole answer, even when every send row is a success.
              notes.push({
                text: SETTLE_UNCONFIRMED_NOTE,
                fact: SETTLE_UNCONFIRMED_NOTE,
                lookFirst: true,
              });
            }
            // Decided once, after every batch, over every row and note (see applyLookFirstRule).
            const lookFirstRefusal = applyLookFirstRule(rows, notes, plain);
            const stillToSchedule = outstanding.flatMap(item =>
              isPlainRecord(item) && typeof item.post_id === 'string'
                ? [
                    {
                      post_id: item.post_id,
                      // the server's reason text is withheld beside a standing refusal
                      ...(typeof item.reason === 'string' && !lookFirstRefusal
                        ? { reason: item.reason }
                        : {}),
                    },
                  ]
                : []
            );
            if (response_format === 'json') {
              return {
                content: [
                  {
                    type: 'text' as const,
                    text: JSON.stringify(
                      asEnvelope({
                        plan_id: claimPlanId,
                        approvals: approvalSummary,
                        posts: rows,
                        summary: {
                          total_posts: workingPlan.posts.length,
                          scheduled,
                          already_scheduled: alreadyScheduled,
                          failed,
                        },
                        still_to_schedule: stillToSchedule,
                        ...(notes.length > 0 ? { notes: notes.map(note => note.text) } : {}),
                        ...(projectAutoResolvedNote
                          ? { project_auto_resolved: projectAutoResolvedNote }
                          : {}),
                      }),
                      null,
                      2
                    ),
                  },
                ],
                isError: failed > 0,
              };
            }
            const lines: string[] = [];
            for (const row of rows) {
              if (row.state === 'scheduled') {
                lines.push(
                  `[OK] ${row.id} | ${row.platform} → Scheduled${row.post_id ? ` (postId=${row.post_id})` : ''}`
                );
              } else if (row.state === 'already_scheduled') {
                lines.push(
                  `[OK] ${row.id} | ${row.platform} → Already scheduled, not sent again${row.post_id ? ` (postId=${row.post_id})` : ''}${row.scheduled_post_differs ? ` [${SCHEDULED_POST_DIFFERS_FACT}]` : ''}`
                );
              } else {
                lines.push(`[FAIL] ${row.id} | ${row.platform} → ${row.error}`);
              }
            }
            lines.push('');
            lines.push(
              `Scheduled: ${scheduled}/${workingPlan.posts.length} | Already scheduled: ${alreadyScheduled} | Failed: ${failed}/${workingPlan.posts.length}`
            );
            if (stillToSchedule.length > 0) {
              lines.push(
                `Still to schedule: ${stillToSchedule
                  .map(item => (item.reason ? `${item.post_id} (${item.reason})` : item.post_id))
                  .join(', ')}`
              );
            }
            for (const note of notes) lines.push('', `Note: ${note.text}`);
            if (projectAutoResolvedNote) {
              lines.push('', `Note: ${projectAutoResolvedNote}`);
            }
            return {
              content: [{ type: 'text' as const, text: lines.join('\n') }],
              isError: failed > 0,
            };
          }
        }

        const planRouting = await resolveConnectedAccountRouting({
          projectId: effectiveProjectId,
          platforms: planPlatforms,
          requestedAccountIds: requestedPlanAccountIds,
        });
        if (planRouting.error || !planRouting.connectedAccountIds) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Cannot schedule plan — ${planRouting.error ?? 'exact connected-account routing could not be established.'}`,
              },
            ],
            isError: true,
          };
        }
        const verifiedPlanAccountIds = planRouting.connectedAccountIds;

        // Live scheduling
        let scheduled = 0;
        let failed = 0;
        const results: Array<{
          id: string;
          platform: string;
          success: boolean;
          post_id?: string;
          job_id?: string;
          error?: string;
          error_type?:
            'quality' | 'safety' | 'platform_policy' | 'rate_limit' | 'transport' | 'unknown';
          retryable?: boolean;
        }> = [];
        const buildIdempotencyKey = (post: (typeof postsWithResults)[number]): string => {
          const planId =
            effectivePlanId ??
            (typeof (workingPlan as Record<string, unknown>).plan_id === 'string'
              ? String((workingPlan as Record<string, unknown>).plan_id)
              : 'inline');
          const captionHash = createHash('sha256').update(post.caption).digest('hex').slice(0, 16);
          // Absent for original-field posts: a changed key would duplicate them on retry.
          const publishFieldsHash = planPostPublishFieldsHash(post);
          const raw = [
            'schedule_content_plan',
            planId,
            post.id,
            post.platform.toLowerCase(),
            post.schedule_at ?? '',
            captionHash,
            idempotency_seed ?? '',
            ...(publishFieldsHash ? [publishFieldsHash] : []),
          ].join(':');
          return `plan-${createHash('sha256').update(raw).digest('hex').slice(0, 48)}`;
        };

        // The PLAIN rows of this path, each with its words beside a look-first row: a post this
        // tool's own checks stopped before any send. EVERY other failed row (every send that did
        // not come back with a post, a throw) is look-first, decided once by applyLookFirstRule.
        const unsavedPlain = new Map<object, string>();
        const stoppedHere = (
          row: (typeof results)[number],
          words: string = row.error ?? ''
        ): (typeof results)[number] => {
          unsavedPlain.set(row, words);
          return row;
        };
        const scheduleOne = async (
          post: (typeof postsWithResults)[number]
        ): Promise<(typeof results)[number]> => {
          if (!post.schedule_at) {
            const planned = planClaimSlotById.get(post.id);
            if (
              planned &&
              'unresolved' in planned &&
              planned.unresolved === 'suggested_time_unresolved'
            ) {
              return stoppedHere({
                id: post.id,
                platform: post.platform,
                success: false,
                error:
                  'The post asks for a local time (draft_brief.suggested_local_time), but it cannot be used. Give the plan a valid timezone, write the time as HH:MM, or set schedule_at.',
                error_type: 'platform_policy',
                retryable: false,
              });
            }
            return stoppedHere({
              id: post.id,
              platform: post.platform,
              success: false,
              error:
                'No schedule time assigned. Give the post a schedule_at, or a date (or a day with a plan start_date).',
              error_type: 'platform_policy',
              retryable: false,
            });
          }

          const normalizedPlatform =
            PLATFORM_CASE_MAP[post.platform.toLowerCase()] ?? post.platform;
          const parsedFields = StoredPlanPostPublishFields.safeParse(post);
          if (!parsedFields.success) {
            const fields = [...new Set(parsedFields.error.issues.map(i => String(i.path[0])))];
            return stoppedHere({
              id: post.id,
              platform: post.platform,
              success: false,
              error: `Invalid media fields on this plan post: ${fields.join(', ')}.`,
              error_type: 'platform_policy',
              retryable: false,
            });
          }
          const postMetadata = normalizeLinkedInMetadata(parsedFields.data.platform_metadata, {
            targetsLinkedIn: normalizedPlatform === 'LinkedIn',
          });
          if ('error' in postMetadata) {
            return stoppedHere({
              id: post.id,
              platform: post.platform,
              success: false,
              error: postMetadata.error,
              error_type: 'platform_policy',
              retryable: false,
            });
          }
          const media = await resolvePublishMedia(
            planPostMediaInput(parsedFields.data),
            effectiveProjectId,
            'plan'
          );
          if ('error' in media) {
            const final = media.blocked === true || isFinalMediaError(media.error);
            return stoppedHere(
              {
                id: post.id,
                platform: post.platform,
                success: false,
                error: cappedBackendMessage(media.error),
                error_type: final ? 'platform_policy' : 'transport',
                retryable: !final,
              },
              planMediaStoppedWords(final)
            );
          }
          // A plan post that does not target LinkedIn is sent as before LinkedIn
          // support (its metadata unchanged), so the body matches.
          const { metadata: publishMetadata } = applyPublishDefaults(
            [normalizedPlatform],
            normalizedPlatform === 'LinkedIn'
              ? postMetadata.metadata
              : (parsedFields.data.platform_metadata as
                  Record<string, Record<string, unknown>> | undefined)
          );
          const idempotencyKey = buildIdempotencyKey(post);

          const { data, error, failure } = await callEdgeFunction<SchedulePostResult>(
            'schedule-post',
            {
              platforms: [normalizedPlatform],
              caption: post.caption,
              title: post.title,
              mediaUrl: media.mediaUrl,
              mediaUrls: media.mediaUrls,
              mediaType: media.mediaType ?? undefined,
              scheduledAt: post.schedule_at,
              hashtags: post.hashtags,
              ...(publishMetadata
                ? { platformMetadata: convertPlatformMetadata(publishMetadata) }
                : {}),
              ...(effectiveProjectId
                ? { projectId: effectiveProjectId, project_id: effectiveProjectId }
                : {}),
              connectedAccountIds: {
                [normalizedPlatform]: verifiedPlanAccountIds[normalizedPlatform],
              },
              // A saved plan is identified by planId; one that was never saved
              // says so, so the server can tell it from an older client.
              ...(effectivePlanId ? { planId: effectivePlanId } : { unsavedPlanRun: true }),
              idempotencyKey,
            },
            { timeoutMs: 30_000 }
          );

          if (error || !data?.success) {
            // The send was made: whatever came back (any status, any body, a lost connection),
            // its outcome is not known here. Look-first, never retryable, no server words.
            return {
              id: post.id,
              platform: post.platform,
              success: false,
              error: planSendFailedText(error, failure),
              error_type: planSendErrorType(planSendFailureCode(error, failure)),
              retryable: false,
            };
          }

          const firstKey = Object.keys(data.results ?? {})[0];
          const result = firstKey ? data.results[firstKey] : undefined;
          const proof = scheduledProof({ postId: result?.postId });
          if (proof.kind !== 'scheduled') {
            // The send answered OK but named no usable post (the same receipt check as the stored
            // path): its outcome is not known. Not scheduled.
            return {
              id: post.id,
              platform: post.platform,
              success: false,
              error: `The send answered without a post id. ${LOOK_FIRST_SENTENCE}`,
              error_type: 'unknown',
              retryable: false,
            };
          }
          return {
            id: post.id,
            platform: post.platform,
            success: true,
            post_id: proof.postId,
            ...(typeof result?.jobId === 'string' ? { job_id: result.jobId } : {}),
          };
        };

        const postsEligible: typeof postsWithResults = [];
        for (const post of postsWithResults) {
          if (enforce_quality && !post.quality.passed) {
            results.push(
              stoppedHere({
                id: post.id,
                platform: post.platform,
                success: false,
                error:
                  post.quality.blockers.length > 0
                    ? `Quality gate failed: ${post.quality.blockers.join('; ')}`
                    : `Quality gate failed: ${post.quality.score}/35`,
                error_type: 'quality',
                retryable: false,
              })
            );
            failed++;
            continue;
          }
          postsEligible.push(post);
        }

        // Group by platform and schedule in bounded concurrent batches.
        const grouped = new Map<string, typeof postsWithResults>();
        for (const post of postsEligible) {
          const key = post.platform.toLowerCase();
          const list = grouped.get(key) ?? [];
          list.push(post);
          grouped.set(key, list);
        }

        const chunk = <T>(arr: T[], size: number): T[][] => {
          const out: T[][] = [];
          for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
          return out;
        };

        const platformBatches = Array.from(grouped.entries()).map(
          async ([platform, platformPosts]) => {
            const platformResults: typeof results = [];
            const batches = chunk(platformPosts, effectiveBatchSize);
            for (const batch of batches) {
              const settled = await Promise.allSettled(batch.map(post => scheduleOne(post)));
              settled.forEach((outcome, index) => {
                if (outcome.status === 'fulfilled') {
                  platformResults.push(outcome.value);
                  return;
                }
                // A send that threw: look-first, named by the post it was for.
                platformResults.push({
                  id: batch[index]?.id ?? 'unknown',
                  platform: batch[index]?.platform ?? platform,
                  success: false,
                  error: SEND_OUTCOME_UNKNOWN_TEXT,
                  error_type: 'unknown',
                  retryable: false,
                });
              });
            }
            return platformResults;
          }
        );

        const settledPlatforms = await Promise.all(platformBatches);
        for (const platformResults of settledPlatforms) {
          for (const row of platformResults) {
            results.push(row);
            if (row.success) scheduled++;
            else failed++;
          }
        }
        // The same rule as the stored-plan path, decided once after every post has its result.
        applyLookFirstRule(results, [], unsavedPlain);

        if (effectivePlanId) {
          try {
            await callEdgeFunction('mcp-data', {
              action: 'update-plan-status',
              plan_id: effectivePlanId,
              plan_status: failed > 0 ? 'approved' : 'scheduled',
              quality_summary: qualitySummary,
              schedule_summary: {
                total_posts: workingPlan.posts.length,
                scheduled,
                failed,
              },
            });
          } catch {
            // Non-fatal; scheduling result has already been computed.
          }
        }

        if (response_format === 'json') {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  asEnvelope({
                    plan_id: effectivePlanId,
                    approvals: approvalSummary,
                    posts: results,
                    summary: {
                      total_posts: workingPlan.posts.length,
                      scheduled,
                      failed,
                    },
                    ...(projectAutoResolvedNote
                      ? { project_auto_resolved: projectAutoResolvedNote }
                      : {}),
                  }),
                  null,
                  2
                ),
              },
            ],
            isError: failed > 0,
          };
        }

        const lines: string[] = [];
        for (const r of results) {
          if (r.success) {
            lines.push(
              `[OK] ${r.id} | ${r.platform} → Scheduled${r.post_id ? ` (postId=${r.post_id})` : ''}`
            );
          } else {
            lines.push(`[FAIL] ${r.id} | ${r.platform} → ${r.error}`);
          }
        }
        lines.push('');
        lines.push(
          `Scheduled: ${scheduled}/${workingPlan.posts.length} | Failed: ${failed}/${workingPlan.posts.length}`
        );
        if (projectAutoResolvedNote) {
          lines.push('', `Note: ${projectAutoResolvedNote}`);
        }

        return {
          content: [{ type: 'text' as const, text: lines.join('\n') }],
          isError: failed > 0,
        };
      } catch (err) {
        const message = sanitizeError(err);
        return {
          content: [
            {
              type: 'text' as const,
              text: `Batch scheduling failed: ${message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeysDeep(v)])
    );
  }
  return value;
}
