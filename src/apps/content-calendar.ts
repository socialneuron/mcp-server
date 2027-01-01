import { toolError } from '../lib/tool-error.js';
import {
  appFolders,
  studioViewsEnabled,
  studioResourceUri,
  versionedStudioEnabled,
} from './studio.js';
import { readMediaPreviewResourceOrigin } from './media-preview.js';
import { hidingRefused } from './labels.js';
import { isCalendarPulseV2Enabled } from './calendar-pulse-flag.js';
import {
  appToolMetadata,
  appUiMetadata,
  viewReadMetadata,
  type AppUiOptions,
} from './ui-metadata.js';
import { platformLabel, realTitle, utcStamp } from './labels.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callEdgeFunction } from '../lib/edge-function.js';
import { getRequestScopes } from '../lib/request-context.js';
import { getAuthenticatedScopes, resolveProjectStrict } from '../lib/supabase.js';

const RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';

const CALENDAR_V1_URI = 'ui://content-calendar/v1/mcp-app.html';
// v2: the read-only view and its payload. v1 is the editor that schedules and moves
// posts from the card; a host that holds one page must not be handed the other contract
// under the same address, so the two views change address together (see analytics-pulse).
const CALENDAR_V2_URI = 'ui://content-calendar/v2/mcp-app.html';
const CALENDAR_CSP = {
  // The HTML is fully self-contained. Tool calls travel over the host bridge,
  // not fetch/XHR, so the secure default is no network or remote resources.
  connectDomains: [] as string[],
  resourceDomains: [] as string[],
  frameDomains: [] as string[],
};

interface LegacyRecentPost {
  id: string;
  platform: string;
  status: string;
  title: string | null;
  external_post_id: string | null;
  published_at: string | null;
  scheduled_at: string | null;
  created_at: string;
  /** Only sent to the Studio card, which draws the post. */
  caption?: string | null;
  media_type?: string | null;
}

const LegacyRecentPostOutputSchema = z.object({
  id: z.string(),
  platform: z.string(),
  status: z.string(),
  title: z.string().nullable(),
  external_post_id: z.string().nullable(),
  published_at: z.string().nullable(),
  scheduled_at: z.string().nullable(),
  created_at: z.string(),
});
const StudioPostOutputSchema = LegacyRecentPostOutputSchema.extend({
  caption: z.string().nullable(),
  media_type: z.string().nullable(),
});

interface RecentPost extends LegacyRecentPost {
  platform_label: string;
}

const RecentPostOutputSchema = z.object({
  id: z.string(),
  platform: z.string(),
  platform_label: z.string(),
  status: z.string(),
  title: z.string().nullable(),
  external_post_id: z.string().nullable(),
  published_at: z.string().nullable(),
  scheduled_at: z.string().nullable(),
  created_at: z.string(),
});

function startOfCurrentWeekMonday(): string {
  const now = new Date();
  const day = now.getUTCDay();
  const monday = new Date(now);
  monday.setUTCDate(now.getUTCDate() - ((day + 6) % 7));
  monday.setUTCHours(0, 0, 0, 0);
  return monday.toISOString().split('T')[0];
}

function endOfWeek(startDate: string): string {
  const end = new Date(`${startDate}T00:00:00.000Z`);
  end.setUTCDate(end.getUTCDate() + 7);
  return end.toISOString();
}

const upcomingStatuses = ['pending', 'scheduled', 'draft'];
const calendarStatuses = [...upcomingStatuses, 'published', 'posted', 'failed'];

/** Apply the same UTC event window as the gateway, including older gateway responses.
 * Both views position cards by scheduled_at ?? published_at. Suppress superseded
 * schedules and use the creation instant for failed attempts without a schedule.
 * No stored row or editable schedule is changed.
 */
function calendarRows(
  rows: unknown[],
  project: string,
  from: string,
  to: string,
  upcomingOnly = false
) {
  const start = Date.parse(from);
  const end = Date.parse(to);
  const statuses = upcomingOnly ? upcomingStatuses : calendarStatuses;
  return rows.flatMap(value => {
    if (!value || typeof value !== 'object') return [];
    const row = value as Record<string, unknown>;
    if (
      row.project_id !== project ||
      typeof row.status !== 'string' ||
      !statuses.includes(row.status)
    )
      return [];
    const published = ['posted', 'published'].includes(row.status) && row.published_at != null;
    const event = published
      ? row.published_at
      : (row.scheduled_at ?? (row.status === 'failed' ? row.created_at : null));
    if (typeof event !== 'string') return [];
    const time = Date.parse(event);
    if (!(time >= start && time < end)) return [];
    return [{ ...row, scheduled_at: published ? null : event }];
  });
}

/** How far past an empty week the calendar looks for the next scheduled post. */
const LOOK_AHEAD_DAYS = 90;

/** Monday (UTC) of the week holding this instant, as YYYY-MM-DD. */
function mondayOf(iso: string): string | null {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().split('T')[0];
}

/** One readable line per post, for hosts and models that show no view. */
export function calendarPostLine(post: RecentPost): string {
  const when = utcStamp(post.scheduled_at ?? post.published_at) ?? 'No time set';
  return `- ${when} · ${post.platform_label} · ${post.status} · ${post.title ?? 'Untitled post'}`;
}

function isStrictIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function legacyPublicRecentPost(value: unknown): LegacyRecentPost | null {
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
  const optional = (name: string): string | null =>
    typeof row[name] === 'string' ? (row[name] as string) : null;
  return {
    id: row.id,
    platform: row.platform,
    status: row.status,
    title: optional('title'),
    external_post_id: optional('external_post_id'),
    published_at: optional('published_at'),
    scheduled_at: optional('scheduled_at'),
    created_at: row.created_at,
    ...(studioViewsEnabled()
      ? { caption: optional('caption'), media_type: optional('media_type') }
      : {}),
  };
}

function publicRecentPost(value: unknown): RecentPost | null {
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
  const optional = (name: string): string | null =>
    typeof row[name] === 'string' ? (row[name] as string) : null;
  return {
    id: row.id,
    platform: row.platform,
    platform_label: platformLabel(row.platform),
    status: row.status,
    title: realTitle(row.title),
    external_post_id: optional('external_post_id'),
    published_at: optional('published_at'),
    scheduled_at: optional('scheduled_at'),
    created_at: row.created_at,
  };
}

function calendarHtmlCandidates(version: 'v1' | 'v2'): string[] {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  // The Studio page stands in for v1 only: v2 has its own address and answer.
  const folders = version === 'v1' ? appFolders('content-calendar/v1') : ['content-calendar/v2'];
  return folders.flatMap(app => [
    // Bundled HTTP entry: import.meta.url is dist/http.js.
    path.join(moduleDir, `apps/${app}/mcp-app.html`),
    // Source/tsx/vitest: import.meta.url is src/apps/content-calendar.ts.
    path.resolve(moduleDir, `../../dist/apps/${app}/mcp-app.html`),
    // Local development fallback; never the sole package path.
    path.resolve(process.cwd(), `dist/apps/${app}/mcp-app.html`),
  ]);
}

async function readCalendarHtml(version: 'v1' | 'v2'): Promise<string> {
  for (const candidate of calendarHtmlCandidates(version)) {
    try {
      return await fs.readFile(candidate, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  throw new Error('calendar_bundle_missing');
}

function registerContentCalendarResource(
  server: McpServer,
  version: 'v1' | 'v2',
  uri: string,
  resourceMeta: ReturnType<typeof appUiMetadata>
): void {
  server.registerResource(
    uri,
    uri,
    {
      mimeType: RESOURCE_MIME_TYPE,
      description: 'Self-contained Social Neuron project content calendar.',
      _meta: resourceMeta,
    },
    async () => {
      try {
        const html = await readCalendarHtml(version);
        return {
          contents: [
            {
              uri,
              mimeType: RESOURCE_MIME_TYPE,
              text: html,
              _meta: resourceMeta,
            },
          ],
        };
      } catch {
        // Keep build paths and exception strings out of the user-visible iframe.
        const errorHtml = `<!DOCTYPE html>
<html><head><title>Content Calendar — unavailable</title></head>
<body style="font-family:sans-serif;padding:24px;color:#444;">
  <h2>Content Calendar app bundle missing</h2>
  <p>The interactive bundle is unavailable on this deployment. Please contact Social Neuron support.</p>
</body></html>`;
        return {
          contents: [
            {
              uri,
              mimeType: RESOURCE_MIME_TYPE,
              text: errorHtml,
              _meta: resourceMeta,
            },
          ],
        };
      }
    }
  );
}

function registerContentCalendarV1(server: McpServer, options?: AppUiOptions): void {
  const uri = studioResourceUri(CALENDAR_V1_URI);
  // Only the Studio page draws pictures, and only from our own storage.
  const mediaOrigin = studioViewsEnabled() ? readMediaPreviewResourceOrigin() : null;
  const resourceMeta = appUiMetadata(
    mediaOrigin ? { ...CALENDAR_CSP, resourceDomains: [mediaOrigin] } : CALENDAR_CSP,
    options
  );
  server.registerTool(
    'open_content_calendar',
    {
      title: 'Content Calendar',
      // The Studio page has no filters and no slot finder, so it must not promise them.
      description: studioViewsEnabled()
        ? 'Open a project-scoped interactive calendar for the current week. Users can open a post, suggest a new time in chat for approval, and ask for a draft for a chosen day.'
        : 'Open a project-scoped interactive calendar for the current week. Users can filter, inspect, quick-create, suggest a slot, and reschedule pending posts with optimistic conflict protection.',
      inputSchema: {
        project_id: z
          .string()
          .uuid()
          .optional()
          .describe(
            "Brand/project ID. Defaults to the authenticated key's project or the account default."
          ),
        start_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe(
            "ISO date for the week start (YYYY-MM-DD); defaults to the current week's Monday."
          ),
      },
      outputSchema: {
        start_date: z.string(),
        project_id: z.string(),
        posts: z.array(
          studioViewsEnabled() ? StudioPostOutputSchema : LegacyRecentPostOutputSchema
        ),
        scopes: z.array(z.string()),
      },
      _meta: versionedStudioEnabled()
        ? viewReadMetadata(uri)
        : { 'ui/resourceUri': uri, ui: { resourceUri: uri } },
    },
    async ({ project_id, start_date }) => {
      const userScopes = getRequestScopes() ?? getAuthenticatedScopes();
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return toolError(
          'validation_error',
          projectResolution.error ?? 'An explicit project_id is required.'
        );
      }
      const resolvedProjectId = projectResolution.projectId;
      const fromDate = start_date ?? startOfCurrentWeekMonday();
      if (!isStrictIsoDate(fromDate)) {
        return {
          content: [{ type: 'text' as const, text: 'start_date must be a valid YYYY-MM-DD date.' }],
          isError: true,
        };
      }
      const { data: result, error } = await callEdgeFunction<{
        success: boolean;
        posts?: LegacyRecentPost[];
        error?: string;
      }>(
        'mcp-data',
        {
          action: 'scheduled-posts',
          start_date: `${fromDate}T00:00:00.000Z`,
          end_date: endOfWeek(fromDate),
          statuses: calendarStatuses,
          projectId: resolvedProjectId,
          project_id: resolvedProjectId,
          ...(mediaOrigin ? { include_media_key: true } : {}),
        },
        { timeoutMs: 15_000 }
      );

      if (error || !result?.success) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'The content calendar could not load posts. Please retry.',
            },
          ],
          isError: true,
        };
      }

      const rows = calendarRows(
        result.posts ?? [],
        resolvedProjectId,
        fromDate,
        endOfWeek(fromDate)
      );
      const posts = rows
        .map(legacyPublicRecentPost)
        .filter((post): post is LegacyRecentPost => post !== null);

      // Storage keys go to the page only: `_meta` is not part of what the model reads.
      const mediaKeys = Object.fromEntries(
        (mediaOrigin ? rows : []).flatMap(row => {
          const { id, media_key } = row as { id?: unknown; media_key?: unknown };
          return typeof id === 'string' && typeof media_key === 'string' ? [[id, media_key]] : [];
        })
      );

      const answer = (hide: <T>(value: T) => T) => ({
        structuredContent: {
          start_date: fromDate,
          project_id: resolvedProjectId,
          posts: hide(posts),
          scopes: userScopes,
        },
        ...(mediaOrigin ? { _meta: { media_keys: hide(mediaKeys) } } : {}),
        content: [
          {
            type: 'text' as const,
            text: `Loaded ${posts.length} calendar post${posts.length === 1 ? '' : 's'} from ${fromDate}.`,
          },
        ],
      });
      // One text the output scanner refuses would hide the whole week, so hide only that text.
      return studioViewsEnabled() ? hidingRefused(answer) : answer(value => value);
    }
  );

  registerContentCalendarResource(server, 'v1', uri, resourceMeta);
}

export function registerContentCalendarApp(server: McpServer, options?: AppUiOptions): void {
  // Studio is drawn from the v1 answer, so it wins when both switches are on.
  if (studioViewsEnabled() || !isCalendarPulseV2Enabled()) {
    registerContentCalendarV1(server, options);
    return;
  }
  const resourceMeta = appUiMetadata(CALENDAR_CSP, options);
  server.registerTool(
    'open_content_calendar',
    {
      title: 'Content Calendar',
      description:
        'Open a project-scoped calendar for one week of scheduled posts, grouped by day. Read-only: the view filters and inspects posts, and drafts reschedule or new-post requests into chat for review. It never schedules, moves or publishes a post. Hosts without the view get one text line per post.',
      inputSchema: {
        project_id: z
          .string()
          .uuid()
          .optional()
          .describe(
            "Brand/project ID. Defaults to the authenticated key's project or the account default."
          ),
        start_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe(
            "ISO date for the week start (YYYY-MM-DD); defaults to the current week's Monday."
          ),
      },
      outputSchema: {
        start_date: z.string(),
        project_id: z.string(),
        posts: z.array(RecentPostOutputSchema),
        // Set only when the requested week is empty: the earliest post in the next 90 days.
        next_post: z
          .object({
            scheduled_at: z.string(),
            platform: z.string(),
            platform_label: z.string(),
            week_start: z.string(),
          })
          .nullable(),
      },
      _meta: appToolMetadata(CALENDAR_V2_URI),
    },
    async ({ project_id, start_date }) => {
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return toolError(
          'validation_error',
          projectResolution.error ?? 'An explicit project_id is required.'
        );
      }
      const resolvedProjectId = projectResolution.projectId;
      const fromDate = start_date ?? startOfCurrentWeekMonday();
      if (!isStrictIsoDate(fromDate)) {
        return {
          content: [{ type: 'text' as const, text: 'start_date must be a valid YYYY-MM-DD date.' }],
          isError: true,
        };
      }
      const { data: result, error } = await callEdgeFunction<{
        success: boolean;
        posts?: RecentPost[];
        error?: string;
      }>(
        'mcp-data',
        {
          action: 'scheduled-posts',
          start_date: `${fromDate}T00:00:00.000Z`,
          end_date: endOfWeek(fromDate),
          statuses: calendarStatuses,
          projectId: resolvedProjectId,
          project_id: resolvedProjectId,
        },
        { timeoutMs: 15_000 }
      );

      if (error || !result?.success) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'The content calendar could not load posts. Please retry.',
            },
          ],
          isError: true,
        };
      }

      const posts = calendarRows(
        result.posts ?? [],
        resolvedProjectId,
        fromDate,
        endOfWeek(fromDate)
      )
        .map(publicRecentPost)
        .filter((post): post is RecentPost => post !== null);

      posts.sort(
        (a, b) =>
          Date.parse(a.scheduled_at ?? a.published_at ?? '') -
          Date.parse(b.scheduled_at ?? b.published_at ?? '')
      );

      // An empty week used to say only "no scheduled posts", even with a post two weeks out.
      // Best-effort: a failed look-ahead leaves the plain empty week.
      let nextPost: {
        scheduled_at: string;
        platform: string;
        platform_label: string;
        week_start: string;
      } | null = null;
      if (posts.length === 0) {
        try {
          const afterWeek = new Date(`${fromDate}T00:00:00.000Z`);
          afterWeek.setUTCDate(afterWeek.getUTCDate() + 7);
          const horizon = new Date(afterWeek);
          horizon.setUTCDate(horizon.getUTCDate() + LOOK_AHEAD_DAYS);
          const { data: ahead, error: aheadError } = await callEdgeFunction<{
            success: boolean;
            posts?: RecentPost[];
          }>(
            'mcp-data',
            {
              action: 'scheduled-posts',
              start_date: afterWeek.toISOString(),
              end_date: horizon.toISOString(),
              statuses: upcomingStatuses,
              projectId: resolvedProjectId,
              project_id: resolvedProjectId,
            },
            { timeoutMs: 5_000 }
          );
          if (!aheadError && ahead?.success) {
            const earliest = calendarRows(
              ahead.posts ?? [],
              resolvedProjectId,
              afterWeek.toISOString(),
              horizon.toISOString(),
              true
            )
              .map(publicRecentPost)
              .filter((post): post is RecentPost => post !== null)
              .filter(post => typeof post.scheduled_at === 'string')
              .sort((a, b) => Date.parse(a.scheduled_at!) - Date.parse(b.scheduled_at!))[0];
            const weekStart = earliest?.scheduled_at ? mondayOf(earliest.scheduled_at) : null;
            if (earliest?.scheduled_at && weekStart) {
              nextPost = {
                scheduled_at: earliest.scheduled_at,
                platform: earliest.platform,
                platform_label: earliest.platform_label,
                week_start: weekStart,
              };
            }
          }
        } catch {
          nextPost = null;
        }
      }

      const structuredContent = {
        start_date: fromDate,
        project_id: resolvedProjectId,
        posts,
        // No access list: nothing in the view depends on one, and the v1 editor enabled
        // its write controls from it. Without it a v1 page still open falls back to read-only.
        next_post: nextPost,
      };

      const lines = [
        `Loaded ${posts.length} calendar post${posts.length === 1 ? '' : 's'} for the week of ${fromDate} (times in UTC).`,
        ...posts.map(calendarPostLine),
      ];
      if (nextPost) {
        lines.push(
          `Nothing is scheduled this week. The next scheduled post is on ${utcStamp(nextPost.scheduled_at)} (${nextPost.platform_label}).`
        );
      }
      lines.push(
        'This view is read-only. To move or add a post, ask in chat so it goes through review and approval.'
      );

      return {
        structuredContent,
        content: [
          {
            type: 'text' as const,
            text: lines.join('\n'),
          },
        ],
      };
    }
  );

  registerContentCalendarResource(server, 'v2', CALENDAR_V2_URI, resourceMeta);
}
