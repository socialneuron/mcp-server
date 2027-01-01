import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callEdgeFunction } from '../lib/edge-function.js';
import { sanitizeError } from '../lib/sanitize-error.js';
import {
  detectAnomalies,
  hasNoBaseline,
  type Sensitivity,
  type MetricDataPoint,
} from '../lib/anomaly-detector.js';
import { latestSnapshots } from './analytics.js';
import { MCP_VERSION } from '../lib/version.js';
import type { ResponseEnvelope } from '../types/index.js';

function asEnvelope<T>(data: T): ResponseEnvelope<T> {
  return { _meta: { version: MCP_VERSION, timestamp: new Date().toISOString() }, data };
}

const PLATFORM_ENUM = z.enum([
  'youtube',
  'tiktok',
  'instagram',
  'twitter',
  'linkedin',
  'facebook',
  'threads',
  'bluesky',
]);

interface AnalyticsRow {
  post_id: string;
  platform: string;
  views: number | null;
  likes?: number | null;
  comments?: number | null;
  shares?: number | null;
  saves?: number | null;
  engagement?: number | null;
  captured_at: string;
}

function sumKnown(numbers: (number | null | undefined)[]): number | null {
  const measured = numbers.filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  return measured.length ? measured.reduce((a, b) => a + b, 0) : null;
}

function totals(rows: AnalyticsRow[]) {
  const counts = { views: 0, likes: 0, comments: 0, shares: 0, saves: 0 };
  const posts = rows.map(row => {
    for (const key of Object.keys(counts) as (keyof typeof counts)[]) {
      if (!Number.isFinite(row[key])) counts[key]++;
    }
    // Legacy aggregate-only rows include saves. They cannot establish core engagement.
    const engagement = sumKnown([row.likes, row.comments, row.shares]);
    const inclusive = ['likes', 'comments', 'shares', 'saves'].some(key => key in row)
      ? sumKnown([engagement, row.saves])
      : row.engagement;
    return { id: row.post_id, platform: row.platform, views: row.views, engagement, inclusive };
  });
  return {
    total_posts: new Set(rows.map(row => row.post_id)).size,
    total_views: sumKnown(posts.map(row => row.views)),
    total_engagement: sumKnown(posts.map(row => row.engagement)),
    engagement_including_saves: sumKnown(posts.map(row => row.inclusive)),
    missing_metric_counts: counts,
    total_views_partial: counts.views > 0,
    total_engagement_partial: counts.likes + counts.comments + counts.shares > 0,
  };
}

function trend(current: number | null, previous: number | null, incomplete: boolean) {
  if (incomplete || current === null || previous === null || previous === 0)
    return { direction: null, change_pct: null };
  const pct = (100 * (current - previous)) / previous;
  return {
    direction: pct > 5 ? 'up' : pct < -5 ? 'down' : 'flat',
    change_pct: Math.round(pct * 10) / 10,
  };
}

export function registerDigestTools(server: McpServer): void {
  // ---------------------------------------------------------------------------
  // generate_performance_digest
  // ---------------------------------------------------------------------------
  server.tool(
    'generate_performance_digest',
    'Generate a performance summary for a time period. Includes metrics, trends vs previous period, ' +
      'top/bottom performers, platform breakdown, and actionable recommendations. No AI call, no credit cost.',
    {
      project_id: z.string().uuid().optional().describe('Project ID (auto-detected if omitted)'),
      period: z.enum(['7d', '14d', '30d']).default('7d').describe('Time period to analyze'),
      include_recommendations: z.boolean().default(true),
      response_format: z.enum(['text', 'json']).optional(),
    },
    async ({ project_id, period, include_recommendations, response_format }) => {
      const format = response_format ?? 'text';

      try {
        const { data: result, error: efError } = await callEdgeFunction<{
          success: boolean;
          currentData: AnalyticsRow[];
          previousData: AnalyticsRow[];
        }>('mcp-data', {
          action: 'performance-digest',
          period,
          projectId: project_id,
        });

        if (efError) throw new Error(efError);

        if (
          !result ||
          result.success === false ||
          !Array.isArray(result.currentData) ||
          !Array.isArray(result.previousData)
        )
          throw new Error('Invalid analytics response');
        const currentData = latestSnapshots(result.currentData);
        const current = totals(currentData);
        const previous = totals(latestSnapshots(result.previousData));
        const {
          total_views: totalViews,
          total_engagement: totalEngagement,
          total_posts: totalPosts,
        } = current;
        const rate =
          totalViews &&
          totalEngagement !== null &&
          !current.total_views_partial &&
          !current.total_engagement_partial
            ? Math.round((totalEngagement / totalViews) * 10000) / 100
            : null;
        const trends = {
          views: trend(
            totalViews,
            previous.total_views,
            current.total_views_partial || previous.total_views_partial
          ),
          engagement: trend(
            totalEngagement,
            previous.total_engagement,
            current.total_engagement_partial || previous.total_engagement_partial
          ),
        };

        const byPlatform = new Map<string, AnalyticsRow[]>();
        const ranked = [];
        for (const row of currentData) {
          const rows = byPlatform.get(row.platform) ?? [];
          rows.push(row);
          byPlatform.set(row.platform, rows);
          if (row.views != null)
            ranked.push({
              id: row.post_id,
              platform: row.platform,
              title: null,
              views: row.views,
              engagement: sumKnown([row.likes, row.comments, row.shares]),
            });
        }
        ranked.sort((a, b) => b.views - a.views);
        const best = ranked[0] ?? null;
        const worst = ranked.at(-1) ?? null;
        const platformBreakdown = [...byPlatform].map(([platform, rows]) => {
          const stats = totals(rows);
          return {
            platform,
            posts: stats.total_posts,
            views: stats.total_views,
            engagement: stats.total_engagement,
            missing_metric_counts: stats.missing_metric_counts,
          };
        });

        const now = new Date();
        const currentStart = new Date(now.getTime() - parseInt(period, 10) * 86400000);
        const recommendations: string[] = [];
        if (
          include_recommendations &&
          rate !== null &&
          trends.views.change_pct !== null &&
          trends.engagement.change_pct !== null
        ) {
          if (rate < 2)
            recommendations.push('Try a question or poll and compare engagement on similar posts.');
          if (trends.views.change_pct < -10)
            recommendations.push('Compare the hooks and audiences of the two groups of posts.');
          if (best)
            recommendations.push('Review the top post and test its format on a similar topic.');
        }

        const digest = {
          period,
          period_start: currentStart.toISOString().split('T')[0],
          period_end: now.toISOString().split('T')[0],
          measurement_basis: 'latest_cumulative_snapshots_by_capture_window',
          engagement_formula: 'likes + comments + shares',
          metrics: {
            ...current,
            avg_engagement_rate: rate,
            best_performing: best,
            worst_performing: worst,
            platform_breakdown: platformBreakdown,
          },
          trends,
          recommendations,
          winning_patterns: { hook_types: [], content_formats: [], posting_times: [] },
        };

        if (format === 'json') {
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(asEnvelope(digest), null, 2) }],
          };
        }

        // Text format
        const lines: string[] = [];
        lines.push(`Performance Digest (${period})`);
        lines.push(`Period: ${digest.period_start} to ${digest.period_end}`);
        lines.push('='.repeat(40));
        lines.push(`Posts: ${totalPosts}`);
        const shown = (value: number | null) =>
          value === null ? 'unknown' : value.toLocaleString();
        const comparison = (pct: number | null) =>
          pct === null ? 'comparison unavailable' : `${pct}% vs previous captures`;
        lines.push(
          'Latest cumulative snapshots by capture date. Comparisons describe different captures, not growth earned in the period.'
        );
        lines.push(`Views: ${shown(totalViews)} (${comparison(trends.views.change_pct)})`);
        lines.push(
          `Engagement: ${shown(totalEngagement)} (likes + comments + shares, ${comparison(trends.engagement.change_pct)})`
        );
        lines.push(`Including saves: ${shown(current.engagement_including_saves)}`);
        lines.push(`Avg Engagement Rate: ${rate === null ? 'unavailable' : rate + '%'}`);
        if (!totalPosts) lines.push('No measured posts in this window.');
        if (Object.values(current.missing_metric_counts).some(Boolean))
          lines.push(
            'Partial totals. Missing counters: ' +
              Object.entries(current.missing_metric_counts)
                .map(([name, count]) => name + '=' + count)
                .join(', ')
          );

        if (best) {
          lines.push(
            `\nBest: ${best.id.slice(0, 8)}... (${best.platform}) — ${best.views.toLocaleString()} views`
          );
        }
        if (worst && totalPosts > 1) {
          lines.push(
            `Worst: ${worst.id.slice(0, 8)}... (${worst.platform}) — ${worst.views.toLocaleString()} views`
          );
        }

        if (platformBreakdown.length > 0) {
          lines.push('\nPlatform Breakdown:');
          for (const p of platformBreakdown) {
            lines.push(
              `  ${p.platform}: ${p.posts} posts, ${shown(p.views)} views, ${shown(p.engagement)} engagement`
            );
          }
        }

        if (recommendations.length > 0) {
          lines.push('\nRecommendations:');
          for (const r of recommendations) lines.push(`  • ${r}`);
        }

        return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
      } catch (err) {
        const message = sanitizeError(err);
        return {
          content: [{ type: 'text' as const, text: `Digest failed: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // ---------------------------------------------------------------------------
  // detect_anomalies
  // ---------------------------------------------------------------------------
  server.tool(
    'detect_anomalies',
    'Detect significant performance changes: spikes, drops, viral content, trend shifts. ' +
      'Compares current period against previous equal-length period. No AI call, no credit cost.',
    {
      project_id: z.string().uuid().optional().describe('Project ID (auto-detected if omitted)'),
      days: z.number().min(7).max(90).default(14).describe('Days to analyze'),
      sensitivity: z
        .enum(['low', 'medium', 'high'])
        .default('medium')
        .describe('Detection sensitivity: low=50%+, medium=30%+, high=15%+ changes'),
      platforms: z.array(PLATFORM_ENUM).optional().describe('Filter to specific platforms'),
      response_format: z.enum(['text', 'json']).optional(),
    },
    async ({ project_id, days, sensitivity, platforms, response_format }) => {
      const format = response_format ?? 'text';

      try {
        const { data: result, error: efError } = await callEdgeFunction<{
          success: boolean;
          currentData: AnalyticsRow[];
          previousData: AnalyticsRow[];
        }>('mcp-data', {
          action: 'detect-anomalies',
          days,
          platforms,
          projectId: project_id,
        });

        if (efError) throw new Error(efError);

        if (
          !result ||
          result.success === false ||
          !Array.isArray(result.currentData) ||
          !Array.isArray(result.previousData)
        )
          throw new Error('Invalid analytics response');
        // A missing observation is never a fall to zero. Only compare networks
        // with complete measurements in both periods, using the same formula.
        const incomplete = new Set<string>();
        function toMetricData(rows: AnalyticsRow[]): MetricDataPoint[] {
          return latestSnapshots(rows).flatMap(row => {
            const raw = ['likes', 'comments', 'shares'].some(key => key in row);
            const engagement = raw
              ? row.likes != null && row.comments != null && row.shares != null
                ? row.likes + row.comments + row.shares
                : null
              : row.engagement;
            if (row.views == null || engagement == null) {
              incomplete.add(row.platform);
              return [];
            }
            return [
              {
                date: row.captured_at.split('T')[0],
                platform: row.platform,
                views: row.views,
                engagement,
                posts: 1,
              },
            ];
          });
        }
        const currentMetrics = toMetricData(result.currentData);
        const previousMetrics = toMetricData(result.previousData);
        const currentPlatforms = new Set(currentMetrics.map(r => r.platform));
        const previousPlatforms = new Set(previousMetrics.map(r => r.platform));
        const comparable = (row: MetricDataPoint) =>
          !incomplete.has(row.platform) &&
          currentPlatforms.has(row.platform) &&
          previousPlatforms.has(row.platform);
        const anomalies = detectAnomalies(
          currentMetrics.filter(comparable),
          previousMetrics.filter(comparable),
          sensitivity as Sensitivity
        );

        const summary =
          anomalies.length === 0
            ? currentMetrics.length > 0 && hasNoBaseline(previousMetrics)
              ? `Nothing to compare yet: there are posts in the last ${days} days but none in the ${days} days before. Changes are reported once both periods have posts.`
              : !currentMetrics.some(comparable) &&
                  (result.currentData.length || result.previousData.length)
                ? 'Nothing to compare yet: no platform has complete readings in both periods.'
                : `No significant anomalies detected in the last ${days} days.`
            : `Found ${anomalies.length} anomal${anomalies.length === 1 ? 'y' : 'ies'} in the last ${days} days.`;

        const resultPayload = { anomalies, summary };

        if (format === 'json') {
          return {
            content: [
              { type: 'text' as const, text: JSON.stringify(asEnvelope(resultPayload), null, 2) },
            ],
          };
        }

        // Text format
        const lines: string[] = [];
        lines.push(`Anomaly Detection (${days} days, ${sensitivity} sensitivity)`);
        lines.push('='.repeat(40));
        lines.push(summary);

        if (anomalies.length > 0) {
          lines.push('');
          for (let i = 0; i < anomalies.length; i++) {
            const a = anomalies[i];
            const arrow = a.magnitude > 0 ? '↑' : '↓';
            const magnitudeStr =
              a.type === 'viral' ? `${a.magnitude}x average` : `${Math.abs(a.magnitude)}% change`;
            lines.push(`${i + 1}. [${a.type.toUpperCase()}] ${a.metric} on ${a.platform}`);
            lines.push(
              `   ${arrow} ${magnitudeStr} | Confidence: ${Math.round(a.confidence * 100)}%`
            );
            lines.push(`   → ${a.suggested_action}`);
          }
        }

        return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
      } catch (err) {
        const message = sanitizeError(err);
        return {
          content: [{ type: 'text' as const, text: `Anomaly detection failed: ${message}` }],
          isError: true,
        };
      }
    }
  );
}
