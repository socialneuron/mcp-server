import { toolError } from '../lib/tool-error.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { callEdgeFunction } from '../lib/edge-function.js';
import { sanitizeError } from '../lib/sanitize-error.js';
import { withNextStep } from '../lib/tool-error.js';

const SAVE_PLAN_NEXT_STEP =
  'if this plan came from plan_content_week it is already stored as a draft under its plan_id. Check with get_content_plan, and change it with update_content_plan instead of saving it again.';

/** A missing plan, with where a valid plan_id comes from. */
export function planNotFoundMessage(planId: string): string {
  return withNextStep(
    `No content plan found for plan_id=${planId}. It does not exist or belongs to another brand`,
    'use the plan_id returned by plan_content_week or save_content_plan, or list_plan_approvals to see plans awaiting approval.'
  );
}
import { resolveProjectStrict } from '../lib/supabase.js';
import { validateUrlForSSRF } from '../lib/ssrf.js';
import { extractUrlContent } from '../lib/urlExtraction.js';
import type { ToolProfile } from '../lib/tool-profile.js';
import type {
  ContentPlan,
  ContentPlanPost,
  IdeationContext,
  Platform,
  ResponseEnvelope,
} from '../types/index.js';
import { MCP_VERSION } from '../lib/version.js';
import { extractJsonArray } from '../lib/parse-utils.js';

function toRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function asEnvelope<T>(data: T): ResponseEnvelope<T> {
  return { _meta: { version: MCP_VERSION, timestamp: new Date().toISOString() }, data };
}

function tomorrowIsoDate(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return d.toISOString().split('T')[0];
}

function addDaysToIsoDate(dateStr: string, days: number): string {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + days);
  return d.toISOString().split('T')[0];
}

function formatPlanAsText(plan: ContentPlan): string {
  const lines: string[] = [];
  lines.push(`WEEKLY CONTENT PLAN: "${plan.topic}"`);
  lines.push(`Period: ${plan.start_date} to ${plan.end_date}`);
  lines.push(`Platforms: ${plan.platforms.join(', ')}`);
  lines.push(`Posts: ${plan.posts.length} | Estimated credits: ~${plan.estimated_credits}`);
  if (plan.plan_id) lines.push(`Plan ID: ${plan.plan_id}`);
  if (plan.source_url && plan.context_used?.source_used === false) {
    lines.push(
      `Source URL not used: ${plan.context_used.source_error ?? 'no content could be extracted from it.'}`
    );
  }
  if (plan.insights_applied?.has_historical_data) {
    lines.push('');
    lines.push('What the AI learned from your data:');
    if (plan.insights_applied.top_hooks.length > 0) {
      lines.push(`- Top hooks: ${plan.insights_applied.top_hooks.join(', ')}`);
    }
    const timing = plan.insights_applied.optimal_timing;
    if (timing) {
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      lines.push(
        `- Best posting time: ${days[timing.dayOfWeek] ?? timing.dayOfWeek} ${timing.hourOfDay}:00`
      );
    }
    lines.push(`- Recommended model: ${plan.insights_applied.recommended_model ?? 'N/A'}`);
    lines.push(`- Insights count: ${plan.insights_applied.insights_count}`);
  }
  lines.push('');

  const byDay = new Map<number, ContentPlanPost[]>();
  for (const post of plan.posts) {
    const day = post.day ?? 1;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day)!.push(post);
  }

  for (const [day, posts] of [...byDay.entries()].sort((a, b) => a[0] - b[0])) {
    const date = posts[0]?.date ?? '';
    lines.push(`--- Day ${day} (${date}) ---`);
    for (const post of posts) {
      lines.push(`  [${post.platform.toUpperCase()}] ${post.content_type}`);
      lines.push(`  Hook: ${post.hook}`);
      lines.push(`  Angle: ${post.angle}`);
      lines.push(
        `  Caption: ${post.caption.slice(0, 200)}${post.caption.length > 200 ? '...' : ''}`
      );
      if (post.title) lines.push(`  Title: ${post.title}`);
      if (post.visual_direction) lines.push(`  Visual: ${post.visual_direction}`);
      if (post.media_type) lines.push(`  Media: ${post.media_type}`);
      if (post.hashtags?.length) lines.push(`  Hashtags: ${post.hashtags.join(' ')}`);
      lines.push('');
    }
  }

  return lines.join('\n');
}

export function registerPlanningTools(server: McpServer, profile: ToolProfile = 'full'): void {
  server.tool(
    'plan_content_week',
    `Generate a full content plan with platform-specific drafts, hooks, angles, and optimal schedule times. Pass a topic${profile === 'openai-review' ? '' : ' or source_url'} — brand context and performance insights auto-load via project_id. Output feeds directly into quality_check_plan then schedule_content_plan. Costs ~5-15 credits depending on post count.`,
    {
      topic: z.string().describe('Main topic or content theme'),
      ...(profile === 'openai-review'
        ? {}
        : {
            source_url: z
              .string()
              .optional()
              .describe(
                "Article or product page URL to extract source material from. YouTube links are not supported; put the video's key points in topic instead."
              ),
          }),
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
      posts_per_day: z.number().min(1).max(5).default(1).describe('Posts per platform per day'),
      days: z.number().min(1).max(7).default(5).describe('Number of days to plan'),
      start_date: z.string().optional().describe('ISO date, defaults to tomorrow'),
      brand_voice: z.string().optional().describe('Override brand voice description'),
      project_id: z
        .string()
        .optional()
        .describe(
          'Project ID for brand/insights context and generation spend. Required when more than one project is accessible; omitted values auto-resolve only for a sole project.'
        ),
      response_format: z.enum(['text', 'json']).default('json'),
    },
    async ({
      topic,
      source_url: suppliedSourceUrl,
      platforms,
      posts_per_day,
      days,
      start_date,
      brand_voice,
      project_id,
      response_format,
    }) => {
      // Ignore undeclared input even when a caller bypasses schema parsing.
      const source_url = profile === 'openai-review' ? undefined : suppliedSourceUrl;
      const planId = randomUUID();
      const resolvedStartDate = start_date ?? tomorrowIsoDate();
      const endDate = addDaysToIsoDate(resolvedStartDate, days - 1);
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return {
          content: [
            {
              type: 'text' as const,
              text:
                projectResolution.error ??
                'A project_id is required for content-plan generation. Configure an explicit project or use an API key scoped to exactly one project.',
            },
          ],
          isError: true,
        };
      }
      const resolvedProjectId = projectResolution.projectId;

      try {
        // Step 1: Extract source content (non-fatal). sourceError records why a
        // source_url contributed nothing, so the result never implies it was used.
        let sourceContext = '';
        let sourceError: string | undefined;
        if (source_url) {
          try {
            const ssrf = await validateUrlForSSRF(source_url);
            if (ssrf.isValid) {
              // Shared extraction contract (lib/urlExtraction.ts) — same path
              // extract_url_content uses, including its refusal of YouTube links.
              const { content, error } = await extractUrlContent(source_url);
              if (content) {
                const parts = [
                  content.title,
                  content.description,
                  content.transcript ? content.transcript.slice(0, 2000) : '',
                  content.features?.length ? `Features:\n${content.features.join('\n')}` : '',
                  content.benefits?.length ? `Benefits:\n${content.benefits.join('\n')}` : '',
                  content.usp ?? '',
                ].filter(Boolean);
                sourceContext = parts.join('\n\n');
              }
              if (!sourceContext) {
                sourceError = error ?? 'No content could be extracted from source_url.';
              }
            } else {
              sourceError = `URL blocked: ${ssrf.error}`;
            }
          } catch (err) {
            // Non-fatal — continue without source context
            sourceError = sanitizeError(err);
          }
        }

        // Step 2: Load brand profile (non-fatal)
        let brandName = '';
        let brandContext = '';
        let ideationContext: IdeationContext | null = null;
        let loopSummary: Record<string, unknown> | null = null;
        if (!brand_voice) {
          try {
            const { data } = await callEdgeFunction<{
              success?: boolean;
              profile?: Record<string, unknown> | null;
            }>(
              'mcp-data',
              {
                action: 'brand-profile',
                ...(resolvedProjectId
                  ? { projectId: resolvedProjectId, project_id: resolvedProjectId }
                  : {}),
              },
              { timeoutMs: 15_000 }
            );

            const profile = data?.profile;
            if (profile) {
              const ctx = (profile.brand_context as Record<string, unknown> | undefined) ?? {};
              brandName = String(profile.brand_name ?? ctx.name ?? '');

              const voiceProfile = (ctx.voiceProfile as Record<string, unknown> | undefined) ?? {};
              const tone =
                Array.isArray(voiceProfile.tone) && voiceProfile.tone.length > 0
                  ? voiceProfile.tone.map(String).join(', ')
                  : String(profile.voice_tone ?? '');
              const targetAudience =
                (ctx.targetAudience as Record<string, unknown> | undefined) ?? undefined;
              const psycho =
                (targetAudience?.psychographics as Record<string, unknown> | undefined) ??
                undefined;
              const painPoints = Array.isArray(psycho?.painPoints)
                ? psycho.painPoints.map(String).join(', ')
                : '';
              const audience = painPoints || String(profile.audience ?? '');

              brandContext = [brandName, tone, audience].filter(Boolean).join(' — ');
            }
          } catch {
            // Non-fatal
          }
        }

        // Step 2b: Load feedback-loop context (non-fatal)
        if (resolvedProjectId) {
          try {
            const [{ data: ideationData }, { data: loopData }] = await Promise.all([
              callEdgeFunction<{ success?: boolean; context?: IdeationContext }>(
                'mcp-data',
                {
                  action: 'ideation-context',
                  projectId: resolvedProjectId,
                  project_id: resolvedProjectId,
                  days: 30,
                },
                { timeoutMs: 20_000 }
              ),
              callEdgeFunction<{ success?: boolean; summary?: Record<string, unknown> }>(
                'mcp-data',
                {
                  action: 'loop-summary',
                  projectId: resolvedProjectId,
                  project_id: resolvedProjectId,
                },
                { timeoutMs: 20_000 }
              ),
            ]);
            ideationContext = ideationData?.context ?? null;
            loopSummary = loopData?.summary ?? null;
          } catch {
            // Non-fatal
          }
        }

        // Step 3: Build prompt
        const promptParts = [
          `Generate a ${days}-day content plan for "${topic}" across platforms: ${platforms.join(', ')}.`,
          `${posts_per_day} post(s) per platform per day. Start date: ${resolvedStartDate}.`,
          sourceContext ? `\nSource material:\n${sourceContext}\n` : '',
          brandContext ? `Brand context: ${brandContext}` : '',
          brand_voice ? `Brand voice override: ${brand_voice}` : '',
          ideationContext?.promptInjection
            ? `Performance insights:\n${ideationContext.promptInjection.slice(0, 1500)}`
            : '',
          '',
          'For each post, return a JSON object with these fields:',
          '  id (format: "day{N}-{platform}-{index}", e.g. "day1-linkedin-1")',
          '  day (number, 1-' + days + ')',
          '  date (ISO date)',
          '  platform (lowercase)',
          '  content_type ("script", "caption", "blog", or "hook")',
          '  caption (full post text, platform-appropriate length)',
          '  title (for YouTube/LinkedIn articles)',
          '  hashtags (array of strings)',
          '  hook (attention-grabbing first line)',
          '  angle (unique perspective/approach)',
          '  visual_direction (what image/video should show)',
          '  media_type ("image", "video", "carousel", or "text-only")',
          '',
          'Return ONLY a JSON array of post objects. No surrounding text.',
        ];

        const prompt = promptParts.filter(Boolean).join('\n');

        // Step 4: Call AI
        const { data: aiData, error: aiError } = await callEdgeFunction<{
          text?: string;
          content?: string;
        }>(
          'social-neuron-ai',
          {
            type: 'generation',
            prompt,
            model: 'gemini-2.5-flash',
            responseFormat: 'json',
            // Structured-output flag: without it social-neuron-ai treats the
            // plan JSON as prose and runs the anti-slop gate over it, which
            // rejects valid plans (same root cause as create_storyboard,
            // found live 2026-07-15).
            config: { responseMimeType: 'application/json' },
            ...(resolvedProjectId
              ? { projectId: resolvedProjectId, project_id: resolvedProjectId }
              : {}),
          },
          { timeoutMs: 60_000 }
        );

        if (aiError || !aiData) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Plan generation failed: ${aiError ?? 'No response from AI'}`,
              },
            ],
            isError: true,
          };
        }

        // Step 5: Parse AI response
        const rawText = String(aiData.text ?? aiData.content ?? '');
        const postsArray = extractJsonArray(rawText);

        if (!postsArray) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `AI response could not be parsed as JSON.\n\nRaw output (first 1000 chars):\n${rawText.slice(0, 1000)}`,
              },
            ],
            isError: true,
          };
        }

        // Step 6: Build ContentPlan
        const posts: ContentPlanPost[] = postsArray.map((p: any) => ({
          id: String(p.id ?? ''),
          day: Number(p.day ?? 1),
          date: String(p.date ?? resolvedStartDate),
          platform: String(p.platform ?? '') as Platform,
          content_type: String(p.content_type ?? 'caption') as ContentPlanPost['content_type'],
          caption: String(p.caption ?? ''),
          title: p.title ? String(p.title) : undefined,
          hashtags: Array.isArray(p.hashtags) ? p.hashtags.map(String) : undefined,
          hook: String(p.hook ?? ''),
          angle: String(p.angle ?? ''),
          visual_direction: p.visual_direction ? String(p.visual_direction) : undefined,
          media_type: p.media_type
            ? (String(p.media_type) as ContentPlanPost['media_type'])
            : undefined,
        }));

        const insightsApplied: NonNullable<ContentPlan['insights_applied']> = {
          top_hooks: ideationContext?.topHooks?.slice(0, 3) ?? [],
          optimal_timing: ideationContext?.recommendedPostingTime
            ? {
                dayOfWeek: ideationContext.recommendedPostingTime.dayOfWeek,
                hourOfDay: ideationContext.recommendedPostingTime.hourOfDay,
                timezone: ideationContext.recommendedPostingTime.timezone,
              }
            : null,
          recommended_model: ideationContext?.recommendedModel ?? null,
          winning_patterns: ideationContext?.winningPatterns ?? {
            hookTypes: [],
            contentFormats: [],
            ctaStyles: [],
          },
          insights_count: ideationContext?.insightsCount ?? 0,
          has_historical_data: ideationContext?.hasHistoricalData ?? false,
        };

        const plan: ContentPlan = {
          plan_id: planId,
          generated_at: new Date().toISOString(),
          topic,
          source_url,
          brand_name: brandName || undefined,
          project_id: resolvedProjectId,
          start_date: resolvedStartDate,
          end_date: endDate,
          platforms: platforms as Platform[],
          estimated_credits: 15 + (source_url ? 5 : 0),
          posts,
          context_used: {
            ideation_context: toRecord(ideationContext),
            loop_summary: toRecord(loopSummary),
            project_id: resolvedProjectId,
            ...(source_url
              ? {
                  source_used: Boolean(sourceContext),
                  ...(sourceError ? { source_error: sourceError } : {}),
                }
              : {}),
          },
          insights_applied: insightsApplied,
        };

        // Step 7: Persist content plan when project context is available
        if (resolvedProjectId) {
          try {
            const { error: persistError } = await callEdgeFunction(
              'mcp-data',
              {
                action: 'save-content-plan',
                plan_id: planId,
                projectId: resolvedProjectId,
                project_id: resolvedProjectId,
                topic,
                plan_status: 'draft',
                plan_payload: plan,
                insights_applied: insightsApplied,
                source: 'mcp',
              },
              { timeoutMs: 10_000 }
            );
            if (persistError) {
              throw new Error(persistError);
            }
          } catch (persistErr) {
            const message = sanitizeError(persistErr);
            return {
              content: [{ type: 'text' as const, text: `Plan persistence failed: ${message}` }],
              isError: true,
            };
          }
        }

        const structuredContent = asEnvelope(plan);
        if (response_format === 'json') {
          return {
            structuredContent,
            content: [{ type: 'text' as const, text: JSON.stringify(structuredContent, null, 2) }],
            isError: false,
          };
        }

        return {
          structuredContent,
          content: [{ type: 'text' as const, text: formatPlanAsText(plan) }],
          isError: false,
        };
      } catch (err) {
        const message = sanitizeError(err);
        return {
          content: [{ type: 'text' as const, text: `Plan generation failed: ${message}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'save_content_plan',
    'Save a content plan to the database for team review, approval workflows, and scheduled publishing. Creates a plan_id you can reference in get_content_plan, update_content_plan, and schedule_content_plan.',
    {
      plan: z
        .object({
          topic: z.string(),
          posts: z.array(z.record(z.string(), z.unknown())),
        })
        .passthrough(),
      project_id: z.string().uuid().optional(),
      status: z.enum(['draft', 'in_review', 'approved', 'scheduled', 'completed']).default('draft'),
      response_format: z.enum(['text', 'json']).default('json'),
    },
    async ({ plan, project_id, status, response_format }) => {
      try {
        const normalizedStatus = status ?? 'draft';
        const explicitProjectId =
          project_id || (typeof plan.project_id === 'string' ? plan.project_id : undefined);
        const projectResolution = await resolveProjectStrict(explicitProjectId);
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

        const planId =
          typeof plan.plan_id === 'string' && plan.plan_id ? plan.plan_id : randomUUID();
        const payload: ContentPlan = {
          ...(plan as unknown as ContentPlan),
          plan_id: planId,
          project_id: resolvedProjectId,
        };

        const { error } = await callEdgeFunction(
          'mcp-data',
          {
            action: 'save-content-plan',
            plan_id: planId,
            projectId: resolvedProjectId,
            project_id: resolvedProjectId,
            topic: payload.topic || 'Untitled Plan',
            plan_status: normalizedStatus,
            plan_payload: payload,
            insights_applied: payload.insights_applied ?? null,
            source: 'mcp',
          },
          { timeoutMs: 10_000 }
        );

        if (error) {
          // `error` is already the sanitized, relayable string from
          // callEdgeFunction. Throwing it into the catch below would collapse a
          // refusal such as "PLAN_NOT_DRAFT: ..." to "An unexpected error occurred".
          return {
            content: [
              {
                type: 'text' as const,
                text: withNextStep(`Failed to save content plan: ${error}`, SAVE_PLAN_NEXT_STEP),
              },
            ],
            isError: true,
          };
        }

        const result = {
          plan_id: planId,
          project_id: resolvedProjectId,
          status: normalizedStatus,
        };

        if (response_format === 'json') {
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(asEnvelope(result), null, 2) }],
            isError: false,
          };
        }

        return {
          content: [
            { type: 'text' as const, text: `Saved content plan ${planId} (${normalizedStatus}).` },
          ],
          isError: false,
        };
      } catch (err) {
        const message = sanitizeError(err);
        return {
          content: [
            {
              type: 'text' as const,
              text: withNextStep(`Failed to save content plan: ${message}`, SAVE_PLAN_NEXT_STEP),
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'get_content_plan',
    'Load a persisted content plan by its UUID — returns the full plan including all posts, scheduling status, and approval state. Use to inspect a plan before update_content_plan or schedule_content_plan. plan_id comes from save_content_plan, plan_content_week (when persisted), or list_plan_approvals. For just the approval state, list_plan_approvals is cheaper.',
    {
      project_id: z.string().uuid().optional(),
      plan_id: z.string().uuid().describe('Persisted content plan ID'),
      response_format: z.enum(['text', 'json']).default('json'),
    },
    async ({ plan_id, project_id, response_format }) => {
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return toolError(
          'validation_error',
          projectResolution.error ?? 'An explicit project_id is required.'
        );
      }
      const resolvedProjectId = projectResolution.projectId;
      const { data: result, error } = await callEdgeFunction<{
        success: boolean;
        plan: {
          id: string;
          topic: string;
          status: string;
          plan_payload: ContentPlan;
          insights_applied: Record<string, unknown> | null;
          created_at: string;
          updated_at: string;
        } | null;
      }>(
        'mcp-data',
        { action: 'get-content-plan', projectId: resolvedProjectId, plan_id },
        { timeoutMs: 10_000 }
      );

      if (error) {
        return {
          content: [
            {
              type: 'text' as const,
              // Only the plan lookup's own not-found answers: another "… not
              // found" (a brand profile, a project) must not read as a bad plan_id.
              text: /^Not found \(HTTP 404\)|\bplan not found\b/i.test(error)
                ? planNotFoundMessage(plan_id)
                : `Failed to load content plan: ${error}`,
            },
          ],
          isError: true,
        };
      }

      const data = result?.plan;
      if (!data) {
        return {
          content: [{ type: 'text' as const, text: planNotFoundMessage(plan_id) }],
          isError: true,
        };
      }

      const payload = {
        plan_id: data.id,
        topic: data.topic,
        status: data.status,
        created_at: data.created_at,
        updated_at: data.updated_at,
        insights_applied: data.insights_applied,
        plan: data.plan_payload,
      };

      if (response_format === 'json') {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(asEnvelope(payload), null, 2) }],
          isError: false,
        };
      }

      const plan = data.plan_payload as ContentPlan;
      const lines = [
        `Content Plan ${data.id}`,
        `Topic: ${data.topic}`,
        `Status: ${data.status}`,
        `Posts: ${Array.isArray(plan?.posts) ? plan.posts.length : 0}`,
      ];
      return { content: [{ type: 'text' as const, text: lines.join('\n') }], isError: false };
    }
  );

  server.tool(
    'update_content_plan',
    'Edit individual posts in a persisted content plan — change caption, title, hashtags, hook, or angle. For revising drafts in a plan loaded with get_content_plan, before scheduling. Each post_updates entry must include post_id from the loaded plan; only the fields you pass get updated, others stay as-is. Does NOT trigger publishing; scheduling is a separate step (schedule_content_plan).',
    {
      project_id: z.string().uuid().optional(),
      plan_id: z.string().uuid(),
      post_updates: z
        .array(
          z.object({
            post_id: z.string(),
            caption: z.string().optional(),
            title: z.string().optional(),
            hashtags: z.array(z.string()).optional(),
            hook: z.string().optional(),
            angle: z.string().optional(),
            visual_direction: z.string().optional(),
            media_url: z.string().optional(),
            schedule_at: z.string().optional(),
            platform: z.string().optional(),
            status: z.enum(['approved', 'rejected', 'needs_edit']).optional(),
          })
        )
        .min(1),
      response_format: z.enum(['text', 'json']).default('json'),
    },
    async ({ plan_id, project_id, post_updates, response_format }) => {
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return toolError(
          'validation_error',
          projectResolution.error ?? 'An explicit project_id is required.'
        );
      }
      const resolvedProjectId = projectResolution.projectId;
      const { data: result, error } = await callEdgeFunction<{
        success: boolean;
        plan_id: string;
        status: string;
        updated_posts: number;
        submitted_updates?: number;
        unmatched_post_ids?: string[];
        error?: string;
      }>(
        'mcp-data',
        {
          action: 'update-content-plan',
          projectId: resolvedProjectId,
          plan_id,
          post_updates,
        },
        { timeoutMs: 10_000 }
      );

      if (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Failed to update content plan: ${error}`,
            },
          ],
          isError: true,
        };
      }

      if (!result?.success) {
        return {
          content: [{ type: 'text' as const, text: planNotFoundMessage(plan_id) }],
          isError: true,
        };
      }

      const payload = {
        plan_id,
        status: result.status,
        updated_posts: result.updated_posts,
        ...(result.unmatched_post_ids?.length
          ? { unmatched_post_ids: result.unmatched_post_ids }
          : {}),
      };

      if (response_format === 'json') {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(asEnvelope(payload), null, 2) }],
          isError: false,
        };
      }

      return {
        content: [
          {
            type: 'text' as const,
            text:
              `Updated ${result.updated_posts} of ${post_updates.length} submitted post update(s) in plan ${plan_id}.` +
              (result.unmatched_post_ids?.length
                ? ` Unmatched post ids: ${result.unmatched_post_ids.join(', ')}.`
                : ''),
          },
        ],
        isError: false,
      };
    }
  );

  server.tool(
    'submit_content_plan_for_approval',
    'Create pending approval items for each post in a plan and mark plan status as in_review.',
    {
      project_id: z.string().uuid().optional(),
      plan_id: z.string().uuid(),
      response_format: z.enum(['text', 'json']).default('json'),
    },
    async ({ plan_id, project_id, response_format }) => {
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return toolError(
          'validation_error',
          projectResolution.error ?? 'An explicit project_id is required.'
        );
      }
      const resolvedProjectId = projectResolution.projectId;
      const { data: result, error } = await callEdgeFunction<{
        success: boolean;
        plan_id: string;
        approvals_created: number;
        status: string;
        error?: string;
      }>(
        'mcp-data',
        { action: 'submit-plan-approval', projectId: resolvedProjectId, plan_id },
        { timeoutMs: 15_000 }
      );

      if (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Failed to submit plan for approval: ${error}`,
            },
          ],
          isError: true,
        };
      }

      if (!result?.success) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Failed to submit plan for approval.',
            },
          ],
          isError: true,
        };
      }

      const payload = {
        plan_id,
        approvals_created: result.approvals_created,
        status: 'in_review',
      };

      if (response_format === 'json') {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(asEnvelope(payload), null, 2) }],
          isError: false,
        };
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: `Submitted plan ${plan_id} for approval with ${payload.approvals_created} item(s).`,
          },
        ],
        isError: false,
      };
    }
  );
}
