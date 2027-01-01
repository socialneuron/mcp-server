/**
 * In-memory token bucket rate limiter for the MCP server.
 *
 * No external dependencies. Each category gets its own bucket that refills
 * at a fixed rate. Tokens are consumed on each request and rejected when
 * the bucket is empty.
 */

interface BucketConfig {
  /** Maximum tokens (burst capacity). */
  maxTokens: number;
  /** Tokens added per second. */
  refillRate: number;
}

import { TOOL_SCOPES } from '../auth/scopes.js';

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfter: number;
}

const CATEGORY_CONFIGS: Record<string, BucketConfig> = {
  posting: { maxTokens: 30, refillRate: 30 / 60 }, // 30 req/min — publish/schedule/comment
  generation: { maxTokens: 15, refillRate: 15 / 60 }, // 15 req/min — expensive AI media gen
  upload: { maxTokens: 20, refillRate: 20 / 60 }, // 20 req/min — media upload
  screenshot: { maxTokens: 10, refillRate: 10 / 60 }, // 10 req/min — browser capture
  read: { maxTokens: 60, refillRate: 60 / 60 }, // 60 req/min — default
};

const GENERATION_TOOLS = new Set([
  'generate_content',
  'adapt_content',
  'generate_video',
  'generate_image',
  'generate_music',
  'create_storyboard',
  'generate_voiceover',
  'generate_carousel',
  'create_carousel',
  'render_demo_video',
  'render_template_video',
  'render_hyperframes',
  'execute_recipe',
  'run_content_pipeline',
  'plan_content_week',
  'extract_brand',
  'generate_performance_digest',
]);

const POSTING_TOOLS = new Set([
  'schedule_post',
  'reschedule_post',
  'schedule_content_plan',
  'reply_to_comment',
  'post_comment',
  'moderate_comment',
  'delete_comment',
  'start_platform_connection',
  'refresh_platform_analytics',
]);

/** Rate-limit category for an externally invoked tool. Unknown/read tools fail to read. */
export function rateLimitCategoryForTool(toolName: string | undefined): string {
  if (!toolName) return 'read';
  if (GENERATION_TOOLS.has(toolName)) return 'generation';
  if (POSTING_TOOLS.has(toolName)) return 'posting';
  if (toolName === 'upload_media') return 'upload';
  if (toolName === 'capture_screenshot' || toolName === 'capture_app_page') return 'screenshot';
  const scope = TOOL_SCOPES[toolName];
  // Every externally mutating scope gets a stricter bucket even when a new
  // tool has not yet been added to a specialized set. This fail-safe prevents
  // future write tools from silently inheriting the loose 60/min read limit.
  if (
    scope === 'mcp:write' ||
    scope === 'mcp:distribute' ||
    scope === 'mcp:analytics' ||
    scope === 'mcp:comments' ||
    scope === 'mcp:autopilot'
  )
    return 'posting';
  return 'read';
}

export const MAX_LIMITER_BUCKETS = 10_000;

export class RateLimiter {
  private tokens: number;
  private lastRefill: number;
  private touchedSinceMove = false;
  private readonly maxTokens: number;
  private readonly refillRate: number; // tokens per second

  constructor(config: BucketConfig) {
    this.maxTokens = config.maxTokens;
    this.refillRate = config.refillRate;
    this.tokens = config.maxTokens;
    this.lastRefill = Date.now();
  }

  /**
   * Try to consume one token. Returns true if the request is allowed,
   * false if rate-limited.
   */
  consume(): boolean {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }

  /**
   * Seconds until at least one token is available.
   */
  retryAfter(): number {
    this.refill();
    if (this.tokens >= 1) return 0;
    return Math.ceil((1 - this.tokens) / this.refillRate);
  }

  // A replacement starts full. Reclaim only when that is already true,
  // even if a future category takes longer than five minutes to refill.
  canDiscard(now: number): boolean {
    const idle = now - this.lastRefill;
    return idle >= 300_000 && this.tokens + (idle / 1000) * this.refillRate >= this.maxTokens;
  }

  /** True when a caller retained this instance and touched it since last LRU move. */
  wasUsedSinceMove(): boolean {
    return this.touchedSinceMove;
  }

  markMoved(): void {
    this.touchedSinceMove = false;
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.maxTokens, this.tokens + elapsed * this.refillRate);
    this.lastRefill = now;
    this.touchedSinceMove = true;
  }
}

// Singleton map keyed by category name (kept in approximate LRU order)
const limiters = new Map<string, RateLimiter>();

/** Current number of active in-memory limiter buckets. */
export function getActiveRateLimiterCount(): number {
  return limiters.size;
}

/**
 * Get (or create) the rate limiter for a given bucket.
 *
 * `bucketKey` is the storage key (may be partitioned as `category:key`);
 * `category` selects the limit config. Splitting the two is deliberate: the
 * config MUST resolve from the bare category, never from the partitioned bucket
 * key — otherwise `posting:user-1` misses `CATEGORY_CONFIGS` and every keyed
 * call silently degrades to the loose `read` bucket (fixed 2026-07-06).
 *
 * Known categories: 'posting' (30/min), 'generation' (15/min), 'upload'
 * (20/min), 'screenshot' (10/min), 'read' (60/min). Unknown → 'read'.
 */
export function getRateLimiter(bucketKey: string, category?: string): RateLimiter {
  const now = Date.now();
  // Snapshot up to 16 head keys so rotating retained active buckets cannot
  // stall eviction of idle buckets behind them or loop over re-inserted keys.
  const headKeys: string[] = [];
  for (const key of limiters.keys()) {
    headKeys.push(key);
    if (headKeys.length === 16) break;
  }
  let removed = 0;
  for (const key of headKeys) {
    const bucket = limiters.get(key);
    if (!bucket) continue;
    if (bucket.canDiscard(now)) {
      limiters.delete(key);
      removed++;
      if (removed === 8) break;
    } else if (bucket.wasUsedSinceMove()) {
      bucket.markMoved();
      limiters.delete(key);
      limiters.set(key, bucket);
    }
  }

  let limiter = limiters.get(bucketKey);
  if (!limiter) {
    if (limiters.size >= MAX_LIMITER_BUCKETS) {
      const sweepKeys: string[] = [];
      for (const key of limiters.keys()) {
        sweepKeys.push(key);
        if (sweepKeys.length === 64) break;
      }
      for (const key of sweepKeys) {
        const bucket = limiters.get(key);
        if (bucket?.canDiscard(now)) limiters.delete(key);
      }
      if (limiters.size >= MAX_LIMITER_BUCKETS) {
        const oldest = limiters.keys().next().value;
        if (oldest !== undefined) limiters.delete(oldest);
      }
    }
    const resolved = category ?? bucketKey;
    const config = CATEGORY_CONFIGS[resolved] ?? CATEGORY_CONFIGS.read;
    limiter = new RateLimiter(config);
  } else {
    limiters.delete(bucketKey);
    limiter.markMoved();
  }
  limiters.set(bucketKey, limiter);
  return limiter;
}

/**
 * Check a rate limit bucket with optional key-based partitioning.
 * Use `key` to isolate traffic per user/tool so one caller cannot consume the
 * whole category bucket.
 */
export function checkRateLimit(category: string, key?: string): RateLimitCheckResult {
  const bucketKey = key ? `${category}:${key}` : category;
  const limiter = getRateLimiter(bucketKey, category);
  const allowed = limiter.consume();
  const retryAfter = allowed ? 0 : limiter.retryAfter();
  // getRateLimiter already placed this bucket at the LRU tail for this request.
  limiter.markMoved();
  return {
    allowed,
    retryAfter,
  };
}
