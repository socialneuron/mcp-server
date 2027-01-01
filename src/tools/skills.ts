/**
 * Skills tools — `list_skills` + `run_skill`.
 *
 * Exposes Social Neuron's ContentSkill catalogue to Claude / Cursor /
 * ChatGPT via MCP. This is the strategic response to Higgsfield's
 * MCP wedge: every brand-locked workflow skill in SN becomes
 * one tool call away inside any AI assistant the user already uses.
 *
 * Architecture: internal audit notes
 * Competitive context: internal audit notes
 *
 * Current status (this file):
 *   - `list_skills`: ✅ returns the live `public.skills` catalogue via the
 *     mcp-data `get-skills` action; falls back to the vendored manifest on
 *     EF error or empty result (D5 release-1 fallback — remove in release-2).
 *   - `get_skill`: ✅ returns a single skill body + compiled section via the
 *     mcp-data `get-skill` action.
 *   - `run_skill` and `preview_skill`: return a planning preview and a
 *     link to the creation studio for manual content creation.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ToolProfile } from '../lib/tool-profile.js';
import { MCP_VERSION } from '../lib/version.js';
import type { ResponseEnvelope } from '../types/index.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import {
  SKILLS_MANIFEST,
  getSkill,
  listSkills,
  type SkillManifestEntry,
} from '../lib/skills-manifest.js';

/** Row shape returned by mcp-data `get-skills` (list — no full body). */
interface SkillCatalogRow {
  slug: string;
  kind: string;
  platform: string | null;
  model_id: string | null;
  tier_minimum: string;
  frontmatter: Record<string, unknown> | null;
  updated_at: string | null;
  body_chars: number;
  locked: boolean;
}

/** Row shape returned by mcp-data `get-skill` (single — full body). */
interface SkillDetail {
  slug: string;
  kind: string;
  platform: string | null;
  tier_minimum: string;
  frontmatter: Record<string, unknown> | null;
  body: string;
  compiled_section: string | null;
  recipe_slug: string | null;
  version: number;
  updated_at: string | null;
  locked: boolean;
}

/** Human-readable summary block for a single live-catalogue skill row. */
function renderCatalogRow(row: SkillCatalogRow): string {
  const lines: string[] = [];
  const platform = row.platform ? ` · ${row.platform}` : '';
  lines.push(`${row.slug} (${row.kind}${platform})`);
  const desc =
    row.frontmatter && typeof row.frontmatter.description === 'string'
      ? (row.frontmatter.description as string)
      : null;
  if (desc) lines.push(`  ${desc}`);
  if (row.locked) lines.push('  🔒 not enabled for this account');
  lines.push(
    `  Model: ${row.model_id ?? 'n/a'} · ${row.body_chars} chars` +
      (row.updated_at ? ` · updated ${row.updated_at}` : '')
  );
  return lines.join('\n');
}

// Plugin directories (ChatGPT) reject output that displays subscription plans.
// `locked` already tells the caller whether this account can use a skill, so
// the plan tier never leaves the server.
function omitPlanTier<T extends { tier_minimum: string }>(row: T): Omit<T, 'tier_minimum'> {
  const copy: Partial<T> = { ...row };
  delete copy.tier_minimum;
  return copy as Omit<T, 'tier_minimum'>;
}

/** Strip creator attribution from skill payloads returned to MCP clients. */
function omitSkillCreators(skill: SkillManifestEntry): Omit<SkillManifestEntry, 'inspiredBy'> {
  const copy: Partial<SkillManifestEntry> = { ...skill };
  delete copy.inspiredBy;
  return copy as Omit<SkillManifestEntry, 'inspiredBy'>;
}

function asEnvelope<T>(data: T): ResponseEnvelope<T> {
  return {
    _meta: {
      version: MCP_VERSION,
      timestamp: new Date().toISOString(),
    },
    data,
  };
}

const STUDIO_VALUES = ['video', 'avatar', 'carousel', 'voice', 'caption', 'edit'] as const;

/** Compose a human-readable summary block for a single skill. */
function renderSkillSummary(skill: SkillManifestEntry): string {
  const lines: string[] = [];
  lines.push(`${skill.name} (${skill.id})`);
  lines.push(`  Studio: ${skill.studio} · Category: ${skill.category}`);
  if (skill.featured) lines.push('  ⭐ Featured');
  lines.push(`  ${skill.shortDescription}`);
  lines.push(`  Hook: ${skill.hookFormula}`);
  lines.push(
    `  Cost: ~${skill.estimatedCredits} credits · ~${skill.estimatedSeconds}s · ${skill.stepCount} steps`
  );
  return lines.join('\n');
}

export function registerSkillsTools(server: McpServer, profile: ToolProfile = 'full'): void {
  const previewTool = profile === 'openai-review' ? 'preview_skill' : 'run_skill';
  // ---------------------------------------------------------------------------
  // list_skills
  // ---------------------------------------------------------------------------
  server.tool(
    'list_skills',
    'List Social Neuron content workflow skills available to the authenticated user. ' +
      'A skill is a brand-locked multi-step pipeline (research → hook → script → visuals → ' +
      'voice → captions → assembly → quality gate → schedule) inspired by documented viral ' +
      'patterns (MrBeast 3-second hook, Hormozi pattern interrupt, etc.). Use this tool when ' +
      'the user asks "what can SN do", "what skills are available", "show me viral templates", ' +
      `or before calling ${previewTool} so you can pick the right one.`,
    {
      studio: z
        .enum(STUDIO_VALUES)
        .optional()
        .describe('Filter to one studio (video, avatar, carousel, voice, caption, edit).'),
      featured_only: z
        .boolean()
        .optional()
        .describe('Return only featured (recommended) skills. Defaults to false.'),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Response format. Defaults to text — human-readable summary.'),
    },
    async ({ studio, featured_only, response_format }) => {
      const format = response_format ?? 'text';

      // Primary source: live public.skills catalogue via mcp-data get-skills.
      const { data: efData, error: efError } = await callEdgeFunction<{
        skills?: SkillCatalogRow[];
      }>('mcp-data', { action: 'get-skills' });
      const catalogRows = efData?.skills;

      if (!efError && Array.isArray(catalogRows) && catalogRows.length > 0) {
        // Two catalogues, one response (codex P2 2026-07-14): DB rows are GUIDE
        // skills (read via get_skill by slug); the vendored manifest entries are
        // workflow templates (previewed by id). The studio and featured_only
        // filters apply to workflows only.
        const workflows = listSkills({ studio, featuredOnly: featured_only });
        const guides = catalogRows.map(row => ({
          ...omitPlanTier(row),
          use_with: 'get_skill' as const,
        }));
        const total = guides.length + workflows.length;

        if (format === 'json') {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  asEnvelope({
                    count: total,
                    guides,
                    workflows: workflows.map(w => ({
                      ...omitSkillCreators(w),
                      use_with: previewTool,
                    })),
                  }),
                  null,
                  2
                ),
              },
            ],
          };
        }
        const guideBlocks = catalogRows
          .map(row => `${renderCatalogRow(row)}\n→ Read it: get_skill(slug: "${row.slug}")`)
          .join('\n\n');
        const workflowBlocks = workflows.map(renderSkillSummary).join('\n\n');
        const header = `${total} skill${total === 1 ? '' : 's'} available (${guides.length} guide${guides.length === 1 ? '' : 's'} · ${workflows.length} workflow${workflows.length === 1 ? '' : 's'})\n${'='.repeat(40)}`;
        const sections = [
          `GUIDES — living how-to documents. Fetch with get_skill(slug).\n\n${guideBlocks}`,
          workflows.length > 0
            ? `WORKFLOWS — content pipelines. Get a planning preview with ${previewTool}(skill_id).\n\n${workflowBlocks}`
            : '',
        ].filter(Boolean);
        return {
          content: [{ type: 'text' as const, text: `${header}\n\n${sections.join('\n\n')}` }],
        };
      }

      // Fallback (D5 release-1): vendored manifest when the EF errors or returns
      // no rows. Delete once the DB catalogue is the sole source (release-2).
      const skills = listSkills({ studio, featuredOnly: featured_only });

      if (format === 'json') {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                asEnvelope({ count: skills.length, skills: skills.map(omitSkillCreators) }),
                null,
                2
              ),
            },
          ],
        };
      }

      if (skills.length === 0) {
        return {
          content: [
            {
              type: 'text' as const,
              text:
                'No skills match the filter.' +
                (studio ? ` Studio "${studio}" has no skills yet.` : '') +
                '\n\nAvailable studios with skills: ' +
                Array.from(new Set(SKILLS_MANIFEST.map(s => s.studio))).join(', '),
            },
          ],
        };
      }

      const blocks = skills.map(renderSkillSummary).join('\n\n');
      const header = `${skills.length} skill${skills.length === 1 ? '' : 's'} available\n${'='.repeat(40)}`;
      return {
        content: [{ type: 'text' as const, text: `${header}\n\n${blocks}` }],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // run_skill
  // ---------------------------------------------------------------------------
  for (const previewName of ['run_skill', 'preview_skill'] as const) {
    server.tool(
      previewName,
      'Preview only: returns a structured run preview, estimated credits, and a dashboard deep link — it does not execute the skill. ' +
        'Reads the local workflow manifest and echoes supplied inputs. Estimates are not a quote. ' +
        'Open the dashboard link to configure and launch a workflow separately. No brand lookup, generation, or scheduling occurs. Call list_skills first to discover available skill ids.',
      {
        skill_id: z
          .string()
          .describe(
            'The id of the skill to preview (e.g. "skill-brand-locked-viral-hook-reel"). ' +
              'Use list_skills to discover available ids.'
          ),
        topic: z
          .string()
          .min(1)
          .describe('What the content is about (e.g. "why we built Social Neuron").'),
        audience: z
          .string()
          .optional()
          .describe(
            'Who the content is for (e.g. "first-time founders"). Omitted values remain unset; no brand profile is loaded.'
          ),
        hook: z
          .string()
          .optional()
          .describe('Optional explicit hook. This preview does not draft or score hooks.'),
        cta: z
          .string()
          .optional()
          .describe('Optional call-to-action override. Omitted values remain unset.'),
        response_format: z
          .enum(['text', 'json'])
          .optional()
          .describe('Response format. Defaults to text.'),
      },
      async ({ skill_id, topic, audience, hook, cta, response_format }) => {
        const skill = getSkill(skill_id);
        const format = response_format ?? 'text';

        if (!skill) {
          const knownIds = SKILLS_MANIFEST.map(s => s.id).join(', ');
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  `Unknown skill_id "${skill_id}". Available skills: ${knownIds}. ` +
                  'Call list_skills for descriptions.',
              },
            ],
            isError: true,
          };
        }

        const creationStudioUrl = 'https://socialneuron.com/dashboard/creation';
        const previewNotes = [
          'Planning preview only: nothing was generated or charged.',
          `Build content manually in the creation studio (${creationStudioUrl}) or use generate_content / create_carousel.`,
        ];
        const inputs = { topic, audience, hook, cta };
        const previewedAt = new Date().toISOString();

        if (format === 'json') {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  asEnvelope({
                    status: 'preview',
                    skill: omitSkillCreators(skill),
                    inputs,
                    creationStudioUrl,
                    previewedAt,
                    note: previewNotes.join(' '),
                  }),
                  null,
                  2
                ),
              },
            ],
          };
        }

        const lines = [
          `Workflow preview: ${skill.name}`,
          '='.repeat(40),
          '',
          skill.shortDescription,
          '',
          `Hook formula: ${skill.hookFormula}`,
          '',
          'Inputs',
          `  topic    : ${topic}`,
          `  audience : ${audience ?? '(not supplied)'}`,
          `  hook     : ${hook ?? '(not supplied; no drafting performed)'}`,
          `  cta      : ${cta ?? '(not supplied)'}`,
          '',
          'Plan',
          `  ${skill.stepCount} steps · ~${skill.estimatedCredits} credits · ~${skill.estimatedSeconds}s wall time`,
          '',
          ...previewNotes,
        ];

        return {
          content: [{ type: 'text' as const, text: lines.join('\n') }],
        };
      }
    );
  }

  // ---------------------------------------------------------------------------
  // get_skill
  // ---------------------------------------------------------------------------
  server.tool(
    'get_skill',
    'Fetch the full body of a single Social Neuron skill by slug — the hand-maintained ' +
      'strategy/specs plus the machine-maintained "what\'s working now" compiled section. ' +
      'For when the user wants the actual playbook for a platform (e.g. "show me the TikTok ' +
      'skill"); slugs come from list_skills. Returns the skill body, compiled section, tier, ' +
      'and linked recipe slug (if any).',
    {
      slug: z
        .string()
        .describe('The skill slug (e.g. "tiktok-content"). Use list_skills to discover slugs.'),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Response format. Defaults to text.'),
    },
    async ({ slug, response_format }) => {
      const format = response_format ?? 'text';

      const { data, error } = await callEdgeFunction<{ skill: SkillDetail | null }>('mcp-data', {
        action: 'get-skill',
        slug,
      });

      if (error) {
        return {
          content: [{ type: 'text' as const, text: `Failed to load skill "${slug}": ${error}` }],
          isError: true,
        };
      }

      const skill = data?.skill;
      if (!skill) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `No skill found with slug "${slug}". Call list_skills to see available skills.`,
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
              text: JSON.stringify(asEnvelope(omitPlanTier(skill)), null, 2),
            },
          ],
        };
      }

      const platform = skill.platform ? ` · ${skill.platform}` : '';
      const versionLabel = skill.version != null ? `version ${skill.version}` : '';
      const metaLine = [
        skill.locked ? '🔒 not enabled for this account' : '',
        versionLabel,
        skill.recipe_slug ? `recipe: ${skill.recipe_slug}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      const header = [
        `${skill.slug} (${skill.kind}${platform})`,
        '='.repeat(40),
        ...(metaLine ? [metaLine] : []),
        '',
      ].join('\n');

      const compiled = skill.compiled_section
        ? `\n\n--- What's working now ---\n${skill.compiled_section}`
        : '';

      return {
        content: [{ type: 'text' as const, text: `${header}${skill.body ?? ''}${compiled}` }],
      };
    }
  );
}
