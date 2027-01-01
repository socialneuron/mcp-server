import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerPipelineTools } from './pipeline.js';
import { getDefaultUserId, getDefaultProjectId, resolveProjectStrict } from '../lib/supabase.js';
import { callEdgeFunction } from '../lib/edge-function.js';

const mockGetUserId = vi.mocked(getDefaultUserId);
const mockGetProjectId = vi.mocked(getDefaultProjectId);
const mockResolveProjectStrict = vi.mocked(resolveProjectStrict);
const mockCallEdgeFunction = vi.mocked(callEdgeFunction);

describe('pipeline tools', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerPipelineTools(server as any);
    mockGetUserId.mockResolvedValue('test-user-id');
    mockGetProjectId.mockResolvedValue('test-project-id');
    mockResolveProjectStrict.mockImplementation(async explicitProjectId => {
      const projectId = explicitProjectId ?? (await mockGetProjectId());
      return projectId
        ? { projectId }
        : {
            error:
              'project_id is required. Configure an explicit project or use an API key scoped to exactly one project.',
          };
    });
  });

  // =========================================================================
  // check_pipeline_readiness
  // =========================================================================
  describe('check_pipeline_readiness', () => {
    it('checks timestamps even if the server reports stale or expired insights as fresh', async () => {
      const generated_at = new Date(Date.now() - 163 * 86400000).toISOString();
      for (const latest_insight of [
        { generated_at },
        { generated_at: new Date().toISOString(), expires_at: generated_at },
      ]) {
        mockCallEdgeFunction.mockResolvedValueOnce({
          data: {
            success: true,
            credits: 100,
            connected_platforms: [],
            missing_platforms: [],
            pending_approvals: 0,
            has_brand: true,
            latest_insight,
            insights_fresh: true,
            insight_age: 0,
          },
          error: null,
        });
        const data = JSON.parse(
          (
            await server.getHandler('check_pipeline_readiness')!({
              platforms: ['twitter'],
              estimated_posts: 1,
              response_format: 'json',
            })
          ).content[0].text
        ).data;
        expect(data.checks.insights_available).toMatchObject({
          fresh: false,
          count: 0,
          last_generated_at: latest_insight.generated_at,
        });
        expect(data.warnings.join(' ')).toContain(latest_insight.generated_at);
      }
    });

    it('fails closed before readiness lookup when project scope is ambiguous', async () => {
      mockResolveProjectStrict.mockResolvedValueOnce({
        error: 'project_id is required — your account has 2 projects.',
      });

      const result = await server.getHandler('check_pipeline_readiness')!({
        platforms: ['tiktok'],
        estimated_posts: 5,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('project_id is required');
      expect(mockCallEdgeFunction).not.toHaveBeenCalled();
    });

    it('returns ready when all checks pass', async () => {
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          credits: 500,
          estimated_cost: 25,
          connected_platforms: ['tiktok'],
          missing_platforms: [],
          has_brand: true,
          pending_approvals: 0,
          latest_insight: { id: 'i1', generated_at: new Date().toISOString() },
          insight_age: 1,
          insights_fresh: true,
        },
        error: null,
      } as any);

      const handler = server.getHandler('check_pipeline_readiness')!;
      const result = await handler({ platforms: ['tiktok'], estimated_posts: 5 });
      const text = result.content[0].text;
      expect(text).toContain('READY');
      expect(text).not.toContain('NOT READY');
    });

    it('describes waiting approvals without blaming earlier pipeline runs', async () => {
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          credits: 500,
          estimated_cost: 25,
          connected_platforms: ['tiktok'],
          missing_platforms: [],
          has_brand: true,
          pending_approvals: 2,
          latest_insight: { id: 'i1', generated_at: new Date().toISOString() },
          insight_age: 1,
          insights_fresh: true,
        },
        error: null,
      } as any);

      const handler = server.getHandler('check_pipeline_readiness')!;
      const text = (await handler({ platforms: ['tiktok'], estimated_posts: 5 })).content[0].text;
      expect(text).toContain('2 planned post(s) are waiting for approval');
      expect(text).not.toContain('previous runs');
    });

    it('returns not ready with insufficient credits', async () => {
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          credits: 5,
          estimated_cost: 25,
          connected_platforms: ['tiktok'],
          missing_platforms: [],
          has_brand: true,
          pending_approvals: 0,
          latest_insight: null,
          insight_age: null,
          insights_fresh: false,
        },
        error: null,
      } as any);

      const handler = server.getHandler('check_pipeline_readiness')!;
      const result = await handler({ platforms: ['tiktok'], estimated_posts: 5 });
      const text = result.content[0].text;
      expect(text).toContain('NOT READY');
      expect(text).toContain('Insufficient credits');
    });

    it('returns not ready with missing platform accounts', async () => {
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          credits: 500,
          estimated_cost: 25,
          connected_platforms: [],
          missing_platforms: ['tiktok', 'youtube'],
          has_brand: false,
          pending_approvals: 0,
          latest_insight: null,
          insight_age: null,
          insights_fresh: false,
        },
        error: null,
      } as any);

      const handler = server.getHandler('check_pipeline_readiness')!;
      const result = await handler({
        platforms: ['tiktok', 'youtube'],
        estimated_posts: 5,
      });
      const text = result.content[0].text;
      expect(text).toContain('NOT READY');
      expect(text).toContain('Missing connected accounts');
    });

    it('returns JSON format when requested', async () => {
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          credits: 500,
          estimated_cost: 25,
          connected_platforms: ['tiktok'],
          missing_platforms: [],
          has_brand: true,
          pending_approvals: 0,
          latest_insight: null,
          insight_age: null,
          insights_fresh: false,
        },
        error: null,
      } as any);

      const handler = server.getHandler('check_pipeline_readiness')!;
      const result = await handler({
        platforms: ['tiktok'],
        estimated_posts: 5,
        response_format: 'json',
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBeDefined();
      expect(parsed.data.checks).toBeDefined();
    });
  });

  // =========================================================================
  // run_content_pipeline
  // =========================================================================
  describe('run_content_pipeline', () => {
    it.each([0, 1, 15, 100])(
      'rejects cap %s before any downstream work, including dry runs',
      async max_credits => {
        for (const dry_run of [false, true]) {
          const result = await server.getHandler('run_content_pipeline')!({
            topic: 'Budget test',
            platforms: ['youtube'],
            max_credits,
            dry_run,
            schedule_confirmed: true,
          });
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toContain('pipeline_credit_limit_unsupported');
          expect(result.content[0].text).toContain(
            'Do not retry without max_credits unless the user explicitly approves uncapped spend.'
          );
          expect(result.structuredContent.error).toMatchObject({
            error_type: 'policy_block',
            reason: 'pipeline_credit_limit_unsupported',
          });
          expect(mockCallEdgeFunction).not.toHaveBeenCalled();
          expect(mockResolveProjectStrict).not.toHaveBeenCalled();
          expect(mockGetUserId).not.toHaveBeenCalled();
        }
      }
    );

    it.each([-1, Infinity, -Infinity, NaN, '15', null])(
      'rejects invalid cap %s in the registered schema',
      value => {
        const registration = server.tool.mock.calls.find(
          call => call[0] === 'run_content_pipeline'
        )!;
        expect(registration[2].max_credits.safeParse(value).success).toBe(false);
      }
    );

    it('fails closed before dry-run generation spend when project scope is ambiguous', async () => {
      mockResolveProjectStrict.mockResolvedValueOnce({
        error: 'project_id is required — your account has 2 projects.',
      });

      const result = await server.getHandler('run_content_pipeline')!({
        topic: 'AI tips',
        platforms: ['linkedin'],
        dry_run: true,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('project_id is required');
      expect(mockCallEdgeFunction).not.toHaveBeenCalled();
    });

    it('requires topic or source_url', async () => {
      const handler = server.getHandler('run_content_pipeline')!;
      const result = await handler({ platforms: ['tiktok'] });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Either topic or source_url is required');
    });

    it('aborts with insufficient credits', async () => {
      // Stage 0 preflight: connected-account routing check (must pass so the
      // budget-check failure below is what actually surfaces).
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [
            {
              id: 'tiktok-account-1',
              platform: 'TikTok',
              project_id: 'test-project-id',
              status: 'active',
            },
          ],
        },
        error: null,
      } as any);
      // budget-check call
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true, credits: 1 },
        error: null,
      } as any);

      const handler = server.getHandler('run_content_pipeline')!;
      const result = await handler({
        topic: 'AI tips',
        platforms: ['tiktok'],
        days: 5,
        posts_per_day: 1,
        approval_mode: 'auto',
        auto_approve_threshold: 28,
        dry_run: false,
        schedule_confirmed: true,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Insufficient credits');
    });

    it('fails closed before any credit spend when connected-account routing is ambiguous (F5, 2026-07-15)', async () => {
      // Stage 0 preflight: two active TikTok accounts for the project — ambiguous.
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [
            {
              id: 'tiktok-account-1',
              platform: 'TikTok',
              project_id: 'test-project-id',
              status: 'active',
            },
            {
              id: 'tiktok-account-2',
              platform: 'TikTok',
              project_id: 'test-project-id',
              status: 'active',
            },
          ],
        },
        error: null,
      } as any);

      const handler = server.getHandler('run_content_pipeline')!;
      const result = await handler({
        topic: 'AI tips',
        platforms: ['tiktok'],
        days: 5,
        posts_per_day: 1,
        approval_mode: 'auto',
        auto_approve_threshold: 28,
        dry_run: false,
        schedule_confirmed: true,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Cannot run publishing pipeline');
      expect(result.content[0].text).toContain('multiple active accounts');
      // Exactly one call — the routing preflight. Budget-check (which would
      // spend nothing itself, but gates the real spend in Stage 2) never ran.
      expect(mockCallEdgeFunction).toHaveBeenCalledTimes(1);
    });

    it('requires explicit confirmation before scheduling', async () => {
      const handler = server.getHandler('run_content_pipeline')!;
      const result = await handler({
        topic: 'AI tips',
        platforms: ['tiktok'],
        dry_run: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Scheduling requires explicit confirmation');
      expect(mockCallEdgeFunction).not.toHaveBeenCalled();
    });

    it('rejects scheduling when quality is skipped', async () => {
      const handler = server.getHandler('run_content_pipeline')!;
      const result = await handler({
        topic: 'AI tips',
        platforms: ['tiktok'],
        dry_run: false,
        schedule_confirmed: true,
        skip_stages: ['quality'],
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(
        'Scheduling cannot run when the quality stage is skipped'
      );
      expect(mockCallEdgeFunction).not.toHaveBeenCalled();
    });

    // A run that cannot be recorded must stop before the paid planning call.
    it.each([
      [
        'refuses',
        { data: { success: false, error: 'pipeline_unavailable: switched off' }, error: null },
        'pipeline_unavailable',
      ],
      ['errors', { data: null, error: 'Backend request failed (HTTP 500).' }, 'HTTP 500'],
    ])(
      'stops before the paid planning call when run creation %s',
      async (_label, createResult, expectedText) => {
        // budget-check
        mockCallEdgeFunction.mockResolvedValueOnce({
          data: { success: true, credits: 500 },
          error: null,
        } as any);
        // create pipeline run
        mockCallEdgeFunction.mockResolvedValueOnce(createResult as any);

        const result = await server.getHandler('run_content_pipeline')!({
          topic: 'AI tips',
          platforms: ['tiktok'],
          days: 1,
          posts_per_day: 1,
          dry_run: true,
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('Pipeline did not start');
        expect(result.content[0].text).toContain(expectedText);
        expect(result.content[0].text).toContain('Nothing was generated or charged');
        const calledFunctions = mockCallEdgeFunction.mock.calls.map(call => call[0]);
        expect(calledFunctions).not.toContain('social-neuron-ai');
        expect(mockCallEdgeFunction).toHaveBeenCalledTimes(2);
      }
    );

    it('runs full pipeline in dry_run mode', async () => {
      // budget-check
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true, credits: 500 },
        error: null,
      } as any);
      // create pipeline run
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true },
        error: null,
      } as any);
      // social-neuron-ai call
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          text: JSON.stringify([
            {
              id: 'day1-tiktok-1',
              day: 1,
              date: '2026-03-19',
              platform: 'tiktok',
              content_type: 'caption',
              caption:
                'How to use AI for content creation — a complete breakdown of the workflow you need to try',
              hook: 'Stop creating content manually',
              angle: 'Practical AI workflow',
              title: 'AI Content Tips',
            },
          ]),
        },
        error: null,
      } as any);
      // persist-plan
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true },
        error: null,
      } as any);
      // upsert-approvals (auto-approved)
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true },
        error: null,
      } as any);
      // update pipeline run (final)
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true },
        error: null,
      } as any);

      const handler = server.getHandler('run_content_pipeline')!;
      const result = await handler({
        topic: 'AI tips',
        platforms: ['tiktok'],
        days: 5,
        posts_per_day: 1,
        approval_mode: 'review_low_confidence',
        auto_approve_threshold: 28,
        dry_run: true,
        response_format: 'json',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.posts_generated).toBe(1);
      expect(parsed.data.dry_run).toBe(true);
      expect(parsed.data.stages_completed).toContain('planning');
      expect(parsed.data.stages_completed).toContain('quality_check');
      expect(parsed.data.stages_skipped).toContain('schedule');
    });

    it('assigns distinct ids when the generated plan repeats a post id', async () => {
      mockCallEdgeFunction.mockImplementation((fn: string) => {
        if (fn === 'social-neuron-ai') {
          return Promise.resolve({
            data: {
              text: JSON.stringify([
                {
                  id: 'repeated-id',
                  day: 1,
                  platform: 'tiktok',
                  content_type: 'caption',
                  caption: 'First generated post',
                  hook: 'First hook',
                  angle: 'First angle',
                },
                {
                  id: 'repeated-id',
                  day: 1,
                  platform: 'tiktok',
                  content_type: 'caption',
                  caption: 'Second generated post',
                  hook: 'Second hook',
                  angle: 'Second angle',
                },
              ]),
            },
            error: null,
          } as any);
        }
        return Promise.resolve({ data: { success: true, credits: 500 }, error: null } as any);
      });

      const result = await server.getHandler('run_content_pipeline')!({
        topic: 'AI tips',
        platforms: ['tiktok'],
        days: 1,
        posts_per_day: 2,
        approval_mode: 'auto',
        auto_approve_threshold: 1,
        dry_run: true,
        skip_stages: ['quality'],
        response_format: 'json',
      });

      const persistCall = mockCallEdgeFunction.mock.calls.find(
        call => call[0] === 'mcp-data' && (call[1] as any)?.plan_status === 'persist-plan'
      );
      const approvalCall = mockCallEdgeFunction.mock.calls.find(
        call => call[0] === 'mcp-data' && (call[1] as any)?.plan_status === 'upsert-approvals'
      );
      const persistedIds = ((persistCall?.[1] as any)?.plan_payload.posts ?? []).map(
        (post: { id: string }) => post.id
      );
      const approvalIds = ((approvalCall?.[1] as any)?.posts ?? []).map(
        (post: { post_id: string }) => post.post_id
      );

      expect(result.isError).toBeUndefined();
      expect(persistedIds).toHaveLength(2);
      expect(new Set(persistedIds).size).toBe(2);
      expect(approvalIds).toEqual(persistedIds);
    });

    it.each(['persist-plan', 'upsert-approvals'] as const)(
      'returns an error and skips scheduling when %s fails',
      async failedAction => {
        mockCallEdgeFunction.mockImplementation((fn: string, body: any) => {
          if (fn === 'mcp-data' && body?.action === 'connected-accounts') {
            return Promise.resolve({
              data: {
                success: true,
                accounts: [
                  {
                    id: 'tiktok-account-1',
                    platform: 'TikTok',
                    project_id: 'test-project-id',
                    status: 'active',
                  },
                ],
              },
              error: null,
            } as any);
          }
          if (fn === 'social-neuron-ai') {
            return Promise.resolve({
              data: {
                text: JSON.stringify([
                  {
                    id: 'post-1',
                    day: 1,
                    platform: 'tiktok',
                    content_type: 'caption',
                    caption:
                      'How to build a repeatable content workflow for your audience — save this practical framework and try it today!',
                    hook: 'Stop guessing what to post',
                    angle: 'Practical workflow',
                    title: 'A practical workflow',
                  },
                ]),
              },
              error: null,
            } as any);
          }
          if (fn === 'mcp-data' && body?.plan_status === failedAction) {
            return Promise.resolve({ data: null, error: `${failedAction} failed` } as any);
          }
          return Promise.resolve({ data: { success: true, credits: 500 }, error: null } as any);
        });

        const result = await server.getHandler('run_content_pipeline')!({
          topic: 'AI tips',
          platforms: ['tiktok'],
          days: 1,
          posts_per_day: 1,
          approval_mode: 'auto',
          auto_approve_threshold: 1,
          dry_run: false,
          schedule_confirmed: true,
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(
          failedAction === 'persist-plan'
            ? 'Plan persistence was rejected'
            : 'Approval queue persistence was rejected'
        );
        expect(mockCallEdgeFunction.mock.calls.some(call => call[0] === 'schedule-post')).toBe(
          false
        );
      }
    );

    it('fails gracefully when AI returns bad data', async () => {
      // Stage 0 preflight: connected-account routing check
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [
            {
              id: 'tiktok-account-1',
              platform: 'TikTok',
              project_id: 'test-project-id',
              status: 'active',
            },
          ],
        },
        error: null,
      } as any);
      // budget-check
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true, credits: 500 },
        error: null,
      } as any);
      // create pipeline run
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true },
        error: null,
      } as any);
      // social-neuron-ai returns error
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: null,
        error: 'AI unavailable',
      } as any);
      // update pipeline run (failure)
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true },
        error: null,
      } as any);

      const handler = server.getHandler('run_content_pipeline')!;
      const result = await handler({
        topic: 'AI tips',
        platforms: ['tiktok'],
        days: 5,
        posts_per_day: 1,
        approval_mode: 'auto',
        auto_approve_threshold: 28,
        dry_run: false,
        schedule_confirmed: true,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Planning failed');
    });

    it('skips quality when skip_stages includes quality', async () => {
      // budget-check
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true, credits: 500 },
        error: null,
      } as any);
      // create pipeline run
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true },
        error: null,
      } as any);
      // social-neuron-ai
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          text: JSON.stringify([
            {
              id: 'day1-tiktok-1',
              day: 1,
              platform: 'tiktok',
              content_type: 'caption',
              caption: 'Test post',
              hook: 'Test hook',
              angle: 'Test angle',
            },
          ]),
        },
        error: null,
      } as any);
      // persist-plan
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true },
        error: null,
      } as any);
      // upsert-approvals (auto-approved)
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true },
        error: null,
      } as any);
      // update pipeline run (final)
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true },
        error: null,
      } as any);

      const handler = server.getHandler('run_content_pipeline')!;
      const result = await handler({
        topic: 'AI tips',
        platforms: ['tiktok'],
        days: 5,
        posts_per_day: 1,
        approval_mode: 'auto',
        auto_approve_threshold: 28,
        dry_run: true,
        skip_stages: ['quality'],
        response_format: 'json',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.stages_skipped).toContain('quality_check');
      expect(parsed.data.posts_approved).toBe(1); // auto-approved when quality skipped
    });

    // Regression: schedule stage must call schedule-post with the EF's real contract —
    // a `platforms` ARRAY + camelCase keys. The prior bug sent singular `platform` +
    // snake_case media_url/scheduled_at, so every schedule call 400'd
    // ("At least one platform is required") and postsScheduled stayed 0.
    it('schedules approved posts with a platforms array + camelCase keys (not singular platform)', async () => {
      mockCallEdgeFunction.mockImplementation((fn: string, body: any) => {
        if (fn === 'mcp-data' && body?.action === 'connected-accounts') {
          return Promise.resolve({
            data: {
              success: true,
              accounts: [
                {
                  id: 'tiktok-account-1',
                  platform: 'TikTok',
                  project_id: 'test-project-id',
                  status: 'active',
                },
              ],
            },
            error: null,
          } as any);
        }
        if (fn === 'social-neuron-ai') {
          return Promise.resolve({
            data: {
              text: JSON.stringify([
                {
                  id: 'day1-tiktok-1',
                  day: 1,
                  date: '2026-03-19',
                  platform: 'tiktok',
                  content_type: 'caption',
                  caption:
                    'How to build a repeatable content workflow for your audience - save this practical framework and try it today!',
                  hook: 'Stop guessing what to post',
                  angle: 'Practical workflow',
                },
              ]),
            },
            error: null,
          } as any);
        }
        if (fn === 'schedule-post') {
          return Promise.resolve({ data: { success: true, post_id: 'p1' }, error: null } as any);
        }
        // mcp-data (budget/create-run/deduct/persist/upsert/finalize) + anything else
        return Promise.resolve({
          data: { success: true, credits: 500, estimated_cost: 25 },
          error: null,
        } as any);
      });

      const handler = server.getHandler('run_content_pipeline')!;
      const result = await handler({
        topic: 'AI tips',
        platforms: ['tiktok'],
        days: 5,
        posts_per_day: 1,
        approval_mode: 'auto',
        auto_approve_threshold: 1,
        dry_run: false,
        schedule_confirmed: true,
        response_format: 'json',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.posts_scheduled).toBe(1);

      const schedCall = mockCallEdgeFunction.mock.calls.find(c => c[0] === 'schedule-post');
      expect(schedCall, 'schedule-post should have been called').toBeDefined();
      const body = schedCall![1] as Record<string, unknown>;
      expect(Array.isArray(body.platforms)).toBe(true);
      expect(body.platforms).toEqual(['tiktok']);
      expect(typeof body.scheduledAt).toBe('string');
      expect('mediaUrl' in body).toBe(true);
      // The buggy field names must NOT be present
      expect(body.platform).toBeUndefined();
      expect(body.scheduled_at).toBeUndefined();
      expect(body.media_url).toBeUndefined();
      expect(body.connectedAccountIds).toEqual({ TikTok: 'tiktok-account-1' });
    });

    it('caps generated posts, drops unrequested platforms, and accounts for scheduling credits', async () => {
      const overflowPost = (id: string, platform: string) => ({
        id,
        day: 1,
        platform,
        content_type: 'caption',
        caption:
          'How to build a repeatable content workflow for your audience - save this practical framework and try it today!',
        hook: 'Stop guessing what to post',
        angle: 'Practical workflow',
        title: 'Content workflow',
      });
      mockCallEdgeFunction.mockImplementation((fn: string, body: any) => {
        if (fn === 'mcp-data' && body?.action === 'connected-accounts') {
          return Promise.resolve({
            data: {
              success: true,
              accounts: [
                {
                  id: 'tiktok-account-1',
                  platform: 'TikTok',
                  project_id: 'test-project-id',
                  status: 'active',
                },
              ],
            },
            error: null,
          } as any);
        }
        if (fn === 'social-neuron-ai') {
          return Promise.resolve({
            data: {
              text: JSON.stringify([
                overflowPost('1', 'tiktok'),
                overflowPost('2', 'linkedin'),
                overflowPost('3', 'tiktok'),
              ]),
            },
            error: null,
          } as any);
        }
        if (fn === 'schedule-post') {
          return Promise.resolve({ data: { success: true, post_id: 'p1' }, error: null } as any);
        }
        return Promise.resolve({
          data: { success: true, credits: 500 },
          error: null,
        } as any);
      });

      const handler = server.getHandler('run_content_pipeline')!;
      const result = await handler({
        topic: 'AI tips',
        platforms: ['tiktok'],
        days: 1,
        posts_per_day: 1,
        approval_mode: 'auto',
        auto_approve_threshold: 1,
        dry_run: false,
        schedule_confirmed: true,
        response_format: 'json',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.posts_generated).toBe(1);
      expect(parsed.data.posts_scheduled).toBe(1);
      expect(parsed.data.credits_used).toBe(16);
      expect(parsed.data.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'planning',
            message: expect.stringContaining('truncated'),
          }),
          expect.objectContaining({
            stage: 'planning',
            message: expect.stringContaining('unrequested or invalid platform'),
          }),
        ])
      );

      const scheduleCalls = mockCallEdgeFunction.mock.calls.filter(
        call => call[0] === 'schedule-post'
      );
      expect(scheduleCalls).toHaveLength(1);
      expect((scheduleCalls[0][1] as Record<string, unknown>).platforms).toEqual(['tiktok']);
    });
  });

  // =========================================================================
  // get_pipeline_status
  // =========================================================================
  describe('get_pipeline_status', () => {
    it('returns latest pipeline run', async () => {
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          pipeline: {
            id: 'pipe-111',
            status: 'completed',
            started_at: '2026-03-18T10:00:00Z',
            completed_at: '2026-03-18T10:05:00Z',
            stages_completed: ['budget_check', 'planning', 'quality_check'],
            stages_skipped: [],
            posts_generated: 5,
            posts_approved: 4,
            posts_scheduled: 4,
            posts_flagged: 1,
            credits_used: 15,
            plan_id: 'plan-222',
            errors: [],
          },
        },
        error: null,
      } as any);

      const handler = server.getHandler('get_pipeline_status')!;
      const result = await handler({});
      const text = result.content[0].text;
      expect(text).toContain('COMPLETED');
      expect(text).toContain('5 generated');
      expect(text).toContain('4 approved');
    });

    it('returns no runs found when empty', async () => {
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true, pipeline: null },
        error: null,
      } as any);

      const handler = server.getHandler('get_pipeline_status')!;
      const result = await handler({});
      expect(result.content[0].text).toContain('No pipeline runs found');
    });

    it('returns JSON format', async () => {
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          pipeline: {
            id: 'pipe-111',
            status: 'completed',
            started_at: '2026-03-18T10:00:00Z',
            completed_at: null,
            stages_completed: [],
            stages_skipped: [],
            posts_generated: 0,
            posts_approved: 0,
            posts_scheduled: 0,
            posts_flagged: 0,
            credits_used: 0,
            plan_id: null,
            errors: [],
          },
        },
        error: null,
      } as any);

      const handler = server.getHandler('get_pipeline_status')!;
      const result = await handler({ response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBeDefined();
      expect(parsed.data.id).toBe('pipe-111');
    });
  });

  // =========================================================================
  // auto_approve_plan
  // =========================================================================
  describe('auto_approve_plan', () => {
    const TEST_PLAN_ID = '550e8400-e29b-41d4-a716-446655440000';

    it('auto-approves posts meeting quality threshold', async () => {
      // Load plan
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          plan: {
            id: TEST_PLAN_ID,
            project_id: 'proj-1',
            status: 'draft',
            plan_payload: {
              posts: [
                {
                  id: 'p1',
                  platform: 'tiktok',
                  caption:
                    'How to build a content strategy that scales — 5 steps you need to follow today!',
                  hook: 'Stop guessing what to post',
                  angle: 'Strategic approach',
                  content_type: 'caption',
                  day: 1,
                  date: '2026-03-19',
                },
              ],
            },
          },
        },
        error: null,
      } as any);
      // Save results
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true },
        error: null,
      } as any);

      const handler = server.getHandler('auto_approve_plan')!;
      const result = await handler({ plan_id: TEST_PLAN_ID, quality_threshold: 15 });
      const text = result.content[0].text;
      expect(text).toContain('Auto-approved:');
    });

    it('returns error for missing plan', async () => {
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true, plan: null },
        error: null,
      } as any);

      const handler = server.getHandler('auto_approve_plan')!;
      const result = await handler({ plan_id: TEST_PLAN_ID });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('No content plan found');
    });

    it('returns an error when approval results cannot be saved', async () => {
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          plan: {
            id: TEST_PLAN_ID,
            project_id: 'proj-1',
            status: 'draft',
            plan_payload: {
              posts: [
                {
                  id: 'p1',
                  platform: 'tiktok',
                  caption:
                    'A practical breakdown of the workflow that helped us grow to 50K followers',
                  hook: 'From 0 to 50K in 6 months',
                  angle: 'Case study',
                  content_type: 'caption',
                  day: 1,
                  date: '2026-03-19',
                },
              ],
            },
          },
        },
        error: null,
      } as any);
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: null,
        error: 'approval result write failed',
      } as any);

      const result = await server.getHandler('auto_approve_plan')!({ plan_id: TEST_PLAN_ID });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Approval result persistence was rejected');
    });

    it('returns JSON format', async () => {
      // Load plan
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: {
          success: true,
          plan: {
            id: TEST_PLAN_ID,
            project_id: 'proj-1',
            status: 'draft',
            plan_payload: {
              posts: [
                {
                  id: 'p1',
                  platform: 'tiktok',
                  caption:
                    'A practical breakdown of the workflow that helped us grow to 50K followers',
                  hook: 'From 0 to 50K in 6 months',
                  angle: 'Case study',
                  content_type: 'caption',
                  day: 1,
                  date: '2026-03-19',
                },
              ],
            },
          },
        },
        error: null,
      } as any);
      // Save results
      mockCallEdgeFunction.mockResolvedValueOnce({
        data: { success: true },
        error: null,
      } as any);

      const handler = server.getHandler('auto_approve_plan')!;
      const result = await handler({
        plan_id: TEST_PLAN_ID,
        quality_threshold: 15,
        response_format: 'json',
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBeDefined();
      expect(parsed.data.plan_id).toBe(TEST_PLAN_ID);
      expect(typeof parsed.data.auto_approved).toBe('number');
    });
  });
});
