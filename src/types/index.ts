// ============================================================================
// Shared types for the Social Neuron MCP server
// ============================================================================

/** Platforms supported for distribution and trend fetching. */
export type Platform =
  'youtube' | 'tiktok' | 'instagram' | 'twitter' | 'linkedin' | 'facebook' | 'threads' | 'bluesky';

/** Content types the AI generation endpoint supports. */
export type ContentType = 'script' | 'caption' | 'blog' | 'hook' | 'generation';

/** Model identifiers exposed by generate_video. */
export type VideoModel =
  | 'seedance-2-fast'
  | 'kling-3'
  | 'grok-imagine'
  | 'veo3-lite'
  | 'kling-3-pro'
  | 'seedance-2'
  | 'seedance-2.5'
  | 'wan-2.6'
  | 'gemini-omni-video'
  | 'hailuo-02-standard'
  | 'seedance-1.5-pro'
  | 'kling'
  | 'muse-2'
  | 'seedance-2.6-flash'
  | 'seedance-2.6'
  | 'grok-imagine-1.5'
  | 'minimax-h3'
  | 'wan-3.0'
  | 'kling-4-flash';

/** Model identifiers exposed by generate_image. */
export type ImageModel =
  | 'nano-banana'
  | 'nano-banana-pro'
  | 'flux-pro'
  | 'flux-max'
  | 'gpt4o-image'
  | 'imagen4'
  | 'imagen4-fast'
  | 'seedream'
  | 'muse-image-2'
  | 'seedream-5.5'
  | 'nano-banana-3';

/** Aspect ratios supported by generation endpoints. */
export type AspectRatio = '16:9' | '9:16' | '1:1' | '4:3' | '3:4';

/** Trend data sources supported by fetch-trends. */
export type TrendSource = 'youtube' | 'google_trends' | 'rss' | 'url';

/** Async job status values (mirrors async_jobs.status column). */
export type JobStatus = 'pending' | 'processing' | 'completed' | 'failed';

// ============================================================================
// Edge Function response shapes
// ============================================================================

export interface GenerateContentResponse {
  text: string;
}

export interface GenerateVideoResponse {
  taskId: string;
  asyncJobId: string | null;
  status: string;
  model: string;
  estimatedTime: number;
  creditsDeducted: number;
}

export interface GenerateImageResponse {
  taskId: string;
  asyncJobId: string | null;
  status: string;
  model: string;
  creditsDeducted?: number;
  credits_reserved?: number;
  credits_charged?: number;
  credits_refunded?: number;
  billing_status?: string;
  failure_reason?: string | null;
}

export interface JobStatusResponse {
  taskId: string;
  status: JobStatus;
  progress: number;
  resultUrl: string | null;
  allImageUrls: string[] | null;
  creditsUsed: number | null;
  error: string | null;
  credits_reserved?: number;
  credits_charged?: number;
  credits_refunded?: number;
  billing_status?: string;
  failure_reason?: string | null;
}

export interface TrendItem {
  title: string;
  description?: string;
  url?: string;
  views?: string | number;
  publishedAt?: string;
  source: string;
  category?: string;
  thumbnail?: string;
}

export interface FetchTrendsResponse {
  trends: TrendItem[];
  source: string;
  category: string;
  cached: boolean;
  expiresAt?: string;
  count?: number;
}

export interface BrandProfile {
  brandName: string;
  description: string;
  colors: {
    primary: string;
    secondary: string;
    accent: string;
  };
  voice: {
    tone: string;
    style: string;
    keywords: string[];
  };
  audience: {
    primary: string;
    painPoints: string[];
  };
  logoUrl: string | null;
}

export interface PlatformVoiceOverride {
  tone?: string[];
  style?: string[];
  sampleContent?: string;
  hashtagStrategy?: string;
  ctaStyle?: string;
  avoidPatterns?: string[];
}

export interface IdeationContext {
  projectId: string | null;
  hasHistoricalData: boolean;
  promptInjection: string;
  recommendedModel: string;
  recommendedDuration: number;
  recommendedPostingTime?: {
    dayOfWeek: number;
    hourOfDay: number;
    timezone?: string;
    reasoning?: string;
  };
  winningPatterns: {
    hookTypes: string[];
    contentFormats: string[];
    ctaStyles: string[];
  };
  topHooks: string[];
  insightsCount: number;
  generatedAt?: string;
}

export interface ResponseEnvelope<T> {
  [key: string]: unknown;
  _meta: {
    version: string;
    timestamp: string;
  };
  data: T;
}

/**
 * Per-platform AI-disclosure receipt — the Article 50 provenance record the
 * EF persists on the posts row, surfaced verbatim in the response so callers
 * can verify what was disclosed without reading the post back.
 * `aiDisclosureAdded` (kept for backwards compat) only reports whether the
 * caption label was APPENDED — false also means "already present" or
 * "disclosed via the platform-native flag instead".
 */
export interface AiDisclosureReceipt {
  schema_version: number;
  policy_version: string;
  is_ai_generated: boolean;
  source_class: string;
  platform_flags: {
    platform: string;
    native_flag_name: string | null;
    native_flag_value: boolean | null;
    caption_disclosure_added: boolean;
    // Which visible-label decision was made. 'delegated-to-user' means
    // neither the caption nor the native flag reached the platform (TikTok
    // inbox video) — the receipt renderer must say the user has to add the
    // platform's own AI label manually, not "already present / opted out".
    caption_label_decision?:
      'caption-applied' | 'suppressed-native-covers' | 'delegated-to-user' | null;
  };
  c2pa_status: string;
  signer_identity: string | null;
  validation_result: string;
  failure_reason: string | null;
}

export interface SchedulePostResult {
  success: boolean;
  results: Record<
    string,
    {
      success: boolean;
      jobId?: string;
      postId?: string;
      error?: string;
      aiDisclosureAdded?: boolean;
      aiDisclosure?: AiDisclosureReceipt;
    }
  >;
  scheduledAt: string;
}

export interface ConnectedAccount {
  id: string;
  platform: string;
  status: string;
  effective_status?: string;
  username: string | null;
  created_at: string;
  updated_at?: string | null;
  expires_at?: string | null;
  has_refresh_token?: boolean;
  project_id?: string | null;
  /** 'bridge' = Composio-managed connection; 'native' = first-party OAuth. */
  connection_rail?: 'bridge' | 'native';
  /**
   * True when a bridge connection can move to the native rail by
   * reconnecting (start_platform_connection → wait_for_connection).
   * Informational — the bridge keeps working until the user reconnects.
   */
  upgrade_available?: boolean;
}

export type AnalyticsMetric = 'views' | 'likes' | 'comments' | 'shares';

export interface AnalyticsSummary {
  platform: string | null;
  totalViews: number;
  totalEngagement: number;
  postCount: number;
  posts: AnalyticsPost[];
  measurement_basis?: 'latest_cumulative_snapshots_by_capture_window';
  /** Coverage of metrics on returned posts, not platform or publication-cohort coverage. */
  metric_coverage?: 'empty' | 'partial' | 'complete';
  missing_metric_counts?: Record<AnalyticsMetric, number>;
  total_views_partial?: boolean;
  total_engagement_partial?: boolean;
}

export interface AnalyticsPost {
  id: string;
  platform: string;
  title: string | null;
  views: number;
  engagement: number;
  /** Legacy field; falls back to capture time when publication time is unavailable. */
  posted_at: string;
  captured_at?: string;
  published_at?: string | null;
  /** Numeric compatibility fields use zero for missing values; these metrics are unknown. */
  missing_metrics?: AnalyticsMetric[];
  content_type?: string | null;
  model_used?: string | null;
}

export interface PerformanceInsight {
  id: string;
  project_id: string;
  insight_type: string;
  insight_data: Record<string, unknown>;
  confidence_score: number | null;
  generated_at: string;
}

export interface PostRecord {
  id: string;
  platform: string;
  status: string;
  title: string | null;
  external_post_id: string | null;
  published_at: string | null;
  scheduled_at: string | null;
  created_at: string;
  /** Instagram first comment outcome, when one was requested (#4524). */
  first_comment_status?: 'posted' | 'truncated' | 'failed';
  /** Fixed failure code, only when first_comment_status is 'failed'. */
  first_comment_error_code?: 'rate_limited' | 'permission' | 'not_found' | 'network' | 'unknown';
}

export interface BestPostingTime {
  platform: string;
  day_of_week: number;
  hour: number;
  avg_engagement: number;
  sample_size: number;
}

// ============================================================================
// YouTube Analytics types
// ============================================================================

export interface YouTubeChannelAnalytics {
  views: number;
  watchTimeMinutes: number;
  subscribersGained: number;
  subscribersLost: number;
  likes: number;
  dislikes: number;
  comments: number;
  shares: number;
}

export interface YouTubeDailyAnalytics {
  date: string;
  views: number;
  watchTimeMinutes: number;
  subscribersGained: number;
  subscribersLost: number;
  likes: number;
  comments: number;
  shares: number;
}

export interface YouTubeTopVideo {
  videoId: string;
  title: string;
  thumbnail: string;
  views: number;
  watchTimeMinutes: number;
  likes: number;
  comments: number;
}

// ============================================================================
// YouTube Comments types
// ============================================================================

export interface YouTubeComment {
  id: string;
  videoId: string;
  videoTitle?: string;
  authorDisplayName: string;
  authorProfileImageUrl: string;
  authorChannelId?: string;
  textDisplay: string;
  textOriginal: string;
  likeCount: number;
  publishedAt: string;
  updatedAt?: string;
  replyCount: number;
  canReply?: boolean;
  moderationStatus?: string;
}

// ============================================================================
// Content Plan types (used by planning, quality, scheduling tools)
// ============================================================================

export interface ContentPlanPost {
  id: string;
  day: number;
  date: string;
  platform: Platform;
  content_type: ContentType;
  caption: string;
  title?: string;
  hashtags?: string[];
  hook: string;
  angle: string;
  visual_direction?: string;
  media_type?: 'image' | 'video' | 'carousel' | 'text-only';
  media_url?: string;
  schedule_at?: string;
  quality?: { score: number; max_score: number; passed: boolean; blockers: string[] };
  schedule_result?: { success: boolean; post_id?: string; job_id?: string; error?: string };
  status?: 'pending' | 'approved' | 'rejected' | 'needs_edit' | 'edited';
}

export interface ContentPlan {
  plan_id: string;
  generated_at: string;
  topic: string;
  source_url?: string;
  brand_name?: string;
  project_id?: string;
  start_date: string;
  end_date: string;
  platforms: Platform[];
  estimated_credits: number;
  posts: ContentPlanPost[];
  context_used?: {
    ideation_context?: Record<string, unknown>;
    loop_summary?: Record<string, unknown>;
    project_id?: string;
    /** Set when source_url was given: whether any of its content reached the plan prompt. */
    source_used?: boolean;
    /** Why source_url contributed nothing (for example, YouTube links are not supported). */
    source_error?: string;
  };
  insights_applied?: {
    top_hooks: string[];
    optimal_timing: { dayOfWeek: number; hourOfDay: number; timezone?: string } | null;
    recommended_model: string | null;
    winning_patterns: {
      hookTypes: string[];
      contentFormats: string[];
      ctaStyles: string[];
    };
    insights_count: number;
    has_historical_data: boolean;
  };
  quality_summary?: { total_posts: number; passed: number; failed: number; avg_score: number };
  schedule_summary?: { total_posts: number; scheduled: number; failed: number };
}

export interface ExtractedContent {
  source_type: 'youtube_video' | 'youtube_channel' | 'article' | 'product';
  url: string;
  title: string;
  description: string;
  transcript?: string;
  video_metadata?: {
    views: number;
    likes: number;
    duration: number;
    tags: string[];
    channel_name: string;
  };
  features?: string[];
  benefits?: string[];
  usp?: string;
  suggested_hooks?: string[];
}

// ============================================================================
// Scheduling / Slot types
// ============================================================================

export interface PostingSlot {
  platform: string;
  datetime: string;
  day_of_week: number;
  hour: number;
  engagement_score: number;
  conflict: boolean;
}

// ============================================================================
// Pipeline / Orchestration types
// ============================================================================

export type PipelineStatus = 'running' | 'completed' | 'failed' | 'paused' | 'awaiting_approval';

export interface PipelineRun {
  id: string;
  user_id: string;
  project_id: string | null;
  plan_id: string | null;
  config: Record<string, unknown>;
  stages_completed: string[];
  stages_skipped: string[];
  current_stage: string | null;
  status: PipelineStatus;
  posts_generated: number;
  posts_approved: number;
  posts_scheduled: number;
  posts_flagged: number;
  credits_used: number;
  errors: Array<{ stage: string; message: string }>;
  started_at: string;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PipelineReadinessCheck {
  ready: boolean;
  checks: {
    credits: { available: number; estimated_cost: number; sufficient: boolean };
    connected_accounts: { platforms: string[]; missing: string[] };
    brand_profile: { exists: boolean };
    pending_approvals: { count: number };
    insights_available: { count: number; fresh: boolean; last_generated_at: string | null };
  };
  blockers: string[];
  warnings: string[];
}

// ============================================================================
// Performance digest types
// ============================================================================

export interface DigestMetrics {
  total_posts: number;
  total_views: number;
  total_engagement: number;
  avg_engagement_rate: number;
  best_performing: {
    id: string;
    platform: string;
    title: string | null;
    views: number;
    engagement: number;
  } | null;
  worst_performing: {
    id: string;
    platform: string;
    title: string | null;
    views: number;
    engagement: number;
  } | null;
  platform_breakdown: Array<{ platform: string; posts: number; views: number; engagement: number }>;
}

export interface DigestTrend {
  direction: 'up' | 'down' | 'flat';
  change_pct: number;
}

export interface PerformanceDigest {
  period: string;
  period_start: string;
  period_end: string;
  metrics: DigestMetrics;
  trends: {
    views: DigestTrend;
    engagement: DigestTrend;
  };
  recommendations: string[];
  winning_patterns: {
    hook_types: string[];
    content_formats: string[];
    posting_times: string[];
  };
}

// ============================================================================
// Content suggestion types
// ============================================================================

export interface ContentSuggestion {
  topic: string;
  platform: string;
  content_type: string;
  rationale: string;
  confidence: number;
  based_on: string[];
  suggested_hook: string;
  suggested_angle: string;
}
