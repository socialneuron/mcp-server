import { carouselPlatformRefusal } from '../lib/carousel-platform.js';
import { withToolIdempotency } from '../lib/idempotency.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callEdgeFunction, type EdgeFailure } from '../lib/edge-function.js';
import { resolveMediaSettings, ESTIMATE_SOUND_ON_MODELS } from '../lib/media-quote-options.js';
import { checkRateLimit } from '../lib/rate-limit.js';
import {
  getDefaultUserId,
  getDefaultProjectId,
  listAccessibleProjectsWithAccountStatus,
  resolveProjectStrict,
} from '../lib/supabase.js';
import { sanitizeDbError } from '../lib/sanitize-error.js';
import { toolError, stripInternalRefs } from '../lib/tool-error.js';
import type {
  GenerateVideoResponse,
  GenerateImageResponse,
  JobStatusResponse,
  ResponseEnvelope,
} from '../types/index.js';
import { MCP_VERSION } from '../lib/version.js';
import { buildCheckStatusPayload } from '../lib/checkStatusShape.js';

import {
  addAssetsGenerated,
  addCreditsUsed,
  checkAssetBudget,
  checkCreditBudget,
  getCurrentBudgetStatus,
} from '../lib/budget.js';
import {
  VIDEO_CREDIT_ESTIMATES,
  defaultVideoDuration,
  estimateVideoCredits,
  IMAGE_CREDIT_ESTIMATES,
  formatCreditRange,
} from '../lib/creditEstimates.js';

interface AsyncJob {
  id: string;
  external_id: string | null;
  status: string;
  job_type: string;
  model: string;
  result_url: string | null;
  error_message: string | null;
  credits_cost: number | null;
  credits_reserved?: number | null;
  credits_charged?: number | null;
  credits_refunded?: number | null;
  billing_status?: string | null;
  failure_reason?: string | null;
  created_at: string;
  completed_at: string | null;
  result_metadata?: {
    all_urls?: string[];
    model_requested?: string;
    model_delivered?: string;
    fallback_reason?: string;
    [key: string]: unknown;
  } | null;
}

// All status lookups are reads. Preserve typed failures and turn thrown
// transport errors into the same structured recovery path without raw details.
async function statusRead<T>(name: string, body: Record<string, unknown>) {
  try {
    return await callEdgeFunction<T>(name, body);
  } catch {
    return { data: null, error: 'Status read failed', failure: { kind: 'network' as const } };
  }
}

export function isPollableJobId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value);
}

const JOB_STATES = new Set([
  'queued',
  'pending',
  'processing',
  'completed',
  'failed',
  'cancelled',
  'canceled',
]);

function validStatusRow(job: AsyncJob | null | undefined): job is AsyncJob {
  return (
    !!job &&
    isPollableJobId(job.id) &&
    typeof job.job_type === 'string' &&
    JOB_STATES.has(job.status) &&
    (job.result_url == null || typeof job.result_url === 'string')
  );
}

const MAX_STATUS_POLLS = 10;
const pollAdvice = (seconds: number) =>
  `Wait at least ${seconds} seconds before checking the same job_id. Stop after ${MAX_STATUS_POLLS} checks and verify the job before starting another generation.`;

function lookupFailure(failure?: EdgeFailure, status?: number) {
  const http = failure?.kind === 'http' ? failure : undefined;
  const code = http?.status ?? status;
  if (failure?.kind === 'auth' || code === 401 || code === 403) {
    return toolError('permission_denied', 'This connection cannot read the job.', {
      recover_with: ['Check the connection and project before polling again.'],
    });
  }
  const wait = http?.retryAfterMs ?? 15_000;
  const seconds = Math.max(1, Math.ceil(wait / 1000));
  return toolError(
    code === 429 ? 'rate_limited' : 'upstream_error',
    code === 429
      ? 'Job status checks are rate limited.'
      : 'Unable to verify the current job status.',
    {
      details: {
        retry_after_ms: wait,
        retry_after_seconds: seconds,
        max_poll_attempts: MAX_STATUS_POLLS,
      },
      recover_with: [pollAdvice(seconds)],
    }
  );
}

function pollGuidance(status: string, jobType: string) {
  if (!['queued', 'pending', 'processing'].includes(status)) return undefined;
  const seconds = jobType.includes('image') ? 10 : 15;
  return {
    poll_after_seconds: seconds,
    max_poll_attempts: MAX_STATUS_POLLS,
    guidance: pollAdvice(seconds),
  };
}

function buildFallbackDisclosureLine(meta: AsyncJob['result_metadata']): string | null {
  const requested = meta?.model_requested;
  const delivered = meta?.model_delivered;
  if (!requested || !delivered || requested === delivered) return null;
  const reason = meta?.fallback_reason ? ` (upstream failure: ${meta.fallback_reason})` : '';
  return `Note: requested "${requested}" but delivered "${delivered}"${reason} — cost never exceeds the requested model's credit estimate.`;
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

const VIDEO_MODEL_ENUM = [
  'seedance-2-fast',
  'kling-3',
  'grok-imagine',
  'veo3-lite',
  'kling-3-pro',
  'seedance-2',
  'seedance-2.5',
  'wan-2.6',
  'gemini-omni-video',
  'hailuo-02-standard',
  'seedance-1.5-pro',
  'kling',
  'muse-2',
  'seedance-2.6-flash',
  'seedance-2.6',
  'grok-imagine-1.5',
  'minimax-h3',
  'wan-3.0',
  'kling-4-flash',
] as const;

const DEFAULT_VIDEO_AUDIO_MODELS = new Set([
  'veo3-lite',
  'seedance-2',
  'seedance-2-fast',
  'seedance-2.5',
  'muse-2',
  'seedance-2.6-flash',
  'seedance-2.6',
  'grok-imagine-1.5',
  'wan-3.0',
]);

const VIDEO_REFERENCE_IMAGE_LIMITS: Partial<Record<(typeof VIDEO_MODEL_ENUM)[number], number>> = {
  'seedance-2': 10,
  'seedance-2-fast': 10,
  'seedance-2.5': 30,
  'gemini-omni-video': 7,
  'veo3-lite': 3,
  'muse-2': 20,
  'seedance-2.6-flash': 10,
  'seedance-2.6': 30,
  'grok-imagine-1.5': 7,
  'minimax-h3': 3,
  'wan-3.0': 5,
  'kling-4-flash': 5,
};

// Composed once at module load so `generate_image`'s description can never
// hand-drift from IMAGE_CREDIT_ESTIMATES, the same table the estimate lookup
// below uses to budget-check every call. See ../lib/creditEstimates.ts (#3839).
const IMAGE_CREDIT_RANGE = formatCreditRange(IMAGE_CREDIT_ESTIMATES);

export function registerContentTools(server: McpServer): void {
  // Capture the operator's verified backend rollout once for this registration.
  // Default-off protects capped requests if hosted MCP auto-deploys before the image EF.
  const imageCreditLimitEnabled = process.env.MCP_IMAGE_CREDIT_LIMIT_ENABLED === 'true';
  // ---------------------------------------------------------------------------
  // generate_video
  // ---------------------------------------------------------------------------
  server.tool(
    'generate_video',
    'Start an async AI video generation job — returns a job_id immediately. Poll with check_status every 10-30s until complete. ' +
      'Available models and accepted options are defined by the live input schema. Credit usage varies by model, duration, audio, and resolution; use get_credit_balance to confirm sufficient balance before starting. The accepted job response reports the credits charged.',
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
        .max(30000)
        .describe(
          'Video prompt — be specific about visual style, camera movement, lighting, and mood. Example: "Aerial drone shot of coastal cliffs at golden hour, slow dolly forward, cinematic 24fps, warm color grading." Vague prompts produce generic results. ' +
            'Up to 30,000 characters. seedance-2.5 supports long, structured multi-shot scripts (timed shot lists, camera moves, dialogue cues). Most other models work best with 2–3 sentences.'
        ),
      model: z
        .enum(VIDEO_MODEL_ENUM)
        .describe(
          'REQUIRED. Exact enum value (case-sensitive). Call get_generation_options({ modality: "video" }) to inspect duration, resolution, audio, frame, reference-image limits, and default credit estimates. ' +
            'Quick capabilities: grok-imagine-1.5 (1–15s, 480p–1080p, optional audio, keyframes/refs); muse-2 (4–30s 720p, native audio, up to 20 refs); veo3-lite (fixed 8s 1080p, native audio); ' +
            'kling-4-flash (3–20s 720p, start frame or refs); wan-3.0 (2–30s, 480p–1080p, optional audio, keyframes/refs); minimax-h3 (4–15s, 768P/2K, keyframes/refs); seedance-2 / kling-3-pro (high fidelity).'
        ),
      duration: z
        .number()
        .int()
        .min(1)
        .max(30)
        .optional()
        .describe(
          'Video duration in seconds (1–30). veo3-lite: fixed 8s. muse-2, seedance-2.6-flash and seedance-2.6: 4–30s. ' +
            'grok-imagine-1.5: 1–15s. minimax-h3: 4–15s. wan-3.0: 2–30s. kling-4-flash: 3–20s. ' +
            'seedance-2.5: 4–30 s single shot. seedance-2 and seedance-2-fast: 4–15s. ' +
            'kling and kling-3 use 5 or 10s. grok-imagine and hailuo-02-standard use 6 or 10s. kling-3-pro and wan-2.6 use 5/10/15s. ' +
            'Omitted requests default to 8s for veo3-lite and 5s otherwise before model adjustments.'
        ),
      resolution: z
        .enum(['480p', '720p', '1080p'])
        .optional()
        .describe(
          'Video resolution for supported models. veo3-lite is fixed at 1080p. muse-2 and kling-4-flash use 720p. ' +
            'seedance-2.6-flash and seedance-2.6 support 720p (default) and 1080p. The other Seedance 2 models, grok-imagine-1.5 and wan-3.0 support 480p, 720p (default) and 1080p. ' +
            'For minimax-h3, omit resolution for 768p or pass 1080p for 2K. Resolution can change credit usage.'
        ),
      aspect_ratio: z
        .enum(['16:9', '9:16', '1:1'])
        .optional()
        .describe(
          'Video aspect ratio. 16:9 for YouTube/landscape, 9:16 for TikTok/Reels/Shorts, 1:1 for Instagram feed/square. Defaults to 16:9.'
        ),
      enable_audio: z
        .boolean()
        .optional()
        .describe(
          'Enable native audio when the selected model supports it. Defaults to true for ' +
            `${[...DEFAULT_VIDEO_AUDIO_MODELS].join(', ')} and false for the other models. ` +
            'Audio can change credit usage. Check the credit balance to confirm sufficient balance before generation.'
        ),
      image_url: z
        .string()
        .optional()
        .describe(
          'Start-frame image URL for image-to-video on frame-capable models (kling-3, kling-3-pro, veo3-lite, grok-imagine, grok-imagine-1.5, wan-2.6, wan-3.0, hailuo-02-standard, seedance-1.5-pro, seedance-2.6, seedance-2.6-flash, minimax-h3, kling-4-flash). On muse-2, seedance-2, seedance-2-fast, seedance-2.5, and gemini-omni-video, image_url is passed as a visual reference rather than a strict start frame. Ignored by kling. Mutually exclusive with reference_image_urls.'
        ),
      end_frame_url: z
        .string()
        .optional()
        .describe('End-frame image URL for start-to-end transitions on keyframe-capable models (kling-3, kling-3-pro, veo3-lite, hailuo-02-standard, seedance-2.6, seedance-2.6-flash, grok-imagine-1.5, wan-3.0, minimax-h3). Requires image_url.'),
      reference_image_urls: z
        .array(z.string().url())
        .max(30)
        .optional()
        .describe(
          'Absolute https:// reference image URLs. Limits: 30 for Seedance 2.5 and seedance-2.6, 20 for muse-2, 10 for seedance-2.6-flash, ' +
            '7 for grok-imagine-1.5, 5 for wan-3.0 and kling-4-flash, and 3 for minimax-h3. ' +
            'For Seedance 2.5, refer to each image as @imageN in the prompt (the first URL is @image1). ' +
            'Mutually exclusive with first/last-frame mode (image_url/end_frame_url).'
        ),
      project_id: z
        .string()
        .optional()
        .describe(
          'Project ID to associate the video with; its saved brand profile is applied automatically. ' +
            'Required when more than one project is accessible; omitted ' +
            'values auto-resolve only when exactly one project is accessible.'
        ),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async args =>
      withToolIdempotency('generate_video', args, async () => {
        const {
          prompt,
          model,
          duration,
          aspect_ratio,
          resolution,
          enable_audio,
          image_url,
          end_frame_url,
          reference_image_urls,
          project_id,
          response_format,
        } = args;
        const format = response_format ?? 'text';

        // Reject invalid reference inputs before project lookup or credit checks.
        if (reference_image_urls?.length) {
          const limit = VIDEO_REFERENCE_IMAGE_LIMITS[model];
          if (limit !== undefined && reference_image_urls.length > limit) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `${model} accepts up to ${limit} reference images. Remove extra URLs and retry.`,
                },
              ],
              isError: true,
            };
          }

          if (image_url || end_frame_url) {
            const supplied = [image_url && 'image_url', end_frame_url && 'end_frame_url']
              .filter(Boolean)
              .join(' and ');
            return {
              content: [
                {
                  type: 'text' as const,
                  text:
                    `reference_image_urls is mutually exclusive with first/last-frame mode, but ${supplied} ` +
                    `was also supplied. Multi-reference mode would take precedence and the frame URLs would be ` +
                    `silently discarded. Send reference_image_urls OR image_url/end_frame_url, not both.`,
                },
              ],
              isError: true,
            };
          }

          for (let i = 0; i < reference_image_urls.length; i++) {
            const protocol = new URL(reference_image_urls[i]).protocol;
            if (protocol !== 'https:') {
              return {
                content: [
                  {
                    type: 'text' as const,
                    text:
                      `reference_image_urls[${i}] must use https (got ${protocol}). ` +
                      `Reference images are fetched by the provider, so only absolute https:// URLs are accepted.`,
                  },
                ],
                isError: true,
              };
            }
          }
        }

        // The model enum is validated by the registered schema. Validate
        // overrides here, before project lookup, reservation or dispatch.
        if (
          resolution !== undefined ||
          aspect_ratio !== undefined ||
          enable_audio !== undefined ||
          image_url ||
          end_frame_url ||
          reference_image_urls?.length
        ) {
          const settings = resolveMediaSettings('video', model, {
            resolution,
            aspect_ratio,
            sound: enable_audio,
            hasStartFrame: Boolean(image_url?.trim()),
            hasEndFrame: Boolean(end_frame_url?.trim()),
            referenceCount: reference_image_urls?.length,
          });
          if ('error' in settings) return toolError('validation_error', settings.error);
        }

        const projectResolution = await resolveProjectStrict(project_id);
        if (!projectResolution.projectId) {
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  projectResolution.error ??
                  'A project_id is required for video generation. Configure an explicit project or use an API key scoped to exactly one project.',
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
        const fixedVideo = model === 'veo3-lite';
        const requestedDuration = (fixedVideo ? undefined : duration) ?? defaultVideoDuration(model);
        const requestedResolution = fixedVideo ? '1080p' : resolution;
        const enableAudio = enable_audio ?? DEFAULT_VIDEO_AUDIO_MODELS.has(model);
        const estimatedCost = estimateVideoCredits(
          model,
          requestedDuration,
          requestedResolution,
          enableAudio
        );
        const budgetCheck = checkCreditBudget(estimatedCost);
        if (!budgetCheck.ok) {
          return {
            content: [{ type: 'text' as const, text: budgetCheck.message }],
            isError: true,
          };
        }
        const rateLimit = checkRateLimit('generation', `generate_video:${userId}`);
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

        const { data, error } = await callEdgeFunction<GenerateVideoResponse>(
          'kie-video-generate',
          {
            prompt,
            model,
            duration: requestedDuration,
            ...(requestedResolution && { resolution: requestedResolution }),
            aspectRatio: aspect_ratio ?? '16:9',
            enableAudio,
            ...(image_url && { imageUrl: image_url }),
            ...(end_frame_url && { endFrameUrl: end_frame_url }),
            ...(reference_image_urls?.length && { referenceImageUrls: reference_image_urls }),
            // The server reads projectId and enforces
            // ownership via resolveProjectAndContent (index.ts:416-423).
            projectId: resolvedProjectId,
          },
          { timeoutMs: 30_000 }
        );

        if (error) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Video generation failed to start: ${error}`,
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
                text: 'Video generation failed: no job ID returned.',
              },
            ],
            isError: true,
          };
        }

        const jobId = data.asyncJobId ?? data.taskId;
        const estimated = data.estimatedTime ?? 60;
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
                `Video generation started successfully.`,
                `  Job ID: ${jobId}`,
                `  Model: ${data.model ?? model}`,
                `  Credits used: ${typeof data.creditsDeducted === 'number' && Number.isFinite(data.creditsDeducted) ? data.creditsDeducted : 'unavailable'}`,
                `  Estimated time: ~${estimated} seconds`,
                ``,
                `Use check_status with job_id="${jobId}" to poll for the result.`,
              ].join('\n'),
            },
          ],
        };
      })
  );

  // ---------------------------------------------------------------------------
  // generate_image
  // ---------------------------------------------------------------------------
  server.tool(
    'generate_image',
    `Start an async AI image generation job — returns a job_id immediately. Poll with check_status every 10-15s until complete. Costs ${IMAGE_CREDIT_RANGE} credits depending on model. Use for social media posts, carousel slides, or as input to generate_video (image-to-video). Pass project_id so the asset is stored with the correct brand/project.`,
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
        .max(2000)
        .describe(
          'Text prompt describing the image to generate. Be specific about style, ' +
            'composition, colors, lighting, and subject matter.'
        ),
      model: z
        .enum([
          'nano-banana',
          'nano-banana-pro',
          'flux-pro',
          'flux-max',
          'gpt4o-image',
          'imagen4',
          'imagen4-fast',
          'seedream',
          'muse-image-2',
          'seedream-5.5',
          'nano-banana-3',
        ])
        .describe(
          'Image generation model. Call get_generation_options({ modality: "image" }) for current estimates. ' +
            'muse-image-2 (fast drafts/bulk), nano-banana-3 (everyday photoreal), seedream-5.5 (stylized/brand), ' +
            'flux-pro (general purpose), imagen4 (photorealistic), or gpt4o-image (illustrated).'
        ),
      aspect_ratio: z
        .enum(['16:9', '9:16', '1:1', '4:3', '3:4'])
        .optional()
        .describe('Aspect ratio. Defaults to 1:1 (square).'),
      image_url: z
        .string()
        .optional()
        .describe(
          // 2026-07-16: "Required for ideogram model" removed — ideogram is not in the
          // accepted `model` enum above, so that claim was never true for this tool.
          'Reference image URL for image-to-image generation. Optional for all currently ' +
            'accepted models (none of them require it).'
        ),
      project_id: z
        .string()
        .optional()
        .describe(
          'Project ID to associate the generated image with. Required when more than one project is accessible; omitted values auto-resolve only for a sole project.'
        ),
      max_credits: z
        .number()
        .finite()
        .nonnegative()
        .optional()
        .describe(
          'Approved maximum credits for this image request. Read current credit estimates with get_generation_options. Capped calls fail closed until verified credit-limit support is enabled; never remove the ceiling to retry. The backend rejects a higher credit cost before debit. This is not a whole-run limit.'
        ),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async args =>
      withToolIdempotency('generate_image', args, async () => {
        const { prompt, model, aspect_ratio, image_url, project_id, response_format, max_credits } =
          args;
        const settings = resolveMediaSettings('image', model, { aspect_ratio });
        if ('error' in settings) return toolError('validation_error', settings.error);
        if (max_credits !== undefined && !imageCreditLimitEnabled) {
          return toolError(
            'policy_block',
            'Capped image generation is unavailable. No generation was started. Keep max_credits; do not retry without the requested ceiling.',
            { details: { reason: 'image_credit_limit_unconfigured' } }
          );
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
                  'A project_id is required for image generation. Configure an explicit project or use an API key scoped to exactly one project.',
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
        const estimatedCost = IMAGE_CREDIT_ESTIMATES[model] ?? 30;
        const budgetCheck = checkCreditBudget(estimatedCost);
        if (!budgetCheck.ok) {
          return {
            content: [{ type: 'text' as const, text: budgetCheck.message }],
            isError: true,
          };
        }
        const rateLimit = checkRateLimit('generation', `generate_image:${userId}`);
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

        const { data, error } = await callEdgeFunction<GenerateImageResponse>(
          'kie-image-generate',
          {
            prompt,
            model,
            ...(max_credits !== undefined && { max_credits }),
            aspectRatio: settings.aspect_ratio,
            imageUrl: image_url,
            projectId: resolvedProjectId,
          },
          { timeoutMs: 30_000 }
        );

        if (error) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Image generation failed to start: ${error}`,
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
                text: 'Image generation failed: no job ID returned.',
              },
            ],
            isError: true,
          };
        }

        const jobId = data.asyncJobId ?? data.taskId;
        addCreditsUsed(estimatedCost);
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
                    projectId: resolvedProjectId,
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
                `Image generation started successfully.`,
                `  Job ID: ${jobId}`,
                `  Model: ${data.model ?? model}`,
                ``,
                `Use check_status with job_id="${jobId}" to poll for the result.`,
              ].join('\n'),
            },
          ],
        };
      })
  );

  // ---------------------------------------------------------------------------
  // check_status
  // ---------------------------------------------------------------------------
  server.tool(
    'check_status',
    'Poll an async job started by generate_video, generate_image or generate_music. Returns status (queued/processing/completed/failed), progress %, and result URL on completion. Poll every 10-30s for video, 5-15s for images. On "failed" status, the error field explains why — check credits or try a different model. ' +
      'JSON shape (response_format=json) is stable across the whole poll lifecycle — canonical fields job_id, status, progress, result_url, r2_key, all_urls, error, credits_cost, created_at, completed_at, rehost_pending are always present (never only camelCase or only snake_case); legacy aliases jobId/resultUrl/credits/createdAt/completedAt/error_message are also always populated for backward compatibility. rehost_pending=true means the job completed with only a provider result_url (no r2_key yet) — get_media_url will return an ephemeral provider URL for it until the durable R2 copy is ready.',
    {
      job_id: z
        .string()
        .describe(
          'The job ID returned by generate_video, generate_image or generate_music. ' +
            'This is the asyncJobId or taskId value.'
        ),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async ({ job_id, response_format }) => {
      const format = response_format ?? 'text';
      if (!isPollableJobId(job_id)) {
        return toolError('validation_error', 'Invalid job_id format.', {
          recover_with: ['Copy the job_id from the generation result.'],
        });
      }

      // Route through mcp-data EF (works with API key via gateway — no service role key needed)
      const {
        data: jobData,
        error: jobLookupError,
        failure,
        status,
      } = await statusRead<{
        success: boolean;
        job?: AsyncJob;
        error?: string;
      }>('mcp-data', { action: 'job-status', jobId: job_id });

      let job: AsyncJob | null = jobData?.job ?? null;

      const lookupStatus = failure?.kind === 'http' ? failure.status : status;
      if (
        lookupStatus === 404 ||
        (!failure &&
          !job &&
          (/not found/i.test(jobLookupError ?? jobData?.error ?? '') || jobData?.success === true))
      ) {
        return toolError('not_found', 'No job found for this ID on this connection.', {
          recover_with: [
            'Verify the original job_id and project before requesting another generation.',
          ],
        });
      }

      if (jobLookupError || failure || jobData?.success !== true || !validStatusRow(job)) {
        return lookupFailure(failure, status);
      }

      // Project discovery (F1, 2026-07-15): when the caller's own project
      // scope is ambiguous (no request/authenticated/env scope AND no sole
      // accessible project), attach the user's project list so an agent that
      // hit a "project_id is required" error elsewhere can self-recover
      // in-band instead of asking the human. Only computed when actually
      // ambiguous — a well-scoped key never pays this extra DB round-trip.
      let projectsDisclosure:
        Awaited<ReturnType<typeof listAccessibleProjectsWithAccountStatus>> | undefined;
      const ownScopedProjectId = await getDefaultProjectId();
      if (!ownScopedProjectId) {
        const ownUserId = await getDefaultUserId().catch(() => null);
        if (ownUserId) {
          const list = await listAccessibleProjectsWithAccountStatus(ownUserId);
          if (list.length > 0) projectsDisclosure = list;
        }
      }

      // If job is still pending/processing, try to get live status from the upstream task-status adapter
      if (job.external_id && (job.status === 'pending' || job.status === 'processing')) {
        const {
          data: liveStatus,
          failure: liveFailure,
          error: liveError,
          status: liveHttp,
        } = await statusRead<JobStatusResponse>('kie-task-status', {
          taskId: job.external_id,
          model: job.model,
        });

        if (
          liveFailure ||
          liveError ||
          !liveStatus ||
          !JOB_STATES.has(liveStatus.status) ||
          (liveStatus.resultUrl != null && typeof liveStatus.resultUrl !== 'string')
        ) {
          return lookupFailure(liveFailure, liveHttp);
        }

        if (liveStatus) {
          // Completion can race the initial lookup while the worker stores the result.
          // Refresh through the same scoped lookup before returning a provider URL.
          if (
            liveStatus.status === 'completed' &&
            (!job.result_url || job.result_url.startsWith('http'))
          ) {
            const { data: refreshed, error: refreshError } = await statusRead<{
              success: boolean;
              job?: AsyncJob;
            }>('mcp-data', { action: 'job-status', jobId: job_id });
            if (
              !refreshError &&
              refreshed?.success &&
              validStatusRow(refreshed.job) &&
              refreshed.job.id === job.id
            ) {
              job = refreshed.job;
            }
          }
          const livePayload = buildCheckStatusPayload(job, liveStatus);
          const lines = [
            `Job: ${job.id}`,
            `Type: ${job.job_type}`,
            `Model: ${job.model}`,
            `Status: ${livePayload.status}`,
            `Progress: ${livePayload.progress}%`,
          ];
          const poll = pollGuidance(livePayload.status, job.job_type);
          if (poll) lines.push(poll.guidance);
          if (livePayload.r2_key) {
            const filename = livePayload.r2_key.split('/').pop() || 'media';
            lines.push(`Media ready: ${filename}`);
            lines.push('(Use get_media_url with job_id for a download link)');
          } else if (livePayload.result_url) {
            lines.push(`Result URL: ${livePayload.result_url} (temporary provider URL)`);
          }
          if (livePayload.error) {
            lines.push(`Error: ${livePayload.error}`);
          }
          const fallbackDisclosure = buildFallbackDisclosureLine(job.result_metadata);
          if (fallbackDisclosure) lines.push(fallbackDisclosure);
          lines.push(`Credits: ${job.credits_cost}`);
          if (job.billing_status) {
            lines.push(
              `Billing: ${job.billing_status} (charged ${job.credits_charged ?? 0}, refunded ${job.credits_refunded ?? 0})`
            );
          }
          lines.push(`Created: ${job.created_at}`);

          if (projectsDisclosure) {
            lines.push(
              '',
              `Projects (project_id required elsewhere? pick one): ${projectsDisclosure
                .map(
                  p =>
                    `${p.name} (${p.id}${p.hasConnectedAccounts ? ', has connected accounts' : ''})`
                )
                .join('; ')}`
            );
          }

          if (format === 'json') {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify(
                    // v1.8.0: spread legacy live-branch fields first for
                    // backward compatibility, then overlay
                    // buildCheckStatusPayload's canonical snake_case fields +
                    // both-alias set so a consumer never sees a different
                    // field name depending on which branch served the poll.
                    // lib/checkStatusShape.ts is the single stable shape —
                    // it derives jobId/jobType/model/credits/createdAt from
                    // `job` + `liveStatus`; do not duplicate them here.
                    asEnvelope({
                      ...liveStatus,
                      ...livePayload,
                      ...poll,
                      // Do not retain provider URLs in the legacy multi-image alias.
                      ...(livePayload.r2_key ? { allImageUrls: livePayload.all_urls } : {}),
                      ...(projectsDisclosure ? { projects: projectsDisclosure } : {}),
                    }),
                    null,
                    2
                  ),
                },
              ],
            };
          }
          return {
            content: [{ type: 'text' as const, text: lines.join('\n') }],
          };
        }
      }

      // Return database status with durable R2 references
      const lines = [
        `Job: ${job.id}`,
        `Type: ${job.job_type}`,
        `Model: ${job.model}`,
        `Status: ${job.status}`,
      ];
      const storedPayload = buildCheckStatusPayload(job);
      const poll = pollGuidance(storedPayload.status, job.job_type);
      if (poll) lines.push(poll.guidance);
      if (job.result_url) {
        const isR2Key = !job.result_url.startsWith('http');
        if (isR2Key) {
          // Don't expose full R2 path (contains org ID, user ID) — show masked summary
          const segments = job.result_url.split('/');
          const filename = segments[segments.length - 1] || 'media';
          lines.push(`Media ready: ${filename}`);
          lines.push(
            "(Pass job_id directly to schedule_post, or pass response_format=json's r2_key to get_media_url for a download link)"
          );
        } else {
          lines.push(`Result URL: ${job.result_url} (temporary provider URL)`);
        }
      }
      // Surface count only for multi-output jobs — don't expose full paths
      const allUrls = job.result_metadata?.all_urls;
      if (allUrls && allUrls.length > 1) {
        lines.push(`Media files: ${allUrls.length} outputs available`);
        lines.push(
          '(Use job_id with schedule_post for carousel, or response_format=json for programmatic access)'
        );
      }
      if (job.error_message) {
        lines.push(`Error: ${job.error_message}`);
      }
      const fallbackDisclosure = buildFallbackDisclosureLine(job.result_metadata);
      if (fallbackDisclosure) lines.push(fallbackDisclosure);
      lines.push(`Credits: ${job.credits_cost}`);
      if (job.billing_status) {
        lines.push(
          `Billing: ${job.billing_status} (charged ${job.credits_charged ?? 0}, refunded ${job.credits_refunded ?? 0})`
        );
      }
      lines.push(`Created: ${job.created_at}`);
      if (job.completed_at) {
        lines.push(`Completed: ${job.completed_at}`);
      }
      if (projectsDisclosure) {
        lines.push(
          '',
          `Projects (project_id required elsewhere? pick one): ${projectsDisclosure
            .map(
              p => `${p.name} (${p.id}${p.hasConnectedAccounts ? ', has connected accounts' : ''})`
            )
            .join('; ')}`
        );
      }

      if (format === 'json') {
        // v1.8.0: spread the raw job row first (keeps legacy fields like
        // `external_id` and nested `result_metadata` for backward
        // compatibility), then overlay buildCheckStatusPayload's canonical
        // snake_case fields + both-alias set (r2_key, all_urls, etc.) so
        // this branch's output matches the live-poll branch field-for-field.
        // lib/checkStatusShape.ts is the single stable shape.
        const enriched = {
          ...job,
          ...storedPayload,
          ...poll,
          ...(projectsDisclosure ? { projects: projectsDisclosure } : {}),
        };
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(asEnvelope(enriched), null, 2),
            },
          ],
        };
      }
      return {
        content: [{ type: 'text' as const, text: lines.join('\n') }],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // create_storyboard
  // ---------------------------------------------------------------------------
  server.tool(
    'create_storyboard',
    'Plan a multi-scene video storyboard with AI-generated prompts, durations, captions, and voiceover text per frame. Use before generate_video or generate_image to create cohesive multi-shot content. Include brand_context from get_brand_profile and project_id for consistent, project-scoped production. Costs 10 credits.',
    {
      concept: z
        .string()
        .max(2000)
        .describe(
          'The video concept/idea. Include: hook, key messages, target audience, ' +
            'and desired outcome (e.g., "TikTok ad for VPN app targeting ' +
            'privacy-conscious millennials, hook with shocking stat about data leaks").'
        ),
      brand_context: z
        .string()
        .max(3000)
        .optional()
        .describe(
          'Brand context JSON from extract_brand. Include colors, voice tone, ' +
            'visual style keywords for consistent branding across frames.'
        ),
      platform: z
        .enum(['tiktok', 'instagram-reels', 'youtube-shorts', 'youtube', 'general'])
        .describe('Target platform. Determines aspect ratio, duration, and pacing.'),
      target_duration: z
        .number()
        .min(5)
        .max(120)
        .optional()
        .describe(
          'Target total duration in seconds. Defaults to 30s for short-form, 60s for YouTube.'
        ),
      num_scenes: z
        .number()
        .min(3)
        .max(15)
        .optional()
        .describe('Number of scenes. Defaults to 6-8 for short-form.'),
      style: z
        .string()
        .optional()
        .describe(
          'Visual style direction (e.g., "cinematic", "anime", "documentary", "motion graphics").'
        ),
      project_id: z
        .string()
        .optional()
        .describe(
          'Project ID for brand-scoped generation and attribution. Required when more than one project is accessible; omitted values auto-resolve only for a sole project.'
        ),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Response format. Defaults to json for structured storyboard data.'),
    },
    async ({
      concept,
      brand_context,
      platform,
      target_duration,
      num_scenes,
      style,
      project_id,
      response_format,
    }) => {
      const format = response_format ?? 'json';
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return {
          content: [
            {
              type: 'text' as const,
              text:
                projectResolution.error ??
                'A project_id is required for storyboard generation. Configure an explicit project or use an API key scoped to exactly one project.',
            },
          ],
          isError: true,
        };
      }
      const resolvedProjectId = projectResolution.projectId;

      const isShortForm = ['tiktok', 'instagram-reels', 'youtube-shorts'].includes(platform);
      const duration = target_duration ?? (isShortForm ? 30 : 60);
      const scenes = num_scenes ?? (isShortForm ? 7 : 10);
      const aspectRatio = isShortForm ? '9:16' : '16:9';

      let brandInfo = '';
      if (brand_context) {
        try {
          const brand = JSON.parse(brand_context);
          brandInfo = [
            brand.colors ? `Brand colors: ${JSON.stringify(brand.colors)}` : '',
            brand.voiceTone ? `Voice tone: ${brand.voiceTone}` : '',
            brand.visualStyle ? `Visual style: ${brand.visualStyle}` : '',
            brand.targetAudience ? `Target audience: ${brand.targetAudience}` : '',
            brand.contentPillars ? `Content pillars: ${brand.contentPillars.join(', ')}` : '',
          ]
            .filter(Boolean)
            .join('\n');
        } catch {
          brandInfo = brand_context;
        }
      }

      const storyboardPrompt = `You are an expert video storyboard director. Create a detailed scene-by-scene storyboard.

CONCEPT: ${concept}

PLATFORM: ${platform} (${aspectRatio}, ${duration}s total)
SCENES: ${scenes} scenes
${style ? `STYLE: ${style}` : ''}
${brandInfo ? `\nBRAND CONTEXT:\n${brandInfo}` : ''}

RULES:
1. First scene MUST be a strong hook (pattern-interrupt, curiosity-gap, or stat-shock)
2. Last scene MUST have a clear CTA
3. Each scene needs: shot type (CU/MS/FS/WS), camera movement, scene description
4. Character descriptions MUST be identical across ALL scenes for consistency
5. NEVER include text/words in image prompts — all text goes in the "caption" field
6. Include voiceover text for each scene
7. Scene durations should sum to approximately ${duration} seconds
8. Vary shot types for visual interest (don't use the same shot type consecutively)

Return ONLY valid JSON in this exact format:
{
  "title": "Storyboard title",
  "totalDuration": ${duration},
  "aspectRatio": "${aspectRatio}",
  "characterDescription": "Consistent character description used across all frames",
  "frames": [
    {
      "id": "scene-1",
      "frameNumber": 1,
      "shotType": "CU|MS|FS|WS",
      "cameraMovement": "static|zoom-in|zoom-out|pan-left|pan-right|tracking|tilt-up|tilt-down",
      "duration": 4,
      "imagePrompt": "Detailed prompt for reference image generation. NO TEXT. Include brand colors and style.",
      "videoPrompt": "Motion/action description for video generation from the reference image.",
      "caption": "Text overlay to render via Remotion (NOT in the AI image)",
      "voiceover": "Voiceover narration for this scene",
      "notes": "Direction notes for this scene"
    }
  ]
}`;

      const estimatedCost = 10;
      const budgetCheck = checkCreditBudget(estimatedCost);
      if (!budgetCheck.ok) {
        return {
          content: [{ type: 'text' as const, text: budgetCheck.message }],
          isError: true,
        };
      }

      // Prompt-intent guard: `storyboardPrompt` above is model-side instruction text (the
      // director persona + JSON schema), not what the user asked for — never
      // send it as the persisted content_history.prompt/title. `user_intent` /
      // `title` are the USER-FACING record; the server persists these instead
      // of the composed prompt when present. Fall back to a generic phrase if `concept` is blank so a
      // null/whitespace-only input can never fall through to persisting the
      // composed prompt.
      //
      // `user_intent` joined mcp-gateway's SAFE_CONTENT_FIELDS in #2858, so the
      // shell-metachar strip that used to live here is gone: a concept keeps its
      // "!"/"()"/"&" instead of having them replaced by spaces in the persisted
      // record. Whitespace is still collapsed so a multi-line concept renders as
      // one readable card heading.
      const trimmedConcept = concept.replace(/\s+/g, ' ').trim();
      const storyboardUserIntent = trimmedConcept
        ? `Create a storyboard for "${trimmedConcept.slice(0, 300)}"`
        : 'Create a storyboard';
      const storyboardTitle = trimmedConcept
        ? `Storyboard: ${trimmedConcept.slice(0, 150)}`
        : 'Storyboard';

      // config.responseMimeType marks this as STRUCTURED output on the EF side.
      // Without it the EF treats the storyboard as prose: it prepends the
      // anti-slop caption-writing rules to the prompt AND runs the post-gen
      // slop gate over the storyboard JSON — cinematography prompt language
      // trips the gate and the whole call 422s (found live 2026-07-15).
      const { data, error } = await callEdgeFunction<{
        content?: string;
        text?: string;
        model?: string;
      }>(
        'social-neuron-ai',
        {
          prompt: storyboardPrompt,
          user_intent: storyboardUserIntent,
          title: storyboardTitle,
          type: 'storyboard',
          model: 'gemini-2.5-flash',
          responseFormat: 'json',
          config: { responseMimeType: 'application/json' },
          projectId: resolvedProjectId,
          project_id: resolvedProjectId,
        },
        { timeoutMs: 60_000 }
      );

      if (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Storyboard generation failed: ${error}`,
            },
          ],
          isError: true,
        };
      }

      // social-neuron-ai's generation contract uses `text`; older storyboard
      // deployments returned `content`. Accept both so an otherwise successful
      // generation is never discarded as an empty MCP response. Strip markdown
      // fences defensively: text models occasionally wrap JSON in ```json blocks.
      const rawContent = (data?.content?.trim() || data?.text?.trim() || '')
        .replace(/^\s*```(?:json)?\s*/i, '')
        .replace(/\s*```\s*$/, '');
      if (!rawContent) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Storyboard generation failed: the AI service returned an empty response.',
            },
          ],
          isError: true,
        };
      }
      addCreditsUsed(estimatedCost);

      if (format === 'json') {
        // Try to parse and re-serialize for clean JSON
        try {
          const parsed = JSON.parse(rawContent);
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(asEnvelope(parsed), null, 2),
              },
            ],
          };
        } catch {
          // Return raw if parsing fails
          return {
            content: [{ type: 'text' as const, text: rawContent }],
          };
        }
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: [
              `Storyboard created for ${platform} (${duration}s, ${scenes} scenes)`,
              `Aspect ratio: ${aspectRatio}`,
              '',
              rawContent,
            ].join('\n'),
          },
        ],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // generate_voiceover
  // ---------------------------------------------------------------------------
  server.tool(
    'generate_voiceover',
    'Generate a voiceover audio file for video narration. Returns an R2-hosted audio URL. Use after create_storyboard to add narration to each scene, or standalone for podcast intros and ad reads. Pass project_id to keep the asset with the correct brand/project. Costs 15 credits per generation. If a prior call returned "still generating", pass its task_id back as resume_task_id to check again WITHOUT a second charge — never call this fresh to "retry" a still-generating job.',
    {
      text: z
        .string()
        .max(5000)
        .optional()
        .describe('The script/text to convert to speech. Not required when resume_task_id is set.'),
      voice: z
        // 2026-07-15: generate_voiceover routes through kie.ai's
        // elevenlabs/text-to-speech-turbo-2-5 model (kie-tts-generate),
        // which takes a capitalized voice NAME string, not an ElevenLabs
        // voiceId. Every enum value here MUST have a matching entry in
        // KIE_TTS_VOICE_NAMES below. 'domi' was previously advertised with no
        // backing allow-listed ID (100% call failure) — never re-add it
        // without first verifying the name against kie.ai's model.
        .enum(['rachel', 'daniel', 'adam', 'gigi', 'charlotte'])
        .optional()
        .describe(
          'Voice selection. rachel=warm female (default), daniel=British authoritative male, ' +
            'adam=deep confident male, gigi=young playful female, charlotte=sophisticated elegant female.'
        ),
      speed: z
        .number()
        .min(0.5)
        .max(2.0)
        .optional()
        .describe('Speech speed multiplier. 1.0 is normal. Defaults to 1.0.'),
      project_id: z
        .string()
        .optional()
        .describe(
          'Project ID to associate a newly generated voiceover with. Required when more than one project is accessible; resume_task_id polling does not create new spend.'
        ),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Response format. Defaults to text.'),
      resume_task_id: z
        .string()
        .optional()
        .describe(
          '2026-07-15 (money-safety fix): pass the task_id from a prior "still generating" ' +
            'response to resume polling the SAME job — this does NOT create a new task and ' +
            'does NOT charge credits again. Use this instead of calling the tool fresh after ' +
            'a timeout: the original job is already charged and still running or refundable; ' +
            'a fresh call would charge a SECOND time for work already paid for.'
        ),
    },
    async ({ text, voice, speed, project_id, response_format, resume_task_id }) => {
      const format = response_format ?? 'text';
      const userId = await getDefaultUserId();

      let taskId: string;
      let resolvedProjectId: string | undefined;

      if (resume_task_id) {
        // Resuming a previously-charged job — skip budget/rate-limit/create
        // entirely. No new charge, no new kie-tts-generate call.
        taskId = resume_task_id;
      } else {
        if (!text) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'text is required unless resuming a prior job via resume_task_id.',
              },
            ],
            isError: true,
          };
        }

        const projectResolution = await resolveProjectStrict(project_id);
        if (!projectResolution.projectId) {
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  projectResolution.error ??
                  'A project_id is required for voiceover generation. Configure an explicit project or use an API key scoped to exactly one project.',
              },
            ],
            isError: true,
          };
        }
        resolvedProjectId = projectResolution.projectId;

        const estimatedCost = 15;
        const budgetCheck = checkCreditBudget(estimatedCost);
        if (!budgetCheck.ok) {
          return {
            content: [{ type: 'text' as const, text: budgetCheck.message }],
            isError: true,
          };
        }

        const rateLimit = checkRateLimit('generation', `generate_voiceover:${userId}`);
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

        // 2026-07-15: re-routed off the official ElevenLabs API (`elevenlabs-tts`,
        // requires an ELEVENLABS_API_KEY SN does not hold) onto the kie.ai
        // aggregator pair (`kie-tts-generate` + `kie-tts-status`), matching every
        // other MCP generation tool (image/video/music all route through kie.ai
        // with KIE_API_KEY). See internal audit notes.
        //
        // kie.ai's `elevenlabs/text-to-speech-turbo-2-5` model takes a `voice`
        // NAME string (verified from kie-tts-generate's live source, default
        // 'Rachel') — capitalized display names, not raw ElevenLabs voiceId
        // hashes. Keep this map's keys aligned with the tool's `voice` enum above.
        const KIE_TTS_VOICE_NAMES: Record<string, string> = {
          rachel: 'Rachel',
          daniel: 'Daniel',
          adam: 'Adam',
          gigi: 'Gigi',
          charlotte: 'Charlotte',
        };

        // 09-15 receipt: "asked charlotte, got rachel". A voice key with
        // no KIE_TTS_VOICE_NAMES entry (enum/map drift, or a caller bypassing the
        // zod schema) previously fell through to `voice: undefined` in the
        // request body below — kie-tts-generate's builder then SILENTLY
        // substitutes its own default voice with no error surfaced, so a caller
        // who asked for one voice got a different one back with no signal
        // anything was wrong. Resolve explicitly and fail loudly (400) instead.
        const resolvedVoiceKey = voice ?? 'rachel';
        const resolvedVoiceName = KIE_TTS_VOICE_NAMES[resolvedVoiceKey];
        if (!resolvedVoiceName) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Unknown voice "${resolvedVoiceKey}". Supported voices: ${Object.keys(KIE_TTS_VOICE_NAMES).join(', ')}.`,
              },
            ],
            isError: true,
          };
        }

        const { data: createData, error: createError } = await callEdgeFunction<{
          status: 'processing' | 'failed';
          taskId?: string;
          error?: string;
        }>(
          'kie-tts-generate',
          {
            text,
            voice: resolvedVoiceName,
            speed: speed ?? 1.0,
            projectId: resolvedProjectId,
          },
          { timeoutMs: 30_000 }
        );

        if (createError) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Voiceover generation failed: ${createError}`,
              },
            ],
            isError: true,
          };
        }

        // kie-tts-generate refunds synchronously (CreditHandle.refund) on both
        // of these failure paths before returning — safe to report as terminal,
        // no charge is left outstanding.
        if (createData?.status === 'failed' || !createData?.taskId) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Voiceover generation failed: ${createData?.error ?? 'no task started.'}`,
              },
            ],
            isError: true,
          };
        }

        taskId = createData.taskId;
      }

      // Inline-poll kie-tts-status. TTS jobs are short (~11-24s observed in
      // mcp_audit_log for equivalent-length scripts) so this preserves the
      // tool's synchronous `audioUrl` contract rather than switching to the
      // job_id + check_status async pattern used by generate_video/generate_image.
      //
      // 2026-07-15 (money-safety fix, independent review): credits are debited
      // server-side in kie-tts-generate BEFORE this loop starts. If this loop
      // gives up — on a transport-level error calling kie-tts-status, or on
      // the 45s timeout — the job is still real, still running (or refundable),
      // and NOTHING else re-polls it on the MCP side. Reporting that as a
      // terminal failure invited "try again", which would charge a SECOND
      // time for the same work. Money invariant if THIS loop abandons the
      // job: the hourly `cleanup_stale_jobs` pg_cron sweep (job
      // `hourly-job-cleanup`, `supabase/migrations/20260109250000_schedule_cron_job.sql`)
      // is a GENERIC, job-type-agnostic sweeper — no job_type/provider filter —
      // that marks any async_jobs row stuck in pending/processing >30 min as
      // failed and refunds it when credits_debited/credits_refund_authorized
      // are true (createAsyncJobRecord already sets both for this job's
      // credits_cost > 0). So an abandoned kie-tts job is refunded within an
      // hour even if nobody ever calls kie-tts-status again. A genuinely
      // TERMINAL status from kie-tts-status itself (status==='failed') is
      // still safe to report as a hard failure here — kie-tts-status's own
      // HIGH-3 fix already fired safe_refund_credits before returning that.
      // The gateway allows five identical requests per rolling 30 seconds.
      // Leave a margin above 30s / 5 so long-running TTS jobs do not trigger
      // LOOP_DETECTED and exhaust the transient-error budget while healthy.
      const POLL_INTERVAL_MS = 6_500;
      const POLL_TIMEOUT_MS = 45_000;
      const MAX_CONSECUTIVE_TRANSIENT_ERRORS = 3;
      const pollDeadline = Date.now() + POLL_TIMEOUT_MS;

      let audioUrl: string | undefined;
      let durationSeconds: number | undefined;
      let terminalError: string | null = null;
      let consecutiveTransientErrors = 0;
      // 09-15 receipt fix ("asked charlotte, got rachel"): the voice ACTUALLY
      // delivered (plus any substitution notice), read from kie-tts-status —
      // which echoes it back from async_jobs.request_payload regardless of
      // whether this call created the job or is resuming it via
      // resume_task_id. Never fabricate a voice name from the local `voice`
      // argument, which is absent on a resume call and may not reflect a
      // silent provider-side substitution on a fresh one either.
      let deliveredVoice: string | undefined;
      let voiceFallbackReason: string | undefined;
      // Codex P2: `requestedVoice` must ALSO come from kie-tts-status on a
      // resume call — the local `voice` argument is undefined there (the
      // caller isn't expected to resend it), so reporting from it alone
      // always produced `requestedVoice: null` for a resumed job even though
      // the job row (and now kie-tts-status) knows exactly what was asked for.
      let requestedVoiceFromStatus: string | undefined;

      while (Date.now() < pollDeadline) {
        await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));

        const { data: statusData, error: statusErr } = await callEdgeFunction<{
          status: 'processing' | 'completed' | 'failed';
          resultUrl?: string;
          durationSeconds?: number;
          error?: string;
          requestedVoice?: string | null;
          deliveredVoice?: string | null;
          fallbackReason?: string | null;
        }>('kie-tts-status', { taskId }, { timeoutMs: 15_000 });

        if (statusErr) {
          // Transport-level failure calling kie-tts-status itself (network,
          // gateway 5xx, timeout) — transient. Retry within the SAME poll
          // budget instead of giving up on the first hiccup.
          consecutiveTransientErrors += 1;
          if (consecutiveTransientErrors >= MAX_CONSECUTIVE_TRANSIENT_ERRORS) {
            // Exhausted retries — fall through to the "still pending" report
            // below. NEVER terminal: the job itself is untouched.
            break;
          }
          continue;
        }
        consecutiveTransientErrors = 0;

        if (statusData?.status === 'completed') {
          audioUrl = statusData.resultUrl ?? undefined;
          durationSeconds = statusData.durationSeconds;
          deliveredVoice = statusData.deliveredVoice ?? undefined;
          voiceFallbackReason = statusData.fallbackReason
            ? stripInternalRefs(statusData.fallbackReason)
            : undefined;
          requestedVoiceFromStatus = statusData.requestedVoice ?? undefined;
          break;
        }

        if (statusData?.status === 'failed') {
          // Genuine terminal failure — kie-tts-status already refunded
          // synchronously before returning this. Safe to report as terminal.
          // Never empty: an error that strips to nothing must still read as a failure.
          terminalError = stripInternalRefs(statusData.error ?? '') || 'Voiceover task failed.';
          break;
        }
        // status === 'processing' → keep polling
      }

      if (terminalError) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Voiceover generation failed: ${terminalError} (credits already refunded — safe to try again with a new call).`,
            },
          ],
          isError: true,
        };
      }

      if (!audioUrl) {
        // Not terminal — still processing, or the poll gave up on transient
        // errors, or timed out. The job is real and charged; never advise a
        // fresh (re-charging) call.
        const pendingText = [
          `Voiceover still generating (job ${taskId}).`,
          `You have already been charged 15 credits for this job — do NOT call generate_voiceover again with the same text, that would charge a SECOND time.`,
          `Instead, call generate_voiceover again with resume_task_id="${taskId}" in about a minute to check again (no additional charge).`,
          `If the job never completes, credits are automatically refunded within about an hour (hourly stale-job cleanup).`,
        ].join('\n');

        if (format === 'json') {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  asEnvelope({
                    status: 'pending',
                    taskId,
                    resumeTaskId: taskId,
                    message: pendingText,
                  }),
                  null,
                  2
                ),
              },
            ],
          };
        }

        return {
          content: [{ type: 'text' as const, text: pendingText }],
        };
      }

      const data = { audioUrl, durationSeconds };

      // Track local per-run spend at the point of CONFIRMED success, whether
      // that happened on the original call or a resume_task_id call — the
      // real server-side charge already happened exactly once in
      // kie-tts-generate regardless of how many polls it took to observe it.
      addCreditsUsed(15);

      // Report what was ACTUALLY delivered, never the raw request key — the
      // provider silently substitutes unsupported voices, and a resumed call has
      // no local `voice` argument to fall back on at all. `deliveredVoice`
      // comes from kie-tts-status (which echoes async_jobs.request_payload)
      // and should always be populated by this point; the raw key is a
      // last-resort label only if a legacy job row predates this field.
      const voiceLabel = deliveredVoice
        ? voiceFallbackReason
          ? `${deliveredVoice} (${voiceFallbackReason})`
          : deliveredVoice
        : (voice ?? requestedVoiceFromStatus ?? 'unspecified');

      if (format === 'json') {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                asEnvelope({
                  status: 'completed',
                  audioUrl: data.audioUrl,
                  durationSeconds: data.durationSeconds,
                  voice: deliveredVoice ?? voice ?? null,
                  requestedVoice: requestedVoiceFromStatus ?? voice ?? null,
                  fallbackReason: voiceFallbackReason ?? null,
                  projectId: resolvedProjectId ?? project_id ?? null,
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
              'Voiceover generated successfully.',
              `  Audio URL: ${data.audioUrl}`,
              `  Voice: ${voiceLabel}`,
              data.durationSeconds ? `  Duration: ${data.durationSeconds}s` : '',
              '',
              'Use this audio URL in the Remotion storyboard assembly.',
            ]
              .filter(Boolean)
              .join('\n'),
          },
        ],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // generate_carousel
  // ---------------------------------------------------------------------------
  server.tool(
    'generate_carousel',
    'Generate carousel slide content (headlines, body text, emphasis words per slide). Supports Hormozi-style authority format and educational templates. Returns structured slide data — render visually then publish via schedule_post with media_type=CAROUSEL_ALBUM and 2-10 media_urls on Instagram.',
    {
      topic: z
        .string()
        .max(200)
        .describe(
          'Carousel hook/angle — specific beats general. Example: "5 onboarding mistakes that kill SaaS startups" beats "SaaS tips". Include a curiosity gap or strong opinion for better Hook Strength scores.'
        ),
      template_id: z
        .enum([
          'educational-series',
          'product-showcase',
          'story-arc',
          'before-after',
          'step-by-step',
          'quote-collection',
          'data-stats',
          'myth-vs-reality',
          'hormozi-authority',
        ])
        .optional()
        .describe(
          'Carousel template. hormozi-authority: bold typography, one idea per slide, ' +
            'dark backgrounds. educational-series: numbered tips. Default: hormozi-authority.'
        ),
      slide_count: z
        .number()
        .min(3)
        .max(10)
        .optional()
        .describe('Number of slides (3-10). Default: 7.'),
      aspect_ratio: z
        .enum(['1:1', '4:5', '9:16'])
        .optional()
        .describe('Aspect ratio. 1:1 square (default), 4:5 portrait, 9:16 story.'),
      style: z
        .enum(['minimal', 'bold', 'professional', 'playful', 'hormozi'])
        .optional()
        .describe(
          'Visual style. hormozi: black bg, bold white text, gold accents. ' +
            'Default: hormozi (when using hormozi-authority template).'
        ),
      hook: z
        .string()
        .max(300)
        .optional()
        .describe(
          'Explicit hook/opener for slide 1. Overrides any hook derived from topic. Keep under 15 words.'
        ),
      hook_family: z
        .enum(['curiosity', 'authority', 'pain_point', 'contrarian', 'data_driven'])
        .optional()
        .describe(
          'Hook family tag. Persisted with the carousel so downstream analytics can attribute engagement to hook pattern.'
        ),
      cta_text: z.string().max(200).optional().describe('Explicit CTA copy for the final slide.'),
      cta_url: z.string().url().optional().describe('URL promoted on the CTA slide.'),
      tone: z
        .string()
        .max(200)
        .optional()
        .describe('Voice/tone override. Composes with brand profile voice.'),
      constraints: z
        .string()
        .max(500)
        .optional()
        .describe('Content constraints. Example: "No fabricated statistics. Sentence case only."'),
      // Every other tool calls this platform 'twitter'; accept it here too.
      platform: z
        .preprocess(
          value => (value === 'twitter' ? 'x' : value),
          z.enum(['linkedin', 'instagram', 'tiktok', 'x']).optional()
        )
        .describe('Target platform. Affects tone and format guardrails.'),
      project_id: z
        .string()
        .optional()
        .describe(
          'Project ID to associate the carousel with. Required when more than one project is accessible; omitted values auto-resolve only for a sole project.'
        ),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Response format. Defaults to json.'),
    },
    async ({
      topic,
      template_id,
      slide_count,
      aspect_ratio,
      style,
      hook,
      hook_family,
      cta_text,
      cta_url,
      tone,
      constraints,
      platform,
      project_id,
      response_format,
    }) => {
      const platformRefusal = carouselPlatformRefusal(platform);
      if (platformRefusal) return platformRefusal;
      const format = response_format ?? 'json';
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return {
          content: [
            {
              type: 'text' as const,
              text:
                projectResolution.error ??
                'A project_id is required for carousel generation. Configure an explicit project or use an API key scoped to exactly one project.',
            },
          ],
          isError: true,
        };
      }
      const resolvedProjectId = projectResolution.projectId;

      const templateId = template_id ?? 'hormozi-authority';
      const resolvedStyle =
        style ?? (templateId === 'hormozi-authority' ? 'hormozi' : 'professional');
      const slideCount = slide_count ?? 7;
      const ratio = aspect_ratio ?? '1:1';

      const estimatedCost = 10 + slideCount * 2;
      const budgetCheck = checkCreditBudget(estimatedCost);
      if (!budgetCheck.ok) {
        return {
          content: [{ type: 'text' as const, text: budgetCheck.message }],
          isError: true,
        };
      }

      const userId = await getDefaultUserId();
      const rateLimit = checkRateLimit('generation', `generate_carousel:${userId}`);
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

      const { data, error } = await callEdgeFunction<{
        carousel: {
          id: string;
          slides: Array<{
            slideNumber: number;
            headline?: string;
            subheadline?: string;
            body?: string;
            emphasisWords?: string[];
            ctaText?: string;
          }>;
          credits: { estimated: number; used: number };
        };
      }>(
        'generate-carousel',
        {
          topic,
          templateId,
          slideCount,
          aspectRatio: ratio,
          style: resolvedStyle,
          projectId: resolvedProjectId,
          hook,
          hookFamily: hook_family,
          ctaText: cta_text,
          ctaUrl: cta_url,
          tone,
          constraints,
          platform,
        },
        { timeoutMs: 60_000 }
      );

      if (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Carousel generation failed: ${error}`,
            },
          ],
          isError: true,
        };
      }

      if (!data?.carousel) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Carousel generation returned no data.',
            },
          ],
          isError: true,
        };
      }

      const creditsUsed = data.carousel.credits?.used ?? estimatedCost;
      addCreditsUsed(creditsUsed);

      if (format === 'json') {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                asEnvelope({
                  carouselId: data.carousel.id,
                  templateId,
                  style: resolvedStyle,
                  slideCount: data.carousel.slides.length,
                  slides: data.carousel.slides,
                  credits: data.carousel.credits,
                }),
                null,
                2
              ),
            },
          ],
        };
      }

      const lines = [
        `Carousel generated successfully.`,
        `  ID: ${data.carousel.id}`,
        `  Template: ${templateId}`,
        `  Style: ${resolvedStyle}`,
        `  Slides: ${data.carousel.slides.length}`,
        `  Credits: ${creditsUsed}`,
        '',
        'Slides:',
        ...data.carousel.slides.map(
          (s, i) =>
            `  ${i + 1}. ${s.headline || '(no headline)'}${s.emphasisWords?.length ? ` [emphasis: ${s.emphasisWords.join(', ')}]` : ''}`
        ),
        '',
        'Next: Use generate_image for each slide, then schedule_post with media_urls to publish as Instagram carousel.',
      ];

      return {
        content: [{ type: 'text' as const, text: lines.join('\n') }],
      };
    }
  );
}
