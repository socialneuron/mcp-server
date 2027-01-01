import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getDefaultUserId, resolveProjectStrict } from '../lib/supabase.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { checkRateLimit } from '../lib/rate-limit.js';
import { toolError } from '../lib/tool-error.js';
import { MCP_VERSION } from '../lib/version.js';
import type {
  AnalyticsSummary,
  AnalyticsPost,
  AnalyticsMetric,
  ResponseEnvelope,
} from '../types/index.js';

const ANALYTICS_METRICS = ['views', 'likes', 'comments', 'shares'] as const;

// Sample mode is opt-in. Cap the complete tool result, including the duplicate
// structured payload. Host storage policies are independent of this size limit.
const SAMPLE_BYTES = 4096;
const SAMPLE_ROWS = 3;
const sampleUnavailable = () => ({
  isError: true as const,
  content: [
    {
      type: 'text' as const,
      text: 'Skip analytics. A small sample for this project is unavailable.',
    },
  ],
});

function asEnvelope<T>(data: T): ResponseEnvelope<T> {
  return {
    _meta: {
      version: MCP_VERSION,
      timestamp: new Date().toISOString(),
    },
    data,
  };
}

export function registerAnalyticsTools(server: McpServer): void {
  // ---------------------------------------------------------------------------
  // fetch_analytics
  // ---------------------------------------------------------------------------
  server.tool(
    'fetch_analytics',
    'Read stored project-scoped performance. Returns the latest cumulative snapshot per post selected by capture time (default 30 days), with capture/publication dates and missing-metric coverage. Totals are not growth during that window. Filter by platform or content_id. Refresh analytics only when authorized.',
    {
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
        .describe('Filter analytics to a specific platform.'),
      days: z
        .number()
        .min(1)
        .max(365)
        .optional()
        .describe(
          'Capture-time lookback in days (1-365), default 30. Selects cumulative snapshots, not posts published in the window or engagement earned during it.'
        ),
      content_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          'Filter to a specific content_history ID to see performance of one piece of content.'
        ),
      project_id: z
        .string()
        .uuid()
        .optional()
        .describe('Project ID. Defaults to the active project context.'),
      limit: z
        .number()
        .min(1)
        .max(100)
        .optional()
        .describe('Maximum number of posts to return. Defaults to 20.'),
      response_format: z
        .enum(['text', 'json', 'sample'])
        .optional()
        .describe(
          'Defaults to text. For First-Look, sample requires an explicit project_id and returns at most 3 stored posts in 4096 bytes. Long titles are omitted.'
        ),
    },
    async ({ platform, days, content_id, project_id, limit, response_format }) => {
      const format = response_format ?? 'text';
      const lookbackDays = days ?? 30;
      const sample = format === 'sample';
      if (sample && !project_id) return sampleUnavailable();
      const maxPosts = sample
        ? Math.min(Math.floor(limit ?? SAMPLE_ROWS), SAMPLE_ROWS)
        : (limit ?? 20);
      const projectResolution = await resolveProjectStrict(project_id);
      if (sample && projectResolution.projectId !== project_id) return sampleUnavailable();
      if (!projectResolution.projectId) {
        return {
          content: [
            {
              type: 'text' as const,
              text:
                projectResolution.error ??
                'A project_id is required to fetch analytics. Configure an explicit project or use an API key scoped to exactly one project.',
            },
          ],
          isError: true,
        };
      }
      const resolvedProjectId = projectResolution.projectId;
      const projectAutoResolvedNote = projectResolution.autoResolvedNote;

      // Route through mcp-data EF (works in cloud mode with API key)
      const { data: result, error: efError } = await callEdgeFunction<{
        success: boolean;
        rows: Array<{
          id: string;
          post_id: string;
          platform: string;
          views: number | null;
          likes: number | null;
          comments: number | null;
          shares: number | null;
          captured_at: string;
          posts?: {
            id: string;
            title: string | null;
            platform: string;
            published_at: string | null;
            content_id: string | null;
            content_history: { content_type: string | null; model_used: string | null } | null;
          };
        }>;
      }>('mcp-data', {
        action: 'analytics',
        platform,
        days: lookbackDays,
        // Fetch extra snapshots, then deduplicate to the requested post count.
        // The backend understands latestOnly after the paired application
        // deployment; older deployments safely ignore the hint.
        limit: sample ? maxPosts : Math.min(maxPosts * 5, 100),
        latestOnly: true,
        contentId: content_id,
        projectId: resolvedProjectId,
        project_id: resolvedProjectId,
      });

      if (sample && (efError || !result?.success || !Array.isArray(result.rows)))
        return sampleUnavailable();
      if (efError) {
        return {
          content: [{ type: 'text' as const, text: `Failed to fetch analytics: ${efError}` }],
          isError: true,
        };
      }

      // post_analytics stores cumulative snapshots. A post refreshed every day
      // must not count as a new post or have its lifetime views summed again.
      const snapshotRows = result?.rows ?? [];
      const seenSnapshots = new Set<string>();
      const rows = [...snapshotRows]
        .sort((a, b) => b.captured_at.localeCompare(a.captured_at))
        .filter(row => {
          const key = `${row.post_id}:${row.platform.toLowerCase()}`;
          if (seenSnapshots.has(key)) return false;
          seenSnapshots.add(key);
          return true;
        })
        .slice(0, maxPosts);

      // Aggregate
      let totalViews = 0;
      let totalEngagement = 0;
      const posts: AnalyticsPost[] = [];
      const missingMetricCounts: Record<AnalyticsMetric, number> = {
        views: 0,
        likes: 0,
        comments: 0,
        shares: 0,
      };

      for (const row of rows) {
        const views = row.views ?? 0;
        const engagement = (row.likes ?? 0) + (row.comments ?? 0) + (row.shares ?? 0);
        totalViews += views;
        totalEngagement += engagement;

        const missingMetrics = ANALYTICS_METRICS.filter(metric => row[metric] == null);
        for (const metric of missingMetrics) missingMetricCounts[metric] += 1;
        const post = row.posts;
        posts.push({
          id: row.post_id,
          platform: row.platform || post?.platform || 'unknown',
          title:
            sample && post?.title && Buffer.byteLength(post.title) > 96
              ? null
              : post?.title || null,
          views,
          engagement,
          // Preserve the historical fallback for existing consumers. New consumers
          // must use published_at for a publication cohort and captured_at for freshness.
          posted_at: post?.published_at || row.captured_at,
          captured_at: row.captured_at,
          published_at: post?.published_at || null,
          missing_metrics: missingMetrics,
          content_type: post?.content_history?.content_type ?? null,
          model_used: post?.content_history?.model_used ?? null,
        });
      }

      const summary: AnalyticsSummary = {
        platform: platform ?? null,
        totalViews,
        totalEngagement,
        postCount: posts.length,
        posts,
        measurement_basis: 'latest_cumulative_snapshots_by_capture_window',
        metric_coverage:
          posts.length === 0
            ? 'empty'
            : Object.values(missingMetricCounts).some(count => count > 0)
              ? 'partial'
              : 'complete',
        missing_metric_counts: missingMetricCounts,
        total_views_partial: missingMetricCounts.views > 0,
        total_engagement_partial: ['likes', 'comments', 'shares'].some(
          metric => missingMetricCounts[metric as AnalyticsMetric] > 0
        ),
      };

      if (!sample) return formatAnalytics(summary, lookbackDays, format, projectAutoResolvedNote);

      const response = formatAnalytics(summary, lookbackDays, 'text');
      response.content[0].text =
        'Stored sample only. Long titles omitted. Do not infer account-wide results.\n' +
        response.content[0].text;
      return Buffer.byteLength(JSON.stringify(response)) <= SAMPLE_BYTES
        ? response
        : sampleUnavailable();
    }
  );

  // ---------------------------------------------------------------------------
  // refresh_platform_analytics
  // ---------------------------------------------------------------------------
  server.tool(
    'refresh_platform_analytics',
    'Queue analytics refresh jobs for posts from the last 7 days in one project across its connected platforms. fetch_analytics reads the refreshed data once the jobs finish. Returns immediately — data updates asynchronously over the next 1-5 minutes.',
    {
      project_id: z
        .string()
        .uuid()
        .optional()
        .describe('Project ID. Defaults to the active project context.'),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async ({ project_id, response_format }) => {
      const format = response_format ?? 'text';
      const userId = await getDefaultUserId();
      const projectResolution = await resolveProjectStrict(project_id);
      const resolvedProjectId = projectResolution.projectId;
      const projectAutoResolvedNote = projectResolution.autoResolvedNote;
      if (!resolvedProjectId) {
        return {
          content: [
            {
              type: 'text' as const,
              text:
                projectResolution.error ??
                'A project_id is required to refresh analytics. Configure an explicit project or use an API key scoped to exactly one project.',
            },
          ],
          isError: true,
        };
      }

      const rateLimit = checkRateLimit('posting', `refresh_platform_analytics:${userId}`);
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
      const { data, error } = await callEdgeFunction('fetch-analytics', {
        userId,
        projectId: resolvedProjectId,
        project_id: resolvedProjectId,
      });

      if (error) {
        return {
          content: [{ type: 'text' as const, text: `Error refreshing analytics: ${error}` }],
          isError: true,
        };
      }

      const result = data as {
        success: boolean;
        postsProcessed: number;
        results: Array<{ postId: string; status: string }>;
      };

      if (!result?.success) {
        return {
          content: [{ type: 'text' as const, text: 'Analytics refresh failed.' }],
          isError: true,
        };
      }

      if (
        typeof result.postsProcessed !== 'number' ||
        !Number.isFinite(result.postsProcessed) ||
        !Array.isArray(result.results) ||
        !result.results.every(
          r =>
            r !== null &&
            typeof r === 'object' &&
            !Array.isArray(r) &&
            typeof (r as { status?: unknown }).status === 'string'
        )
      ) {
        return toolError(
          'upstream_error',
          'Analytics refresh response was incomplete (missing postsProcessed count or invalid results list).'
        );
      }

      const queued = (result.results ?? []).filter(r => r.status === 'queued').length;
      const errored = (result.results ?? []).filter(r => r.status === 'error').length;

      const lines = [
        `Analytics refresh triggered successfully.`,
        `  Posts processed: ${result.postsProcessed}`,
        `  Jobs queued: ${queued}`,
      ];
      if (errored > 0) {
        lines.push(`  Errors: ${errored}`);
      }
      if (projectAutoResolvedNote) {
        lines.push('', `Note: ${projectAutoResolvedNote}`);
      }

      const structuredContent = asEnvelope({
        success: true,
        postsProcessed: result.postsProcessed,
        queued,
        errored,
        projectId: resolvedProjectId ?? null,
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
      return { structuredContent, content: [{ type: 'text' as const, text: lines.join('\n') }] };
    }
  );
}

function formatAnalytics(
  summary: AnalyticsSummary,
  days: number,
  format: 'text' | 'json',
  projectAutoResolvedNote?: string
) {
  const structuredContent = asEnvelope({
    ...summary,
    days,
    ...(projectAutoResolvedNote ? { project_auto_resolved: projectAutoResolvedNote } : {}),
  });

  if (format === 'json') {
    return {
      structuredContent,
      content: [{ type: 'text' as const, text: JSON.stringify(structuredContent, null, 2) }],
    };
  }

  const partialNote = ' (partial; missing values are unknown)';
  const lines: string[] = [
    summary.postCount === 0
      ? `No analytics data found with captures in the last ${days} days${summary.platform ? ` on ${summary.platform}` : ''}. This is not evidence of zero performance.`
      : `Analytics Summary (captures in last ${days} days${summary.platform ? `, ${summary.platform}` : ''}):`,
    'Basis: latest cumulative snapshots selected by capture window; not engagement or view growth during the window.',
    'Publication cohorts must use published_at; legacy posted_at may fall back to capture time.',
    '',
    `  Total Views: ${summary.totalViews.toLocaleString()}${summary.total_views_partial ? partialNote : ''}`,
    `  Total Engagement: ${summary.totalEngagement.toLocaleString()}${summary.total_engagement_partial ? partialNote : ''}`,
    `  Posts Analyzed: ${summary.postCount}`,
    `  Metric coverage for returned posts: ${summary.metric_coverage ?? 'unknown'}`,
    `  Missing metrics: ${ANALYTICS_METRICS.map(
      metric => `${metric}=${summary.missing_metric_counts?.[metric] ?? 'unknown'}`
    ).join(', ')}`,
    '',
  ];

  if (summary.posts.length > 0) {
    lines.push('Top Posts:');
    // Sort by views descending
    const sorted = [...summary.posts].sort((a, b) => b.views - a.views);
    for (const post of sorted.slice(0, 10)) {
      const title = post.title || '(untitled)';
      const missing = post.missing_metrics ?? [];
      const views = missing.includes('views') ? 'unknown' : post.views.toLocaleString();
      const missingEngagement = missing.filter(metric => metric !== 'views').length;
      const engagement =
        missingEngagement === 3
          ? 'unknown engagement'
          : `${post.engagement} engagement${missingEngagement > 0 ? ' (partial)' : ''}`;
      let line = `  [${post.platform}] ${title} - ${views} views, ${engagement}`;
      line += `; captured: ${post.captured_at ?? 'unknown'}; published: ${post.published_at ?? 'unknown'}`;
      if (missing.length > 0) line += `; missing: ${missing.join(', ')}`;
      if (post.content_type || post.model_used) {
        const meta = [post.content_type, post.model_used].filter(Boolean).join(', ');
        line += ` (${meta})`;
      }
      lines.push(line);
    }
  }
  if (projectAutoResolvedNote) {
    lines.push('', `Note: ${projectAutoResolvedNote}`);
  }

  return {
    structuredContent,
    content: [{ type: 'text' as const, text: lines.join('\n') }],
  };
}
