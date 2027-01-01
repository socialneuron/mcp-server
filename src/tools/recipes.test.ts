/**
 * P1.3 — recipe tools were dead-routed (mcp-data had no recipe actions → "Unknown
 * action"). The handlers now live in mcp-data and return TOP-LEVEL shapes. These
 * tests pin the backend response shapes and the explicit preview/confirmation
 * contract required before a recipe can spend credits or publish.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerRecipeTools } from './recipes.js';
import { SONG_RIGHTS_NOTE } from './music.js';
import { recipePreviewFingerprint } from '../lib/recipe-preview.js';
import { classifyToolError } from '../lib/tool-error.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { getAuthenticatedScopes } from '../lib/supabase.js';
import { getRequestScopes } from '../lib/request-context.js';
import { z } from 'zod';

vi.mock('../lib/edge-function.js');
vi.mock('../lib/supabase.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../lib/supabase.js')>();
  return { ...actual, getAuthenticatedScopes: vi.fn(() => ['mcp:read', 'mcp:write']) };
});
vi.mock('../lib/request-context.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../lib/request-context.js')>();
  return { ...actual, getRequestScopes: vi.fn(() => null) };
});
const mockCallEdge = vi.mocked(callEdgeFunction);
const mockAuthScopes = vi.mocked(getAuthenticatedScopes);
const mockRequestScopes = vi.mocked(getRequestScopes);
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const CONFIRMED_EXECUTION = {
  project_id: PROJECT_ID,
  dry_run: false,
  confirm: true,
  approval_confirmed: true,
};

beforeEach(() => {
  mockCallEdge.mockReset();
  mockAuthScopes.mockReturnValue(['mcp:read', 'mcp:write']);
  mockRequestScopes.mockReturnValue(null);
});

/** Details response for a recipe with no distribution step. */
const NON_DISTRIBUTING_DETAILS = {
  data: {
    recipe: {
      id: 'recipe-1',
      version: '1.0.0' as string | null,
      project_id: null as string | null,
      slug: 'weekly-ig',
      name: 'Weekly IG',
      estimated_credits: 18,
      estimated_duration_seconds: 120,
      requires_approval: true,
      approval_policy: null as Record<string, unknown> | null,
      graduation_config: {} as Record<string, unknown> | null,
      max_retries: 3,
      pillar_slug: [] as string[] | null,
      default_inputs: { platform: 'instagram' },
      inputs_schema: [{ id: 'topic', type: 'string', required: true }],
      steps: [
        { id: 's1', type: 'ideate', name: 'Ideate' },
        { id: 's2', type: 'generate_content', name: 'Generate' },
      ],
    },
  },
  error: null,
};

/** Details response for a recipe whose last step publishes. */
const DISTRIBUTING_DETAILS = {
  data: {
    recipe: {
      ...NON_DISTRIBUTING_DETAILS.data.recipe,
      slug: 'weekly-ig',
      name: 'Weekly IG',
      steps: [
        { id: 's1', type: 'generate_content', name: 'Generate' },
        { id: 's2', type: 'distribute', name: 'Publish to Instagram' },
      ],
    },
  },
  error: null,
};

function confirmedExecutionFor(
  recipe = NON_DISTRIBUTING_DETAILS.data.recipe,
  inputs: Record<string, unknown> = { topic: 'AI' }
) {
  return {
    ...CONFIRMED_EXECUTION,
    preview_fingerprint: recipePreviewFingerprint(recipe, PROJECT_ID, inputs),
  };
}

describe('recipe tools (P1.3 mcp-data routing)', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerRecipeTools(server as any);
  });

  it('list_recipes renders the { recipes: [...] } shape', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        recipes: [
          {
            slug: 'weekly-ig',
            name: 'Weekly IG',
            description: 'Plan a week',
            category: 'content_creation',
            estimated_credits: 50,
            steps: [{ id: 's1' }, { id: 's2' }],
            is_featured: true,
            inputs_schema: [{ id: 'topic', label: 'Topic', type: 'string', required: true }],
          },
        ],
      },
      error: null,
    });
    const result = await server.getHandler('list_recipes')!({ response_format: 'text' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('Weekly IG');
    expect(mockCallEdge.mock.calls[0][0]).toBe('mcp-data');
    expect((mockCallEdge.mock.calls[0][1] as Record<string, unknown>).action).toBe('list-recipes');
  });

  it('list_recipes renders the honest computed success_rate + window (mcp-data recipeActions.ts computes this on read — the stored recipes.success_rate column is dead)', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        recipes: [
          {
            slug: 'carousel-daily',
            name: 'Carousel Daily',
            description: 'Daily carousel',
            category: 'content_creation',
            estimated_credits: 20,
            steps: [{ id: 's1' }],
            is_featured: false,
            inputs_schema: [],
            success_rate: 23.19,
            success_rate_window: '30d',
          },
        ],
      },
      error: null,
    });
    const result = await server.getHandler('list_recipes')!({ response_format: 'text' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('Success: 23.19% (30d)');
  });

  it('list_recipes does not render a Success segment when success_rate is absent (backward compatible)', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        recipes: [
          {
            slug: 'weekly-ig',
            name: 'Weekly IG',
            description: 'Plan a week',
            category: 'content_creation',
            estimated_credits: 50,
            steps: [{ id: 's1' }],
            is_featured: false,
            inputs_schema: [],
          },
        ],
      },
      error: null,
    });
    const result = await server.getHandler('list_recipes')!({ response_format: 'text' });
    expect(result.content[0].text).not.toContain('Success:');
  });

  it('list_recipes surfaces the EF error (no longer "Unknown action")', async () => {
    mockCallEdge.mockResolvedValueOnce({ data: null, error: 'boom' });
    const result = await server.getHandler('list_recipes')!({ response_format: 'text' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('boom');
  });

  it('get_recipe_details renders the { recipe } shape and sends slug', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        recipe: {
          slug: 'weekly-ig',
          name: 'Weekly IG',
          description: 'Plan a week',
          category: 'content_creation',
          estimated_credits: 50,
          estimated_duration_seconds: 120,
          steps: [{ id: 's1', type: 'generate', name: 'Generate' }],
          inputs_schema: [{ id: 'topic', label: 'Topic', type: 'string', required: true }],
        },
      },
      error: null,
    });
    const result = await server.getHandler('get_recipe_details')!({
      slug: 'weekly-ig',
      response_format: 'text',
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('Weekly IG');
    const body = mockCallEdge.mock.calls[0][1] as Record<string, unknown>;
    expect(body.action).toBe('get-recipe-details');
    expect(body.slug).toBe('weekly-ig');
  });

  it('get_recipe_details renders the honest success rate line when present', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        recipe: {
          slug: 'carousel-daily',
          name: 'Carousel Daily',
          description: 'Daily carousel',
          category: 'content_creation',
          estimated_credits: 20,
          estimated_duration_seconds: 60,
          steps: [{ id: 's1', type: 'generate', name: 'Generate' }],
          inputs_schema: [],
          success_rate: 0,
          success_rate_window: '30d',
        },
      },
      error: null,
    });
    const result = await server.getHandler('get_recipe_details')!({
      slug: 'carousel-daily',
      response_format: 'text',
    });
    expect(result.isError).toBeFalsy();
    // 0% is a real, honest signal (e.g. no runs in-window yet) — must still render,
    // not be treated as falsy/absent (that was the original bug's shape).
    expect(result.content[0].text).toContain('**Success rate:** 0% (30d)');
  });

  it('get_recipe_details omits NaN when estimated_duration_seconds or estimated_credits is missing', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        recipe: {
          slug: 'sparse-recipe',
          name: 'Sparse Recipe',
          description: 'Sparse fields',
          category: 'planning',
          steps: [{ id: 's1', type: 'tool', name: 'Plan' }],
          inputs_schema: [],
        },
      },
      error: null,
    });
    const result = await server.getHandler('get_recipe_details')!({
      slug: 'sparse-recipe',
      response_format: 'text',
    });
    expect(result.isError).toBeFalsy();
    const text = result.content[0].text as string;
    expect(text).toContain('**Estimated time:** unavailable');
    expect(text).not.toMatch(/\b(undefined|NaN)\b/);
  });

  it('get_recipe_run_status avoids undefined% when progress is missing', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        run: {
          id: 'run-sparse',
          recipe_id: 'r-1',
          status: 'completed',
          credits_used: 50,
          created_at: '2026-05-29T00:00:00Z',
          completed_at: '2026-05-29T00:01:00Z',
          outputs: { plan_id: 'plan-1' },
        },
      },
      error: null,
    });
    const result = await server.getHandler('get_recipe_run_status')!({
      run_id: 'run-sparse',
      response_format: 'text',
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text as string).not.toMatch(/\b(undefined|NaN)\b/);
  });

  it('execute_recipe renders { run_id, status, message }', async () => {
    mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
    mockCallEdge.mockResolvedValueOnce({
      data: { run_id: 'run-1', status: 'pending', message: 'queued' },
      error: null,
    });
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(),
      slug: 'weekly-ig',
      inputs: { topic: 'AI' },
      response_format: 'text',
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('run-1');
    // Steps are resolved first, then the run starts.
    const detailsBody = mockCallEdge.mock.calls[0][1] as Record<string, unknown>;
    expect(detailsBody.action).toBe('get-recipe-details');
    const body = mockCallEdge.mock.calls[1][1] as Record<string, unknown>;
    expect(body.action).toBe('execute-recipe');
    expect(body.slug).toBe('weekly-ig');
  });

  it('get_recipe_run_status renders the { run } shape', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        run: {
          id: 'run-1',
          recipe_id: 'r-1',
          status: 'running',
          progress: 50,
          current_step: 'Step 1 of 2',
          credits_used: 25,
          created_at: '2026-05-29T00:00:00Z',
          completed_at: null,
          outputs: null,
        },
      },
      error: null,
    });
    const result = await server.getHandler('get_recipe_run_status')!({
      run_id: 'run-1',
      response_format: 'text',
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('run-1');
    const body = mockCallEdge.mock.calls[0][1] as Record<string, unknown>;
    expect(body.action).toBe('get-recipe-run-status');
  });
});

/**
 * execute_recipe distribution gate: a recipe that publishes is gated like a
 * publish, not like a write. Mirrors run_content_pipeline → mcp:autopilot.
 */
describe('execute_recipe requires mcp:distribute for distributing recipes', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthScopes.mockReturnValue(['mcp:read', 'mcp:write']);
    mockRequestScopes.mockReturnValue(null);
    server = createMockServer();
    registerRecipeTools(server as any);
  });

  it('refuses a distribute-step recipe when the session lacks mcp:distribute', async () => {
    mockCallEdge.mockResolvedValueOnce(DISTRIBUTING_DETAILS);
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(DISTRIBUTING_DETAILS.data.recipe),
      slug: 'weekly-ig',
      inputs: { topic: 'AI' },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('mcp:distribute');
    // The run must never start: only the details lookup went out.
    expect(mockCallEdge).toHaveBeenCalledTimes(1);
    expect((mockCallEdge.mock.calls[0][1] as Record<string, unknown>).action).toBe(
      'get-recipe-details'
    );
  });

  it('executes a distribute-step recipe when the session grants mcp:distribute', async () => {
    mockRequestScopes.mockReturnValue(['mcp:write', 'mcp:distribute']);
    mockCallEdge.mockResolvedValueOnce(DISTRIBUTING_DETAILS);
    mockCallEdge.mockResolvedValueOnce({
      data: { run_id: 'run-2', status: 'pending', message: 'queued' },
      error: null,
    });
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(DISTRIBUTING_DETAILS.data.recipe),
      slug: 'weekly-ig',
      inputs: { topic: 'AI' },
    });
    expect(result.isError).toBeFalsy();
    expect((mockCallEdge.mock.calls[1][1] as Record<string, unknown>).action).toBe(
      'execute-recipe'
    );
  });

  it('does not demand mcp:distribute for a recipe with no distribution step', async () => {
    mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
    mockCallEdge.mockResolvedValueOnce({
      data: { run_id: 'run-3', status: 'pending', message: 'queued' },
      error: null,
    });
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(),
      slug: 'weekly-ig',
      inputs: { topic: 'AI' },
    });
    expect(result.isError).toBeFalsy();
  });

  it('refuses a webhook-step recipe when the session lacks mcp:distribute', async () => {
    const recipe = {
      ...NON_DISTRIBUTING_DETAILS.data.recipe,
      steps: [{ id: 's1', type: 'webhook', name: 'Notify endpoint' }],
    };
    mockCallEdge.mockResolvedValueOnce({ data: { recipe }, error: null });
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(recipe),
      slug: 'weekly-ig',
      inputs: { topic: 'AI' },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('mcp:distribute');
    expect(mockCallEdge).toHaveBeenCalledTimes(1);
  });

  it('does not use process-wide full scope to override restricted request scopes', async () => {
    mockAuthScopes.mockReturnValue(['mcp:full']);
    mockRequestScopes.mockReturnValue(['mcp:write']);
    mockCallEdge.mockResolvedValueOnce(DISTRIBUTING_DETAILS);
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(DISTRIBUTING_DETAILS.data.recipe, {}),
      slug: 'weekly-ig',
      inputs: {},
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('mcp:distribute');
    expect(mockCallEdge).toHaveBeenCalledTimes(1);
  });

  it('does not execute when the preview lookup fails', async () => {
    mockCallEdge.mockResolvedValueOnce({ data: null, error: 'Backend request failed (HTTP 500).' });
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(),
      slug: 'weekly-ig',
      inputs: { topic: 'AI' },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('HTTP 500');
    expect(mockCallEdge).toHaveBeenCalledTimes(1);
  });

  it('does not execute when the recipe is not visible to the details lookup', async () => {
    mockCallEdge.mockResolvedValueOnce({ data: { recipe: null }, error: null });
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(),
      slug: 'project-scoped-recipe',
      inputs: { topic: 'AI' },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not visible');
    expect(mockCallEdge).toHaveBeenCalledTimes(1);
  });

  it('does not execute when steps are missing or not an array', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: { recipe: { slug: 'weekly-ig', name: 'Weekly IG', steps: null } },
      error: null,
    });
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(),
      slug: 'weekly-ig',
      inputs: { topic: 'AI' },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('steps are unavailable');
    expect(mockCallEdge).toHaveBeenCalledTimes(1);
  });

  it('mcp:full grants mcp:distribute via the scope hierarchy (existing full-scope keys keep working)', async () => {
    mockRequestScopes.mockReturnValue(['mcp:full']);
    mockCallEdge.mockResolvedValueOnce(DISTRIBUTING_DETAILS);
    mockCallEdge.mockResolvedValueOnce({
      data: { run_id: 'run-7', status: 'pending', message: 'queued' },
      error: null,
    });
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(DISTRIBUTING_DETAILS.data.recipe),
      slug: 'weekly-ig',
      inputs: { topic: 'AI' },
    });
    expect(result.isError).toBeFalsy();
  });
});

describe('execute_recipe preview and explicit execution contract', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    server = createMockServer();
    registerRecipeTools(server as any);
  });

  it('registers a required project and safe preview defaults', () => {
    const registration = server.tool.mock.calls.find(([name]) => name === 'execute_recipe')!;
    const schema = z.object(registration[2]);
    expect(schema.parse({ slug: 'weekly-ig', project_id: PROJECT_ID, inputs: {} })).toEqual({
      slug: 'weekly-ig',
      project_id: PROJECT_ID,
      inputs: {},
      dry_run: true,
      confirm: false,
      approval_confirmed: false,
    });
    expect(schema.safeParse({ slug: 'weekly-ig', inputs: {} }).success).toBe(false);
    expect(
      schema.safeParse({ slug: 'weekly-ig', project_id: 'not-a-uuid', inputs: {} }).success
    ).toBe(false);
  });

  it('defaults to a visible recipe preview without starting a run', async () => {
    mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
    const result = await server.getHandler('execute_recipe')!({
      slug: 'weekly-ig',
      project_id: PROJECT_ID,
      inputs: { topic: 'Review a draft' },
      response_format: 'json',
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text).data).toMatchObject({
      dry_run: true,
      executed: false,
      project_id: PROJECT_ID,
      recipe: {
        id: 'recipe-1',
        requires_approval: true,
        default_inputs: { platform: 'instagram' },
        steps: NON_DISTRIBUTING_DETAILS.data.recipe.steps,
      },
      inputs: { topic: 'Review a draft' },
      cost_estimate: { credits: 18, duration_seconds: 120 },
      effects: { step_types: ['ideate', 'generate_content'], requires_distribution_scope: false },
      execution_requirements: { dry_run: false, confirm: true, approval_confirmed: true },
    });
    expect(mockCallEdge).toHaveBeenCalledExactlyOnceWith('mcp-data', {
      action: 'get-recipe-details',
      slug: 'weekly-ig',
      project_id: PROJECT_ID,
    });
  });

  it('says songs are not cleared for business only when the recipe makes one', async () => {
    const preview = async (steps: unknown[], response_format: string) => {
      const { recipe } = NON_DISTRIBUTING_DETAILS.data;
      mockCallEdge.mockResolvedValueOnce({ data: { recipe: { ...recipe, steps } }, error: null });
      const result = await server.getHandler('execute_recipe')!({
        slug: 'weekly-ig',
        project_id: PROJECT_ID,
        inputs: {},
        response_format,
      });
      return result.content[0].text as string;
    };
    const song = [{ id: 'song', type: 'generate_music', name: 'Make the song' }];
    const words = [{ id: 'idea', type: 'ideate', name: 'Find an idea' }];

    expect(await preview(song, 'text')).toContain(SONG_RIGHTS_NOTE);
    expect(JSON.parse(await preview(song, 'json')).data.effects.song_rights_note).toBe(
      SONG_RIGHTS_NOTE
    );
    expect(await preview(words, 'text')).not.toContain(SONG_RIGHTS_NOTE);
    expect(await preview(words, 'json')).not.toContain(SONG_RIGHTS_NOTE);
  });

  it('shows distribution effects and approval gates in a text preview without distribution scope', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        recipe: {
          ...NON_DISTRIBUTING_DETAILS.data.recipe,
          steps: [
            { id: 'gate', type: 'approval_gate', name: 'Review draft' },
            { id: 'publish', type: 'distribute', name: 'Publish to Instagram' },
          ],
        },
      },
      error: null,
    });
    const result = await server.getHandler('execute_recipe')!({
      slug: 'weekly-ig',
      project_id: PROJECT_ID,
      inputs: {},
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('no run was started');
    expect(result.content[0].text).toContain('18 credits');
    expect(result.content[0].text).toContain('not a guaranteed final cost or spending cap');
    expect(result.content[0].text).toContain('Review draft (approval_gate)');
    expect(result.content[0].text).toContain('Publish to Instagram (distribute)');
    expect(result.content[0].text).toContain('require mcp:distribute');
    expect(mockCallEdge).toHaveBeenCalledTimes(1);
  });

  it.each([
    { dry_run: false },
    { dry_run: false, confirm: true },
    { dry_run: false, approval_confirmed: true },
    { dry_run: false, confirm: false, approval_confirmed: true },
    { dry_run: false, confirm: true, approval_confirmed: false },
  ])('refuses execution when confirmation is incomplete: %j', async flags => {
    mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
    mockCallEdge.mockResolvedValueOnce({
      data: { run_id: 'unexpected-run', status: 'pending' },
      error: null,
    });
    const result = await server.getHandler('execute_recipe')!({
      slug: 'weekly-ig',
      project_id: PROJECT_ID,
      inputs: {},
      response_format: 'json',
      ...flags,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({
      error_type: 'validation_error',
      message: expect.stringContaining('confirm=true and approval_confirmed=true'),
      preview: { executed: false },
    });
    expect(mockCallEdge).toHaveBeenCalledTimes(1);
  });

  it.each([true, undefined])(
    'keeps dry_run=%s as a preview even with both confirmations',
    async dry_run => {
      mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
      const result = await server.getHandler('execute_recipe')!({
        ...confirmedExecutionFor(),
        dry_run,
        slug: 'weekly-ig',
        inputs: {},
        response_format: 'json',
      });
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(result.content[0].text).data.executed).toBe(false);
      expect(mockCallEdge).toHaveBeenCalledTimes(1);
    }
  );

  it.each([undefined, '', 'not-a-uuid'])(
    'refuses a missing or invalid project (%s) before any backend call',
    async project_id => {
      const result = await server.getHandler('execute_recipe')!({
        ...confirmedExecutionFor(),
        project_id,
        slug: 'weekly-ig',
        inputs: { project_id: PROJECT_ID },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('explicit project_id UUID');
      expect(mockCallEdge).not.toHaveBeenCalled();
    }
  );

  it('fails closed when recipe details return a failure envelope', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        success: false,
        error: 'Recipe access denied',
        recipe: NON_DISTRIBUTING_DETAILS.data.recipe,
      },
      error: null,
    });
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(),
      slug: 'weekly-ig',
      inputs: {},
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Recipe access denied');
    expect(mockCallEdge).toHaveBeenCalledTimes(1);
  });

  it.each([{ steps: [null] }, { steps: [{ id: 'unreadable', type: '' }] }])(
    'does not execute malformed recipe steps: %j',
    async ({ steps }) => {
      mockCallEdge.mockResolvedValueOnce({
        data: { recipe: { ...NON_DISTRIBUTING_DETAILS.data.recipe, steps } },
        error: null,
      });
      const result = await server.getHandler('execute_recipe')!({
        ...confirmedExecutionFor(),
        slug: 'weekly-ig',
        inputs: {},
      });
      expect(result.isError).toBe(true);
      expect(mockCallEdge).toHaveBeenCalledTimes(1);
    }
  );

  it('forwards only the explicit confirmed execution contract at the top level', async () => {
    mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
    mockCallEdge.mockResolvedValueOnce({
      data: { run_id: 'run-confirmed', status: 'pending' },
      error: null,
    });
    const inputs = { topic: 'Review a generated post', connected_account_id: 'account-1' };
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(NON_DISTRIBUTING_DETAILS.data.recipe, inputs),
      slug: 'weekly-ig',
      inputs,
      response_format: 'json',
    });
    expect(mockCallEdge.mock.calls).toEqual([
      ['mcp-data', { action: 'get-recipe-details', slug: 'weekly-ig', project_id: PROJECT_ID }],
      ['mcp-data', { action: 'execute-recipe', slug: 'weekly-ig', inputs, ...CONFIRMED_EXECUTION }],
    ]);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text).data).toEqual({
      run_id: 'run-confirmed',
      status: 'pending',
    });
  });

  it('keeps backend project authorization authoritative after a successful preview', async () => {
    mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
    mockCallEdge.mockResolvedValueOnce({ data: null, error: 'Project access denied (HTTP 403).' });
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(NON_DISTRIBUTING_DETAILS.data.recipe, {}),
      slug: 'weekly-ig',
      inputs: {},
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Project access denied');
    expect(result.content[0].text).not.toContain('started');
  });

  it('does not treat preview confirmation as permission to bypass a backend approval gate', async () => {
    mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
    mockCallEdge.mockResolvedValueOnce({
      data: { success: false, error: 'Recipe requires an executable approval gate.' },
      error: null,
    });
    const result = await server.getHandler('execute_recipe')!({
      ...confirmedExecutionFor(NON_DISTRIBUTING_DETAILS.data.recipe, { approval_confirmed: true }),
      slug: 'weekly-ig',
      inputs: { approval_confirmed: true },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('requires an executable approval gate');
    expect(result.content[0].text).not.toContain('started');
  });

  it.each([
    { success: false, error: 'Insufficient recipe budget', run_id: 'not-started' },
    { success: true, status: 'pending' },
    { run_id: '', status: 'pending' },
    { run_id: '  ', status: 'pending' },
    null,
  ])(
    'does not report execution success for a failed or unacknowledged backend result: %j',
    async data => {
      mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
      mockCallEdge.mockResolvedValueOnce({ data, error: null });
      const result = await server.getHandler('execute_recipe')!({
        ...confirmedExecutionFor(NON_DISTRIBUTING_DETAILS.data.recipe, {}),
        slug: 'weekly-ig',
        inputs: {},
        response_format: 'json',
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Error:');
      expect(result.content[0].text).not.toContain('started.');
    }
  );
});

describe('recipe project details and preview operation binding', () => {
  let server: ReturnType<typeof createMockServer>;
  beforeEach(() => {
    server = createMockServer();
    registerRecipeTools(server as any);
  });

  async function preview(
    recipe = NON_DISTRIBUTING_DETAILS.data.recipe,
    inputs: Record<string, unknown> = {},
    project_id = PROJECT_ID
  ) {
    mockCallEdge.mockResolvedValueOnce({ data: { recipe }, error: null });
    const response = await server.getHandler('execute_recipe')!({
      slug: recipe.slug,
      project_id,
      inputs,
      response_format: 'json',
    });
    expect(response.isError).toBeFalsy();
    return JSON.parse(response.content[0].text).data;
  }

  it('registers optional project details and forwards the chosen project', async () => {
    const registration = server.tool.mock.calls.find(([name]) => name === 'get_recipe_details')!;
    const schema = z.object(registration[2]);
    expect(schema.safeParse({ slug: 'weekly-ig' }).success).toBe(true);
    expect(schema.safeParse({ slug: 'weekly-ig', project_id: PROJECT_ID }).success).toBe(true);
    mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
    await server.getHandler('get_recipe_details')!({ slug: 'weekly-ig', project_id: PROJECT_ID });
    expect(mockCallEdge).toHaveBeenCalledExactlyOnceWith(
      'mcp-data',
      {
        action: 'get-recipe-details',
        slug: 'weekly-ig',
        project_id: PROJECT_ID,
      },
      { skipProjectIdEnrichment: true }
    );
  });

  it('preserves omitted-project intent if a scoped key later adds its project', async () => {
    mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
    await server.getHandler('get_recipe_details')!({ slug: 'weekly-ig' });
    expect(mockCallEdge).toHaveBeenCalledExactlyOnceWith(
      'mcp-data',
      {
        action: 'get-recipe-details',
        slug: 'weekly-ig',
        global_only: true,
      },
      { skipProjectIdEnrichment: true }
    );
  });

  it('classifies invalid project details input as validation_error without a backend call', async () => {
    const result = await server.getHandler('get_recipe_details')!({
      slug: 'weekly-ig',
      project_id: 'invalid',
    });
    expect(result.structuredContent.error.error_type).toBe('validation_error');
    expect(mockCallEdge).not.toHaveBeenCalled();
  });

  it('returns the fingerprint alongside the complete previewed operation', async () => {
    const recipe = {
      ...NON_DISTRIBUTING_DETAILS.data.recipe,
      steps: [
        {
          id: 'step',
          type: 'generate_content',
          name: 'Generate',
          config: { model: 'example-model', instructions: ['one', 'two'] },
        },
      ],
    };
    const result = await preview(recipe, { topic: 'Review' });
    expect(result.preview_fingerprint).toMatch(/^v1:[a-f0-9]{64}$/);
    expect(result.recipe.steps).toEqual(recipe.steps);
    expect(result.recipe.version).toBe(recipe.version);
    expect(result.execution_requirements.preview_fingerprint).toBe(result.preview_fingerprint);
    expect(result.executed).toBe(false);
    expect(mockCallEdge).toHaveBeenCalledTimes(1);
  });

  it('previews nullable live-schema fields without inventing version, approval, or cost values', async () => {
    const recipe = {
      ...NON_DISTRIBUTING_DETAILS.data.recipe,
      version: null,
      default_inputs: null,
      requires_approval: null,
      estimated_credits: null,
      estimated_duration_seconds: null,
      max_retries: null,
      pillar_slug: null,
    };
    for (const response_format of ['json', 'text']) {
      mockCallEdge.mockResolvedValueOnce({ data: { recipe }, error: null });
      const response = await server.getHandler('execute_recipe')!({
        slug: recipe.slug,
        project_id: PROJECT_ID,
        inputs: {},
        response_format,
      });
      expect(response.isError).toBeFalsy();
      if (response_format === 'json') {
        expect(JSON.parse(response.content[0].text).data).toMatchObject({
          recipe: {
            version: null,
            default_inputs: null,
            requires_approval: null,
            approval_policy: null,
            graduation_config: {},
            max_retries: null,
            pillar_slug: null,
          },
          cost_estimate: { credits: null, duration_seconds: null },
        });
      } else {
        expect(response.content[0].text).toContain('(version null)');
        expect(response.content[0].text).toContain('**Recipe approval required:** null');
        expect(response.content[0].text).toContain('**Recipe defaults:** null');
        expect(response.content[0].text).toContain('**Stored estimate:** unavailable credits');
      }
    }
  });

  it.each([undefined, '', 'v1:bad', 42])(
    'three flags cannot execute with missing or invalid fingerprint %j',
    async preview_fingerprint => {
      mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
      const result = await server.getHandler('execute_recipe')!({
        ...CONFIRMED_EXECUTION,
        slug: 'weekly-ig',
        inputs: {},
        preview_fingerprint,
      });
      expect(result.structuredContent.error.error_type).toBe('validation_error');
      expect(result.content[0].text).toContain('preview_fingerprint');
      // The SDK may strip structuredContent; REST must still classify this as
      // request validation rather than an internal server failure.
      expect(classifyToolError({ content: result.content })).toBe('validation_error');
      expect(mockCallEdge).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    { id: 'changed-recipe' },
    { version: '1.0.1' },
    { project_id: PROJECT_ID },
    { approval_policy: { expiryHours: 2 } },
    { graduation_config: { enabled: true, minSamples: 10, minScore: 8 } },
    { max_retries: 9 },
    { pillar_slug: ['product-demo'] },
    {
      steps: [
        {
          id: 'changed',
          name: 'Changed',
          type: 'generate_video',
          config: { model: 'changed-model' },
        },
      ],
    },
    { default_inputs: { platform: 'youtube' } },
    { estimated_credits: 19 },
    { estimated_duration_seconds: 121 },
    { requires_approval: false },
    { inputs_schema: [] },
  ])('rejects definition changes after a real preview: %j', async patch => {
    const result = await preview();
    mockCallEdge.mockResolvedValueOnce({
      data: { recipe: { ...NON_DISTRIBUTING_DETAILS.data.recipe, ...patch } },
      error: null,
    });
    const execution = await server.getHandler('execute_recipe')!({
      ...CONFIRMED_EXECUTION,
      slug: 'weekly-ig',
      inputs: {},
      preview_fingerprint: result.preview_fingerprint,
    });
    expect(execution.structuredContent.error.error_type).toBe('validation_error');
    expect(execution.content[0].text).toContain('changed since the preview');
    expect(mockCallEdge.mock.calls.every(([, body]) => body.action === 'get-recipe-details')).toBe(
      true
    );
  });

  it.each([
    { project_id: '22222222-2222-4222-8222-222222222222', inputs: { topic: 'One' } },
    { project_id: PROJECT_ID, inputs: { topic: 'Two' } },
  ])('rejects a changed project or inputs: %j', async changed => {
    const result = await preview(NON_DISTRIBUTING_DETAILS.data.recipe, { topic: 'One' });
    mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
    const execution = await server.getHandler('execute_recipe')!({
      ...CONFIRMED_EXECUTION,
      ...changed,
      slug: 'weekly-ig',
      preview_fingerprint: result.preview_fingerprint,
    });
    expect(execution.structuredContent.error.error_type).toBe('validation_error');
    expect(mockCallEdge).toHaveBeenLastCalledWith('mcp-data', {
      action: 'get-recipe-details',
      slug: 'weekly-ig',
      project_id: changed.project_id,
    });
    expect(mockCallEdge).toHaveBeenCalledTimes(2);
  });

  it('re-reads project-aware details and forwards only the authorized execution after a matching preview', async () => {
    const inputs = { topic: 'Review', options: { first: 1, second: 2 } };
    const result = await preview(NON_DISTRIBUTING_DETAILS.data.recipe, inputs);
    mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
    mockCallEdge.mockResolvedValueOnce({
      data: { run_id: 'matching-run', status: 'pending' },
      error: null,
    });
    const execution = await server.getHandler('execute_recipe')!({
      ...CONFIRMED_EXECUTION,
      slug: 'weekly-ig',
      inputs: { options: { second: 2, first: 1 }, topic: 'Review' },
      preview_fingerprint: result.preview_fingerprint,
      response_format: 'json',
    });
    expect(execution.isError).toBeFalsy();
    expect(JSON.parse(execution.content[0].text).data.run_id).toBe('matching-run');
    expect(mockCallEdge.mock.calls.map(([, body]) => body.action)).toEqual([
      'get-recipe-details',
      'get-recipe-details',
      'execute-recipe',
    ]);
    expect(mockCallEdge.mock.calls[2][1]).toEqual({
      action: 'execute-recipe',
      slug: 'weekly-ig',
      inputs,
      ...CONFIRMED_EXECUTION,
    });
  });

  it('returns structured validation_error for non-JSON input without executing', async () => {
    mockCallEdge.mockResolvedValueOnce(NON_DISTRIBUTING_DETAILS);
    const result = await server.getHandler('execute_recipe')!({
      slug: 'weekly-ig',
      project_id: PROJECT_ID,
      inputs: { cost: Infinity },
    });
    expect(result.structuredContent.error.error_type).toBe('validation_error');
    expect(mockCallEdge).toHaveBeenCalledTimes(1);
  });
});

/**
 * 1b (2026-07-17 sweep): system recipes store inputs_schema as a JSON-Schema
 * OBJECT ({ type:'object', properties, required }) while user recipes store an
 * ARRAY of field descriptors. The default (text) formatter called
 * `.map` unconditionally → `r.inputs_schema.map is not a function` crash on
 * every list_recipes call that included a system recipe.
 */
describe('list_recipes inputs_schema object/array tolerance (1b)', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerRecipeTools(server as any);
  });

  const baseRecipe = {
    slug: 'sys-recipe',
    name: 'System Recipe',
    description: 'Built-in',
    category: 'content_creation',
    estimated_credits: 10,
    estimated_duration_seconds: 60,
    is_featured: false,
    steps: [{ id: 's1', type: 'generate', name: 'Generate' }],
  };

  it('list_recipes text format renders a JSON-Schema object inputs_schema without crashing', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        recipes: [
          {
            ...baseRecipe,
            inputs_schema: {
              type: 'object',
              properties: {
                topic: { type: 'string', title: 'Topic' },
                tone: { type: 'string' },
              },
              required: ['topic'],
            },
          },
        ],
      },
      error: null,
    });
    const result = await server.getHandler('list_recipes')!({ response_format: 'text' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('System Recipe');
    expect(result.content[0].text).toContain('Topic*');
    expect(result.content[0].text).toContain('tone');
  });

  it('list_recipes text format still renders array inputs_schema', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        recipes: [
          {
            ...baseRecipe,
            inputs_schema: [{ id: 'topic', label: 'Topic', type: 'string', required: true }],
          },
        ],
      },
      error: null,
    });
    const result = await server.getHandler('list_recipes')!({ response_format: 'text' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('Topic*');
  });

  it('list_recipes tolerates null/missing inputs_schema', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: { recipes: [{ ...baseRecipe, inputs_schema: null }] },
      error: null,
    });
    const result = await server.getHandler('list_recipes')!({ response_format: 'text' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('System Recipe');
  });

  it('get_recipe_details text format renders a JSON-Schema object inputs_schema', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: {
        recipe: {
          ...baseRecipe,
          inputs_schema: {
            type: 'object',
            properties: { topic: { type: 'string', description: 'What to post about' } },
            required: ['topic'],
          },
        },
      },
      error: null,
    });
    const result = await server.getHandler('get_recipe_details')!({
      slug: 'sys-recipe',
      response_format: 'text',
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('topic');
    expect(result.content[0].text).toContain('(required)');
  });
});
