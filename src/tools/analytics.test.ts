import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerAnalyticsTools } from './analytics.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { checkRateLimit } from '../lib/rate-limit.js';
import { getDefaultProjectId, getDefaultUserId } from '../lib/supabase.js';
import { MCP_VERSION } from '../lib/version.js';
import { z } from 'zod';
import { OUTPUT_SCHEMAS } from '../lib/tool-output-schemas.js';

const mockCallEdge = vi.mocked(callEdgeFunction);
const mockGetUserId = vi.mocked(getDefaultUserId);
const mockGetProjectId = vi.mocked(getDefaultProjectId);

describe('analytics tools', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerAnalyticsTools(server as any);
  });

  // =========================================================================
  // fetch_analytics
  // =========================================================================
  describe('fetch_analytics', () => {
    describe('First-Look sample', () => {
      const project_id = '7272cb8c-97c5-495b-80e3-2a585e6abcd2';
      const sample = { project_id, days: 30, response_format: 'sample' };
      const row = (i: number, title = 'Synthetic post') => ({
        id: 'capture-' + i,
        post_id: 'post-' + i,
        platform: 'youtube',
        views: i === 0 ? null : i - 1,
        likes: null,
        shares: null,
        comments: 0,
        captured_at: new Date(Date.UTC(2026, 9, 30 - i)).toISOString(),
        posts: { title, published_at: '2026-09-05T14:14:00.000Z' },
      });

      it('requires an explicit project before reading, even with a default', async () => {
        const result = await server.getHandler('fetch_analytics')!({ response_format: 'sample' });
        expect(result.isError).toBe(true);
        expect(mockCallEdge).not.toHaveBeenCalled();
      });

      it.each([undefined, 3, 100, 1])(
        'limits a sample with caller limit %s in both result formats',
        async limit => {
          mockCallEdge.mockResolvedValueOnce({
            data: { success: true, rows: [row(0, 'private'.repeat(5000)), row(1), row(2), row(3)] },
            error: null,
          });
          const result = await server.getHandler('fetch_analytics')!({ ...sample, limit });
          expect(mockCallEdge).toHaveBeenCalledOnce();
          expect(mockCallEdge).toHaveBeenCalledWith(
            'mcp-data',
            expect.objectContaining({
              project_id,
              projectId: project_id,
              action: 'analytics',
              latestOnly: true,
              days: 30,
              limit: limit === 1 ? 1 : 3,
            })
          );
          const encoded = JSON.stringify(result);
          expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(4096);
          expect(encoded).not.toContain('private');
          const data = result.structuredContent.data;
          expect(data.postCount).toBe(limit === 1 ? 1 : 3);
          expect(data.posts).toHaveLength(data.postCount);
          expect(data.posts[0].missing_metrics).toContain('views');
          expect(data.posts[0].title).toBeNull();
          expect(result.content[0].text).toContain('unknown views');
          expect(result.content[0].text).toMatch(/sample/i);
          if (limit !== 1) {
            expect(data.posts[1].missing_metrics).not.toContain('views');
            expect(result.content[0].text).toContain(' - 0 views');
          }
          expect(z.object(OUTPUT_SCHEMAS.fetch_analytics).parse(result.structuredContent)).toEqual(
            result.structuredContent
          );
        }
      );

      it('returns a small refusal for oversized metadata without echoing data', async () => {
        mockCallEdge.mockResolvedValueOnce({
          data: { success: true, rows: [{ ...row(0), post_id: 'private'.repeat(7000) }] },
          error: null,
        });
        const result = await server.getHandler('fetch_analytics')!(sample);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toBeUndefined();
        expect(JSON.stringify(result)).not.toContain('private');
        expect(result.content[0].text).toMatch(/skip/i);
      });

      it('does not send upstream diagnostics or switch to another read after an error', async () => {
        mockCallEdge.mockResolvedValueOnce({ data: null, error: 'sensitive'.repeat(700) });
        const result = await server.getHandler('fetch_analytics')!(sample);
        expect(result.isError).toBe(true);
        expect(mockCallEdge).toHaveBeenCalledOnce();
        expect(JSON.stringify(result)).not.toContain('sensitive');
      });

      it('preserves normal JSON output and the exact title outside sample mode', async () => {
        const title = '原'.repeat(3000);
        mockCallEdge.mockResolvedValueOnce({
          data: { success: true, rows: [row(0, title)] },
          error: null,
        });
        const result = await server.getHandler('fetch_analytics')!({
          ...sample,
          limit: 1,
          response_format: 'json',
        });
        expect(JSON.parse(result.content[0].text).data.posts[0].title).toBe(title);
      });
    });

    it('returns aggregated analytics from mcp-data response', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          rows: [
            {
              id: 'pa1',
              post_id: 'p1',
              platform: 'youtube',
              views: 1000,
              likes: 50,
              comments: 10,
              shares: 5,
              captured_at: '2026-02-01T12:00:00Z',
              posts: {
                id: 'p1',
                title: 'My Video',
                platform: 'youtube',
                published_at: '2026-01-30T10:00:00Z',
                content_history: { content_type: 'video', model_used: 'veo3-fast' },
              },
            },
            {
              id: 'pa2',
              post_id: 'p2',
              platform: 'instagram',
              views: 500,
              likes: 30,
              comments: 8,
              shares: 2,
              captured_at: '2026-02-02T15:00:00Z',
              posts: {
                id: 'p2',
                title: 'Reel Post',
                platform: 'instagram',
                published_at: '2026-02-01T09:00:00Z',
                content_history: null,
              },
            },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('fetch_analytics')!;
      const result = await handler({});

      const text = result.content[0].text;
      // totalViews = 1000 + 500 = 1500
      expect(text).toContain('1,500');
      // totalEngagement = (50+10+5) + (30+8+2) = 105
      expect(text).toContain('105');
      // Posts Analyzed: 2
      expect(text).toContain('Posts Analyzed: 2');
      // Should contain post titles
      expect(text).toContain('My Video');
      expect(text).toContain('Reel Post');
    });

    it('uses only the latest cumulative snapshot for each post and platform', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          rows: [
            {
              id: 'new',
              post_id: 'p1',
              platform: 'youtube',
              views: 100,
              likes: 10,
              comments: 2,
              shares: 1,
              captured_at: '2026-02-02T12:00:00Z',
            },
            {
              id: 'old',
              post_id: 'p1',
              platform: 'youtube',
              views: 40,
              likes: 4,
              comments: 1,
              shares: 0,
              captured_at: '2026-02-01T12:00:00Z',
            },
          ],
        },
        error: null,
      });

      const result = await server.getHandler('fetch_analytics')!({});
      const text = result.content[0].text;
      expect(text).toContain('Total Views: 100');
      expect(text).toContain('Total Engagement: 13');
      expect(text).toContain('Posts Analyzed: 1');
    });

    it('calls mcp-data with correct params', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, rows: [] },
        error: null,
      });

      const handler = server.getHandler('fetch_analytics')!;
      await handler({ platform: 'youtube', days: 7, limit: 10, content_id: 'c1' });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({
          action: 'analytics',
          platform: 'youtube',
          days: 7,
          limit: 50,
          latestOnly: true,
          contentId: 'c1',
        })
      );
    });

    it('returns empty message when no data', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, rows: [] },
        error: null,
      });

      const handler = server.getHandler('fetch_analytics')!;
      const result = await handler({ platform: 'tiktok' });

      expect(result.content[0].text).toContain('No analytics data found');
      expect(result.content[0].text).toContain('on tiktok');
    });

    it('aggregates correctly: totalViews = sum(views), totalEngagement = sum(likes+comments+shares)', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          rows: [
            {
              id: 'pa1',
              post_id: 'p1',
              platform: 'youtube',
              views: 100,
              likes: 10,
              comments: 2,
              shares: 1,
              captured_at: '2026-02-01T12:00:00Z',
              posts: {
                id: 'p1',
                title: 'A',
                platform: 'youtube',
                published_at: '2026-01-30T10:00:00Z',
                content_history: null,
              },
            },
            {
              id: 'pa2',
              post_id: 'p2',
              platform: 'youtube',
              views: 200,
              likes: 20,
              comments: 3,
              shares: null,
              captured_at: '2026-02-02T12:00:00Z',
              posts: {
                id: 'p2',
                title: 'B',
                platform: 'youtube',
                published_at: '2026-01-31T10:00:00Z',
                content_history: null,
              },
            },
            {
              id: 'pa3',
              post_id: 'p3',
              platform: 'youtube',
              views: null,
              likes: null,
              comments: null,
              shares: 5,
              captured_at: '2026-02-03T12:00:00Z',
              posts: {
                id: 'p3',
                title: 'C',
                platform: 'youtube',
                published_at: '2026-02-01T10:00:00Z',
                content_history: null,
              },
            },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('fetch_analytics')!;
      const result = await handler({});

      const text = result.content[0].text;
      // totalViews = 100 + 200 + 0 = 300
      expect(text).toContain('300');
      // totalEngagement = (10+2+1) + (20+3+0) + (0+0+5) = 41
      expect(text).toContain('41');
      // Posts Analyzed: 3
      expect(text).toContain('Posts Analyzed: 3');
    });

    it('returns JSON envelope when response_format=json', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          rows: [
            {
              id: 'pa1',
              post_id: 'p1',
              platform: 'youtube',
              views: 100,
              likes: 10,
              comments: 2,
              shares: 1,
              captured_at: '2026-02-01T12:00:00Z',
              posts: {
                id: 'p1',
                title: 'A',
                platform: 'youtube',
                published_at: '2026-01-30T10:00:00Z',
                content_history: null,
              },
            },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('fetch_analytics')!;
      const result = await handler({ response_format: 'json' });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBe(MCP_VERSION);
      expect(parsed.data.postCount).toBe(1);
      expect(parsed.data.totalViews).toBe(100);
    });

    it.each(['text', 'json'] as const)(
      'preserves snapshot dates and missing metrics in %s output',
      async response_format => {
        mockCallEdge.mockResolvedValueOnce({
          data: {
            success: true,
            rows: [
              {
                id: 'old',
                post_id: 'missing',
                platform: 'instagram',
                views: 900,
                likes: 90,
                comments: 9,
                shares: 9,
                captured_at: '2026-02-01T12:00:00Z',
              },
              {
                id: 'new',
                post_id: 'missing',
                platform: 'instagram',
                views: null,
                likes: 4,
                comments: null,
                shares: null,
                captured_at: '2026-02-03T12:00:00Z',
                posts: { id: 'missing', published_at: null },
              },
              {
                id: 'zero',
                post_id: 'zero',
                platform: 'instagram',
                views: 0,
                likes: 0,
                comments: 0,
                shares: 0,
                captured_at: '2026-02-02T12:00:00Z',
                posts: { id: 'zero', published_at: '2025-12-01T12:00:00Z' },
              },
            ],
          },
          error: null,
        });

        const result = await server.getHandler('fetch_analytics')!({ days: 30, response_format });
        const data = result.structuredContent.data;
        expect(data).toMatchObject({
          totalViews: 0,
          totalEngagement: 4,
          postCount: 2,
          measurement_basis: 'latest_cumulative_snapshots_by_capture_window',
          metric_coverage: 'partial',
          missing_metric_counts: { views: 1, likes: 0, comments: 1, shares: 1 },
          total_views_partial: true,
          total_engagement_partial: true,
        });
        expect(data.posts[0]).toMatchObject({
          id: 'missing',
          views: 0,
          engagement: 4,
          posted_at: '2026-02-03T12:00:00Z',
          captured_at: '2026-02-03T12:00:00Z',
          published_at: null,
          missing_metrics: ['views', 'comments', 'shares'],
        });
        expect(data.posts[1]).toMatchObject({
          id: 'zero',
          views: 0,
          engagement: 0,
          captured_at: '2026-02-02T12:00:00Z',
          published_at: '2025-12-01T12:00:00Z',
          missing_metrics: [],
        });
        // Schema parsing must retain the new evidence fields rather than strip them.
        const validated = z.object(OUTPUT_SCHEMAS.fetch_analytics).parse(result.structuredContent);
        expect(validated).toEqual(result.structuredContent);
        if (response_format === 'json') {
          expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
        } else {
          const text = result.content[0].text;
          expect(text).toContain('not engagement or view growth during the window');
          expect(text).toContain('partial; missing values are unknown');
          expect(text).toContain('unknown views');
          expect(text).toContain('4 engagement (partial)');
          expect(text).toContain('captured: 2026-02-03T12:00:00Z; published: unknown');
          expect(text).toContain('Missing metrics: views=1, likes=0, comments=1, shares=1');
        }
        expect(mockCallEdge).toHaveBeenCalledTimes(1);
        expect(mockCallEdge).toHaveBeenCalledWith('mcp-data', expect.any(Object));
      }
    );

    it.each(['text', 'json'] as const)(
      'marks empty %s results as missing evidence rather than measured zero',
      async response_format => {
        mockCallEdge.mockResolvedValueOnce({
          data: { success: true, rows: [] },
          error: null,
        });
        const result = await server.getHandler('fetch_analytics')!({ response_format });
        expect(result.structuredContent.data).toMatchObject({
          totalViews: 0,
          totalEngagement: 0,
          postCount: 0,
          measurement_basis: 'latest_cumulative_snapshots_by_capture_window',
          metric_coverage: 'empty',
          missing_metric_counts: { views: 0, likes: 0, comments: 0, shares: 0 },
        });
        const validated = z.object(OUTPUT_SCHEMAS.fetch_analytics).parse(result.structuredContent);
        expect(validated).toEqual(result.structuredContent);
        if (response_format === 'text') {
          expect(result.content[0].text).toContain('No analytics data found');
          expect(result.content[0].text).toContain('not evidence of zero performance');
          expect(result.content[0].text).toContain(
            'not engagement or view growth during the window'
          );
        } else {
          expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
        }
      }
    );

    it('handles EF error', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Gateway timeout',
      });

      const handler = server.getHandler('fetch_analytics')!;
      const result = await handler({});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Failed to fetch analytics');
    });

    it('fails closed without an explicit or sole project', async () => {
      mockGetProjectId.mockResolvedValueOnce(null);

      const result = await server.getHandler('fetch_analytics')!({});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('project_id is required');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // refresh_platform_analytics
  // =========================================================================
  describe('refresh_platform_analytics', () => {
    beforeEach(() => {
      mockGetUserId.mockResolvedValue('test-user-id');
    });

    it('calls fetch-analytics and reports queued count', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          postsProcessed: 5,
          results: [
            { postId: 'p1', status: 'queued' },
            { postId: 'p2', status: 'queued' },
            { postId: 'p3', status: 'queued' },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('refresh_platform_analytics')!;
      const result = await handler({});

      expect(mockCallEdge).toHaveBeenCalledWith('fetch-analytics', {
        userId: 'test-user-id',
        projectId: 'test-project-id',
        project_id: 'test-project-id',
      });
      const text = result.content[0].text;
      expect(text).toContain('Analytics refresh triggered successfully');
      expect(text).toContain('Posts processed: 5');
      expect(text).toContain('Jobs queued: 3');
      expect(text).not.toContain('Errors');
    });

    it('reports errored count when present', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          postsProcessed: 4,
          results: [
            { postId: 'p1', status: 'queued' },
            { postId: 'p2', status: 'error' },
            { postId: 'p3', status: 'queued' },
            { postId: 'p4', status: 'error' },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('refresh_platform_analytics')!;
      const result = await handler({});

      const text = result.content[0].text;
      expect(text).toContain('Jobs queued: 2');
      expect(text).toContain('Errors: 2');
    });

    it('handles edge function error', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: 'Timeout' });

      const handler = server.getHandler('refresh_platform_analytics')!;
      const result = await handler({});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Error refreshing analytics');
    });

    it.each([
      ['bare success object', { success: true }],
      ['non-finite postsProcessed', { success: true, postsProcessed: Number.NaN, results: [] }],
      ['missing results with processed posts', { success: true, postsProcessed: 2 }],
      ['non-array results', { success: true, postsProcessed: 2, results: 'bad' }],
      ['null item in results', { success: true, postsProcessed: 1, results: [null] }],
      ['missing status in result item', { success: true, postsProcessed: 1, results: [{ postId: 'p1' }] }],
    ])('returns upstream_error without fabricating zero for %s', async (_label, payload) => {
      mockCallEdge.mockResolvedValueOnce({ data: payload, error: null });

      const handler = server.getHandler('refresh_platform_analytics')!;
      const result = await handler({});

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        error: {
          error_type: 'upstream_error',
          message:
            'Analytics refresh response was incomplete (missing postsProcessed count or invalid results list).',
        },
      });
      expect(result.content[0].text).toContain('upstream_error');
      expect(result.content[0].text).not.toMatch(/\b(undefined|NaN)\b/);
      expect(result.content[0].text).not.toContain('Posts processed: 0');
    });

    it('returns JSON envelope when response_format=json', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          postsProcessed: 3,
          results: [
            { postId: 'p1', status: 'queued' },
            { postId: 'p2', status: 'queued' },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('refresh_platform_analytics')!;
      const result = await handler({ response_format: 'json' });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBe(MCP_VERSION);
      expect(parsed.data.success).toBe(true);
      expect(parsed.data.postsProcessed).toBe(3);
      expect(parsed.data.queued).toBe(2);
      expect(parsed.data.projectId).toBe('test-project-id');
    });

    it('honors an explicit project_id', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, postsProcessed: 0, results: [] },
        error: null,
      });

      await server.getHandler('refresh_platform_analytics')!({ project_id: 'project-456' });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'fetch-analytics',
        expect.objectContaining({ projectId: 'project-456', project_id: 'project-456' })
      );
    });

    it('shares one user-scoped rate-limit bucket across distinct project_id values', async () => {
      mockCallEdge.mockResolvedValue({
        data: { success: true, postsProcessed: 0, results: [] },
        error: null,
      });

      const handler = server.getHandler('refresh_platform_analytics')!;
      await handler({ project_id: 'project-111' });
      await handler({ project_id: 'project-222' });

      expect(vi.mocked(checkRateLimit)).toHaveBeenNthCalledWith(
        1,
        'posting',
        'refresh_platform_analytics:test-user-id'
      );
      expect(vi.mocked(checkRateLimit)).toHaveBeenNthCalledWith(
        2,
        'posting',
        'refresh_platform_analytics:test-user-id'
      );
    });
  });
});
