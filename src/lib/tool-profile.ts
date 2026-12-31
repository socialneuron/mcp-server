import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { TOOL_CATALOG, type ToolEntry } from './tool-catalog.js';
import { toolError } from './tool-error.js';

export const TOOL_PROFILES = ['full', 'anthropic-directory', 'openai-review'] as const;
export type ToolProfile = (typeof TOOL_PROFILES)[number];

/**
 * Anthropic's Connectors Directory does not accept connectors that expose AI
 * image, video, or audio generation. Broad workflow runners are also omitted:
 * their nested actions cannot be reviewed accurately from one tool schema.
 *
 * Keep this list explicit so a newly-added public tool is included by default
 * and therefore shows up in the profile tests/review rather than disappearing
 * silently. The separate directory deployment is still reviewed before launch.
 */
export const ANTHROPIC_DIRECTORY_EXCLUDED_TOOLS = new Set<string>([
  'get_generation_options',
  'generate_video',
  'generate_image',
  'generate_music',
  'check_status',
  'create_storyboard',
  'generate_voiceover',
  'generate_carousel',
  'create_carousel',
  'render_demo_video',
  'list_compositions',
  'render_template_video',
  'check_pipeline_readiness',
  'run_content_pipeline',
  'get_pipeline_status',
  'auto_approve_plan',
  'list_recipes',
  'get_recipe_details',
  'execute_recipe',
  'get_recipe_run_status',
  'list_hyperframes_blocks',
  'render_hyperframes',
  'list_skills',
  'get_skill',
  'run_skill',
  'preview_skill',
]);

/**
 * Tools that are offered but fail for every caller today (their backing
 * features are switched off). They are hidden from every profile, `full`
 * included, until the features are enabled. The local demo renderer also requires its private
 * developer package and must stay outside public registration.
 */
export const HIDDEN_FAILING_TOOLS = new Set<string>([
  'request_upload_session',
  'wait_for_upload',
  'create_upload_url',
  'complete_upload_session',
  'render_hyperframes',
  'list_hyperframes_blocks',
  'render_demo_video',
  'run_content_pipeline',
]);

export function resolveToolProfile(value: string | undefined): ToolProfile {
  if (!value || value === 'full') return 'full';
  if (value === 'anthropic-directory' || value === 'openai-review') return value;
  throw new Error(
    `Unsupported MCP_TOOL_PROFILE '${value}'. Expected one of: ${TOOL_PROFILES.join(', ')}`
  );
}

export const OPENAI_REVIEW_EXCLUDED_TOOLS = new Set([
  // Page fetch of caller-supplied URLs; ADR-0069 decision 3.
  'extract_url_content',
  // Preserve the legacy alias for existing clients; expose its neutral name here.
  'find_winning_content',
  'list_recipes',
  'get_recipe_details',
  'execute_recipe',
  'get_recipe_run_status',
  'run_skill',
]);

export function isToolAllowedByProfile(toolName: string, profile: ToolProfile): boolean {
  if (HIDDEN_FAILING_TOOLS.has(toolName)) return false;
  return (
    profile === 'full' ||
    !(
      profile === 'openai-review'
        ? OPENAI_REVIEW_EXCLUDED_TOOLS
        : ANTHROPIC_DIRECTORY_EXCLUDED_TOOLS
    ).has(toolName)
  );
}

/** Purely local/in-process tools verified to access zero project-owned state. */
export const PROJECT_INDEPENDENT_TOOLS = new Set<string>([
  'search',
  'fetch',
  'search_tools',
  'extract_url_content',
  'quality_check',
  'quality_check_plan',
  'visual_quality_check',
  'visual_gate_constraints',
  'get_budget_status',
  'capture_app_page',
  'capture_screenshot',
]);

export function publicToolsForProfile(profile: ToolProfile): ToolEntry[] {
  return TOOL_CATALOG.filter(
    tool =>
      !tool.localOnly &&
      !tool.internal &&
      !tool.hiddenFromPublicCount &&
      isToolAllowedByProfile(tool.name, profile)
  );
}

/** Shared admission policy for MCP dispatch and its REST projection. */
export function toolDispatchError(name: string, profile: ToolProfile, http: boolean) {
  if (http && TOOL_CATALOG.some(tool => tool.name === name && tool.localOnly)) {
    return toolError('not_found', `Tool '${name}' is unavailable over HTTP.`, {
      recover_with: [
        name === 'render_demo_video'
          ? 'Use render_template_video for cloud template video.'
          : 'Use @playwright/mcp for local screenshots.',
      ],
    });
  }
  if (!isToolAllowedByProfile(name, profile)) {
    return toolError('permission_denied', `Tool '${name}' is unavailable for this connection.`);
  }
  return undefined;
}

// Apply before registration; dispatch independently enforces the same policy.
export function applyToolProfile(
  server: McpServer,
  profile: ToolProfile,
  http = process.env.MCP_TRANSPORT === 'http'
): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const currentTool = server.tool.bind(server) as (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const currentRegisterTool = (server as any).registerTool?.bind(server) as
    ((...args: any[]) => any) | undefined;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).tool = function profiledTool(...args: any[]) {
    const name = String(args[0] ?? '');
    if (toolDispatchError(name, profile, http)) return undefined;
    return currentTool(...args);
  };

  if (currentRegisterTool) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (server as any).registerTool = function profiledRegisterTool(...args: any[]) {
      const name = String(args[0] ?? '');
      if (toolDispatchError(name, profile, http)) return undefined;
      return currentRegisterTool(...args);
    };
  }
}
