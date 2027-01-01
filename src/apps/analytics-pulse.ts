import { toolError } from '../lib/tool-error.js';
import { hidingRefused } from './labels.js';
import {
  appFolders,
  studioViewsEnabled,
  studioResourceUri,
  versionedStudioEnabled,
} from './studio.js';
import { isCalendarPulseV2Enabled } from './calendar-pulse-flag.js';
import {
  appToolMetadata,
  viewReadMetadata,
  appUiMetadata,
  type AppUiOptions,
} from './ui-metadata.js';
import { platformLabel, realTitle, utcStamp } from './labels.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callEdgeFunction } from '../lib/edge-function.js';
import { publishedInWindow, type PublishedWindowReply } from '../lib/published-window.js';
import { resolveProjectStrict } from '../lib/supabase.js';

/** Posts listed on the card. Totals cover every post, listed or not. */
const LISTED_POSTS = 100;

const RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';

const ANALYTICS_V1_URI = 'ui://analytics-pulse/v1/mcp-app.html';
// v2: figures the platform did not report are null. The v1 page formats every figure
// as a number, so it must not be handed the v2 payload under the same address.
const ANALYTICS_V2_URI = 'ui://analytics-pulse/v2/mcp-app.html';
const ANALYTICS_CSP = {
  connectDomains: [] as string[],
  resourceDomains: [] as string[],
  frameDomains: [] as string[],
};

const PLATFORM_VALUES = [
  'youtube',
  'tiktok',
  'instagram',
  'twitter',
  'linkedin',
  'facebook',
  'threads',
  'bluesky',
] as const;

interface AnalyticsPost {
  platform: string;
  platform_label: string;
  title: string | null;
  // null = the platform reported no figure. It is never shown as 0.
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  engagement: number | null;
  engagement_rate: number | null;
  captured_at: string;
  published_at: string | null;
}

interface AnalyticsRow {
  id?: unknown;
  post_id?: unknown;
  platform?: unknown;
  captured_at?: unknown;
  posts?: unknown;
  [key: string]: unknown;
}

const metric = z.number().nullable();
const measuredMetric = z.number();

const AnalyticsPostOutputSchema = z.object({
  platform: z.string(),
  platform_label: z.string(),
  title: z.string().nullable(),
  views: metric,
  likes: metric,
  comments: metric,
  shares: metric,
  engagement: metric,
  engagement_rate: metric,
  captured_at: z.string(),
  published_at: z.string().nullable(),
});

const LegacySafeAnalyticsPostOutputSchema = z.object({
  platform: z.string(),
  platform_label: z.string(),
  title: z.string().nullable(),
  views: measuredMetric,
  likes: measuredMetric,
  comments: measuredMetric,
  shares: measuredMetric,
  engagement: measuredMetric,
  engagement_rate: measuredMetric,
  captured_at: z.string(),
  published_at: z.string().nullable(),
});

const PulseCoverageOutputSchema = z.object({
  posts: z.number(),
  measured_posts: z.number(),
  latest_captured_at: z.string().nullable(),
});

const PublishedCountSchema = z
  .number()
  .optional()
  .describe('All posts published in the period, with or without numbers.');

const PulseDashboardOutputSchema = z.object({
  project_id: z.string(),
  platform: z.string().nullable(),
  days: z.number(),
  summary: z.object({
    views: metric,
    engagement: metric,
    engagement_rate: metric,
    posts: z.number(),
    published: PublishedCountSchema,
  }),
  coverage: PulseCoverageOutputSchema,
  platform_totals: z.array(
    z.object({
      platform: z.string(),
      platform_label: z.string(),
      views: metric,
      engagement: metric,
      posts: z.number(),
      measured_posts: z.number(),
    })
  ),
  posts: z.array(AnalyticsPostOutputSchema),
});

const isMeasuredNumber = (value: number | null): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * The retired v1 Pulse view formats every figure with Intl.NumberFormat (turning null into 0)
 * and calls engagement_rate.toFixed() (throwing on null). Only payloads where every numeric
 * metric is a real finite non-negative number are safe to send in the flat v1-readable shape;
 * any payload containing null metrics is wrapped in the v2 envelope so open v1 clients refuse it.
 */
function isLegacyNumericCompatible(dashboard: {
  summary: {
    views: number | null;
    engagement: number | null;
    engagement_rate: number | null;
    posts: number;
  };
  platform_totals: Array<{
    views: number | null;
    engagement: number | null;
    posts: number;
  }>;
  posts: AnalyticsPost[];
}): boolean {
  return (
    isMeasuredNumber(dashboard.summary.views) &&
    isMeasuredNumber(dashboard.summary.engagement) &&
    isMeasuredNumber(dashboard.summary.engagement_rate) &&
    dashboard.platform_totals.every(
      item => isMeasuredNumber(item.views) && isMeasuredNumber(item.engagement)
    ) &&
    dashboard.posts.every(
      post =>
        isMeasuredNumber(post.views) &&
        isMeasuredNumber(post.likes) &&
        isMeasuredNumber(post.comments) &&
        isMeasuredNumber(post.shares) &&
        isMeasuredNumber(post.engagement) &&
        isMeasuredNumber(post.engagement_rate)
    )
  );
}

/** A missing, non-numeric or negative figure is unknown, not zero. */
export function finiteMetric(value: unknown): number | null {
  // Only numbers and numeric strings count: Number([]) is 0 and Number([7]) is 7.
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  // Number('   ') is 0, which would report an unknown figure as a real zero.
  if (typeof value === 'string' && value.trim() === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** Sum of the figures that exist; null when none do. */
function sumKnown(values: Array<number | null>): number | null {
  const known = values.filter((value): value is number => value !== null);
  return known.length > 0 ? known.reduce((total, value) => total + value, 0) : null;
}

function rate(engagement: number | null, views: number | null): number | null {
  if (engagement === null || views === null || views <= 0) return null;
  return Number(((engagement / views) * 100).toFixed(2));
}

function publicAnalyticsPost(value: unknown): AnalyticsPost | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const post =
    row.posts && typeof row.posts === 'object' ? (row.posts as Record<string, unknown>) : {};
  const platform =
    typeof row.platform === 'string'
      ? row.platform
      : typeof post.platform === 'string'
        ? post.platform
        : null;
  const capturedAt = typeof row.captured_at === 'string' ? row.captured_at : null;
  if (!platform || !capturedAt) return null;

  const views = finiteMetric(row.views);
  const likes = finiteMetric(row.likes);
  const comments = finiteMetric(row.comments);
  const shares = finiteMetric(row.shares);
  const engagement = sumKnown([likes, comments, shares]);

  return {
    platform,
    platform_label: platformLabel(platform),
    title: realTitle(post.title),
    views,
    likes,
    comments,
    shares,
    engagement,
    engagement_rate:
      likes === null || comments === null || shares === null ? null : rate(engagement, views),
    captured_at: capturedAt,
    published_at: typeof post.published_at === 'string' ? post.published_at : null,
  };
}

const compact = new Intl.NumberFormat('en-GB', { notation: 'compact', maximumFractionDigits: 1 });
const shown = (value: number | null, suffix = ''): string =>
  value === null ? 'unavailable' : `${compact.format(value)}${suffix}`;

/** Keep only the newest cumulative-metric snapshot for each post/platform. */
function latestAnalyticsRows(values: unknown[]): AnalyticsRow[] {
  const rows = values
    .filter((value): value is AnalyticsRow => Boolean(value) && typeof value === 'object')
    .sort((a, b) => String(b.captured_at ?? '').localeCompare(String(a.captured_at ?? '')));
  const seen = new Set<string>();
  const latest: AnalyticsRow[] = [];
  for (const row of rows) {
    if (typeof row.post_id !== 'string' || typeof row.platform !== 'string') continue;
    const key = `${row.post_id}:${row.platform.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    latest.push(row);
  }
  return latest;
}

// Keep numeric counter placeholders for Studio, with explicit coverage and nullable rates.
const METRICS = ['views', 'likes', 'comments', 'shares'] as const;
type Metric = (typeof METRICS)[number];
type MissingCounts = Record<Metric, number>;
const emptyCounts = (): MissingCounts => ({ views: 0, likes: 0, comments: 0, shares: 0 });
const missingCount = z.number().int().nonnegative();
const MissingCountsSchema = z
  .object({
    views: missingCount,
    likes: missingCount,
    comments: missingCount,
    shares: missingCount,
  })
  .describe(
    'Posts with an unavailable figure, including rows beyond the displayed list. Treat affected totals as partial and do not quote an engagement rate when any count is positive.'
  );

function partialCoverageText(missing: MissingCounts, posts: number, views: number) {
  const missingKeys = METRICS.filter(key => missing[key] > 0);
  const disclosure = missingKeys.map(key => {
    const name = key[0].toUpperCase() + key.slice(1);
    return posts === 1
      ? name + ' unavailable.'
      : name + ' unavailable on ' + missing[key] + ' of ' + posts + ' posts.';
  });
  const viewTotal =
    missing.views === posts
      ? ''
      : ' totalling ' + views.toLocaleString('en-US') + (missing.views ? ' known views' : ' views');
  const engagement =
    missing.likes === posts && missing.comments === posts && missing.shares === posts
      ? 'Engagements unavailable.'
      : missingKeys.some(key => key !== 'views')
        ? 'Engagements are partial.'
        : '';
  return [
    'Analytics records for ' + posts + (posts === 1 ? ' post' : ' posts') + viewTotal + '.',
    ...disclosure,
    engagement,
    'Engagement rate unavailable.',
  ]
    .filter(Boolean)
    .join(' ');
}

interface LegacyAnalyticsPost {
  missing_metrics?: Metric[];
  platform: string;
  title: string | null;
  views: number;
  likes: number;
  comments: number;
  shares: number;
  engagement_rate: number | null;
  captured_at: string;
  published_at: string | null;
}

const LegacyAnalyticsPostOutputSchema = z.object({
  platform: z.string(),
  title: z.string().nullable(),
  views: z.number(),
  likes: z.number(),
  comments: z.number(),
  shares: z.number(),
  engagement_rate: z.number(),
  captured_at: z.string(),
  published_at: z.string().nullable(),
});

function legacyFiniteMetric(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function legacyPublicAnalyticsPost(
  value: unknown,
  withCoverage: boolean
): LegacyAnalyticsPost | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const post =
    row.posts && typeof row.posts === 'object' ? (row.posts as Record<string, unknown>) : {};
  const platform =
    typeof row.platform === 'string'
      ? row.platform
      : typeof post.platform === 'string'
        ? post.platform
        : null;
  const capturedAt = typeof row.captured_at === 'string' ? row.captured_at : null;
  if (!platform || !capturedAt) return null;

  const missing: Metric[] = [];
  const read = (key: Metric) => {
    if (!withCoverage) return legacyFiniteMetric(row[key]);
    const value = finiteMetric(row[key]);
    if (value === null) missing.push(key);
    return value ?? 0;
  };
  const views = read('views');
  const likes = read('likes');
  const comments = read('comments');
  const shares = read('shares');
  const engagement = likes + comments + shares;

  return {
    platform,
    title: typeof post.title === 'string' ? post.title : null,
    views,
    likes,
    comments,
    shares,
    ...(withCoverage ? { missing_metrics: missing } : {}),
    engagement_rate: missing.length ? null : (rate(engagement, views) ?? 0),
    captured_at: capturedAt,
    published_at: typeof post.published_at === 'string' ? post.published_at : null,
  };
}

function analyticsHtmlCandidates(version: 'v1' | 'v2'): string[] {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  // The Studio page stands in for v1 only: v2 has its own address and answer.
  const folders = version === 'v1' ? appFolders('analytics-pulse/v1') : ['analytics-pulse/v2'];
  return folders.flatMap(app => [
    path.join(moduleDir, `apps/${app}/mcp-app.html`),
    path.resolve(moduleDir, `../../dist/apps/${app}/mcp-app.html`),
    path.resolve(process.cwd(), `dist/apps/${app}/mcp-app.html`),
  ]);
}

async function readAnalyticsHtml(version: 'v1' | 'v2'): Promise<string> {
  for (const candidate of analyticsHtmlCandidates(version)) {
    try {
      return await fs.readFile(candidate, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  throw new Error('analytics_bundle_missing');
}

function registerAnalyticsPulseResource(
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
      description: 'Self-contained Social Neuron project analytics dashboard.',
      _meta: resourceMeta,
    },
    async () => {
      try {
        const html = await readAnalyticsHtml(version);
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
        return {
          contents: [
            {
              uri,
              mimeType: RESOURCE_MIME_TYPE,
              text: '<!doctype html><html><body><h2>Analytics Pulse unavailable</h2><p>The interactive bundle is unavailable on this deployment. Please contact Social Neuron support.</p></body></html>',
              _meta: resourceMeta,
            },
          ],
        };
      }
    }
  );
}

function registerAnalyticsPulseV1(
  server: McpServer,
  resourceMeta: ReturnType<typeof appUiMetadata>
): void {
  const uri = studioResourceUri(ANALYTICS_V1_URI);
  const withCoverage =
    studioViewsEnabled() && process.env.MCP_STUDIO_PULSE_COVERAGE_ENABLED === 'true';
  const coverageSchema = withCoverage
    ? { missing_metric_counts: MissingCountsSchema.optional() }
    : {};
  server.registerTool(
    'open_analytics_pulse',
    {
      title: 'Analytics Pulse',
      description:
        'Open a project-scoped performance dashboard for the posts published in a period: views, engagement, platform mix, and top posts, each with its latest numbers. Use it to review results visually before planning the next content cycle.',
      inputSchema: {
        project_id: z
          .string()
          .uuid()
          .optional()
          .describe(
            'Brand/project ID. May be omitted only when exactly one project is accessible.'
          ),
        platform: z.enum(PLATFORM_VALUES).optional().describe('Optional platform filter.'),
        days: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .describe('Counts posts published in the last N days. Defaults to 30.'),
        ...(withCoverage ? { response_format: z.enum(['text', 'json']).optional() } : {}),
      },
      outputSchema: {
        project_id: z.string(),
        platform: z.string().nullable(),
        days: z.number(),
        summary: z.object({
          views: z.number(),
          engagement: z.number(),
          engagement_rate: withCoverage ? metric : measuredMetric,
          posts: z.number().describe('Posts that have numbers; the totals cover these.'),
          ...coverageSchema,
          published: z
            .number()
            .optional()
            .describe('All posts published in the period, with or without numbers.'),
        }),
        platform_totals: z.array(
          z.object({
            platform: z.string(),
            views: z.number(),
            engagement: z.number(),
            posts: z.number(),
            ...coverageSchema,
          })
        ),
        posts: z.array(
          withCoverage
            ? LegacyAnalyticsPostOutputSchema.extend({
                engagement_rate: metric,
                missing_metrics: z
                  .array(z.enum(METRICS))
                  .optional()
                  .describe('These numeric zeros are placeholders for unreported metrics.'),
              })
            : LegacyAnalyticsPostOutputSchema
        ),
      },
      _meta: versionedStudioEnabled()
        ? viewReadMetadata(uri)
        : {
            'ui/resourceUri': uri,
            ui: { resourceUri: uri },
          },
    },
    async ({ project_id, platform, days, response_format }) => {
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return toolError(
          'validation_error',
          projectResolution.error ?? 'An explicit project_id is required.'
        );
      }
      const resolvedProjectId = projectResolution.projectId;
      const lookbackDays = days ?? 30;
      const { data: result, error } = await callEdgeFunction<
        PublishedWindowReply & { success: boolean; rows?: AnalyticsRow[] }
      >(
        'mcp-data',
        {
          action: 'analytics',
          projectId: resolvedProjectId,
          project_id: resolvedProjectId,
          days: lookbackDays,
          window: 'published',
          limit: 100,
          latestOnly: true,
          ...(platform ? { platform } : {}),
        },
        { timeoutMs: 15_000 }
      );

      if (error || !result?.success) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'The analytics dashboard could not load data. Please retry.',
            },
          ],
          isError: true,
        };
      }

      const posts = latestAnalyticsRows(publishedInWindow(result, lookbackDays))
        .map(row => legacyPublicAnalyticsPost(row, withCoverage))
        .filter((post): post is LegacyAnalyticsPost => post !== null)
        .sort((a, b) => b.views - a.views);
      const totals = new Map<
        string,
        {
          platform: string;
          views: number;
          engagement: number;
          posts: number;
          missing_metric_counts?: MissingCounts;
        }
      >();
      const missing = withCoverage ? emptyCounts() : undefined;
      let totalViews = 0;
      let totalEngagement = 0;
      for (const post of posts) {
        const engagement = post.likes + post.comments + post.shares;
        totalViews += post.views;
        totalEngagement += engagement;
        // #3307 step 2: lowercase — mixed platform casings aggregate as one.
        const plat = post.platform.toLowerCase();
        const aggregate = totals.get(plat) ?? {
          platform: plat,
          views: 0,
          engagement: 0,
          posts: 0,
          ...(withCoverage ? { missing_metric_counts: emptyCounts() } : {}),
        };
        if (missing && aggregate.missing_metric_counts && post.missing_metrics) {
          for (const key of post.missing_metrics) {
            missing[key]++;
            aggregate.missing_metric_counts[key]++;
          }
        }
        aggregate.views += post.views;
        aggregate.engagement += engagement;
        aggregate.posts += 1;
        totals.set(plat, aggregate);
      }

      const published = result.published_posts;
      const listed = posts.slice(0, LISTED_POSTS);
      const publication =
        withCoverage && published === undefined
          ? `Published total unknown for the last ${lookbackDays} days.`
          : `Posts published in the last ${lookbackDays} days: ${published ?? posts.length}.`;
      const description =
        withCoverage && posts.length === 0
          ? 'No analytics records returned.'
          : missing && METRICS.some(key => missing[key])
            ? partialCoverageText(missing, posts.length, totalViews)
            : `With numbers so far: ${posts.length}, totalling ${totalViews.toLocaleString('en-US')} views.`;
      const answer = (hide: <T>(value: T) => T) => {
        const structuredContent = {
          project_id: resolvedProjectId,
          platform: platform ?? null,
          days: lookbackDays,
          summary: {
            views: totalViews,
            engagement: totalEngagement,
            engagement_rate:
              missing && METRICS.some(key => missing[key])
                ? null
                : (rate(totalEngagement, totalViews) ?? 0),
            posts: posts.length,
            ...(missing ? { missing_metric_counts: missing } : {}),
            ...(published === undefined ? {} : { published }),
          },
          platform_totals: [...totals.values()].sort((a, b) => b.views - a.views),
          posts: hide(listed),
        };
        const text =
          withCoverage && response_format === 'json'
            ? JSON.stringify(structuredContent)
            : `${publication} ${description}`;
        return { structuredContent, content: [{ type: 'text' as const, text }] };
      };
      // One title the output scanner refuses would hide every result, so hide only that title.
      return studioViewsEnabled() ? hidingRefused(answer) : answer(value => value);
    }
  );

  registerAnalyticsPulseResource(server, 'v1', uri, resourceMeta);
}

export function registerAnalyticsPulseApp(server: McpServer, options?: AppUiOptions): void {
  const resourceMeta = appUiMetadata(ANALYTICS_CSP, options);
  // Studio is drawn from the v1 answer, so it wins when both switches are on.
  if (studioViewsEnabled() || !isCalendarPulseV2Enabled()) {
    registerAnalyticsPulseV1(server, resourceMeta);
    return;
  }
  server.registerTool(
    'open_analytics_pulse',
    {
      title: 'Analytics Pulse',
      description:
        'Open a project-scoped performance dashboard for the posts published in a period: views, engagement, platform mix, and top posts, each with its latest numbers. Use it to review results visually before planning the next content cycle. A figure the platform did not report is returned as null (unavailable), never as 0; coverage says how many posts were measured and how fresh the data is. Hosts without the view get a text summary with the top posts.',
      inputSchema: {
        project_id: z
          .string()
          .uuid()
          .optional()
          .describe(
            'Brand/project ID. May be omitted only when exactly one project is accessible.'
          ),
        platform: z.enum(PLATFORM_VALUES).optional().describe('Optional platform filter.'),
        days: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .describe('Counts posts published in the last N days. Defaults to 30.'),
      },
      outputSchema: {
        schema_version: z.literal(2).optional(),
        pulse: PulseDashboardOutputSchema.optional(),
        project_id: z.string().optional(),
        platform: z.string().nullable().optional(),
        days: z.number().optional(),
        summary: z
          .object({
            views: measuredMetric,
            engagement: measuredMetric,
            engagement_rate: measuredMetric,
            posts: z.number().describe('Posts that have numbers; the totals cover these.'),
            published: PublishedCountSchema,
          })
          .optional(),
        coverage: PulseCoverageOutputSchema.optional(),
        platform_totals: z
          .array(
            z.object({
              platform: z.string(),
              platform_label: z.string(),
              views: measuredMetric,
              engagement: measuredMetric,
              posts: z.number(),
              measured_posts: z.number(),
            })
          )
          .optional(),
        posts: z.array(LegacySafeAnalyticsPostOutputSchema).optional(),
      },
      _meta: appToolMetadata(ANALYTICS_V2_URI),
    },
    async ({ project_id, platform, days }) => {
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return toolError(
          'validation_error',
          projectResolution.error ?? 'An explicit project_id is required.'
        );
      }
      const resolvedProjectId = projectResolution.projectId;
      const lookbackDays = days ?? 30;
      const { data: result, error } = await callEdgeFunction<
        PublishedWindowReply & { success: boolean; rows?: AnalyticsRow[] }
      >(
        'mcp-data',
        {
          action: 'analytics',
          projectId: resolvedProjectId,
          project_id: resolvedProjectId,
          days: lookbackDays,
          window: 'published',
          // The table stores cumulative snapshots. Request a wider window and
          // deduplicate below so refresh frequency cannot inflate the totals.
          limit: 100,
          latestOnly: true,
          ...(platform ? { platform } : {}),
        },
        { timeoutMs: 15_000 }
      );

      if (error || !result?.success) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'The analytics dashboard could not load data. Please retry.',
            },
          ],
          isError: true,
        };
      }

      const posts = latestAnalyticsRows(publishedInWindow(result, lookbackDays))
        .map(publicAnalyticsPost)
        .filter((post): post is AnalyticsPost => post !== null)
        // Unmeasured posts sort last instead of sitting among real zeros.
        .sort((a, b) => (b.views ?? -1) - (a.views ?? -1));
      const totals = new Map<
        string,
        {
          platform: string;
          platform_label: string;
          views: number | null;
          engagement: number | null;
          posts: number;
          measured_posts: number;
        }
      >();
      for (const post of posts) {
        // #3307 step 2: lowercase — mixed platform casings aggregate as one.
        const plat = post.platform.toLowerCase();
        const aggregate = totals.get(plat) ?? {
          platform: plat,
          platform_label: platformLabel(plat),
          views: null,
          engagement: null,
          posts: 0,
          measured_posts: 0,
        };
        aggregate.views = sumKnown([aggregate.views, post.views]);
        aggregate.engagement = sumKnown([aggregate.engagement, post.engagement]);
        aggregate.posts += 1;
        if (post.views !== null) aggregate.measured_posts += 1;
        totals.set(plat, aggregate);
      }
      const totalViews = sumKnown(posts.map(post => post.views));
      // Include rows beyond the visible list when checking coverage.
      const partial = posts.some(
        post =>
          post.views === null ||
          post.likes === null ||
          post.comments === null ||
          post.shares === null
      );
      const totalEngagement = sumKnown(posts.map(post => post.engagement));
      const measuredPosts = posts.filter(post => post.views !== null).length;
      const latestCapturedAt =
        posts.map(post => post.captured_at).sort((a, b) => b.localeCompare(a))[0] ?? null;

      const published = result.published_posts;
      const publishedCount = published ?? posts.length;
      const dashboard = {
        project_id: resolvedProjectId,
        platform: platform ?? null,
        days: lookbackDays,
        summary: {
          views: totalViews,
          engagement: totalEngagement,
          engagement_rate: partial ? null : rate(totalEngagement, totalViews),
          posts: posts.length,
          ...(published === undefined ? {} : { published }),
        },
        coverage: {
          posts: posts.length,
          measured_posts: measuredPosts,
          latest_captured_at: latestCapturedAt,
        },
        platform_totals: [...totals.values()].sort((a, b) => (b.views ?? -1) - (a.views ?? -1)),
        posts: posts.slice(0, LISTED_POSTS),
      };
      const structuredContent = isLegacyNumericCompatible(dashboard)
        ? dashboard
        : { schema_version: 2 as const, pulse: dashboard };

      const summary = dashboard.summary;
      const lines = [
        `Posts published in the last ${lookbackDays} days${platform ? ` on ${platformLabel(platform)}` : ''}: ${published ?? posts.length}. ` +
          `${shown(summary.views)} views, ${shown(summary.engagement)} engagements, ` +
          `${shown(summary.engagement_rate, '%')} engagement rate.`,
        `Coverage: ${measuredPosts} of ${publishedCount} post${publishedCount === 1 ? '' : 's'} measured` +
          (latestCapturedAt ? `; data as of ${utcStamp(latestCapturedAt)}.` : '.'),
      ];
      if (posts.length > 0) {
        lines.push('Top posts:');
        posts.slice(0, 5).forEach((post, index) => {
          lines.push(
            `${index + 1}. ${post.platform_label} · ${post.title ?? 'Untitled post'} · ` +
              `${shown(post.views)} views · ${shown(post.engagement)} engagements · ` +
              `${shown(post.engagement_rate, '%')} rate`
          );
        });
      } else {
        lines.push(
          published
            ? 'These posts have no numbers yet. Refresh platform analytics, or check again later.'
            : 'No posts published in this period.'
        );
      }

      return {
        structuredContent,
        content: [{ type: 'text' as const, text: lines.join('\n') }],
      };
    }
  );

  registerAnalyticsPulseResource(server, 'v2', ANALYTICS_V2_URI, resourceMeta);
}
