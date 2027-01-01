import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerDigestTools } from './digest.js';
import { callEdgeFunction } from '../lib/edge-function.js';

const mockCallEdge = vi.mocked(callEdgeFunction);

describe('digest tools', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerDigestTools(server as any);
  });

  // =========================================================================
  // generate_performance_digest
  // =========================================================================
  describe('generate_performance_digest', () => {
    const row = {
      post_id: 'p',
      platform: 'Twitter',
      views: 100,
      likes: 4,
      comments: 1,
      shares: 0,
      saves: 7,
      engagement: 12,
      captured_at: '2026-12-31T00:00:00Z',
    };
    const read = async (currentData: unknown[], previousData: unknown[] = []) => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, currentData, previousData },
        error: null,
      });
      return JSON.parse(
        (
          await server.getHandler('generate_performance_digest')!({
            period: '7d',
            response_format: 'json',
            include_recommendations: true,
          })
        ).content[0].text
      ).data;
    };
    it.each([true, false])(
      'deduplicates X by latest capture before either formula, reversed=%s',
      async reverse => {
        const rows = [
          { ...row, platform: 'X', views: 40, captured_at: '2026-12-30T00:00:00Z' },
          row,
        ];
        const digest = await read(reverse ? rows.reverse() : rows);
        expect(digest.metrics).toMatchObject({
          total_views: 100,
          total_engagement: 5,
          engagement_including_saves: 12,
          avg_engagement_rate: 5,
          platform_breakdown: [{ platform: 'twitter', views: 100 }],
        });
        expect(digest.trends.views.change_pct).toBeNull();
      }
    );
    it('reports incomplete counters and no invented rate or advice', async () => {
      const partial = { ...row, shares: null, saves: 0, engagement: 5 };
      const digest = await read([partial], [row]);
      expect(digest.metrics).toMatchObject({
        total_engagement: 5,
        avg_engagement_rate: null,
        missing_metric_counts: { shares: 1, saves: 0 },
      });
      expect(digest.trends.engagement.change_pct).toBeNull();
      expect(digest.recommendations).toEqual([]);
      expect(
        (await read([{ ...row, views: null, likes: null, comments: null, shares: null }])).metrics
      ).toMatchObject({ total_views: null, total_engagement: null, best_performing: null });
      expect(
        (await read([{ ...row, likes: 0, comments: 0, shares: 0 }])).metrics.avg_engagement_rate
      ).toBe(0);
    });
    it('never infers a trend from an empty or zero baseline', async () => {
      for (const baseline of [[], [{ ...row, views: 0 }]]) {
        const digest = await read([row], baseline);
        expect(digest.trends.views).toEqual({ direction: null, change_pct: null });
      }
      const empty = await read([]);
      expect(empty.metrics).toMatchObject({
        total_views: null,
        total_engagement: null,
        avg_engagement_rate: null,
      });
      expect(empty.recommendations).toEqual([]);
    });

    it('returns digest with metrics and trends', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          currentData: [
            {
              post_id: 'p1',
              platform: 'tiktok',
              views: 5000,
              engagement: 500,
              captured_at: new Date().toISOString(),
            },
            {
              post_id: 'p2',
              platform: 'tiktok',
              views: 3000,
              engagement: 200,
              captured_at: new Date().toISOString(),
            },
          ],
          previousData: [
            {
              post_id: 'p0',
              platform: 'tiktok',
              views: 2000,
              engagement: 100,
              captured_at: '2026-03-01T00:00:00Z',
            },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('generate_performance_digest')!;
      const result = await handler({ period: '7d' });
      const text = result.content[0].text;
      expect(text).toContain('Performance Digest');
      expect(text).toContain('Posts:');
      expect(text).toContain('Views:');
    });

    it('returns JSON format', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, currentData: [], previousData: [] },
        error: null,
      });

      const handler = server.getHandler('generate_performance_digest')!;
      const result = await handler({ period: '7d', response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBeDefined();
      expect(parsed.data.metrics).toBeDefined();
      expect(parsed.data.trends).toBeDefined();
    });

    it('includes recommendations with evidence in both windows', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, currentData: [row], previousData: [row] },
        error: null,
      });

      const handler = server.getHandler('generate_performance_digest')!;
      const result = await handler({
        period: '7d',
        include_recommendations: true,
        response_format: 'json',
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.recommendations.length).toBeGreaterThan(0);
    });

    it('omits recommendations when include_recommendations=false', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, currentData: [], previousData: [] },
        error: null,
      });

      const handler = server.getHandler('generate_performance_digest')!;
      const result = await handler({
        period: '7d',
        include_recommendations: false,
        response_format: 'json',
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.recommendations).toEqual([]);
    });

    it('identifies best and worst performing posts', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          currentData: [
            {
              post_id: 'best',
              platform: 'tiktok',
              views: 50000,
              engagement: 5000,
              captured_at: new Date().toISOString(),
            },
            {
              post_id: 'worst',
              platform: 'tiktok',
              views: 100,
              engagement: 5,
              captured_at: new Date().toISOString(),
            },
          ],
          previousData: [],
        },
        error: null,
      });

      const handler = server.getHandler('generate_performance_digest')!;
      const result = await handler({ period: '7d', response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.metrics.best_performing.id).toBe('best');
      expect(parsed.data.metrics.worst_performing.id).toBe('worst');
    });

    it('#3307 step 2: mixed platform casings aggregate as ONE platform', async () => {
      // Prod shape: 'instagram' rows (cron writer) and 'Instagram' rows
      // (publish-followup writer) coexist. Pre-fix they became two
      // platform_breakdown entries — halving each series and misfiring the
      // single-platform "diversify" recommendation.
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          currentData: [
            {
              post_id: 'p1',
              platform: 'Instagram',
              views: 1000,
              engagement: 100,
              captured_at: new Date().toISOString(),
            },
            {
              post_id: 'p2',
              platform: 'instagram',
              views: 500,
              engagement: 50,
              captured_at: new Date().toISOString(),
            },
          ],
          previousData: [],
        },
        error: null,
      });

      const handler = server.getHandler('generate_performance_digest')!;
      const result = await handler({ period: '7d', response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      const breakdown = parsed.data.metrics.platform_breakdown;
      expect(breakdown).toHaveLength(1);
      expect(breakdown[0].platform).toBe('instagram');
      expect(breakdown[0].views).toBe(1500);
      expect(breakdown[0].posts).toBe(2);
    });

    it('handles errors gracefully', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'connection refused',
      });

      const handler = server.getHandler('generate_performance_digest')!;
      const result = await handler({ period: '7d' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Digest failed');
    });

    it('calls mcp-data with correct action and period', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, currentData: [], previousData: [] },
        error: null,
      });

      const handler = server.getHandler('generate_performance_digest')!;
      await handler({ period: '30d' });
      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({
          action: 'performance-digest',
          period: '30d',
        })
      );
    });
  });

  // =========================================================================
  // detect_anomalies
  // =========================================================================
  describe('detect_anomalies', () => {
    it('does not infer drops from missing observations or incomplete counters', async () => {
      const prior = {
        post_id: 'old',
        platform: 'Twitter',
        views: 100,
        likes: 5,
        comments: 0,
        shares: 0,
        engagement: 5,
        captured_at: '2026-12-01T00:00:00Z',
      };
      for (const currentData of [
        [],
        [{ ...prior, platform: 'X', views: null, shares: null, engagement: 0 }],
      ]) {
        mockCallEdge.mockResolvedValueOnce({
          data: { success: true, currentData, previousData: [prior] },
          error: null,
        });
        const reply = await server.getHandler('detect_anomalies')!({
          days: 14,
          sensitivity: 'medium',
          response_format: 'json',
        });
        expect(JSON.parse(reply.content[0].text).data.anomalies).toEqual([]);
      }
    });

    it('says there is nothing to compare when only the current period has posts', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          currentData: [
            {
              post_id: 'p1',
              platform: 'instagram',
              views: 180,
              engagement: 12,
              captured_at: new Date().toISOString(),
            },
          ],
          previousData: [],
        },
        error: null,
      });

      const handler = server.getHandler('detect_anomalies')!;
      const result = await handler({ days: 14, sensitivity: 'medium' });
      const text = result.content[0].text;
      expect(text).toContain('Nothing to compare yet');
      expect(text).not.toContain('SPIKE');
      expect(text).not.toContain('Confidence: 100%');
    });

    it('keeps the plain no-anomaly line when neither period has posts', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, currentData: [], previousData: [] },
        error: null,
      });
      const handler = server.getHandler('detect_anomalies')!;
      const result = await handler({ days: 14, sensitivity: 'medium' });
      expect(result.content[0].text).toContain('No significant anomalies detected');
    });

    it('detects anomalies from post_analytics data', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          currentData: [
            {
              post_id: 'p1',
              platform: 'tiktok',
              views: 50000,
              engagement: 5000,
              captured_at: new Date().toISOString(),
            },
          ],
          previousData: [
            {
              post_id: 'p0',
              platform: 'tiktok',
              views: 2000,
              engagement: 200,
              captured_at: '2026-03-01T00:00:00Z',
            },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('detect_anomalies')!;
      const result = await handler({ days: 14, sensitivity: 'medium' });
      const text = result.content[0].text;
      expect(text).toContain('Anomaly Detection');
    });

    it('returns JSON format', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, currentData: [], previousData: [] },
        error: null,
      });

      const handler = server.getHandler('detect_anomalies')!;
      const result = await handler({
        days: 14,
        sensitivity: 'medium',
        response_format: 'json',
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBeDefined();
      expect(parsed.data.anomalies).toBeDefined();
      expect(parsed.data.summary).toBeDefined();
    });

    it('reports no anomalies when data is empty', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, currentData: [], previousData: [] },
        error: null,
      });

      const handler = server.getHandler('detect_anomalies')!;
      const result = await handler({ days: 14, sensitivity: 'medium' });
      expect(result.content[0].text).toContain('No significant anomalies');
    });

    it('handles errors gracefully', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'DB error',
      });

      const handler = server.getHandler('detect_anomalies')!;
      const result = await handler({ days: 14, sensitivity: 'medium' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Anomaly detection failed');
    });

    it('passes platforms filter to edge function', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, currentData: [], previousData: [] },
        error: null,
      });

      const handler = server.getHandler('detect_anomalies')!;
      await handler({ days: 14, sensitivity: 'medium', platforms: ['tiktok'] });
      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({
          action: 'detect-anomalies',
          days: 14,
          platforms: ['tiktok'],
        })
      );
    });
  });
});
