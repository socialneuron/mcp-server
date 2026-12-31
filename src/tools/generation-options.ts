import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callEdgeFunction } from '../lib/edge-function.js';
import { toolError } from '../lib/tool-error.js';

const imageModelRowSchema = z.object({
  id: z.string().min(1),
  credits: z.number().finite().nonnegative(),
  costType: z.literal('per_image'),
});

const videoModelRowSchema = z.object({
  id: z.string().min(1),
  credits: z.number().finite().nonnegative(),
  costType: z.enum(['dynamic', 'flat']),
  defaultSeconds: z.number().int().positive(),
  minSeconds: z.number().int().positive(),
  maxSeconds: z.number().int().positive(),
  resolutions: z.array(z.enum(['480p', '720p', '768p', '1080p'])).min(1),
  audioMode: z.enum(['always', 'optional', 'reference_only', 'off']),
  maxReferenceImages: z.number().int().nonnegative(),
  supportsKeyframes: z.boolean(),
});

const baseOptionsShape = {
  generatedAt: z.string().datetime(),
  bindingQuote: z.literal(false),
  generationScope: z.literal('mcp:write'),
  accessVerified: z.literal(false),
  providerAvailabilityVerified: z.literal(false),
  limitations: z.array(z.string()),
};

const imageOptionsSchema = z.object({
  modality: z.literal('image'),
  ...baseOptionsShape,
  models: z.array(imageModelRowSchema).min(1),
});

const videoOptionsSchema = z.object({
  modality: z.literal('video'),
  ...baseOptionsShape,
  models: z.array(videoModelRowSchema).min(1),
});

// Top-level z.object (not z.discriminatedUnion) for MCP SDK outputSchema normalization.
const generationOptionsOutputSchema = z.object({
  modality: z.enum(['image', 'video']),
  ...baseOptionsShape,
  models: z.array(z.union([imageModelRowSchema, videoModelRowSchema])).min(1),
});

export function registerGenerationOptionsTools(server: McpServer): void {
  server.registerTool(
    'get_generation_options',
    {
      description:
        'Read current image or video model IDs, capabilities (duration, resolution, audio, frames, reference limits), and customer credit estimates before generation. No charge, reservation, or account/provider availability check. For image requests, pass the approved max_credits to generate_image; capped calls fail closed until enabled.',
      inputSchema: {
        modality: z.enum(['image', 'video']).describe('Media modality to inspect.'),
        model: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe('Optional model ID for the chosen modality. Omit to list exposed models.'),
      },
      outputSchema: generationOptionsOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async input => {
      const { data, error } = await callEdgeFunction<{
        success: boolean;
        options?: unknown;
      }>('mcp-data', { action: 'generation-options', ...input });
      const schema = input.modality === 'video' ? videoOptionsSchema : imageOptionsSchema;
      const parsed = schema.safeParse(data?.options);
      const modelMismatch =
        parsed.success &&
        input.model !== undefined &&
        (parsed.data.models.length !== 1 || parsed.data.models[0].id !== input.model);
      if (
        error ||
        !data?.success ||
        !parsed.success ||
        parsed.data.modality !== input.modality ||
        modelMismatch
      ) {
        return toolError(
          'upstream_error',
          `Current ${input.modality} credit estimates are unavailable. Do not use remembered estimates or generate until this check succeeds.`
        );
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(parsed.data) }],
        structuredContent: parsed.data,
      };
    }
  );
}
