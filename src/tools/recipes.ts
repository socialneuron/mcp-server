import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callEdgeFunction } from '../lib/edge-function.js';
import { MCP_VERSION } from '../lib/version.js';
import { hasScope } from '../auth/scopes.js';
import { getAuthenticatedScopes } from '../lib/supabase.js';
import { getRequestScopes } from '../lib/request-context.js';
import { recipePreviewFingerprint } from '../lib/recipe-preview.js';
import { toolError } from '../lib/tool-error.js';
import { SONG_RIGHTS_NOTE } from './music.js';
import type { ResponseEnvelope } from '../types/index.js';

/**
 * Recipe step types whose execution egresses content (publishing to a
 * connected account, or calling out to an external webhook). A recipe
 * carrying one of these is a distribution surface, not just a write surface —
 * executing it requires mcp:distribute. The set matches the backend's own
 * distribution-effect classification; the backend independently re-validates
 * effects and scopes at execution time, so this pre-flight exists to give
 * agents a clean, actionable refusal instead of a raw backend 403.
 */
const DISTRIBUTION_STEP_TYPES = new Set(['distribute', 'webhook']);

function asEnvelope<T>(data: T): ResponseEnvelope<T> {
  return {
    _meta: {
      version: MCP_VERSION,
      timestamp: new Date().toISOString(),
    },
    data,
  };
}

interface RecipeRow {
  id: string;
  version: string | null;
  project_id: string | null;
  slug: string;
  name: string;
  description: string;
  icon: string;
  category: string;
  estimated_credits: number | null;
  estimated_duration_seconds: number | null;
  is_featured: boolean;
  /**
   * User recipes store an ARRAY of field descriptors; system recipes store a
   * JSON-Schema OBJECT ({ type: 'object', properties, required }). Treat as
   * unknown and normalize via {@link normalizeRecipeInputs} — calling `.map`
   * directly crashed every text-format list_recipes call that included a
   * system recipe (live sweep 2026-07-17: "r.inputs_schema.map is not a
   * function").
   */
  inputs_schema: unknown;
  default_inputs: Record<string, unknown> | null;
  requires_approval: boolean | null;
  approval_policy: Record<string, unknown> | null;
  graduation_config: Record<string, unknown> | null;
  max_retries: number | null;
  pillar_slug: string[] | null;
  steps: Array<{ id: string; type: string; name: string }>;
  /**
   * Computed on read by mcp-data (recipeActions.ts computeRecipeSuccessRates)
   * from recipe_runs over `success_rate_window` — the stored `recipes.success_rate`
   * column is dead (never updated past its 0.00 default). Optional so old cached
   * shapes / tests without it don't break rendering.
   */
  success_rate?: number;
  success_rate_window?: string;
}

export interface RecipeInputField {
  id: string;
  label: string;
  type: string;
  required: boolean;
  placeholder?: string;
}

/** Normalizes either inputs_schema shape (array | JSON-Schema object) to a field list. */
export function normalizeRecipeInputs(schema: unknown): RecipeInputField[] {
  if (Array.isArray(schema)) {
    return schema
      .filter((f): f is Record<string, unknown> => !!f && typeof f === 'object')
      .map(f => ({
        id: typeof f.id === 'string' ? f.id : '',
        label: typeof f.label === 'string' ? f.label : typeof f.id === 'string' ? f.id : 'input',
        type: typeof f.type === 'string' ? f.type : 'string',
        required: f.required === true,
        ...(typeof f.placeholder === 'string' ? { placeholder: f.placeholder } : {}),
      }));
  }
  if (schema && typeof schema === 'object') {
    const obj = schema as Record<string, unknown>;
    const properties = obj.properties;
    if (properties && typeof properties === 'object') {
      const required = new Set(
        Array.isArray(obj.required) ? obj.required.filter(r => typeof r === 'string') : []
      );
      return Object.entries(properties as Record<string, unknown>).map(([key, rawDef]) => {
        const def = rawDef && typeof rawDef === 'object' ? (rawDef as Record<string, unknown>) : {};
        return {
          id: key,
          label: typeof def.title === 'string' ? def.title : key,
          type: typeof def.type === 'string' ? def.type : 'string',
          required: required.has(key),
          ...(typeof def.description === 'string' ? { placeholder: def.description } : {}),
        };
      });
    }
  }
  return [];
}

interface RecipeRunRow {
  id: string;
  recipe_id: string;
  status: string;
  progress: number;
  current_step: string | null;
  credits_used: number;
  created_at: string;
  completed_at: string | null;
  outputs: Record<string, unknown> | null;
}

export function registerRecipeTools(server: McpServer): void {
  // ---------------------------------------------------------------------------
  // list_recipes
  // ---------------------------------------------------------------------------
  server.tool(
    'list_recipes',
    'List available recipe templates. Recipes are pre-built multi-step workflows like "Weekly Instagram Calendar" or "Product Launch Sequence" that automate common content operations. Use this to discover what recipes are available before running one.',
    {
      category: z
        .enum([
          'content_creation',
          'distribution',
          'repurposing',
          'analytics',
          'engagement',
          'general',
        ])
        .optional()
        .describe('Filter by category. Omit to list all.'),
      featured_only: z
        .boolean()
        .optional()
        .describe('If true, only return featured recipes. Defaults to false.'),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async ({ category, featured_only, response_format }) => {
      const format = response_format ?? 'text';

      const { data: result, error: efError } = await callEdgeFunction<{
        recipes: RecipeRow[];
      }>('mcp-data', {
        action: 'list-recipes',
        category: category ?? null,
        featured_only: featured_only ?? false,
      });

      if (efError) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error fetching recipes: ${efError}`,
            },
          ],
          isError: true,
        };
      }

      const recipes = result?.recipes ?? [];

      if (format === 'json') {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(asEnvelope(recipes)),
            },
          ],
        };
      }

      if (recipes.length === 0) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'No recipes found. Recipes are pre-built automation templates — check back after setup.',
            },
          ],
        };
      }

      const lines = recipes.map(
        r =>
          `**${r.name}** (${r.slug})\n  ${r.description}\n  Category: ${r.category} | Credits: ~${r.estimated_credits} | Steps: ${r.steps.length}${r.is_featured ? ' | ⭐ Featured' : ''}${typeof r.success_rate === 'number' ? ` | Success: ${r.success_rate}% (${r.success_rate_window ?? '30d'})` : ''}\n  Inputs: ${normalizeRecipeInputs(
            r.inputs_schema
          )
            .map(i => `${i.label}${i.required ? '*' : ''}`)
            .join(', ')}`
      );

      return {
        content: [
          {
            type: 'text' as const,
            text: `## Available Recipes (${recipes.length})\n\n${lines.join('\n\n')}`,
          },
        ],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // get_recipe_details
  // ---------------------------------------------------------------------------
  server.tool(
    'get_recipe_details',
    'Get full details of a recipe template including all steps, input schema, and estimated costs. Pass project_id to read a recipe scoped to that accessible brand; omit it for global templates only. Use execute_recipe in preview mode to obtain the fingerprint required for execution.',
    {
      slug: z.string().describe('Recipe slug (e.g., "weekly-instagram-calendar")'),
      project_id: z
        .string()
        .uuid()
        .optional()
        .describe('Project UUID for brand-scoped recipes. Omit for global templates only.'),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async ({ slug, project_id, response_format }) => {
      const format = response_format ?? 'text';
      if (project_id !== undefined && !z.string().uuid().safeParse(project_id).success) {
        return toolError('validation_error', 'Provide a valid project_id UUID for recipe details.');
      }

      const { data: result, error: efError } = await callEdgeFunction<{
        recipe: RecipeRow | null;
      }>(
        'mcp-data',
        {
          action: 'get-recipe-details',
          slug,
          // The gateway can still inject a key-scoped project. Preserve the
          // caller's global-only intent with this narrowing read marker.
          ...(project_id !== undefined ? { project_id } : { global_only: true }),
        },
        { skipProjectIdEnrichment: true }
      );

      if (efError) {
        return toolError(
          /validation_error/i.test(efError)
            ? 'validation_error'
            : /access denied|permission_denied|HTTP 403/i.test(efError)
              ? 'permission_denied'
              : 'upstream_error',
          `Error: ${efError}`
        );
      }

      const recipe = result?.recipe;
      if (!recipe) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Recipe "${slug}" not found. Use list_recipes to see available recipes.`,
            },
          ],
          isError: true,
        };
      }

      if (format === 'json') {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(asEnvelope(recipe)),
            },
          ],
        };
      }

      const stepsText = recipe.steps
        .map((s, i) => `  ${i + 1}. **${s.name}** (${s.type})`)
        .join('\n');

      const inputsText = normalizeRecipeInputs(recipe.inputs_schema)
        .map(
          i =>
            `  - **${i.label}**${i.required ? ' (required)' : ''}: ${i.type}${i.placeholder ? ` — e.g., "${i.placeholder}"` : ''}`
        )
        .join('\n');

      return {
        content: [
          {
            type: 'text' as const,
            text: [
              `## ${recipe.name}`,
              recipe.description,
              '',
              `**Category:** ${recipe.category}`,
              `**Estimated credits:** ${typeof recipe.estimated_credits === 'number' && Number.isFinite(recipe.estimated_credits) ? `~${recipe.estimated_credits}` : 'unavailable'}`,
              `**Estimated time:** ${typeof recipe.estimated_duration_seconds === 'number' && Number.isFinite(recipe.estimated_duration_seconds) ? `~${Math.round(recipe.estimated_duration_seconds / 60)} minutes` : 'unavailable'}`,
              ...(typeof recipe.success_rate === 'number'
                ? [
                    `**Success rate:** ${recipe.success_rate}% (${recipe.success_rate_window ?? '30d'})`,
                  ]
                : []),
              '',
              '### Steps',
              stepsText,
              '',
              '### Required Inputs',
              inputsText,
            ].join('\n'),
          },
        ],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // execute_recipe
  // ---------------------------------------------------------------------------
  server.tool(
    'execute_recipe',
    'Preview a recipe template, its full steps, effects, and stored credit estimate for an explicit project without starting a run. After reviewing it, execute with its preview_fingerprint plus dry_run=false, confirm=true, and approval_confirmed=true. The fingerprint binds the recipe definition, project, and inputs; it is not authorization or replay protection. Confirmation does not approve generated content or bypass recipe approval gates. Execution returns a run_id for get_recipe_run_status. Publishing or webhook steps additionally require mcp:distribute.',
    {
      slug: z.string().describe('Recipe slug (e.g., "weekly-instagram-calendar")'),
      project_id: z
        .string()
        .uuid()
        .describe('Explicit project UUID whose brand and budget this run uses.'),
      inputs: z
        // zod v4 requires an explicit key type — the legacy single-arg form
        // `z.record(z.unknown())` leaves the value type undefined and crashes the
        // SDK's tools/list JSON-schema serializer (recordProcessor reads `_zod` of
        // undefined). Mirror the two-arg form used everywhere else.
        .record(z.string(), z.unknown())
        .describe(
          'Input values matching the recipe input schema. Use get_recipe_details to see required inputs.'
        ),
      dry_run: z
        .boolean()
        .default(true)
        .describe(
          'Defaults to true: preview only, without starting a run. Set false only after reviewing the preview.'
        ),
      confirm: z
        .boolean()
        .default(false)
        .describe(
          'Explicitly confirm starting this recipe with the previewed project, inputs, effects, and credit estimate.'
        ),
      approval_confirmed: z
        .boolean()
        .default(false)
        .describe(
          'Acknowledge the execution preview. This does not approve generated content or bypass recipe approval gates.'
        ),
      preview_fingerprint: z
        .string()
        .optional()
        .describe(
          'Fingerprint returned by the execution preview. Required when confirming the same recipe definition, project, and inputs.'
        ),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async ({
      slug,
      project_id,
      inputs,
      dry_run,
      confirm,
      approval_confirmed,
      preview_fingerprint,
      response_format,
    }) => {
      const format = response_format ?? 'text';

      if (!z.string().uuid().safeParse(project_id).success) {
        return toolError(
          'validation_error',
          'Provide an explicit project_id UUID to preview or execute this recipe.'
        );
      }

      // A visible, readable recipe is required for an informed preview. The
      // backend still rechecks project access, effects, scopes, and approval gates
      // at execution time; client confirmation is not a content approval.
      const { data: details, error: detailsError } = await callEdgeFunction<{
        recipe: RecipeRow | null;
        success?: boolean;
        error?: string;
      }>('mcp-data', {
        action: 'get-recipe-details',
        slug,
        project_id,
      });

      const recipe = details?.recipe;
      const steps = recipe?.steps;
      if (
        detailsError ||
        details?.success === false ||
        !recipe ||
        !Array.isArray(steps) ||
        steps.some(step => !step || typeof step.type !== 'string' || !step.type.trim())
      ) {
        const error =
          detailsError || details?.error || 'Recipe is not visible or its steps are unavailable.';
        return toolError(
          /validation_error/i.test(error)
            ? 'validation_error'
            : /access denied|permission_denied|HTTP 403/i.test(error)
              ? 'permission_denied'
              : 'upstream_error',
          `Error: could not preview recipe "${slug}". ${error} No run was started.`
        );
      }

      const distributionSteps = steps.filter(step => DISTRIBUTION_STEP_TYPES.has(step.type.trim()));
      const makesSong = steps.some(step => step.type.trim() === 'generate_music');
      let fingerprint: string;
      try {
        fingerprint = recipePreviewFingerprint(recipe, project_id, inputs);
      } catch {
        return toolError(
          'validation_error',
          'Recipe definition or inputs cannot be represented as a complete JSON execution preview. No run was started.'
        );
      }
      const confirmationMissing =
        dry_run === false && (confirm !== true || approval_confirmed !== true);
      if (dry_run !== false || confirmationMissing) {
        const preview = {
          dry_run: true,
          executed: false,
          project_id,
          preview_fingerprint: fingerprint,
          recipe: {
            id: recipe.id,
            version: recipe.version,
            project_id: recipe.project_id,
            slug: recipe.slug,
            name: recipe.name,
            description: recipe.description,
            requires_approval: recipe.requires_approval,
            approval_policy: recipe.approval_policy,
            graduation_config: recipe.graduation_config,
            max_retries: recipe.max_retries,
            pillar_slug: recipe.pillar_slug,
            inputs_schema: recipe.inputs_schema,
            default_inputs: recipe.default_inputs,
            steps,
          },
          inputs,
          cost_estimate: {
            credits: recipe.estimated_credits ?? null,
            duration_seconds: recipe.estimated_duration_seconds ?? null,
            note: 'Stored recipe estimate, not a guaranteed final cost or spending cap.',
          },
          effects: {
            step_types: [...new Set(steps.map(step => step.type))],
            distribution_steps: distributionSteps,
            approval_steps: steps.filter(step => step.type.trim() === 'approval_gate'),
            requires_distribution_scope: distributionSteps.length > 0,
            ...(makesSong ? { song_rights_note: SONG_RIGHTS_NOTE } : {}),
          },
          execution_requirements: {
            dry_run: false,
            confirm: true,
            approval_confirmed: true,
            preview_fingerprint: fingerprint,
          },
          message:
            'No run was started. Review the project, inputs, steps, effects, and estimate before confirming execution. Generated content remains subject to recipe approval gates.',
          ...(confirmationMissing
            ? {
                error:
                  'Execution requires confirm=true and approval_confirmed=true after reviewing this preview.',
              }
            : {}),
        };
        if (confirmationMissing) {
          return toolError('validation_error', preview.error!, { details: { preview } });
        }
        return {
          content: [
            {
              type: 'text' as const,
              text:
                format === 'json'
                  ? JSON.stringify(asEnvelope(preview))
                  : [
                      `Recipe "${recipe.name}" preview — no run was started.`,
                      `**Recipe:** ${recipe.id} (version ${JSON.stringify(recipe.version)})`,
                      `**Recipe project:** ${JSON.stringify(recipe.project_id)}`,
                      `**Project:** ${project_id}`,
                      `**Preview fingerprint:** ${fingerprint}`,
                      `**Stored estimate:** ${recipe.estimated_credits ?? 'unavailable'} credits (not a guaranteed final cost or spending cap)`,
                      `**Stored duration estimate:** ${recipe.estimated_duration_seconds ?? 'unavailable'} seconds`,
                      `**Recipe approval required:** ${JSON.stringify(recipe.requires_approval)}`,
                      `**Approval policy:** ${JSON.stringify(recipe.approval_policy)}`,
                      `**Graduation configuration:** ${JSON.stringify(recipe.graduation_config)}`,
                      `**Maximum retries:** ${JSON.stringify(recipe.max_retries)}`,
                      `**Content pillars:** ${JSON.stringify(recipe.pillar_slug)}`,
                      '**Steps and effects:**',
                      ...steps.map((step, index) => `${index + 1}. ${step.name} (${step.type})`),
                      `**Full step definitions:** ${JSON.stringify(steps)}`,
                      distributionSteps.length
                        ? 'Publishing or webhook effects require mcp:distribute.'
                        : 'No publishing or webhook steps in this recipe.',
                      makesSong ? `This recipe makes a song. ${SONG_RIGHTS_NOTE}` : '',
                      `**Inputs:** ${JSON.stringify(inputs)}`,
                      `**Recipe defaults:** ${JSON.stringify(recipe.default_inputs)}`,
                      'Generated content remains subject to recipe approval gates.',
                      'After reviewing this preview, pass its preview_fingerprint and the same project and inputs with dry_run=false, confirm=true, and approval_confirmed=true to execute.',
                    ]
                      .filter(Boolean)
                      .join('\n'),
            },
          ],
        };
      }

      if (
        typeof preview_fingerprint !== 'string' ||
        !/^v1:[a-f0-9]{64}$/.test(preview_fingerprint)
      ) {
        return toolError(
          'validation_error',
          'Execution requires the preview_fingerprint returned by a recipe preview. Preview the recipe before confirming. No run was started.'
        );
      }
      if (preview_fingerprint !== fingerprint) {
        return toolError(
          'validation_error',
          'The recipe definition, project, or inputs changed since the preview. Request and review a fresh preview before confirming. No run was started.'
        );
      }

      const distributionStep = distributionSteps[0];
      if (distributionStep) {
        const scopes = getRequestScopes() ?? getAuthenticatedScopes();
        if (!hasScope(scopes ?? [], 'mcp:distribute')) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Recipe "${slug}" includes a distribution step ("${distributionStep.name}") and requires the mcp:distribute scope. Your session does not have it — re-authenticate with a key or connection that grants mcp:distribute, or run a recipe without a distribution step.`,
              },
            ],
            isError: true,
          };
        }
      }

      const { data: result, error: efError } = await callEdgeFunction<{
        run_id?: string;
        status?: string;
        message?: string;
        success?: boolean;
        error?: string;
      }>('mcp-data', {
        action: 'execute-recipe',
        slug,
        project_id,
        inputs,
        dry_run,
        confirm,
        approval_confirmed,
      });

      if (
        efError ||
        result?.success === false ||
        typeof result?.run_id !== 'string' ||
        !result.run_id.trim()
      ) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${efError || result?.error || (result?.success === false ? 'Recipe execution was rejected.' : 'Recipe execution did not return a run_id. Check recipe run history before retrying.')}`,
            },
          ],
          isError: true,
        };
      }

      if (format === 'json') {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(asEnvelope(result)),
            },
          ],
        };
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: `Recipe "${slug}" started.\n\n**Run ID:** ${result?.run_id}\n**Status:** ${result?.status}\n\n${result?.message || 'Use get_recipe_run_status to check progress.'}`,
          },
        ],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // get_recipe_run_status
  // ---------------------------------------------------------------------------
  server.tool(
    'get_recipe_run_status',
    'Check the status of a running recipe execution. Shows progress, current step, credits used, and outputs when complete.',
    {
      run_id: z.string().describe('The recipe run ID returned by execute_recipe'),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async ({ run_id, response_format }) => {
      const format = response_format ?? 'text';

      const { data: result, error: efError } = await callEdgeFunction<{
        run: RecipeRunRow | null;
      }>('mcp-data', {
        action: 'get-recipe-run-status',
        run_id,
      });

      if (efError) {
        return {
          content: [{ type: 'text' as const, text: `Error: ${efError}` }],
          isError: true,
        };
      }

      const run = result?.run;
      if (!run) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Run "${run_id}" not found.`,
            },
          ],
          isError: true,
        };
      }

      if (format === 'json') {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(asEnvelope(run)),
            },
          ],
        };
      }

      const statusEmoji =
        run.status === 'completed'
          ? 'Done'
          : run.status === 'failed'
            ? 'Failed'
            : run.status === 'running'
              ? 'Running'
              : run.status;

      return {
        content: [
          {
            type: 'text' as const,
            text: [
              `**Recipe Run:** ${run.id}`,
              `**Status:** ${statusEmoji}`,
              typeof run.progress === 'number' && Number.isFinite(run.progress)
                ? `**Progress:** ${run.progress}%`
                : '',
              run.current_step ? `**Current step:** ${run.current_step}` : '',
              `**Credits used:** ${typeof run.credits_used === 'number' && Number.isFinite(run.credits_used) ? run.credits_used : 'unavailable'}`,
              run.completed_at ? `**Completed:** ${run.completed_at}` : '',
              run.outputs
                ? `\n**Outputs:**\n\`\`\`json\n${JSON.stringify(run.outputs, null, 2)}\n\`\`\``
                : '',
            ]
              .filter(Boolean)
              .join('\n'),
          },
        ],
      };
    }
  );
}
