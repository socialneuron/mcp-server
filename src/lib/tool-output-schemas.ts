/**
 * Post-hoc `outputSchema` wiring for tools that emit `structuredContent`.
 *
 * Mirrors the `tool-annotations.ts` pattern: tools registered via the
 * deprecated `server.tool()` overloads (no config object, so no inline
 * `outputSchema`) get their schema attached post-registration via
 * `RegisteredTool.update({ outputSchema })`. New tools that need
 * structuredContent should prefer `server.registerTool()` with an inline
 * `outputSchema` (see `discovery.ts`'s `search`/`fetch`) — this module exists
 * for the pre-existing `server.tool()` call sites.
 *
 * Why this matters: per the MCP SDK (`mcp.js` `validateToolOutput`), a tool
 * with NO outputSchema has its `structuredContent` silently stripped from
 * the result before it reaches the client (see the matching comment at
 * `src/http.ts` near the REST tool-call handler). A tool WITH an
 * outputSchema gets its `structuredContent` validated against it on every
 * non-error return — so every success (non-`isError`) return path for a
 * tool listed here MUST populate `structuredContent` matching the schema,
 * or the SDK throws `Output validation error` at call time. `isError: true`
 * results are exempt (the SDK skips validation for them), which is why
 * `toolError()`/plain-text-error returns are untouched by this change.
 *
 * Shapes are derived from what each tool actually builds via `asEnvelope()`
 * (`{ _meta: { version, timestamp }, data: <payload> }`) — see each tool's
 * source for the emitted object. Where a payload field's shape is a nested,
 * provider-shaped blob (e.g. brand `profile_data`, insight `insight_data`),
 * the schema uses `z.record()`/`z.unknown()` rather than inventing a
 * detailed shape that isn't actually enforced anywhere upstream.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { logStartupInfo } from './startup-log.js';

const EnvelopeMeta = z.object({
  version: z.string(),
  timestamp: z.string(),
});

/** Wrap a payload shape in the standard `asEnvelope()` `{ _meta, data }` envelope. */
function envelope(data: z.ZodTypeAny) {
  return { _meta: EnvelopeMeta, data };
}

// ── brand.ts ─────────────────────────────────────────────────────────

export const BrandProfileShape = z.object({
  brandName: z.string(),
  description: z.string(),
  colors: z.object({
    primary: z.string(),
    secondary: z.string(),
    accent: z.string(),
  }),
  voice: z.object({
    tone: z.string(),
    style: z.string(),
    keywords: z.array(z.string()),
  }),
  audience: z.object({
    primary: z.string(),
    painPoints: z.array(z.string()),
  }),
  logoUrl: z.string().nullable(),
});

// The persisted brand_profiles row — loose/passthrough since it is an
// EF-shaped DB row (project_id, brand_name, version, updated_at,
// extraction_method, brand_context, ...) whose exact key set is not a
// contract this tool enforces; `null` covers the "no profile yet" case.
const BrandProfileRowShape = z.record(z.string(), z.unknown()).nullable();

// ── brandRuntime.ts ──────────────────────────────────────────────────

const BrandRuntimeShape = z
  .object({
    name: z.string(),
    industry: z.string(),
    positioning: z.string(),
    messaging: z.object({
      valuePropositions: z.array(z.unknown()),
      messagingPillars: z.array(z.unknown()),
      contentPillars: z.array(z.string()),
      socialProof: z.record(z.string(), z.unknown()),
    }),
    voice: z.object({
      tone: z.array(z.unknown()),
      style: z.array(z.unknown()),
      avoidPatterns: z.array(z.unknown()),
      preferredTerms: z.array(z.unknown()),
      bannedTerms: z.array(z.unknown()),
    }),
    visual: z.object({
      colorPalette: z.record(z.string(), z.unknown()),
      logoUrl: z.string().nullable(),
      referenceFrameUrl: z.string().nullable(),
    }),
    audience: z.record(z.string(), z.unknown()),
    confidence: z
      .object({
        overall: z.number(),
        provider: z.string(),
        pagesScraped: z.number(),
      })
      .nullable(),
  })
  .nullable();

// ── ideation.ts ──────────────────────────────────────────────────────

const GenerateContentShape = z.object({
  text: z.string(),
  content_type: z.string(),
  platform: z.string().nullable(),
  model: z.string(),
});

const AdaptContentShape = z.object({
  text: z.string(),
  source_platform: z.string().nullable(),
  target_platform: z.string(),
  model: z.string(),
});

// ── analytics.ts ─────────────────────────────────────────────────────

const AnalyticsMetricShape = z.enum(['views', 'likes', 'comments', 'shares']);

const AnalyticsPostShape = z.object({
  id: z.string(),
  platform: z.string(),
  title: z.string().nullable(),
  views: z.number(),
  engagement: z.number(),
  posted_at: z.string(),
  captured_at: z.string().optional(),
  published_at: z.string().nullable().optional(),
  missing_metrics: z.array(AnalyticsMetricShape).optional(),
  content_type: z.string().nullable().optional(),
  model_used: z.string().nullable().optional(),
});

const FetchAnalyticsShape = z.object({
  platform: z.string().nullable(),
  days: z.number(),
  totalViews: z.number(),
  totalEngagement: z.number(),
  postCount: z.number(),
  posts: z.array(AnalyticsPostShape),
  // Additive fields stay optional so earlier recorded payloads remain valid.
  measurement_basis: z.literal('latest_cumulative_snapshots_by_capture_window').optional(),
  metric_coverage: z.enum(['empty', 'partial', 'complete']).optional(),
  missing_metric_counts: z
    .object({
      views: z.number(),
      likes: z.number(),
      comments: z.number(),
      shares: z.number(),
    })
    .optional(),
  total_views_partial: z.boolean().optional(),
  total_engagement_partial: z.boolean().optional(),
  project_auto_resolved: z.string().optional(),
});

const RefreshAnalyticsShape = z.object({
  success: z.boolean(),
  postsProcessed: z.number(),
  queued: z.number(),
  errored: z.number(),
  projectId: z.string().nullable(),
  project_auto_resolved: z.string().optional(),
});

// ── insights.ts ──────────────────────────────────────────────────────

const PerformanceInsightShape = z.object({
  id: z.string(),
  project_id: z.string(),
  insight_type: z.string(),
  insight_data: z.record(z.string(), z.unknown()),
  confidence_score: z.number().nullable(),
  generated_at: z.string(),
});

const PerformanceInsightsShape = z.object({
  insights: z.array(PerformanceInsightShape),
  days: z.number(),
  insightType: z.string().nullable(),
});

// ── distribution.ts ──────────────────────────────────────────────────

const SchedulePostShape = z
  .object({
    success: z.boolean(),
    results: z.record(
      z.string(),
      z.object({
        success: z.boolean(),
        jobId: z.string().optional(),
        postId: z.string().optional(),
        error: z.string().optional(),
      })
    ),
    scheduledAt: z.string(),
    project_auto_resolved: z.string().optional(),
  })
  .passthrough();

const ReschedulePostShape = z.object({
  success: z.boolean(),
  post_id: z.string(),
  project_id: z.string().optional(),
  previous_scheduled_at: z.string().nullable(),
  scheduled_at: z.string(),
});

const ConnectedAccountShape = z.object({
  id: z.string(),
  platform: z.string(),
  status: z.string(),
  effective_status: z.string().optional(),
  username: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string().nullable().optional(),
  expires_at: z.string().nullable().optional(),
  has_refresh_token: z.boolean().optional(),
  project_id: z.string().nullable().optional(),
  /** 'bridge' = Composio-managed connection; 'native' = first-party OAuth. */
  connection_rail: z.enum(['bridge', 'native']).optional(),
  /**
   * True when a bridge connection can move to the native rail by
   * reconnecting (start_platform_connection → wait_for_connection).
   */
  upgrade_available: z.boolean().optional(),
});

const ListConnectedAccountsShape = z.object({
  accounts: z.array(ConnectedAccountShape),
  project_auto_resolved: z.string().optional(),
});

const PostRecordShape = z.object({
  id: z.string(),
  platform: z.string(),
  status: z.string(),
  title: z.string().nullable(),
  external_post_id: z.string().nullable(),
  published_at: z.string().nullable(),
  scheduled_at: z.string().nullable(),
  created_at: z.string(),
  first_comment_status: z.enum(['posted', 'truncated', 'failed']).optional(),
  first_comment_error_code: z
    .enum(['rate_limited', 'permission', 'not_found', 'network', 'unknown'])
    .optional(),
  /** Set with may_be_live on a failed post whose publish outcome is unknown. */
  outcome: z.literal('unknown').optional(),
  may_be_live: z.literal(true).optional(),
});

const ListRecentPostsShape = z.object({
  posts: z.array(PostRecordShape),
});

const PostingSlotShape = z.object({
  platform: z.string(),
  datetime: z.string(),
  day_of_week: z.number(),
  hour: z.number(),
  engagement_score: z.number(),
  conflict: z.boolean(),
});

const FindNextSlotsShape = z.object({
  slots: z.array(PostingSlotShape),
  total_candidates: z.number(),
  conflicts_avoided: z.number(),
});

// ── lifecycle.ts ─────────────────────────────────────────────────────
// Shared by cancel_async_job, cancel_scheduled_post, delete_carousel,
// delete_content_plan, delete_autopilot_config — all route through the
// same `envelope(LifecycleResult)` builder in lifecycle.ts.

const LifecycleResultShape = z.object({
  success: z.boolean().optional(),
  cancelled: z.boolean().optional(),
  deleted: z.boolean().optional(),
  refunded_credits: z.number().optional(),
  refund_status: z.string().optional(),
  post_id: z.string().optional(),
  content_id: z.string().optional(),
  plan_id: z.string().optional(),
  config_id: z.string().optional(),
  jobs_cancelled: z.number().optional(),
  status: z.string().optional(),
  message: z.string().optional(),
});

// ── planning.ts ──────────────────────────────────────────────────────
// plan_content_week's ContentPlan is deep (posts, insights_applied,
// context_used); modeled loosely for the parts an agent actually reads,
// with `.passthrough()` so genuinely-emitted extra fields never fail
// validation (never invented, never silently dropped).

const ContentPlanPostShape = z
  .object({
    id: z.string(),
    day: z.number(),
    date: z.string(),
    platform: z.string(),
    content_type: z.string(),
    caption: z.string(),
    title: z.string().optional(),
    hashtags: z.array(z.string()).optional(),
    hook: z.string(),
    angle: z.string(),
    visual_direction: z.string().optional(),
    media_type: z.string().optional(),
    media_url: z.string().optional(),
    schedule_at: z.string().optional(),
    status: z.string().optional(),
  })
  .passthrough();

const ContentPlanShape = z
  .object({
    plan_id: z.string(),
    generated_at: z.string(),
    topic: z.string(),
    source_url: z.string().optional(),
    brand_name: z.string().optional(),
    project_id: z.string().optional(),
    start_date: z.string(),
    end_date: z.string(),
    platforms: z.array(z.string()),
    estimated_credits: z.number(),
    posts: z.array(ContentPlanPostShape),
    context_used: z.record(z.string(), z.unknown()).optional(),
    insights_applied: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

// ── Registry ─────────────────────────────────────────────────────────

/** Map of tool name → ZodRawShape to apply as `outputSchema` post-registration. */
export const OUTPUT_SCHEMAS: Record<string, z.ZodRawShape> = {
  extract_brand: envelope(BrandProfileShape),
  get_brand_profile: envelope(BrandProfileRowShape),
  get_brand_runtime: envelope(BrandRuntimeShape),
  generate_content: envelope(GenerateContentShape),
  adapt_content: envelope(AdaptContentShape),
  fetch_analytics: envelope(FetchAnalyticsShape),
  refresh_platform_analytics: envelope(RefreshAnalyticsShape),
  get_performance_insights: envelope(PerformanceInsightsShape),
  schedule_post: envelope(SchedulePostShape),
  reschedule_post: envelope(ReschedulePostShape),
  list_connected_accounts: envelope(ListConnectedAccountsShape),
  list_recent_posts: envelope(ListRecentPostsShape),
  find_next_slots: envelope(FindNextSlotsShape),
  cancel_async_job: envelope(LifecycleResultShape),
  cancel_scheduled_post: envelope(LifecycleResultShape),
  delete_carousel: envelope(LifecycleResultShape),
  delete_content_plan: envelope(LifecycleResultShape),
  delete_autopilot_config: envelope(LifecycleResultShape),
  plan_content_week: envelope(ContentPlanShape),
};

/**
 * Apply outputSchema to all registered tools listed in OUTPUT_SCHEMAS.
 * Must be called AFTER registerAllTools() — mirrors applyAnnotations().
 */
export function applyOutputSchemas(server: McpServer): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const registeredTools = (server as any)._registeredTools as
    Record<string, { update: (updates: Record<string, unknown>) => void }> | undefined;

  if (!registeredTools || typeof registeredTools !== 'object') {
    console.error(
      '[output-schemas] Could not access _registeredTools — output schemas not applied'
    );
    return;
  }

  let applied = 0;
  for (const [toolName, shape] of Object.entries(OUTPUT_SCHEMAS)) {
    const tool = registeredTools[toolName];
    if (tool && typeof tool.update === 'function') {
      tool.update({ outputSchema: shape });
      applied++;
    }
  }

  // Success is informational — stdout in HTTP mode, stderr only in stdio
  // transport where stdout is the JSON-RPC channel.
  logStartupInfo(
    `[output-schemas] Applied output schemas to ${applied}/${Object.keys(OUTPUT_SCHEMAS).length} tools`
  );
}
