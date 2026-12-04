import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { planNotFoundMessage, registerPlanningTools } from './planning.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { getDefaultProjectId, getDefaultUserId, resolveProjectStrict } from '../lib/supabase.js';
import { extractUrlContent, YOUTUBE_UNSUPPORTED_MESSAGE } from '../lib/urlExtraction.js';
import { validateUrlForSSRF } from '../lib/ssrf.js';

vi.mock('../lib/urlExtraction.js', { spy: true });
vi.mock('../lib/edge-function.js');
vi.mock('../lib/supabase.js');
vi.mock('../lib/ssrf.js', () => ({
  validateUrlForSSRF: vi.fn(async (url: string) => ({
    isValid: true,
    sanitizedUrl: url,
  })),
}));

const mockCallEdge = vi.mocked(callEdgeFunction);
const mockGetUserId = vi.mocked(getDefaultUserId);
const mockGetProjectId = vi.mocked(getDefaultProjectId);
const mockResolveStrict = vi.mocked(resolveProjectStrict);

const MOCK_POSTS = [
  {
    id: 'day1-linkedin-1',
    day: 1,
    date: '2026-02-19',
    platform: 'linkedin',
    content_type: 'caption',
    caption: 'How to build better content for your audience — a framework you should try today!',
    title: 'Content Tips',
    hashtags: ['#content'],
    hook: 'How to build better content?',
    angle: 'Educational',
    visual_direction: 'Professional headshot',
    media_type: 'image',
  },
];

describe('planning tools', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerPlanningTools(server as any);
    mockGetUserId.mockResolvedValue('test-user-id');
    mockGetProjectId.mockResolvedValue('11111111-1111-1111-1111-111111111111');
    mockResolveStrict.mockImplementation(async (explicitProjectId?: string) => {
      const projectId = explicitProjectId ?? (await mockGetProjectId());
      if (projectId) return { projectId };
      return {
        error:
          'project_id is required. Configure an explicit project or use an API key scoped to exactly one project.',
      };
    });
  });

  it('omits source_url from the OpenAI review planning schema and description', () => {
    const reviewServer = createMockServer();
    registerPlanningTools(reviewServer as any, 'openai-review');
    const registration = reviewServer.tool.mock.calls.find(
      ([name]) => name === 'plan_content_week'
    )!;
    expect(registration[2]).not.toHaveProperty('source_url');
    expect(registration[1]).not.toContain('source_url');
  });

  it('ignores an extra source_url in the OpenAI review handler', async () => {
    const reviewServer = createMockServer();
    registerPlanningTools(reviewServer as any, 'openai-review');
    mockCallEdge.mockResolvedValue({ data: { text: JSON.stringify(MOCK_POSTS) }, error: null });
    const result = await reviewServer.getHandler('plan_content_week')!({
      topic: 'Content tips',
      platforms: ['linkedin'],
      days: 1,
      posts_per_day: 1,
      source_url: 'https://example.com/article',
      response_format: 'json',
    });
    expect(result.isError).toBe(false);
    expect(extractUrlContent).not.toHaveBeenCalled();
    expect(validateUrlForSSRF).not.toHaveBeenCalled();
    expect(result.structuredContent.data.source_url).toBeUndefined();
    expect(result.structuredContent.data.estimated_credits).toBe(15);
  });

  it('plan_content_week fails closed before extraction or AI spend when project scope is ambiguous', async () => {
    mockResolveStrict.mockResolvedValueOnce({
      error: 'project_id is required — your account has 2 projects.',
    });

    const result = await server.getHandler('plan_content_week')!({
      topic: 'tiny bakes',
      platforms: ['instagram'],
      days: 1,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('project_id is required');
    expect(mockCallEdge).not.toHaveBeenCalled();
  });

  it('plan_content_week marks the social-neuron-ai call as structured output (anti-slop gate skip)', async () => {
    mockCallEdge.mockResolvedValue({ data: { text: '{"posts": []}' }, error: null });
    await server.getHandler('plan_content_week')!({
      topic: 'tiny bakes',
      platforms: ['instagram'],
      days: 1,
    });
    const aiCall = mockCallEdge.mock.calls.find(c => c[0] === 'social-neuron-ai');
    expect(aiCall).toBeDefined();
    expect((aiCall![1] as Record<string, unknown>).config).toEqual({
      responseMimeType: 'application/json',
    });
  });

  it('plan_content_week includes insights_applied and persists plan', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: { success: true, profile: { brand_name: 'Acme', brand_context: { voiceProfile: {} } } },
      error: null,
    }); // mcp-data brand-profile
    mockCallEdge.mockResolvedValueOnce({
      data: {
        success: true,
        context: {
          projectId: '11111111-1111-1111-1111-111111111111',
          hasHistoricalData: true,
          promptInjection: 'Use question hooks',
          recommendedModel: 'gemini-2.5-flash',
          recommendedDuration: 30,
          recommendedPostingTime: { dayOfWeek: 2, hourOfDay: 10, timezone: 'UTC' },
          winningPatterns: {
            hookTypes: ['question'],
            contentFormats: ['list'],
            ctaStyles: ['ask'],
          },
          topHooks: ['What if ...?'],
          insightsCount: 12,
        },
      },
      error: null,
    }); // mcp-data ideation-context
    mockCallEdge.mockResolvedValueOnce({
      data: { success: true, summary: { loopHealth: 'good' } },
      error: null,
    }); // mcp-data loop-summary
    mockCallEdge.mockResolvedValueOnce({
      data: { text: JSON.stringify(MOCK_POSTS) },
      error: null,
    }); // social-neuron-ai
    mockCallEdge.mockResolvedValueOnce({
      data: { success: true, plan_id: 'plan-1' },
      error: null,
    }); // mcp-data save-content-plan

    const handler = server.getHandler('plan_content_week')!;
    const result = await handler({
      topic: 'AI tips',
      platforms: ['linkedin'],
      posts_per_day: 1,
      days: 5,
      response_format: 'json',
    });

    expect(result.isError).toBe(false);
    const envelope = JSON.parse(result.content[0].text);
    expect(envelope.data.plan_id).toBeTruthy();
    expect(envelope.data.insights_applied?.has_historical_data).toBe(true);
    expect(envelope.data.context_used?.loop_summary?.loopHealth).toBe('good');
  });

  describe('plan_content_week source_url', () => {
    const YOUTUBE_ERROR = YOUTUBE_UNSUPPORTED_MESSAGE;

    // Every edge function answers, including scrape-youtube and fetch-url-content,
    // so source material only goes missing if the tool declines to extract it.
    function mockAllEdgeFunctionsAnswering() {
      mockCallEdge.mockImplementation(((fn: string, body: Record<string, unknown>) => {
        if (fn === 'scrape-youtube') {
          const data =
            body.action === 'metadata' ? { title: 'Vid' } : { segments: [{ text: 'hello world' }] };
          return Promise.resolve({ data: { success: true, data }, error: null });
        }
        if (fn === 'fetch-url-content') {
          return Promise.resolve({
            data: { success: true, data: { name: 'Article Title', description: 'Summary' } },
            error: null,
          });
        }
        if (fn === 'social-neuron-ai') {
          return Promise.resolve({ data: { text: JSON.stringify(MOCK_POSTS) }, error: null });
        }
        // brand-profile / ideation-context / loop-summary / save-content-plan
        return Promise.resolve({ data: { success: true, plan_id: 'plan-1' }, error: null });
      }) as never);
    }

    function aiPrompt(): string {
      const aiCall = mockCallEdge.mock.calls.find(c => c[0] === 'social-neuron-ai');
      return String((aiCall?.[1] as Record<string, unknown> | undefined)?.prompt ?? '');
    }

    it('a YouTube source_url is not scraped; the plan is still generated and says the source was not used', async () => {
      mockAllEdgeFunctionsAnswering();
      const result = await server.getHandler('plan_content_week')!({
        topic: 'AI tips',
        source_url: 'https://youtube.com/watch?v=abc123',
        platforms: ['linkedin'],
        posts_per_day: 1,
        days: 1,
        response_format: 'json',
      });

      expect(result.isError).toBe(false);
      expect(mockCallEdge.mock.calls.map(c => c[0])).not.toContain('scrape-youtube');
      expect(mockCallEdge.mock.calls.map(c => c[0])).not.toContain('fetch-url-content');
      expect(aiPrompt()).toContain('AI tips');
      expect(aiPrompt()).not.toContain('Source material:');
      const envelope = JSON.parse(result.content[0].text);
      expect(envelope.data.posts).toHaveLength(1);
      expect(envelope.data.context_used.source_used).toBe(false);
      expect(envelope.data.context_used.source_error).toBe(YOUTUBE_ERROR);
    });

    it('the text output says a YouTube source_url was not used', async () => {
      mockAllEdgeFunctionsAnswering();
      const result = await server.getHandler('plan_content_week')!({
        topic: 'AI tips',
        source_url: 'https://youtube.com/watch?v=abc123',
        platforms: ['linkedin'],
        posts_per_day: 1,
        days: 1,
        response_format: 'text',
      });

      expect(result.isError).toBe(false);
      expect(result.content[0].text).toContain(`Source URL not used: ${YOUTUBE_ERROR}`);
    });

    it('an article source_url is extracted into the prompt and reported as used', async () => {
      mockAllEdgeFunctionsAnswering();
      const fullServer = createMockServer();
      registerPlanningTools(fullServer as any, 'full');
      const registration = fullServer.tool.mock.calls.find(
        ([name]) => name === 'plan_content_week'
      )!;
      expect(registration[2].source_url.parse('https://example.com/blog/post')).toBe(
        'https://example.com/blog/post'
      );
      const result = await fullServer.getHandler('plan_content_week')!({
        topic: 'AI tips',
        source_url: 'https://example.com/blog/post',
        platforms: ['linkedin'],
        posts_per_day: 1,
        days: 1,
        response_format: 'json',
      });

      expect(result.isError).toBe(false);
      expect(extractUrlContent).toHaveBeenCalledExactlyOnceWith('https://example.com/blog/post');
      expect(aiPrompt()).toContain('Source material:');
      expect(aiPrompt()).toContain('Article Title');
      const envelope = JSON.parse(result.content[0].text);
      expect(envelope.data.context_used.source_used).toBe(true);
      expect(envelope.data.context_used).not.toHaveProperty('source_error');
    });

    it.each([
      [
        'blocked by the SSRF check',
        () =>
          vi.mocked(validateUrlForSSRF).mockResolvedValueOnce({
            isValid: false,
            error: 'Access to internal addresses not allowed',
          }),
        'URL blocked: Access to internal addresses not allowed',
      ],
      [
        'whose check throws',
        () =>
          vi
            .mocked(validateUrlForSSRF)
            .mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND example.com')),
        'External service unavailable. Please try again.',
      ],
    ])(
      'a source_url %s is reported as not used and the plan is still generated',
      async (_case, arrange, expectedError) => {
        mockAllEdgeFunctionsAnswering();
        arrange();
        const result = await server.getHandler('plan_content_week')!({
          topic: 'AI tips',
          source_url: 'https://example.com/blog/post',
          platforms: ['linkedin'],
          posts_per_day: 1,
          days: 1,
          response_format: 'json',
        });

        expect(result.isError).toBe(false);
        expect(mockCallEdge.mock.calls.map(c => c[0])).not.toContain('fetch-url-content');
        const envelope = JSON.parse(result.content[0].text);
        expect(envelope.data.context_used.source_used).toBe(false);
        expect(envelope.data.context_used.source_error).toBe(expectedError);
      }
    );
  });

  it('save_content_plan persists a provided plan payload', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: { success: true, plan_id: '55555555-5555-4555-8555-555555555555' },
      error: null,
    }); // mcp-data save-content-plan

    const handler = server.getHandler('save_content_plan')!;
    const result = await handler({
      plan: {
        plan_id: '55555555-5555-4555-8555-555555555555',
        topic: 'Weekly GTM',
        start_date: '2026-02-20',
        end_date: '2026-02-24',
        platforms: ['linkedin'],
        estimated_credits: 10,
        posts: MOCK_POSTS,
      },
      project_id: '11111111-1111-1111-1111-111111111111',
      response_format: 'json',
    });

    expect(result.isError).toBe(false);
    const envelope = JSON.parse(result.content[0].text);
    expect(envelope.data.plan_id).toBe('55555555-5555-4555-8555-555555555555');
    expect(envelope.data.project_id).toBe('11111111-1111-1111-1111-111111111111');
    expect(envelope.data.status).toBe('draft');
  });

  it('get_content_plan returns persisted payload', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        success: true,
        plan: {
          id: '22222222-2222-2222-2222-222222222222',
          topic: 'Topic',
          status: 'draft',
          created_at: '2026-02-20T00:00:00Z',
          updated_at: '2026-02-20T00:00:00Z',
          insights_applied: { has_historical_data: false },
          plan_payload: { posts: MOCK_POSTS },
        },
      },
      error: null,
    }); // mcp-data get-content-plan

    const handler = server.getHandler('get_content_plan')!;
    const result = await handler({
      plan_id: '22222222-2222-2222-2222-222222222222',
      response_format: 'json',
    });

    expect(result.isError).toBe(false);
    const envelope = JSON.parse(result.content[0].text);
    expect(envelope.data.plan_id).toBe('22222222-2222-2222-2222-222222222222');
    expect(envelope.data.plan.posts.length).toBe(1);
  });

  it('update_content_plan merges post updates', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        success: true,
        plan_id: '33333333-3333-3333-3333-333333333333',
        status: 'draft',
        updated_posts: 1,
      },
      error: null,
    }); // mcp-data update-content-plan

    const handler = server.getHandler('update_content_plan')!;
    const result = await handler({
      plan_id: '33333333-3333-3333-3333-333333333333',
      post_updates: [{ post_id: 'day1-linkedin-1', caption: 'Edited caption', status: 'approved' }],
      response_format: 'json',
    });

    expect(result.isError).toBe(false);
    const envelope = JSON.parse(result.content[0].text);
    expect(envelope.data.updated_posts).toBe(1);
  });

  it('submit_content_plan_for_approval creates approval rows', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        success: true,
        plan_id: '44444444-4444-4444-4444-444444444444',
        approvals_created: 1,
        status: 'in_review',
      },
      error: null,
    }); // mcp-data submit-plan-approval

    const handler = server.getHandler('submit_content_plan_for_approval')!;
    const result = await handler({
      plan_id: '44444444-4444-4444-4444-444444444444',
      response_format: 'json',
    });

    expect(result.isError).toBe(false);
    const envelope = JSON.parse(result.content[0].text);
    expect(envelope.data.approvals_created).toBe(1);
    expect(envelope.data.status).toBe('in_review');
  });
});

describe('backend result failure privacy', () => {
  it.each([
    { message: 'synthetic diagnostic', details: { hint: 'internal.example.invalid' } },
    'synthetic diagnostic internal.example.invalid',
    null,
  ])('returns only a fixed string for failed backend results: %j', async backendError => {
    vi.clearAllMocks();
    const server = createMockServer();
    registerPlanningTools(server as any);
    mockCallEdge.mockResolvedValueOnce({
      data: { success: false, error: backendError },
      error: null,
    } as any);
    const result = await server.getHandler('submit_content_plan_for_approval')!({
      plan_id: '11111111-1111-4111-8111-111111111111',
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Failed to submit plan for approval.' }]);
    expect(typeof result.content[0].text).toBe('string');
    expect(JSON.stringify(result)).not.toContain('synthetic diagnostic');
    expect(JSON.stringify(result)).not.toContain('internal.example.invalid');
  });
});

describe('plan errors name the next step', () => {
  const PLAN_ID = '11111111-2222-4333-8444-555555555555';

  it('planNotFoundMessage says where a valid plan_id comes from', () => {
    const text = planNotFoundMessage(PLAN_ID);
    expect(text).toContain(`No content plan found for plan_id=${PLAN_ID}.`);
    expect(text).toContain('Next step: use the plan_id returned by plan_content_week');
  });

  it('get_content_plan turns a backend not-found into that message', async () => {
    const server = createMockServer();
    registerPlanningTools(server as never);
    vi.mocked(callEdgeFunction).mockResolvedValue({
      data: null,
      error:
        'Not found (HTTP 404). The item does not exist or is not available to this connection.',
    });
    const result = await server.getHandler('get_content_plan')!({ plan_id: PLAN_ID });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(planNotFoundMessage(PLAN_ID));
    expect(result.content[0].text).not.toContain('HTTP 404');
  });

  it('get_content_plan keeps other backend failures as they are', async () => {
    const server = createMockServer();
    registerPlanningTools(server as never);
    vi.mocked(callEdgeFunction).mockResolvedValue({
      data: null,
      error: 'Backend request failed (HTTP 500).',
    });
    const result = await server.getHandler('get_content_plan')!({ plan_id: PLAN_ID });
    expect(result.content[0].text).toBe(
      'Failed to load content plan: Backend request failed (HTTP 500).'
    );
  });

  it('save_content_plan failure points to the draft the planner already stored', async () => {
    const server = createMockServer();
    registerPlanningTools(server as never);
    vi.mocked(resolveProjectStrict).mockResolvedValue({ projectId: 'proj-1' } as never);
    vi.mocked(callEdgeFunction).mockResolvedValue({
      data: null,
      error: 'PLAN_NOT_DRAFT: This plan is already saved and is past draft.',
    });
    const result = await server.getHandler('save_content_plan')!({
      plan: { plan_id: PLAN_ID, topic: 't', posts: [] },
    });
    expect(result.isError).toBe(true);
    const text = result.content[0].text as string;
    expect(text).toContain('Failed to save content plan: PLAN_NOT_DRAFT');
    expect(text).toContain('Next step: if this plan came from plan_content_week');
    expect(text).toContain('update_content_plan');
  });
});
