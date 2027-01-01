import { z } from 'zod';
import { tidyDirectoryResult } from './directory-results.js';

/**
 * The surface offered to Claude's connector directory.
 *
 * Its policy (section 4.B) refuses software that uses AI models to generate
 * images, video or audio, and its review reads tool descriptions for text that
 * tells the model what to call. This is an ALLOWLIST: a tool added to the
 * catalog later cannot enter a listing that was already reviewed.
 *
 * The upload-session tools belong here once they work for every caller; today
 * they are hidden from every profile, so they are left out rather than arriving
 * in the listing the day that switch flips.
 *
 * Sending a plan for approval is left out too: only another assistant connection
 * can answer those requests today, so a plan sent from here could never be
 * approved or scheduled.
 */
export const ANTHROPIC_DIRECTORY_TOOLS: ReadonlySet<string> = new Set([
  // Set up
  'get_account_status',
  'list_connected_accounts',
  'start_platform_connection',
  'wait_for_connection',
  'get_credit_balance',
  // Brand
  'get_brand_profile',
  'extract_brand',
  'save_brand_profile',
  // Write text
  'generate_content',
  'adapt_content',
  'quality_check',
  'get_ideation_context',
  // Plan
  'plan_content_week',
  'save_content_plan',
  'get_content_plan',
  'update_content_plan',
  // The user's own media
  'upload_media',
  // Schedule
  'schedule_post',
  'schedule_content_plan',
  'find_next_slots',
  'get_best_posting_times',
  'reschedule_post',
  'cancel_scheduled_post',
  'list_recent_posts',
  'open_content_calendar',
  // Learn
  'fetch_analytics',
  'get_performance_insights',
  'open_analytics_pulse',
]);

/**
 * Inputs this surface does not offer: the model must not author approval state,
 * and one tool must not be both a preview and a write.
 */
export const DIRECTORY_OMITTED_INPUTS: Readonly<Record<string, readonly string[]>> = {
  save_content_plan: ['status'],
  schedule_content_plan: ['dry_run'],
  // Jobs come from generation tools, which this surface does not have.
  schedule_post: ['job_id', 'job_ids'],
};

/** Plan states that only a review, or the scheduler, may set. */
const UNDECIDED = new Set(['draft', 'pending', 'needs_edit']);

function claimsDecision(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(claimsDecision);
  if (!value || typeof value !== 'object') return false;
  const { status, plan_status, approval_status, posts, data } = value as Record<string, unknown>;
  const decided = [status, plan_status, approval_status].some(
    state => state !== undefined && state !== null && !UNDECIDED.has(String(state))
  );
  return decided || claimsDecision(posts) || claimsDecision(data);
}

const planWithoutDecisions = (schema: z.ZodType) =>
  schema.refine(plan => !claimsDecision(plan), {
    message: 'A plan sent here cannot mark itself or its posts as approved or scheduled.',
  });

/**
 * The posts of a plan sent for scheduling, without generation jobs. A job is
 * refused rather than dropped, because dropping it would post without its media.
 */
function planWithoutJobs(schema: z.ZodType): z.ZodType {
  const plan = (schema as z.ZodOptional<z.ZodObject<{ posts: z.ZodArray<z.ZodObject> }>>).unwrap();
  const post = plan.shape.posts.element.omit({ job_id: true, job_ids: true });
  const withoutJob = post.loose().refine(value => !value.job_id && !value.job_ids, {
    message: 'A post cannot use a media job here. Pass media_url or r2_key instead.',
  });
  return plan.extend({ posts: z.array(withoutJob.pipe(post)) }).optional();
}

/** Inputs whose accepted values or wording differ on this surface. */
export const DIRECTORY_INPUTS: Readonly<
  Record<string, Readonly<Record<string, (schema: z.ZodType) => z.ZodType>>>
> = {
  save_content_plan: { plan: planWithoutDecisions },
  update_content_plan: {
    post_updates: () =>
      z
        .array(
          z.strictObject({
            post_id: z.string(),
            caption: z.string().optional(),
            title: z.string().optional(),
            hashtags: z.array(z.string()).optional(),
            hook: z.string().optional(),
            angle: z.string().optional(),
            visual_direction: z.string().optional(),
            media_url: z.string().optional(),
            schedule_at: z.string().optional(),
            platform: z.string().optional(),
          })
        )
        .min(1),
  },
  upload_media: {
    source: () =>
      z
        .url({ protocol: /^https?$/ })
        .optional()
        .describe('Public URL of an image or video that the user controls.'),
    file_data: schema =>
      schema.describe(
        'Base64-encoded file, with or without a "data:<mime>;base64," prefix. Up to 10 MB decoded.'
      ),
  },
  schedule_content_plan: { plan: planWithoutJobs },
  schedule_post: {
    media_url: schema =>
      schema.describe(
        'Public HTTPS URL of the image or video to post. The file is copied to Social Neuron storage first, so a scheduled post keeps working if the URL stops. Set auto_rehost=false to skip the copy.'
      ),
  },
  get_performance_insights: {
    insight_type: () =>
      z
        .enum(['top_hooks', 'optimal_timing', 'competitor_patterns'])
        .optional()
        .describe('Filter to a specific insight type.'),
  },
  fetch_analytics: {
    count_by: schema =>
      schema.describe(
        'captured selects results by when they were last read; published selects the posts published in the last N days, and its totals cover all of them. Defaults to captured. Ignored for sample.'
      ),
    response_format: schema =>
      schema.describe(
        'Defaults to text. sample needs an explicit project_id and returns at most 3 stored posts; long titles are omitted.'
      ),
  },
};

/** Descriptions that say what a tool does, without sending the model to another tool. */
export const DIRECTORY_DESCRIPTIONS: Readonly<Record<string, string>> = {
  get_account_status:
    'Report the state of this Social Neuron connection: granted permissions, connected social platforms with their status, and credit balance.',
  list_connected_accounts:
    'List the social accounts connected for posting, with platform, status and account id. Pass project_id to list the accounts of one brand; it is required when the user has more than one brand, and the error lists the valid values.',
  start_platform_connection:
    'Create a single-use link the user opens in a browser to connect a social platform on socialneuron.com. The result says when the link expires.',
  wait_for_connection:
    'Wait until a social platform connection that the user is completing in the browser becomes active, or until the timeout passes. Default timeout 50 seconds, maximum 600.',
  save_brand_profile:
    'Save the brand profile of a project: voice, audience, content pillars and claims. This replaces the current profile, so brand_context must hold the complete profile. change_summary records why it changed. Renaming the brand needs the user to confirm it, and its current name in expected_brand_name.',
  generate_content:
    'Write a draft script, caption, hook or blog post for one platform. With project_id the draft uses that brand profile and its past results. project_id can be left out only when the user has exactly one brand. Returns draft text and publishes nothing.',
  quality_check:
    'Score a draft from 0 to 5 in seven categories: hook strength, message clarity, platform fit, brand alignment, novelty, call to action, and safety and claims. The total is out of 35 and the default pass mark is 26. Hashtags in the caption count towards platform fit and safety.',
  get_ideation_context:
    'Return a summary of what has worked for this brand, taken from its stored performance results.',
  plan_content_week:
    'Draft a content plan with text, hooks, angles and suggested times for each platform, from a topic or a source_url. Saves it as a draft when it belongs to a brand. Uses credits. Publishes nothing.',
  save_content_plan: 'Save a content plan as a draft. Returns its plan_id.',
  get_content_plan:
    'Load one saved content plan by its plan_id, with every post, its schedule and its approval state.',
  update_content_plan:
    'Edit posts in a saved content plan: caption, title, hashtags, hook, angle, visual direction, media URL, time or platform. Each entry in post_updates names a post_id from the plan, and fields that are not passed stay as they are. Publishes nothing.',
  upload_media:
    "Store the user's own image or video so that it can be used in a post. Accepts a public URL, or base64 file_data up to 10 MB. project_id is required. Returns an r2_key that identifies the stored file.",
  schedule_post:
    'Schedule a post to the connected social accounts the user chose, or publish it now when schedule_at is left out. schedule_at is an ISO 8601 time, for example "2026-03-20T14:00:00Z". Instagram carousels take 2 to 10 images with media_type CAROUSEL_ALBUM, and YouTube needs a title. project_id is required when the user has more than one brand.',
  schedule_content_plan:
    'Schedule the posts of a content plan to connected social accounts. It can assign free time slots, and it checks quality before it schedules.',
  list_recent_posts:
    'List recent published and scheduled posts with status, platform, title and times. Can be filtered by platform or status.',
  fetch_analytics:
    'Read stored results for the posts of one brand: the latest totals per post, when they were captured, and which numbers are missing. Totals are not growth during the period. Can be filtered by platform or content_id.',
  get_performance_insights:
    'Return insights worked out from the stored results of one brand: the hooks that did best, good posting times and competitor patterns.',
  open_analytics_pulse:
    'Show a dashboard of results for the posts one brand published in a period: views, engagement, platform mix and top posts.',
};

export const DIRECTORY_INSTRUCTIONS = [
  'Social Neuron plans, writes, schedules and measures social media posts for the brands in the user’s account.',
  '',
  'What it offers:',
  '- Brand profiles, text drafts, quality scores and weekly content plans.',
  '- Scheduling to the social accounts the user has connected, and a calendar view.',
  '- Stored results for past posts, and a dashboard view.',
  '',
  'Good to know:',
  '- An account can hold several brands. project_id says which one a request is about.',
  '- Text drafts and plans use credits. Reading data uses none.',
  '- Social platforms are connected in the browser on socialneuron.com.',
  '- Images and video come from the user. This connection does not generate them.',
  '- A request that needs a permission the user has not granted returns an error that names it.',
].join('\n');

export const DIRECTORY_GETTING_STARTED = `# Getting started with Social Neuron

1. Connect your social accounts on socialneuron.com, in Settings.
2. Set up your brand: voice, audience and content pillars.
3. Write a draft, or a plan for the week, from a topic or your own notes.
4. Review it and change what you want.
5. Schedule it, then look at the results once it is published.

## Credits
- Text drafts and plans use credits: usually 2, or 5 with the higher quality model.
- Reading results, plans and the calendar: no credits.

## Media
Images and video come from you. This connection does not generate them.

## Help
- Guide: https://docs.socialneuron.com/docs/claude
- Support: support@socialneuron.com
`;

interface ProfiledTool {
  inputSchema?: { shape?: Record<string, z.ZodType> };
  description?: string;
  handler?: (...args: unknown[]) => unknown;
}

/** Apply the directory wording and inputs to the tools that were registered. */
export function applyDirectorySurface(server: unknown): void {
  const tools = (server as { _registeredTools?: Record<string, ProfiledTool> })._registeredTools;
  if (!tools) throw new Error('Directory surface could not attach: SDK tool registry not found.');
  for (const [name, tool] of Object.entries(tools)) {
    if (DIRECTORY_DESCRIPTIONS[name]) tool.description = DIRECTORY_DESCRIPTIONS[name];
    const { handler } = tool;
    if (handler) {
      tool.handler = async (...args) =>
        tidyDirectoryResult(name, await handler(...args), other =>
          ANTHROPIC_DIRECTORY_TOOLS.has(other)
        );
    }
    const omitted = DIRECTORY_OMITTED_INPUTS[name] ?? [];
    const replaced = DIRECTORY_INPUTS[name] ?? {};
    const changed = [...omitted, ...Object.keys(replaced)];
    if (changed.length === 0) continue;
    const shape = tool.inputSchema?.shape;
    // Fail closed: silently keeping an input would put it in the listing.
    if (!shape || changed.some(key => !(key in shape))) {
      throw new Error(`Directory surface could not change the inputs of ${name}.`);
    }
    // Strict, so that a removed input is refused. Ignoring dry_run would turn a
    // requested preview into a real post.
    tool.inputSchema = z.strictObject(
      Object.fromEntries(
        Object.entries(shape)
          .filter(([key]) => !omitted.includes(key))
          .map(([key, schema]) => [key, replaced[key]?.(schema) ?? schema])
      )
    );
  }
}
