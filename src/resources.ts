/**
 * MCP Resources — readable data sources for AI agents.
 *
 * Resources expose structured data that agents can read to inform
 * their work without needing to call individual tools.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { callEdgeFunction } from './lib/edge-function.js';
import { MCP_VERSION } from './lib/version.js';
import {
  VIDEO_CREDIT_ESTIMATES,
  IMAGE_CREDIT_ESTIMATES,
  formatCreditRange,
} from './lib/creditEstimates.js';

// Composed once at module load from the same estimate tables generate_image and
// generate_video budget-check against, so these resources can never hand-drift
// from the amount actually charged. See ./lib/creditEstimates.ts.
const IMAGE_CREDIT_RANGE = formatCreditRange(IMAGE_CREDIT_ESTIMATES);
const VIDEO_CREDIT_RANGE = formatCreditRange(VIDEO_CREDIT_ESTIMATES);

export function registerResources(server: McpServer): void {
  // ── 1. Brand Profile ────────────────────────────────────────────────
  server.resource(
    'brand-profile',
    'socialneuron://brand/profile',
    {
      description:
        'Your brand voice profile including personality traits, target audience, tone, key messages, and content pillars. Read this before generating any content to stay on-brand.',
      mimeType: 'application/json',
    },
    async () => {
      try {
        const { data, error } = await callEdgeFunction<{
          success: boolean;
          profile: Record<string, unknown>;
        }>('mcp-data', { action: 'brand-profile' });

        if (error || !data?.success) {
          return {
            contents: [
              {
                uri: 'socialneuron://brand/profile',
                mimeType: 'application/json',
                text: JSON.stringify(
                  {
                    _meta: { version: MCP_VERSION, status: 'no_profile' },
                    message:
                      'No brand profile set up yet. Use the setup_brand_voice prompt or save_brand_profile tool to create one.',
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        return {
          contents: [
            {
              uri: 'socialneuron://brand/profile',
              mimeType: 'application/json',
              text: JSON.stringify(
                {
                  _meta: { version: MCP_VERSION, timestamp: new Date().toISOString() },
                  ...data.profile,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch {
        return {
          contents: [
            {
              uri: 'socialneuron://brand/profile',
              mimeType: 'application/json',
              text: JSON.stringify({
                _meta: { version: MCP_VERSION, status: 'error' },
                message: 'Failed to load brand profile. Check your connection and try again.',
              }),
            },
          ],
        };
      }
    }
  );

  // ── 2. Account Overview ─────────────────────────────────────────────
  server.resource(
    'account-overview',
    'socialneuron://account/overview',
    {
      description:
        'Current account status including credit balance, monthly usage, connected platforms, and feature access. A quick snapshot of your Social Neuron account.',
      mimeType: 'application/json',
    },
    async () => {
      try {
        const { data, error } = await callEdgeFunction<{
          success: boolean;
          balance: number;
          monthlyUsed: number;
          monthlyLimit: number;
          plan: string;
        }>('mcp-data', { action: 'credit-balance' });

        const overview = {
          _meta: { version: MCP_VERSION, timestamp: new Date().toISOString() },
          credits: {
            balance: data?.balance ?? 0,
            monthlyUsed: data?.monthlyUsed ?? 0,
            monthlyLimit: data?.monthlyLimit ?? 0,
            percentUsed: data?.monthlyLimit
              ? Math.round(((data?.monthlyUsed ?? 0) / data.monthlyLimit) * 100)
              : 0,
          },
          status: error ? 'error' : 'ok',
          docs: 'https://socialneuron.com/for-developers',
        };

        return {
          contents: [
            {
              uri: 'socialneuron://account/overview',
              mimeType: 'application/json',
              text: JSON.stringify(overview, null, 2),
            },
          ],
        };
      } catch {
        return {
          contents: [
            {
              uri: 'socialneuron://account/overview',
              mimeType: 'application/json',
              text: JSON.stringify({
                _meta: { version: MCP_VERSION, status: 'error' },
                message: 'Failed to load account overview.',
              }),
            },
          ],
        };
      }
    }
  );

  // ── 3. Platform Capabilities ────────────────────────────────────────
  server.resource(
    'platform-capabilities',
    'socialneuron://docs/capabilities',
    {
      description:
        'Complete reference of all Social Neuron capabilities: supported platforms, content formats, AI models and credit costs.',
      mimeType: 'application/json',
    },
    async () => {
      const capabilities = {
        _meta: { version: MCP_VERSION, generated: new Date().toISOString() },
        platforms: {
          available: ['Instagram', 'TikTok', 'YouTube', 'X'],
          coming_soon: ['LinkedIn', 'Facebook', 'Pinterest'],
        },
        content_formats: {
          text: ['Social post', 'Thread', 'Caption', 'Newsletter', 'Blog draft', 'Script'],
          image: ['AI-generated image', 'Quote graphic', 'Carousel slide', 'Thumbnail', 'Story'],
          video: [
            'Short-form (< 60s)',
            'Long-form',
            'Storyboard',
            'Captioned clip',
            'YouTube optimized',
          ],
          audio: ['Background music', 'Voiceover'],
        },
        ai_models: {
          text: ['Gemini 2.5 Flash', 'Gemini 2.5 Pro'],
          image: [
            'Flux 1.1 Pro',
            'DALL-E 3',
            'Stable Diffusion XL',
            'Ideogram',
            'Recraft V3',
            'Mystic V2',
          ],
          video: ['Veo 3', 'Kling 2.0', 'Minimax', 'Wan 2.1'],
        },
        credit_costs: {
          text_generation: '1-3 credits',
          image_generation: `${IMAGE_CREDIT_RANGE} credits`,
          video_generation: `${VIDEO_CREDIT_RANGE} credits (dynamic models can run higher based on duration/audio/resolution)`,
          analytics_query: '0 credits',
          distribution: '1 credit per platform',
        },
      };

      return {
        contents: [
          {
            uri: 'socialneuron://docs/capabilities',
            mimeType: 'application/json',
            text: JSON.stringify(capabilities, null, 2),
          },
        ],
      };
    }
  );

  // ── 4. Getting Started Guide ────────────────────────────────────────
  server.resource(
    'getting-started',
    'socialneuron://docs/getting-started',
    {
      description:
        'Quick start guide for using Social Neuron with AI agents. Covers authentication, first content creation, and common workflows.',
      mimeType: 'text/plain',
    },
    async () => ({
      contents: [
        {
          uri: 'socialneuron://docs/getting-started',
          mimeType: 'text/plain',
          text: `# Getting Started with Social Neuron MCP Server

## Quick Start

1. Check readiness: Call \`get_account_status\` — scopes, connected platforms, credits, and what to fix first
2. Set up your brand: Use the \`setup_brand_voice\` prompt
3. Generate content: Call \`generate_content\` with a topic
4. Review & publish: Call \`schedule_post\` to distribute

## Interactive Apps (hosted connector)

On hosts that render MCP Apps (claude.ai, Claude Desktop, ChatGPT, VS Code), two
tools open interactive panels instead of plain text:
- \`open_content_calendar\` → see the posting schedule, find open slots, and reschedule posts in place
- \`open_analytics_pulse\` → recent performance overview with platform/time filters
Prefer these whenever the user wants to SEE or manage their schedule or results.
(Both tools live on the hosted connector — https://mcp.socialneuron.com/mcp; the
local stdio server does not register them. Hosts without MCP Apps support render
their text summary instead.)

## Common Workflows

### Create & Publish a Post
1. \`generate_content\` → get topic suggestions
2. \`generate_content\` → create the post
3. \`quality_check\` → check quality (scored out of 35; passing is 26+)
4. \`schedule_post\` → distribute to platforms

### Analyze Performance
1. \`fetch_analytics\` → see overall metrics
2. \`get_performance_insights\` → AI analysis of patterns
3. \`get_best_posting_times\` → optimize scheduling

### Repurpose Content
1. Use the \`repurpose_content\` prompt with your source material
2. Review each generated variation
3. \`save_content_plan\` → store the plan, then \`schedule_content_plan\` → schedule it across platforms

### Set Up Autopilot
1. \`get_brand_profile\` → verify brand settings
2. \`create_autopilot_config\` → set schedule and preferences
3. \`update_autopilot_config\` → adjust or start/stop automated posting

## Credit Tips
- Text generation: 1-3 credits
- Image generation: ${IMAGE_CREDIT_RANGE} credits
- Video generation: ${VIDEO_CREDIT_RANGE} credits — dynamic models can run higher based on duration/audio/resolution
- Check balance anytime: \`get_credit_balance\`

## Need Help?
- Docs: https://socialneuron.com/for-developers
- Support: support@socialneuron.com
`,
        },
      ],
    })
  );
}
