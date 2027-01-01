import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { evaluateDraftQuality } from '../lib/draft-quality.js';
import { MCP_VERSION } from '../lib/version.js';
import type { ResponseEnvelope } from '../types/index.js';

function asEnvelope<T>(data: T): ResponseEnvelope<T> {
  return { _meta: { version: MCP_VERSION, timestamp: new Date().toISOString() }, data };
}

export function registerQualityTools(server: McpServer): void {
  server.tool(
    'quality_check',
    'Score a caption across seven criteria (0-5 each). Default pass 26/35. Verify claims separately.',
    {
      caption: z.string().max(20000).describe('Include hashtags intended for publication.'),
      title: z.string().max(1000).optional().describe('Post title (important for YouTube)'),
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
        .describe('Target platforms'),
      threshold: z
        .number()
        .min(0)
        .max(35)
        .default(26)
        .describe('Pass score out of 35. Default 26.'),
      brand_keyword: z
        .string()
        .optional()
        .describe(
          'Alignment defaults to 3. With keyword, +1 for mentions, -1 without second person.'
        ),
      brand_avoid_patterns: z.array(z.string()).optional(),
      custom_banned_terms: z.array(z.string()).optional(),
      recent_captions: z
        .array(z.string().max(5000))
        .max(50)
        .optional()
        .describe(
          'Up to 50 approved or published captions from 30 days. Empty scores neutral novelty. Omit for base rubric.'
        ),
      response_format: z.enum(['text', 'json']).default('text'),
    },
    async ({
      caption,
      title,
      platforms,
      threshold,
      brand_keyword,
      brand_avoid_patterns,
      custom_banned_terms,
      recent_captions,
      response_format,
    }) => {
      const result = evaluateDraftQuality({
        caption,
        title,
        platforms,
        threshold,
        brandKeyword: brand_keyword,
        brandAvoidPatterns: brand_avoid_patterns,
        customBannedTerms: custom_banned_terms,
        recentCaptions: recent_captions,
      });

      if (response_format === 'json') {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(asEnvelope(result), null, 2) }],
          isError: false,
        };
      }

      const lines: string[] = [];
      lines.push(
        `QUALITY SCORE: ${result.total}/${result.maxTotal} ${result.passed ? '[PASS]' : '[FAIL]'}`
      );
      lines.push('');
      for (const cat of result.categories) {
        lines.push(`  ${cat.name}: ${cat.score}/${cat.maxScore} — ${cat.detail}`);
      }
      if (result.blockers.length > 0) {
        lines.push('');
        lines.push('BLOCKERS:');
        for (const b of result.blockers) {
          lines.push(`  - ${b}`);
        }
      }
      lines.push('');
      lines.push(`Threshold: ${result.threshold}/${result.maxTotal}`);

      return { content: [{ type: 'text' as const, text: lines.join('\n') }], isError: false };
    }
  );

  server.tool(
    'quality_check_plan',
    'Score each planned post and report overall pass or fail.',
    {
      plan: z
        .object({
          posts: z.array(
            z.object({
              id: z.string(),
              caption: z.string().max(20000),
              title: z.string().max(1000).optional(),
              platform: z.string(),
            })
          ),
        })
        .passthrough()
        .describe('Content plan with posts array'),
      threshold: z
        .number()
        .min(0)
        .max(35)
        .default(26)
        .describe('Pass score out of 35. Default 26.'),
      response_format: z.enum(['text', 'json']).default('text'),
    },
    async ({ plan, threshold, response_format }) => {
      const postsWithQuality = plan.posts.map(post => {
        const result = evaluateDraftQuality({
          caption: post.caption,
          title: post.title,
          platforms: [post.platform],
          threshold,
        });
        return {
          ...post,
          quality: {
            score: result.total,
            max_score: result.maxTotal,
            passed: result.passed,
            blockers: result.blockers,
            evidenceNeeded: result.evidenceNeeded,
            categories: result.categories.map(c => ({
              name: c.name,
              score: c.score,
              max_score: c.maxScore,
            })),
          },
        };
      });

      const scores = postsWithQuality.map(p => p.quality.score);
      const passed = postsWithQuality.filter(p => p.quality.passed).length;
      const avgScore =
        scores.length > 0
          ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10
          : 0;

      const summary = {
        total_posts: plan.posts.length,
        passed,
        failed: plan.posts.length - passed,
        avg_score: avgScore,
      };

      if (response_format === 'json') {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(asEnvelope({ posts: postsWithQuality, summary }), null, 2),
            },
          ],
          isError: false,
        };
      }

      const lines: string[] = [];
      lines.push(`PLAN QUALITY: ${passed}/${plan.posts.length} passed (avg: ${avgScore}/35)`);
      lines.push('');
      for (const post of postsWithQuality) {
        const icon = post.quality.passed ? '[PASS]' : '[FAIL]';
        lines.push(`${icon} ${post.id} | ${post.platform} | ${post.quality.score}/35`);
        if (post.quality.blockers.length > 0) {
          for (const b of post.quality.blockers) {
            lines.push(`       - ${b}`);
          }
        }
        if (!post.quality.passed) {
          // A failed post with one blocker line gave no way to see where the
          // other points went. Show every category so the draft can be revised.
          lines.push(
            `       Scores: ${post.quality.categories.map(c => `${c.name} ${c.score}/${c.max_score}`).join(', ')}`
          );
          const weakest = [...post.quality.categories].sort(
            (a, b) => a.score / a.max_score - b.score / b.max_score
          )[0];
          if (weakest && !post.quality.evidenceNeeded) {
            lines.push(
              `       Revise ${weakest.name} first, then run quality_check on that post for the detail.`
            );
          }
        }
      }

      return { content: [{ type: 'text' as const, text: lines.join('\n') }], isError: false };
    }
  );
}
