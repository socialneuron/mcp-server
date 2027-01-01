/**
 * Auto-derive MCP tool annotations from the TOOL_SCOPES map.
 *
 * Annotations tell Claude (and other MCP clients) whether a tool is
 * read-only, destructive, idempotent, or open-world. The Anthropic
 * Connectors Directory requires these on all tools.
 *
 * Strategy: derive safe defaults from scope, then apply per-tool overrides
 * for the handful of tools that differ from their scope's default behavior.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SCOPE_EXEMPT_TOOLS, TOOL_SCOPES } from '../auth/scopes.js';
import { logStartupInfo } from './startup-log.js';
import type { ToolProfile } from './tool-profile.js';

// ── Title generation ────────────────────────────────────────────────

const ACRONYMS: Record<string, string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  mcp: 'MCP',
  url: 'URL',
  ai: 'AI',
  api: 'API',
  dm: 'DM',
  id: 'ID',
};

/** Convert snake_case tool name to Title Case, respecting acronyms. */
export function toTitle(name: string): string {
  return name
    .split('_')
    .map(w => ACRONYMS[w] ?? w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

// ── Scope-based defaults ────────────────────────────────────────────

interface AnnotationHints {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

const SCOPE_DEFAULTS: Record<string, AnnotationHints> = {
  'mcp:read': {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  'mcp:write': {
    readOnlyHint: false,
    // Most write tools create additive drafts/assets. Per MCP semantics,
    // destructiveHint is reserved for overwrite/delete/irreversible behavior.
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  'mcp:distribute': {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  'mcp:analytics': {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  'mcp:comments': {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  'mcp:autopilot': {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

// ── Per-tool overrides (only tools that differ from their scope default) ──

const OVERRIDES: Record<string, Partial<AnnotationHints>> = {
  // Destructive or overwrite tools
  delete_comment: { destructiveHint: true },
  cancel_async_job: { destructiveHint: true, idempotentHint: true },
  cancel_scheduled_post: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
  delete_carousel: { destructiveHint: true, idempotentHint: true },
  delete_content_plan: { destructiveHint: true, idempotentHint: true },
  delete_autopilot_config: { destructiveHint: true, idempotentHint: true },
  moderate_comment: { destructiveHint: true },
  save_brand_profile: { destructiveHint: true, idempotentHint: true },
  update_platform_voice: { destructiveHint: true, idempotentHint: true },
  update_content_plan: { destructiveHint: true, idempotentHint: true },
  respond_plan_approval: { destructiveHint: true, idempotentHint: true },
  update_autopilot_config: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
  // An active autopilot publishes to external platforms on its own schedule
  create_autopilot_config: { destructiveHint: true, openWorldHint: true },
  run_content_pipeline: { destructiveHint: true, openWorldHint: true },
  auto_approve_plan: { destructiveHint: true, idempotentHint: true },
  execute_recipe: { destructiveHint: true, openWorldHint: true },
  // Preview only: builds a step plan and a dashboard link, executes nothing
  preview_skill: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  run_skill: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  // Public comments and replies are irreversible sends on a third-party platform
  post_comment: { destructiveHint: true },
  reply_to_comment: { destructiveHint: true },

  // Read-only tools in non-read scopes (must also clear destructiveHint from scope default)
  list_comments: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  list_autopilot_configs: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get_autopilot_status: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  check_status: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get_content_plan: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  list_plan_approvals: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },

  // Analytics tool that triggers side effects (data refresh)
  refresh_platform_analytics: { readOnlyHint: false, idempotentHint: true },

  // Write tools that are idempotent
  // Distribution is open-world (publishes to external platforms)
  schedule_post: { openWorldHint: true },
  schedule_content_plan: { openWorldHint: true },
  // This only creates a short-lived OAuth deep link; it does not connect the
  // external account until the user completes the browser flow.
  start_platform_connection: { destructiveHint: false },
  complete_upload_session: { idempotentHint: true },

  // These tools submit generation jobs to an independently controlled provider.
  generate_image: { openWorldHint: true },
  generate_video: { openWorldHint: true },
  generate_music: { openWorldHint: true },

  // Fetches caller-supplied external media URLs
  upload_media: { openWorldHint: true },
  // Extraction reads external URLs
  extract_url_content: { openWorldHint: true },
  // Also starts a visual-extraction job that overwrites the stored rendered brand
  extract_brand: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  // Fetch caller-supplied or arbitrary destinations (web pages, trend feeds, media URLs)
  fetch_trends: { openWorldHint: true },
  plan_content_week: { openWorldHint: true },
  render_hyperframes: { openWorldHint: true },
  render_template_video: { openWorldHint: true },
  render_demo_video: { openWorldHint: true },

  // Pipeline: read-only tools
  check_pipeline_readiness: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get_pipeline_status: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },

  // Pipeline: orchestration tools (non-idempotent, may schedule externally)
  // Suggest: read-only
  suggest_next_content: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },

  // Digest/Anomalies: read-only analytics
  generate_performance_digest: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  detect_anomalies: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
};

// ── Build annotations map ───────────────────────────────────────────

export interface ToolAnnotation {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolSecurityScheme {
  type: 'oauth2';
  scopes: string[];
}

export function buildToolSecuritySchemes(toolName: string): ToolSecurityScheme[] {
  const scope = TOOL_SCOPES[toolName];
  return scope ? [{ type: 'oauth2', scopes: SCOPE_EXEMPT_TOOLS.has(toolName) ? [] : [scope] }] : [];
}

/** Build the complete annotations map for all registered tools. */
export function buildAnnotationsMap(profile: ToolProfile = 'full'): Map<string, ToolAnnotation> {
  const map = new Map<string, ToolAnnotation>();

  for (const [toolName, scope] of Object.entries(TOOL_SCOPES)) {
    const defaults = SCOPE_DEFAULTS[scope];
    const overrides =
      toolName === 'plan_content_week' && profile === 'openai-review'
        ? { ...OVERRIDES[toolName], openWorldHint: false }
        : (OVERRIDES[toolName] ?? {});

    if (!defaults) {
      // Unknown/unmapped scope (e.g. mcp:internal, which is deliberately a
      // mixed bag of read AND write tools with no single safe default — see
      // scopes.ts) — conservative fallback UNLESS a per-tool override says
      // otherwise. Adversarial review 2026-07-23: this branch used to
      // `continue` before ever consulting OVERRIDES, so a per-tool override
      // for an unknown-scope tool was silently dead code.
      map.set(toolName, {
        title: toTitle(toolName),
        readOnlyHint: overrides.readOnlyHint ?? false,
        destructiveHint: overrides.destructiveHint ?? true,
        idempotentHint: overrides.idempotentHint ?? false,
        openWorldHint: overrides.openWorldHint ?? true,
      });
      continue;
    }

    map.set(toolName, {
      title: toTitle(toolName),
      readOnlyHint: overrides.readOnlyHint ?? defaults.readOnlyHint,
      destructiveHint: overrides.destructiveHint ?? defaults.destructiveHint,
      idempotentHint: overrides.idempotentHint ?? defaults.idempotentHint,
      openWorldHint: overrides.openWorldHint ?? defaults.openWorldHint,
    });
  }

  return map;
}

// ── Apply to McpServer ──────────────────────────────────────────────

/**
 * Apply annotations to all registered tools on the server.
 * Must be called AFTER registerAllTools().
 *
 * Uses the SDK's RegisteredTool.update() method to set annotations
 * post-registration, avoiding fragile arg-splicing on the 6-overload
 * server.tool() method.
 */
export function applyAnnotations(server: McpServer, profile: ToolProfile = 'full'): void {
  const annotations = buildAnnotationsMap(profile);

  // Access the internal tool registry (plain object since MCP SDK 1.27+)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const registeredTools = (server as any)._registeredTools as
    | Record<
        string,
        { _meta?: Record<string, unknown>; update: (updates: Record<string, unknown>) => void }
      >
    | undefined;

  if (!registeredTools || typeof registeredTools !== 'object') {
    console.warn('[annotations] Could not access _registeredTools — annotations not applied');
    return;
  }

  const entries = Object.entries(registeredTools);
  let applied = 0;
  for (const [toolName, tool] of entries) {
    const ann = annotations.get(toolName);
    if (ann && typeof tool.update === 'function') {
      tool.update({
        ...(profile === 'openai-review' && {
          _meta: { ...tool._meta, securitySchemes: buildToolSecuritySchemes(toolName) },
        }),
        annotations: {
          title: ann.title,
          readOnlyHint: ann.readOnlyHint,
          destructiveHint: ann.destructiveHint,
          idempotentHint: ann.idempotentHint,
          openWorldHint: ann.openWorldHint,
        },
      });
      applied++;
    }
  }

  // Success is informational — stdout in HTTP mode, stderr only in stdio
  // transport where stdout is the JSON-RPC channel (an internal tracking item, #2435).
  logStartupInfo(`[annotations] Applied annotations to ${applied}/${entries.length} tools`);
}
