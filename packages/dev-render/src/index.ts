import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { checkRateLimit } from '../../../src/lib/rate-limit.js';
import { getDefaultUserId } from '../../../src/lib/supabase.js';
import { sanitizeError } from '../../../src/lib/sanitize-error.js';
import { CLOUD_COMPOSITIONS, type RemotionCompositionSpec } from '../../../src/tools/remotion.js';

/** Additional local-only compositions supported by the stdio `render_demo_video` tool. */
const LOCAL_ONLY_COMPOSITIONS: readonly RemotionCompositionSpec[] = [
  {
    id: 'YouTubeLongForm',
    width: 1920,
    height: 1080,
    durationInFrames: 1800,
    fps: 30,
    description: 'YouTube long-form blog-to-video (dynamic duration)',
  },
  {
    id: 'TwitterAd',
    width: 1920,
    height: 1080,
    durationInFrames: 450,
    fps: 30,
    description: 'Twitter/X ad - 15 seconds, 16:9',
  },
  {
    id: 'ProductAd',
    width: 1920,
    height: 1080,
    durationInFrames: 2130,
    fps: 30,
    description: 'Product ad - relaxed pacing (~71s)',
  },
  {
    id: 'ProductAd-60s',
    width: 1920,
    height: 1080,
    durationInFrames: 1800,
    fps: 30,
    description: 'Product ad - standard 60s cut',
  },
  {
    id: 'ProductAd-GTM-A',
    width: 1920,
    height: 1080,
    durationInFrames: 1800,
    fps: 30,
    description: 'Product ad - GTM Copy A variant (standard pacing)',
  },
  {
    id: 'ProductAd-30s',
    width: 1920,
    height: 1080,
    durationInFrames: 900,
    fps: 30,
    description: 'Product ad - 30s short cut',
  },
  {
    id: 'ProductAd-15s',
    width: 1920,
    height: 1080,
    durationInFrames: 450,
    fps: 30,
    description: 'Product ad - 15s ultra-short',
  },
] as const;

const LOCAL_DEMO_COMPOSITIONS: readonly RemotionCompositionSpec[] = [
  ...CLOUD_COMPOSITIONS,
  ...LOCAL_ONLY_COMPOSITIONS,
];

// Explicitly wired by a developer in a trusted local project. Never loaded by the published server.
export function registerDemoRenderTool(server: McpServer): void {
  // ---------------------------------------------------------------------------
  // render_demo_video
  // ---------------------------------------------------------------------------
  server.tool(
    'render_demo_video',
    'Render a local Remotion composition to an MP4 or GIF in public/videos/.',
    {
      composition_id: z
        .string()
        .describe(
          `Remotion composition ID to render. Use list_compositions to see available IDs. ` +
            `Examples: "CaptionedClip", "ProductAd-30s", "TwitterAd".`
        ),
      output_format: z
        .enum(['mp4', 'gif'])
        .optional()
        .describe('Output format. Defaults to "mp4".'),
      props: z
        .string()
        .optional()
        .describe(
          'JSON string of input props to pass to the composition. ' +
            'Each composition accepts different props. Omit for defaults.'
        ),
    },
    async ({ composition_id, output_format, props }) => {
      const userId = await getDefaultUserId();
      const rateLimit = checkRateLimit('generation', `render_demo_video:${userId}`);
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

      // Validate composition ID
      const comp = LOCAL_DEMO_COMPOSITIONS.find(c => c.id === composition_id);
      if (!comp) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Unknown composition "${composition_id}". Available: ${LOCAL_DEMO_COMPOSITIONS.map(c => c.id).join(', ')}`,
            },
          ],
          isError: true,
        };
      }

      const format = output_format ?? 'mp4';

      // Parse input props if provided
      let inputProps: Record<string, unknown> = {};
      if (props) {
        try {
          inputProps = JSON.parse(props);
        } catch {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Invalid JSON in props parameter: ${props}`,
              },
            ],
            isError: true,
          };
        }
      }

      try {
        const { bundle, renderMedia, selectComposition } = await import('./sdk.js');

        // Bundle the Remotion project
        const entryPoint = resolve('remotion/index.ts');
        const bundleLocation = await bundle({
          entryPoint,
          onProgress: () => {},
        });

        // Select the composition
        const composition = await selectComposition({
          serveUrl: bundleLocation,
          id: composition_id,
          inputProps,
        });

        // Build output path
        const outDir = resolve('public/videos');
        await mkdir(outDir, { recursive: true });

        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const filename = `${composition_id}-${timestamp}.${format}`;
        const outputPath = resolve(outDir, filename);

        // Render
        const codec = format === 'gif' ? ('gif' as const) : ('h264' as const);
        await renderMedia({
          composition,
          serveUrl: bundleLocation,
          codec,
          outputLocation: outputPath,
          inputProps,
        });

        const durationSec = (composition.durationInFrames / composition.fps).toFixed(1);

        return {
          content: [
            {
              type: 'text' as const,
              text: [
                `Video rendered successfully.`,
                `  Composition: ${composition_id}`,
                `  Format: ${format}`,
                `  Duration: ${durationSec}s`,
                `  Resolution: ${composition.width}x${composition.height}`,
                `  File: ${outputPath}`,
              ].join('\n'),
            },
          ],
        };
      } catch (err) {
        const message = sanitizeError(err);
        return {
          content: [
            {
              type: 'text' as const,
              text: `Remotion render failed: ${message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
