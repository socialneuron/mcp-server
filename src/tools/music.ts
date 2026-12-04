import { withToolIdempotency } from '../lib/idempotency.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callEdgeFunction } from '../lib/edge-function.js';
import { checkRateLimit } from '../lib/rate-limit.js';
import { getDefaultUserId, resolveProjectStrict } from '../lib/supabase.js';
import {
  addAssetsGenerated,
  addCreditsUsed,
  checkAssetBudget,
  checkCreditBudget,
} from '../lib/budget.js';
import { MUSIC_CREDIT_ESTIMATES, formatCreditRange } from '../lib/creditEstimates.js';
import { MCP_VERSION } from '../lib/version.js';
import type { ResponseEnvelope } from '../types/index.js';

interface GenerateMusicResponse {
  taskId: string;
  asyncJobId: string | null;
  /** Compatibility alias for asyncJobId. */
  jobId?: string | null;
  status: string;
  model: string;
  estimatedTime: number;
  creditsDeducted: number;
  /** Canonical alias for creditsDeducted. */
  credits_used?: number;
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

const MUSIC_MODEL_ENUM = ['suno-v3.5', 'suno-v4', 'suno-v4.5', 'suno-v4.5plus', 'suno-v5'] as const;
const MUSIC_CREDIT_RANGE = formatCreditRange(MUSIC_CREDIT_ESTIMATES);

export function registerMusicTools(server: McpServer): void {
  server.tool(
    'generate_music',
    `Start an async AI music generation job (Suno) from a description. Returns a job_id immediately. Poll with check_status every 10-20s until complete; the finished track is an mp3 whose URL check_status returns (use get_media_url with the job_id for a fresh download link). Costs ${MUSIC_CREDIT_RANGE} credits depending on model; use get_credit_balance to confirm sufficient balance first. Custom lyrics are currently unavailable and rejected before generation. If this account cannot use a music model, the request is rejected with an error before any charge. For spoken narration use generate_voiceover instead.`,
    {
      request_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          'Optional retry key. Reuse only for the identical request; retries are not currently deduplicated.'
        ),
      prompt: z
        .string()
        .min(1)
        .max(3000)
        .describe(
          'Describe the track: mood, genre, instruments, tempo, and use. The description including appended style must fit within 3000 characters. Example: "Upbeat lo-fi hip hop with warm keys and soft vinyl crackle, 90 bpm, for a product demo." Without lyrics, Suno composes the whole song from this description.'
        ),
      model: z
        .enum(MUSIC_MODEL_ENUM)
        .describe(
          'REQUIRED. Suno model version — must exactly match one of the enum values (case-sensitive). Newer versions cost more credits.'
        ),
      lyrics: z
        .string()
        .max(5000)
        .optional()
        .describe(
          'Custom lyrics are currently unavailable. Supplying this field is rejected before generation; do not remove requested lyrics and retry without user approval.'
        ),
      style: z
        .string()
        .max(1000)
        .optional()
        .describe(
          'Optional style tags appended to the track description, e.g. "synthpop, female vocals, 120 bpm". The combined description must fit within 3000 characters.'
        ),
      instrumental: z
        .boolean()
        .optional()
        .describe('Set true for a track with no vocals. Defaults to false.'),
      project_id: z
        .string()
        .optional()
        .describe(
          'Project ID to associate the track with. Required when more than one project is ' +
            'accessible; omitted values auto-resolve only when exactly one project is accessible.'
        ),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async args =>
      withToolIdempotency('generate_music', args, async () => {
        const { prompt, model, lyrics, style, instrumental, project_id, response_format } = args;
        // The deployed custom-mode contract lacks a required title and the gateway
        // does not admit lyric text. Refuse it before project lookup or any spend.
        if (lyrics !== undefined) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'Custom lyrics are currently unavailable. No music generation was started. Do not remove requested lyrics and retry without user approval.',
              },
            ],
            isError: true,
          };
        }
        // The gateway admits user-authored prose under prompt. Keep style prose
        // there too: a separate style field rejects ordinary R&B, parentheses and
        // newlines. The existing input scanner still sees both original fields.
        const generationPrompt = style ? `${prompt}\nStyle: ${style}` : prompt;
        if (generationPrompt.length > 3000) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'The combined music description and style must not exceed 3000 characters. No music generation was started.',
              },
            ],
            isError: true,
          };
        }
        const format = response_format ?? 'text';
        const projectResolution = await resolveProjectStrict(project_id);
        if (!projectResolution.projectId) {
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  projectResolution.error ??
                  'A project_id is required for music generation. Configure an explicit project or use an API key scoped to exactly one project.',
              },
            ],
            isError: true,
          };
        }
        const resolvedProjectId = projectResolution.projectId;
        const userId = await getDefaultUserId();
        const assetBudget = checkAssetBudget();
        if (!assetBudget.ok) {
          return {
            content: [{ type: 'text' as const, text: assetBudget.message }],
            isError: true,
          };
        }
        const estimatedCost = MUSIC_CREDIT_ESTIMATES[model] ?? 90;
        const budgetCheck = checkCreditBudget(estimatedCost);
        if (!budgetCheck.ok) {
          return {
            content: [{ type: 'text' as const, text: budgetCheck.message }],
            isError: true,
          };
        }
        const rateLimit = checkRateLimit('generation', `generate_music:${userId}`);
        if (!rateLimit.allowed) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Rate limit exceeded. Retry in ~${rateLimit.retryAfter}s.`,
              },
            ],
            isError: true,
          };
        }

        const { data, error } = await callEdgeFunction<GenerateMusicResponse>(
          'kie-music-generate',
          {
            prompt: generationPrompt,
            model,
            ...(instrumental !== undefined && { instrumental }),
            projectId: resolvedProjectId,
          },
          { timeoutMs: 30_000 }
        );

        if (error) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Music generation failed to start: ${error}`,
              },
            ],
            isError: true,
          };
        }

        if (!data?.taskId && !data?.asyncJobId) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'Music generation failed: no job ID returned.',
              },
            ],
            isError: true,
          };
        }

        const jobId = data.asyncJobId || data.taskId;
        const estimated = data.estimatedTime ?? 30;
        const charged = Number(data.creditsDeducted ?? estimatedCost);
        addCreditsUsed(Number.isFinite(charged) ? charged : estimatedCost);
        addAssetsGenerated(1);

        if (format === 'json') {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  asEnvelope({
                    jobId,
                    taskId: data.taskId,
                    asyncJobId: data.asyncJobId,
                    model: data.model,
                    estimatedTime: estimated,
                    creditsDeducted: data.creditsDeducted,
                  }),
                  null,
                  2
                ),
              },
            ],
          };
        }
        return {
          content: [
            {
              type: 'text' as const,
              text: [
                `Music generation started successfully.`,
                `  Job ID: ${jobId}`,
                `  Model: ${data.model}`,
                `  Credits used: ${data.creditsDeducted}`,
                `  Estimated time: ~${estimated} seconds`,
                ``,
                `Use check_status with job_id="${jobId}" to poll for the result.`,
              ].join('\n'),
            },
          ],
        };
      })
  );
}
