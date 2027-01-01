/**
 * Static catalog of all MCP tools for progressive disclosure.
 * Used by the CLI `sn tools` command and the `search_tools` MCP tool.
 */

export type ToolEntry = {
  name: string;
  description: string;
  module: string;
  scope: string;
  /** Tool is only registered on the stdio/local transport (e.g. needs Playwright);
   *  HTTP discovery + the server-card must NOT advertise it. */
  localOnly?: boolean;
  /** Internal operations tool (agent back-office). Still registered and scope-gated at
   *  runtime, but excluded from the public server-card, discovery search results, and
   *  knowledge documents. */
  internal?: boolean;
  /** Runtime-callable for authenticated operations, but omitted from public discovery/counts. */
  hiddenFromPublicCount?: boolean;
  /** Human goal this tool is meant to satisfy; used by search_tools for task-intent discovery. */
  task_intent?: string;
  /** Positive selection guidance for agents after a tool is discovered. */
  use_when?: string;
  /** Negative selection guidance to avoid API-wrapper-style over-selection. */
  avoid_when?: string;
  /** Common follow-up tools when this tool intentionally does not complete the full workflow. */
  next_tools?: string[];
};

export const URL_EXTRACTION_DESCRIPTION =
  'Fetch an accessible article or product page and return an AI-generated summary for repurposing, not verbatim page text. Returns title and description, with available features/key points, benefits, usp and suggested_hooks. Choose article for article summaries; product or auto uses product-style extraction. YouTube links are not supported; transcript requests return an error. Does not retrieve video/audio transcripts or modify the source page.';

export const TOOL_CATALOG: ToolEntry[] = [
  // ideation
  {
    name: 'generate_content',
    description: 'Generate social media content ideas based on brand profile and trends',
    module: 'ideation',
    scope: 'mcp:write',
  },
  {
    name: 'fetch_trends',
    description: 'Fetch current trending topics for content ideation',
    module: 'ideation',
    scope: 'mcp:read',
  },

  // ideation-context
  {
    name: 'get_ideation_context',
    description: 'Get full ideation context including brand, analytics, and trends',
    module: 'ideation-context',
    scope: 'mcp:read',
  },

  // content
  {
    name: 'adapt_content',
    description: 'Adapt existing content for different platforms',
    module: 'content',
    scope: 'mcp:write',
  },
  {
    name: 'generate_video',
    description: 'Generate video content using AI',
    module: 'content',
    scope: 'mcp:write',
  },
  {
    name: 'generate_image',
    description: 'Generate images using AI',
    module: 'content',
    scope: 'mcp:write',
  },
  {
    name: 'generate_music',
    description: 'Generate music or a song (Suno) using AI',
    module: 'content',
    scope: 'mcp:write',
    task_intent: 'Create an original music track, jingle, or song for social content',
    use_when:
      'The user wants a background track, jingle, or song with lyrics generated from a description.',
    avoid_when: 'The user wants spoken narration; use generate_voiceover instead.',
    next_tools: ['check_status', 'get_media_url'],
  },
  {
    name: 'check_status',
    description: 'Check status of async content generation job',
    module: 'content',
    scope: 'mcp:read',
  },
  {
    name: 'create_storyboard',
    description: 'Create a video storyboard with scenes and shots',
    module: 'content',
    scope: 'mcp:write',
  },
  {
    name: 'generate_voiceover',
    description: 'Generate AI voiceover audio',
    module: 'content',
    scope: 'mcp:write',
  },
  {
    name: 'generate_carousel',
    description: 'Generate carousel/slide content',
    module: 'content',
    scope: 'mcp:write',
  },
  {
    name: 'create_carousel',
    description: 'End-to-end carousel: generate text + kick off image jobs for each slide',
    module: 'carousel',
    scope: 'mcp:write',
  },
  {
    name: 'cancel_async_job',
    description: 'Cancel an owned pending async job and refund an eligible debit',
    module: 'lifecycle',
    scope: 'mcp:write',
    task_intent: 'Stop a queued generation or render before worker execution',
    use_when: 'The user explicitly wants to cancel a pending job and has confirmed the action.',
    avoid_when: 'The job is already processing or terminal; check_status instead.',
    next_tools: ['check_status', 'get_credit_balance'],
  },
  {
    name: 'delete_carousel',
    description: 'Delete an owned carousel content record from one project',
    module: 'lifecycle',
    scope: 'mcp:write',
    task_intent: 'Remove an unwanted carousel record from Social Neuron',
    use_when:
      'The user explicitly confirms deletion and understands stored media follows normal retention.',
    avoid_when:
      'The user expects an already-published social post or retained media object to be removed.',
    next_tools: ['list_recent_posts'],
  },

  // media
  {
    name: 'upload_media',
    description: 'Upload local file or external URL to R2 storage',
    module: 'media',
    scope: 'mcp:write',
  },
  {
    name: 'get_media_url',
    description:
      'Get a temporary link for stored media, with an optional read-only interactive image preview when enabled',
    module: 'media',
    scope: 'mcp:read',
  },

  // distribution
  {
    name: 'schedule_post',
    description: 'Schedule content for publishing to social platforms',
    module: 'distribution',
    scope: 'mcp:distribute',
  },
  {
    name: 'reschedule_post',
    description:
      'Atomically move an unclaimed scheduled post to a new time within its brand project',
    module: 'distribution',
    scope: 'mcp:distribute',
    task_intent: 'Move an already scheduled post without creating a duplicate publication',
    use_when: 'A pending or scheduled post needs a different future publication time.',
    avoid_when: 'The post is already publishing or published; create a new post instead.',
    next_tools: ['list_recent_posts', 'open_content_calendar'],
  },
  {
    name: 'cancel_scheduled_post',
    description: 'Cancel an owned scheduled post before publishing begins',
    module: 'lifecycle',
    scope: 'mcp:distribute',
    task_intent: 'Unschedule a post without publishing it',
    use_when: 'The user explicitly confirms cancellation of a draft, pending, or scheduled post.',
    avoid_when: 'The post is already publishing or published.',
    next_tools: ['list_recent_posts', 'open_content_calendar'],
  },
  {
    name: 'list_recent_posts',
    description: 'List recently published or scheduled posts',
    module: 'distribution',
    scope: 'mcp:read',
  },
  {
    name: 'list_connected_accounts',
    description: 'List connected social media accounts',
    module: 'distribution',
    scope: 'mcp:read',
  },
  {
    name: 'start_platform_connection',
    description:
      'Mint a single-use deep link for a user to complete platform OAuth in their browser',
    module: 'distribution',
    scope: 'mcp:distribute',
  },
  {
    name: 'wait_for_connection',
    description: 'Poll until a platform connection becomes active or timeout',
    module: 'distribution',
    scope: 'mcp:read',
  },

  // Browser handoff and direct signed uploads.
  {
    name: 'request_upload_session',
    description:
      'Request an owner-bound browser upload link for an ordered set of image, video or audio files',
    module: 'media',
    scope: 'mcp:write',
    hiddenFromPublicCount: true,
    task_intent: 'Get files from a user without sending file bytes through chat',
    use_when: 'The user has local files to upload into their project',
    next_tools: ['wait_for_upload', 'create_upload_url'],
  },
  {
    name: 'wait_for_upload',
    description: 'Wait for verified upload completion and return ordered durable media keys',
    module: 'media',
    scope: 'mcp:read',
    hiddenFromPublicCount: true,
    next_tools: ['schedule_post'],
  },
  {
    name: 'create_upload_url',
    description: 'Create signed media-domain PUT URLs for a session slot or multipart batch',
    module: 'media',
    scope: 'mcp:write',
    hiddenFromPublicCount: true,
    next_tools: ['complete_upload_session'],
  },
  {
    name: 'complete_upload_session',
    description: 'Verify one upload slot and finish the session when every file is ready',
    module: 'media',
    scope: 'mcp:write',
    hiddenFromPublicCount: true,
    next_tools: ['wait_for_upload'],
  },

  // analytics
  {
    name: 'fetch_analytics',
    description:
      'Read stored cumulative post snapshots selected by capture time, including missing-metric coverage',
    module: 'analytics',
    scope: 'mcp:read',
  },
  {
    name: 'refresh_platform_analytics',
    description: 'Refresh analytics data from connected platforms',
    module: 'analytics',
    scope: 'mcp:analytics',
  },

  // insights
  {
    name: 'get_performance_insights',
    description: 'Get AI-generated performance insights',
    module: 'insights',
    scope: 'mcp:read',
  },
  {
    name: 'get_best_posting_times',
    description: 'Get recommended posting times based on audience data',
    module: 'insights',
    scope: 'mcp:read',
  },

  // brand
  {
    name: 'extract_brand',
    description:
      'Return suggested brand details inferred from a website or supported social-profile URL. Results can be sparse or use inferred defaults; the user should review them before they are saved. Accepts URLs, not pasted brand text.',
    module: 'brand',
    scope: 'mcp:read',
  },
  {
    name: 'get_brand_profile',
    description: 'Get the current brand profile',
    module: 'brand',
    scope: 'mcp:read',
  },
  {
    name: 'get_brand_runtime',
    description: 'Get the full 4-layer brand runtime (messaging, voice, visual, constraints)',
    module: 'brandRuntime',
    scope: 'mcp:read',
  },
  {
    name: 'explain_brand_system',
    description: 'Explain brand completeness, confidence, and recommendations',
    module: 'brandRuntime',
    scope: 'mcp:read',
  },
  {
    name: 'check_brand_consistency',
    description: 'Check content text for brand voice/vocabulary/claim consistency',
    module: 'brandRuntime',
    scope: 'mcp:read',
  },
  {
    name: 'save_brand_profile',
    description: 'Save or update brand profile',
    module: 'brand',
    scope: 'mcp:write',
  },
  {
    name: 'update_platform_voice',
    description: 'Update platform-specific brand voice settings',
    module: 'brand',
    scope: 'mcp:write',
  },

  // screenshot
  {
    name: 'capture_screenshot',
    description: 'Capture a screenshot of a URL',
    module: 'screenshot',
    scope: 'mcp:read',
    localOnly: true,
  },
  {
    name: 'capture_app_page',
    description: 'Capture a screenshot of an app page',
    module: 'screenshot',
    scope: 'mcp:read',
    localOnly: true,
  },

  // remotion
  {
    name: 'render_demo_video',
    localOnly: true,
    description: 'Render a demo video using Remotion',
    module: 'remotion',
    scope: 'mcp:write',
  },
  {
    name: 'list_compositions',
    description: 'List available Remotion video compositions',
    module: 'remotion',
    scope: 'mcp:read',
  },
  {
    name: 'render_template_video',
    description: 'Render a template video in the cloud via async job',
    module: 'remotion',
    scope: 'mcp:write',
  },

  // youtube-analytics
  {
    name: 'fetch_youtube_analytics',
    description: 'Fetch YouTube channel analytics data',
    module: 'youtube-analytics',
    scope: 'mcp:analytics',
  },

  // comments (YouTube only today — comment tools route exclusively through YouTube in the
  // current implementation; see src/tools/comments.ts)
  {
    name: 'list_comments',
    description: 'List YouTube comments on published videos (YouTube only today)',
    module: 'comments',
    scope: 'mcp:comments',
  },
  {
    name: 'reply_to_comment',
    description: 'Reply to a YouTube comment (YouTube only today)',
    module: 'comments',
    scope: 'mcp:comments',
  },
  {
    name: 'post_comment',
    description: 'Post a new YouTube comment (YouTube only today)',
    module: 'comments',
    scope: 'mcp:comments',
  },
  {
    name: 'moderate_comment',
    description:
      "Set a YouTube comment's moderation status to published (approve) or rejected (reject). Requires channel-owner access; returns success or an API error. Use list_comments to obtain comment_id.",
    module: 'comments',
    scope: 'mcp:comments',
  },
  {
    name: 'delete_comment',
    description: 'Delete a YouTube comment (YouTube only today)',
    module: 'comments',
    scope: 'mcp:comments',
  },

  // planning
  {
    name: 'plan_content_week',
    description: 'Generate a weekly content plan',
    module: 'planning',
    scope: 'mcp:write',
  },
  {
    name: 'save_content_plan',
    description: 'Save a content plan',
    module: 'planning',
    scope: 'mcp:write',
  },
  {
    name: 'get_content_plan',
    description: 'Get a specific content plan by ID',
    module: 'planning',
    scope: 'mcp:read',
  },
  {
    name: 'update_content_plan',
    description: 'Update an existing content plan',
    module: 'planning',
    scope: 'mcp:write',
  },
  {
    name: 'delete_content_plan',
    description: 'Permanently delete an owned content plan from one project',
    module: 'lifecycle',
    scope: 'mcp:write',
    task_intent: 'Remove an obsolete saved content plan',
    use_when: 'The user explicitly confirms permanent deletion of a specific plan.',
    avoid_when:
      'The plan has scheduled posts the user also expects to cancel; cancel those posts separately.',
    next_tools: ['plan_content_week', 'list_recent_posts'],
  },
  {
    name: 'submit_content_plan_for_approval',
    description: 'Submit a content plan for team approval',
    module: 'planning',
    scope: 'mcp:write',
  },
  {
    name: 'schedule_content_plan',
    description: 'Schedule all posts in an approved content plan',
    module: 'planning',
    scope: 'mcp:distribute',
  },
  {
    name: 'find_next_slots',
    description: 'Find next available scheduling slots',
    module: 'planning',
    scope: 'mcp:read',
  },

  // plan-approvals
  {
    name: 'create_plan_approvals',
    description: 'Create approval requests for a content plan',
    module: 'plan-approvals',
    scope: 'mcp:write',
  },
  {
    name: 'respond_plan_approval',
    description: 'Respond to a plan approval request',
    module: 'plan-approvals',
    scope: 'mcp:write',
  },
  {
    name: 'list_plan_approvals',
    description: 'List pending plan approval requests',
    module: 'plan-approvals',
    scope: 'mcp:read',
  },

  // quality
  {
    name: 'quality_check',
    description: 'Run quality checks on content before publishing',
    module: 'quality',
    scope: 'mcp:read',
  },
  {
    name: 'quality_check_plan',
    description: 'Run quality checks on an entire content plan',
    module: 'quality',
    scope: 'mcp:read',
  },
  {
    name: 'visual_quality_check',
    description:
      'Pre-render visual QA on carousel slides — predicts text overflow against per-layout constraints. Run before schedule_post to catch clipped text.',
    module: 'quality',
    scope: 'mcp:read',
  },
  {
    name: 'visual_gate_constraints',
    description:
      'Read the per-layout field constraints (font size, width, max lines) the visual gate uses. Useful when generating slide text that fits first time.',
    module: 'quality',
    scope: 'mcp:read',
  },

  {
    name: 'get_generation_options',
    description:
      'Read current image or video model IDs, capabilities, and customer credit estimates without charging or reserving.',
    module: 'credits',
    scope: 'mcp:read',
  },

  // credits
  {
    name: 'get_credit_balance',
    description: 'Get current credit balance',
    module: 'credits',
    scope: 'mcp:read',
  },
  {
    name: 'get_budget_status',
    description: 'Get budget and spending status',
    module: 'credits',
    scope: 'mcp:read',
  },

  // account
  {
    name: 'get_account_status',
    description:
      'One-call readiness check: capabilities, granted MCP scopes, connected platforms, credits, next steps',
    module: 'account',
    scope: 'mcp:read',
    task_intent: 'Verify what this connection can do before starting work',
    use_when:
      'At the start of a session, after connecting Social Neuron, or when any tool fails with a permission or connection error and you need to see what the account is missing.',
    avoid_when:
      'You only need one specific number — use get_credit_balance for credits or list_connected_accounts for full per-account detail.',
    next_tools: ['generate_content', 'start_platform_connection', 'list_connected_accounts'],
  },

  // autopilot
  {
    name: 'list_autopilot_configs',
    description: 'List autopilot configurations',
    module: 'autopilot',
    scope: 'mcp:autopilot',
  },
  {
    name: 'update_autopilot_config',
    description: 'Update autopilot configuration',
    module: 'autopilot',
    scope: 'mcp:autopilot',
  },
  {
    name: 'get_autopilot_status',
    description: 'Get current autopilot status',
    module: 'autopilot',
    scope: 'mcp:autopilot',
  },
  {
    name: 'delete_autopilot_config',
    description: 'Permanently delete an owned autopilot configuration from one project',
    module: 'lifecycle',
    scope: 'mcp:autopilot',
    task_intent: 'Remove an autopilot configuration while retaining historical run records',
    use_when: 'The user explicitly confirms deletion of the configuration.',
    avoid_when:
      'The user only wants to pause or edit automation, or expects historical posts to be deleted.',
    next_tools: ['list_autopilot_configs'],
  },

  // extraction
  {
    name: 'extract_url_content',
    description: URL_EXTRACTION_DESCRIPTION,
    module: 'extraction',
    scope: 'mcp:read',
  },

  // niche research
  {
    name: 'get_niche_inspiration',
    description:
      'Read stored, QA-filtered niche inspiration for the project. Returns source links, reported metrics, inferred text-based patterns, and an original-content drafting template. Video and audio observations and high performance are not verified.',
    module: 'research',
    scope: 'mcp:read',
  },
  {
    name: 'find_winning_content',
    hiddenFromPublicCount: true,
    description:
      'Legacy alias for get_niche_inspiration. Read stored, QA-filtered niche inspiration for the project. Returns source links, reported metrics, inferred text-based patterns, and an original-content drafting template. Video and audio observations and high performance are not verified.',
    module: 'research',
    scope: 'mcp:read',
  },

  // loop-summary
  {
    name: 'get_loop_summary',
    description: 'Get growth loop summary and recommendations',
    module: 'loop-summary',
    scope: 'mcp:read',
  },

  // usage
  {
    name: 'get_mcp_usage',
    description: 'Get MCP usage statistics for the current billing period',
    module: 'usage',
    scope: 'mcp:read',
  },

  // discovery
  {
    name: 'search_tools',
    description: 'Search and discover available MCP tools',
    module: 'discovery',
    scope: 'mcp:read',
  },
  {
    name: 'search',
    description:
      'Search public Social Neuron product, integration, developer, and MCP tool knowledge using the ChatGPT-compatible search schema.',
    module: 'discovery',
    scope: 'mcp:read',
  },
  {
    name: 'fetch',
    description:
      'Fetch one public Social Neuron knowledge document by ID using the ChatGPT-compatible fetch schema.',
    module: 'discovery',
    scope: 'mcp:read',
  },

  // pipeline
  {
    name: 'check_pipeline_readiness',
    description: 'Pre-flight check before running a content pipeline',
    module: 'pipeline',
    scope: 'mcp:read',
  },
  {
    name: 'run_content_pipeline',
    description: 'End-to-end content pipeline: plan → quality → approve → schedule',
    module: 'pipeline',
    scope: 'mcp:autopilot',
  },
  {
    name: 'get_pipeline_status',
    description: 'Check status of a pipeline run',
    module: 'pipeline',
    scope: 'mcp:read',
  },
  {
    name: 'auto_approve_plan',
    description: 'Batch auto-approve posts meeting quality thresholds',
    module: 'pipeline',
    scope: 'mcp:autopilot',
  },

  // suggest
  {
    name: 'suggest_next_content',
    description: 'Suggest next content topics based on performance data',
    module: 'suggest',
    scope: 'mcp:read',
  },

  // digest
  {
    name: 'generate_performance_digest',
    description: 'Generate a performance summary with trends and recommendations',
    module: 'digest',
    scope: 'mcp:analytics',
  },
  {
    name: 'detect_anomalies',
    description: 'Detect significant performance changes (spikes, drops, viral)',
    module: 'digest',
    scope: 'mcp:analytics',
  },

  // autopilot (addition)
  {
    name: 'create_autopilot_config',
    description: 'Create a new autopilot configuration',
    module: 'autopilot',
    scope: 'mcp:autopilot',
  },

  // brand runtime (additions)
  {
    name: 'audit_brand_colors',
    description: 'Audit brand color palette for accessibility, contrast, and harmony',
    module: 'brandRuntime',
    scope: 'mcp:read',
  },
  {
    name: 'export_design_tokens',
    description: 'Export brand design tokens in CSS/Tailwind/JSON formats',
    module: 'brandRuntime',
    scope: 'mcp:read',
  },

  // carousel (already listed in content section above)

  // apps (MCP Apps — interactive UI inside the host)
  {
    name: 'open_content_calendar',
    description:
      'Open a project-scoped interactive calendar inside MCP App-capable hosts. Uses reschedule_post for conflict-safe drag/drop and schedule_post for new posts.',
    module: 'apps',
    scope: 'mcp:read',
  },
  {
    name: 'open_analytics_pulse',
    description:
      'Open a project-scoped interactive performance dashboard with views, engagement, platform mix, and top posts.',
    module: 'apps',
    scope: 'mcp:read',
  },

  // recipes
  {
    name: 'list_recipes',
    description: 'List available recipe templates for automated content workflows',
    module: 'recipes',
    scope: 'mcp:read',
  },
  {
    name: 'get_recipe_details',
    description:
      'Get full recipe details and inputs; pass project_id for recipes scoped to that accessible brand, or omit it for global templates only',
    module: 'recipes',
    scope: 'mcp:read',
  },
  {
    name: 'execute_recipe',
    description:
      'Preview a recipe for an explicit project without starting a run. Execute with the returned preview_fingerprint and unchanged definition/project/inputs plus dry_run=false, confirm=true, and approval_confirmed=true. Fingerprints bind operations, not authorization or replay protection; recipe approval gates still apply. Publishing or webhook steps additionally require mcp:distribute.',
    module: 'recipes',
    scope: 'mcp:write',
  },
  {
    name: 'get_recipe_run_status',
    description: 'Check the status and progress of a running recipe execution',
    module: 'recipes',
    scope: 'mcp:read',
  },

  // F4 Hyperframes — HTML composition runtime
  {
    name: 'list_hyperframes_blocks',
    description:
      'List the curated subset of pre-built Hyperframes blocks (transitions, social overlays, data-viz, branding, decorative) that can be composed into HTML video compositions',
    module: 'hyperframes',
    scope: 'mcp:read',
  },
  {
    name: 'render_hyperframes',
    description:
      'Render an HTML video composition (Hyperframes) to MP4. Author the composition as HTML with data-* timing attributes and GSAP timelines — frame-accurate, no React build step',
    module: 'hyperframes',
    scope: 'mcp:write',
  },

  // skills (workflow skills — multi-step brand-locked content pipelines)
  {
    name: 'list_skills',
    description:
      'List Social Neuron content workflow skills available to the user. A skill is a brand-locked multi-step pipeline inspired by documented viral patterns (MrBeast 3-second hook, Hormozi pattern interrupt, etc.).',
    module: 'skills',
    scope: 'mcp:read',
  },
  {
    name: 'get_skill',
    description:
      'Fetch the full body of a single Social Neuron skill by slug — hand-maintained strategy/specs plus the machine-maintained "what\'s working now" compiled section. The actual platform playbook; slugs come from list_skills.',
    module: 'skills',
    scope: 'mcp:read',
  },
  {
    name: 'preview_skill',
    description:
      'Preview a workflow from the local skill manifest with supplied inputs, estimated credits, and a dashboard link. Does not execute, generate content, load brand defaults, or schedule anything.',
    module: 'skills',
    scope: 'mcp:read',
  },
  {
    name: 'run_skill',
    description:
      'Preview only: returns a structured run preview, estimated credits, and a dashboard deep link — it does not execute the skill. Covers Social Neuron workflow skills (brand-locked content production): the preview lists the step plan and credit cost, and the link launches the run in the Social Neuron dashboard.',
    module: 'skills',
    scope: 'mcp:write',
  },
];

/** Get all tools belonging to a module. */
export function getToolsByModule(module: string): ToolEntry[] {
  return TOOL_CATALOG.filter(t => t.module === module);
}

/** Get all tools requiring a specific scope. */
export function getToolsByScope(scope: string): ToolEntry[] {
  return TOOL_CATALOG.filter(t => t.scope === scope);
}

// Common English filler words that appear in tool descriptions and would
// otherwise match nearly every tool, drowning the ranking on natural-language
// queries. Kept small and intentional — only words that carry no discovery signal.
const SEARCH_STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'the',
  'of',
  'to',
  'for',
  'with',
  'in',
  'on',
  'at',
  'by',
  'is',
  'are',
  'be',
  'this',
  'that',
  'it',
  'its',
  'as',
  'from',
  'into',
  'per',
  'use',
  'using',
  'your',
  'you',
  'my',
  'me',
  'i',
  'we',
  'our',
  'want',
  'need',
  'make',
  'get',
  'please',
  'all',
  'any',
  'how',
  'do',
  'can',
  // Interrogatives. Without these, "what can you do" tokenizes to ['what'],
  // which happens to appear in exactly one description, so the opening
  // question an agent asks returns a single misleading tool instead of
  // degenerating to the all-stopwords fallback.
  'what',
  'which',
  'when',
  'where',
  'should',
  'would',
  'could',
  'many',
  'much',
  'have',
  'has',
  'am',
  'yet',
  'about',
  'some',
  'there',
  'their',
  'them',
  'then',
  'will',
  'or',
  'if',
  'but',
  'just',
  'new',
  'existing',
  // NOT stopwords, deliberately: 'week' and 'day' are real catalog
  // vocabulary (plan_content_week, get_best_posting_times). Dropping them
  // made "content for the week" rank plan_content_week only by alphabetical
  // tie-break among every content-matching tool.
]);

const STEM_PRESERVE = new Set([
  'status',
  'analytics',
  'metrics',
  'series',
  'news',
  'bytes',
  'canvas',
  'reels',
  'plus',
  'less',
  'pass',
  'focus',
  'process',
  'address',
  'access',
  'progress',
  'success',
  'class',
  'business',
  'express',
]);

/** Lightweight deterministic stemmer for common English inflections. */
function stemToken(raw: string): string {
  const token = raw.toLowerCase();
  if (token.length <= 3 || STEM_PRESERVE.has(token)) return token;
  if (token.endsWith('ies') && token.length > 4) return `${token.slice(0, -3)}y`;
  let stem = token;
  if (stem.endsWith('ing') && stem.length > 5) {
    stem = stem.slice(0, -3);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      stem = stem.slice(0, -1);
    }
  } else if (stem.endsWith('ed') && stem.length > 4) {
    stem = stem.slice(0, -2);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      stem = stem.slice(0, -1);
    }
  } else if (stem.endsWith('es') && stem.length > 4 && /(ch|sh|x|z|s)es$/.test(stem)) {
    stem = stem.slice(0, -2);
  } else if (stem.endsWith('s') && !stem.endsWith('ss') && stem.length > 3) {
    stem = stem.slice(0, -1);
  }
  if (stem.endsWith('al') && stem.length > 6) {
    stem = stem.slice(0, -2);
  }
  if (stem.endsWith('e') && stem.length > 4) {
    stem = stem.slice(0, -1);
  }
  return stem;
}

const DOMAIN_SYNONYMS = new Map<string, readonly string[]>([
  ['picture', ['image']],
  ['photo', ['image']],
  ['graphic', ['image']],
  ['thumbnail', ['image']],
  ['artwork', ['image']],
  ['pic', ['image']],
  ['clip', ['video']],
  ['movie', ['video']],
  ['footage', ['video']],
  ['song', ['music']],
  ['track', ['music']],
  ['jingle', ['music']],
  ['beat', ['music']],
  ['melody', ['music']],
  ['narration', ['voiceover']],
  ['narrate', ['voiceover']],
  ['tts', ['voiceover']],
  ['speech', ['voiceover']],
  ['spoken', ['voiceover']],
  ['done', ['status']],
  ['ready', ['status', 'readiness']],
  ['finished', ['status']],
  ['complete', ['status']],
  ['progress', ['status']],
  ['poll', ['status']],
  ['left', ['balance', 'credit']],
  ['remaining', ['balance', 'credit']],
  ['cost', ['estimate', 'credit']],
  ['price', ['estimate', 'credit']],
  ['pricing', ['estimate', 'credit']],
  ['views', ['analytics', 'performance', 'insights']],
  ['likes', ['analytics', 'performance', 'insights']],
  ['engagement', ['analytics', 'performance', 'insights']],
  ['metrics', ['analytics', 'performance', 'insights']],
  ['stats', ['analytics', 'performance', 'insights']],
  ['performance', ['analytics', 'insights']],
  ['linked', ['connected', 'account']],
  ['connection', ['connected', 'account']],
  ['setup', ['account', 'readiness']],
  ['move', ['reschedule']],
  ['postpone', ['reschedule']],
  ['shift', ['reschedule']],
  ['change', ['reschedule']],
  ['unschedule', ['cancel', 'delete']],
  ['stop', ['cancel']],
  ['abort', ['cancel']],
  ['undo', ['cancel']],
  ['remove', ['delete', 'cancel']],
  ['repurpose', ['extract', 'adapt']],
  ['article', ['extract', 'url']],
  ['blog', ['extract', 'url']],
  ['webpage', ['extract', 'url']],
  ['download', ['media', 'url']],
  ['link', ['url', 'connected']],
  ['slide', ['carousel']],
  ['deck', ['carousel']],
  ['swipe', ['carousel']],
  ['create', ['generate', 'create']],
  ['generate', ['create', 'generate']],
  ['playbook', ['skill']],
  ['guide', ['skill']],
  ['template', ['recipe', 'skill']],
]);

const DESTRUCTIVE_OR_MUTATING_PREFIXES = ['cancel_', 'delete_', 'reschedule_', 'remove_'];
const CANCEL_INTENT_WORDS = new Set(['cancel', 'unschedule', 'stop', 'abort', 'undo']);
const DELETE_INTENT_WORDS = new Set(['delete', 'remove']);
const RESCHEDULE_INTENT_WORDS = new Set(['reschedule', 'move', 'postpone', 'shift', 'change']);
const EXPLICIT_CANCEL_WORDS = new Set(['cancel', 'unschedule']);
const EXPLICIT_DELETE_WORDS = new Set(['delete']);
const EXPLICIT_RESCHEDULE_WORDS = new Set(['reschedule']);
const SOFT_DESTRUCTIVE_VERBS = new Set([
  'remove',
  'stop',
  'abort',
  'undo',
  'move',
  'postpone',
  'shift',
  'change',
]);

interface TokenizedField {
  raw: Set<string>;
  stemmed: Set<string>;
}

interface IndexedTool {
  name: string;
  description: string;
  segmentList: string[];
  nameSegments: Set<string>;
  nameStems: Set<string>;
  moduleTokens: TokenizedField;
  intentTokens: TokenizedField;
  descTokens: TokenizedField;
}

const toolIndexCache = new WeakMap<ToolEntry, { key: string; indexed: IndexedTool }>();

function getIndexedTool(tool: ToolEntry): IndexedTool {
  const key = `${tool.name}\0${tool.module}\0${tool.description}\0${tool.task_intent ?? ''}\0${tool.use_when ?? ''}`;
  const cached = toolIndexCache.get(tool);
  if (cached && cached.key === key) return cached.indexed;
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  const segmentList = name.split('_').filter(Boolean);
  const nameSegments = new Set(segmentList);
  const nameStems = new Set(segmentList.map(stemToken));
  const moduleTokens = tokenizeField(tool.module.replace(/[-_]/g, ' '));
  // Intentionally exclude avoid_when so alternative-tool names never boost a wrong match.
  const intentText = [tool.task_intent ?? '', tool.use_when ?? ''].join(' ');
  const intentTokens = tokenizeField(intentText);
  const descTokens = tokenizeField(description);
  const indexed: IndexedTool = {
    name,
    description,
    segmentList,
    nameSegments,
    nameStems,
    moduleTokens,
    intentTokens,
    descTokens,
  };
  toolIndexCache.set(tool, { key, indexed });
  return indexed;
}

/**
 * Max tools returned from the tokenized (natural-language) search path.
 * The exact-substring fallback is left uncapped — that path is a deliberate
 * lookup, not a broad query.
 */
const SEARCH_RESULT_LIMIT = 25;

/** Split a query into lowercase terms, dropping stopwords and 1-char noise. */
function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9:_-]+/)
    .map(token => token.trim())
    .filter(token => token.length >= 2 && !SEARCH_STOPWORDS.has(token));
}

function tokenizeField(text: string): TokenizedField {
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map(word => word.trim())
    .filter(word => word.length >= 2);
  return {
    raw: new Set(words),
    stemmed: new Set(words.map(stemToken)),
  };
}

function scoreTermAgainstTool(
  term: string,
  stem: string,
  indexed: IndexedTool
): { score: number; matchedName: boolean } {
  let score = 0;
  let matchedName = false;
  if (indexed.nameSegments.has(term)) {
    score += 5;
    matchedName = true;
  } else if (indexed.nameStems.has(stem)) {
    score += 4.5;
    matchedName = true;
  } else if (term.length >= 4 && indexed.name.includes(term)) {
    score += 1.5;
    matchedName = true;
  }

  if (indexed.moduleTokens.raw.has(term) || indexed.moduleTokens.stemmed.has(stem)) {
    score += 2;
  }
  // Treat task_intent/use_when as the same tier as description (not additive)
  // because only a subset of tools populate those optional fields.
  if (
    indexed.descTokens.raw.has(term) ||
    indexed.descTokens.stemmed.has(stem) ||
    indexed.intentTokens.raw.has(term) ||
    indexed.intentTokens.stemmed.has(stem)
  ) {
    score += 1.5;
  } else if (term.length >= 4 && indexed.description.includes(term)) {
    score += 0.5;
  }
  return { score, matchedName };
}

function isQueryIdentifierChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    code === 95 // _
  );
}

function trimNonIdentifierChars(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && !isQueryIdentifierChar(value.charCodeAt(start))) {
    start++;
  }
  while (end > start && !isQueryIdentifierChar(value.charCodeAt(end - 1))) {
    end--;
  }
  return value.slice(start, end);
}

/**
 * Search across tool name, module, intent metadata, and description.
 *
 * Uses lazy per-tool indexing, lightweight stemming, structured field
 * weighting (excluding `avoid_when` so anti-signals never promote the wrong
 * tool), prototype-safe domain synonym expansion at reduced weight,
 * verb-intent alignment, and a penalty on unrequested destructive or
 * rescheduling siblings.
 */
export function searchTools(
  query: string,
  candidates: readonly ToolEntry[] = TOOL_CATALOG
): ToolEntry[] {
  const q = query.toLowerCase().trim();
  if (!q) return [];
  const qClean = trimNonIdentifierChars(q);

  const tokens = [...new Set(tokenizeQuery(query))];
  if (tokens.length === 0) {
    // Bare capability questions have no ranking terms. Respect the caller's filters.
    if (/^what\s+can\s+(i|you|we)\s+do[?.!]*$/.test(q)) {
      return candidates.filter(t => t.name === 'get_account_status' || t.name === 'search_tools');
    }
    // Query was only stopwords/punctuation — fall back to whole-string
    // containment so a deliberate exact substring query still works.
    return candidates.filter(
      t => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)
    );
  }

  const tokenSet = new Set(tokens);
  const intentWords = [
    ...new Set(
      tokens
        .flatMap(t => t.split(/[_-]+/))
        .map(w => w.trim())
        .filter(w => w.length >= 2 && !SEARCH_STOPWORDS.has(w))
    ),
  ];
  const intentStems = intentWords.map(stemToken);
  const terms = tokens;
  const termStems = terms.map(stemToken);
  const rawWords = new Set(q.split(/[^a-z0-9]+/).filter(Boolean));
  const hasTimingQuestion = rawWords.has('when');

  const cancelIntent =
    intentWords.some(w => CANCEL_INTENT_WORDS.has(w)) ||
    intentStems.some(s => CANCEL_INTENT_WORDS.has(s));
  const deleteIntent =
    intentWords.some(w => DELETE_INTENT_WORDS.has(w)) ||
    intentStems.some(s => DELETE_INTENT_WORDS.has(s));
  const rescheduleIntent =
    intentWords.some(w => RESCHEDULE_INTENT_WORDS.has(w)) ||
    intentStems.some(s => RESCHEDULE_INTENT_WORDS.has(s));
  const hasDestructiveIntent = cancelIntent || deleteIntent || rescheduleIntent;

  const isSingleIdentifierQuery = terms.length === 1 && terms[0].includes('_');
  if (isSingleIdentifierQuery) {
    const identifier = terms[0];
    return candidates
      .filter(t => t.name.toLowerCase().includes(identifier))
      .sort((a, b) => {
        const an = a.name.toLowerCase();
        const bn = b.name.toLowerCase();
        return (
          Number(bn === identifier) - Number(an === identifier) ||
          an.length - bn.length ||
          an.localeCompare(bn)
        );
      })
      .slice(0, SEARCH_RESULT_LIMIT);
  }
  const explicitCancel =
    terms.some(w => EXPLICIT_CANCEL_WORDS.has(w)) ||
    termStems.some(s => EXPLICIT_CANCEL_WORDS.has(s));
  const explicitDelete =
    terms.some(w => EXPLICIT_DELETE_WORDS.has(w)) ||
    termStems.some(s => EXPLICIT_DELETE_WORDS.has(s));
  const explicitReschedule =
    terms.some(w => EXPLICIT_RESCHEDULE_WORDS.has(w)) ||
    termStems.some(s => EXPLICIT_RESCHEDULE_WORDS.has(s));

  const scored = candidates
    .map(t => {
      const indexed = getIndexedTool(t);
      const { name, segmentList } = indexed;

      let score = 0;
      let matchedQueryTerms = 0;
      let nonSoftMatchedTerms = 0;
      const matchedNameSegments = new Set<string>();

      for (let i = 0; i < terms.length; i++) {
        const token = terms[i];
        const stem = termStems[i];
        const direct = scoreTermAgainstTool(token, stem, indexed);
        let bestScore = direct.score;
        let matchedName = direct.matchedName;
        const isSoftVerb = SOFT_DESTRUCTIVE_VERBS.has(token) || SOFT_DESTRUCTIVE_VERBS.has(stem);
        const synWeight = isSoftVerb ? 0.45 : 0.75;

        const synonyms = DOMAIN_SYNONYMS.get(token) ?? DOMAIN_SYNONYMS.get(stem);
        if (synonyms) {
          for (const syn of synonyms) {
            const synStem = stemToken(syn);
            const synHit = scoreTermAgainstTool(syn, synStem, indexed);
            const weighted = synHit.score * synWeight;
            if (weighted > bestScore) {
              bestScore = weighted;
              matchedName = matchedName || synHit.matchedName;
            }
          }
        }

        if (bestScore > 0) {
          score += bestScore;
          matchedQueryTerms++;
          if (!isSoftVerb) {
            nonSoftMatchedTerms++;
          }
          if (matchedName) {
            for (const seg of segmentList) {
              const segStem = stemToken(seg);
              const hitDirect = seg === token || segStem === stem;
              const hitSyn = synonyms?.some(s => seg === s || segStem === stemToken(s)) ?? false;
              if (hitDirect || hitSyn) matchedNameSegments.add(seg);
            }
          }
        }
      }

      if (hasTimingQuestion) {
        const timeHit = scoreTermAgainstTool('time', stemToken('time'), indexed);
        if (timeHit.score > 0) {
          score += timeHit.score * 0.85;
          nonSoftMatchedTerms++;
          if (timeHit.matchedName) {
            for (const seg of segmentList) {
              if (seg === 'time' || stemToken(seg) === stemToken('time')) {
                matchedNameSegments.add(seg);
              }
            }
          }
        }
      }

      const namePrecision =
        segmentList.length > 0 ? matchedNameSegments.size / segmentList.length : 0;
      score += namePrecision * 2;

      if (matchedQueryTerms > 1) {
        score += matchedQueryTerms - 1;
      }
      if (
        matchedQueryTerms > 0 &&
        !isSingleIdentifierQuery &&
        ((explicitCancel && name.startsWith('cancel_')) ||
          (explicitDelete && (name.startsWith('delete_') || name.startsWith('remove_'))) ||
          (explicitReschedule && name.startsWith('reschedule_')))
      ) {
        score += 2.5;
      }

      const exactTokenMatch = name.includes('_') && tokenSet.has(name);
      const explicitDestructive = explicitCancel || explicitDelete || explicitReschedule;
      const isDestructiveTool = DESTRUCTIVE_OR_MUTATING_PREFIXES.some(prefix =>
        name.startsWith(prefix)
      );
      if (
        isDestructiveTool &&
        !explicitDestructive &&
        name !== qClean &&
        !exactTokenMatch &&
        nonSoftMatchedTerms === 0
      ) {
        return { tool: t, score: 0, matchedQueryTerms: 0, namePrecision: 0 };
      }
      if (
        !hasDestructiveIntent &&
        name !== qClean &&
        !exactTokenMatch &&
        isDestructiveTool
      ) {
        score -= 6;
      }

      // A complete name must beat a substring (schedule_post vs reschedule_post).
      if (name === qClean) score += 20;
      else if (qClean.length >= 3 && name.includes(qClean)) score += 6;
      if (exactTokenMatch) score += 12;

      return { tool: t, score, matchedQueryTerms, namePrecision };
    })
    .filter(entry => entry.score > 0);

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.matchedQueryTerms - a.matchedQueryTerms ||
      b.namePrecision - a.namePrecision ||
      a.tool.name.length - b.tool.name.length ||
      a.tool.name.localeCompare(b.tool.name)
  );
  // Cap the tokenized path. This is the tool agents call first, and an
  // uncapped natural-language query returns ~a third of the catalog at
  // summary detail (name + full description) — a 3x response-size increase
  // on the hot path. Ranking is sound, so the tail past 25 is noise.
  return scored.slice(0, SEARCH_RESULT_LIMIT).map(entry => entry.tool);
}

/** Get unique module names. */
export function getModules(): string[] {
  return [...new Set(TOOL_CATALOG.map(t => t.module))];
}

/** Get minimal tool summaries for token efficiency. */
export function getToolSummaries(): { name: string; description: string }[] {
  return TOOL_CATALOG.map(({ name, description }) => ({ name, description }));
}
