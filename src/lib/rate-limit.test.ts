import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Reload the real module per test so singleton limiter state never leaks across shuffled runs.
type RateLimitModule = typeof import('./rate-limit.js');
let RateLimiter: RateLimitModule['RateLimiter'];
let checkRateLimit: RateLimitModule['checkRateLimit'];
let getRateLimiter: RateLimitModule['getRateLimiter'];
let rateLimitCategoryForTool: RateLimitModule['rateLimitCategoryForTool'];
let MAX_LIMITER_BUCKETS: RateLimitModule['MAX_LIMITER_BUCKETS'];
let getActiveRateLimiterCount: RateLimitModule['getActiveRateLimiterCount'];

describe('RateLimiter', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    ({
      RateLimiter,
      checkRateLimit,
      getRateLimiter,
      rateLimitCategoryForTool,
      MAX_LIMITER_BUCKETS,
      getActiveRateLimiterCount,
    } = await vi.importActual<RateLimitModule>('./rate-limit.js'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('token bucket mechanics', () => {
    it('allows requests up to maxTokens burst', () => {
      const limiter = new RateLimiter({ maxTokens: 3, refillRate: 1 });
      expect(limiter.consume()).toBe(true);
      expect(limiter.consume()).toBe(true);
      expect(limiter.consume()).toBe(true);
    });

    it('rejects when tokens are exhausted', () => {
      const limiter = new RateLimiter({ maxTokens: 2, refillRate: 1 });
      limiter.consume();
      limiter.consume();
      expect(limiter.consume()).toBe(false);
    });

    it('refills tokens over time', () => {
      const limiter = new RateLimiter({ maxTokens: 2, refillRate: 1 });
      limiter.consume();
      limiter.consume();
      expect(limiter.consume()).toBe(false);

      // Advance 1 second → 1 token refilled
      vi.advanceTimersByTime(1000);
      expect(limiter.consume()).toBe(true);
      expect(limiter.consume()).toBe(false);
    });

    it('does not exceed maxTokens when refilling', () => {
      const limiter = new RateLimiter({ maxTokens: 3, refillRate: 10 });
      // Wait 10 seconds — would add 100 tokens, but capped at 3
      vi.advanceTimersByTime(10_000);
      expect(limiter.consume()).toBe(true);
      expect(limiter.consume()).toBe(true);
      expect(limiter.consume()).toBe(true);
      expect(limiter.consume()).toBe(false);
    });

    it('retryAfter returns 0 when tokens are available', () => {
      const limiter = new RateLimiter({ maxTokens: 5, refillRate: 1 });
      expect(limiter.retryAfter()).toBe(0);
    });

    it('retryAfter returns positive value when empty', () => {
      const limiter = new RateLimiter({ maxTokens: 1, refillRate: 1 });
      limiter.consume();
      const retry = limiter.retryAfter();
      expect(retry).toBeGreaterThan(0);
    });
  });

  describe('checkRateLimit', () => {
    it('allows requests for known posting category', () => {
      const result = checkRateLimit('posting', 'test-posting-ok');
      expect(result.allowed).toBe(true);
      expect(result.retryAfter).toBe(0);
    });

    it('allows requests for known screenshot category', () => {
      const result = checkRateLimit('screenshot', 'test-ss-ok');
      expect(result.allowed).toBe(true);
    });

    it('falls back to read limits for unknown category', () => {
      const result = checkRateLimit('unknown-category', 'test-unknown');
      expect(result.allowed).toBe(true);
    });

    it('applies the CATEGORY config to keyed buckets, not the read fallback', () => {
      // Fixed 2026-07-06: keyed buckets (e.g. 'posting:user-a') now resolve the
      // limit from the bare category. 'posting' burst is 30, so the 31st keyed
      // call is rejected — proving it is NOT on the loose 60-token read bucket.
      for (let i = 0; i < 30; i++) {
        expect(checkRateLimit('posting', 'partition-user-a').allowed).toBe(true);
      }
      expect(checkRateLimit('posting', 'partition-user-a').allowed).toBe(false);

      // A different key is independent and still has its own 30-token bucket.
      expect(checkRateLimit('posting', 'partition-user-b').allowed).toBe(true);
    });

    it('applies the tight screenshot limit (10) to keyed buckets', () => {
      for (let i = 0; i < 10; i++) {
        expect(checkRateLimit('screenshot', 'ss-keyed').allowed).toBe(true);
      }
      const result = checkRateLimit('screenshot', 'ss-keyed');
      expect(result.allowed).toBe(false);
      expect(result.retryAfter).toBeGreaterThan(0);
    });

    it('applies the generation limit (15) — previously silent read fallback', () => {
      for (let i = 0; i < 15; i++) {
        expect(checkRateLimit('generation', 'gen-keyed').allowed).toBe(true);
      }
      expect(checkRateLimit('generation', 'gen-keyed').allowed).toBe(false);
    });

    it('applies the upload limit (20)', () => {
      for (let i = 0; i < 20; i++) {
        expect(checkRateLimit('upload', 'up-keyed').allowed).toBe(true);
      }
      expect(checkRateLimit('upload', 'up-keyed').allowed).toBe(false);
    });
  });

  describe('getRateLimiter', () => {
    it('returns same instance for same category', () => {
      const key = 'singleton-test';
      const a = getRateLimiter(key);
      const b = getRateLimiter(key);
      expect(a).toBe(b);
    });

    it('returns different instances for different categories', () => {
      const a = getRateLimiter('diff-cat-a');
      const b = getRateLimiter('diff-cat-b');
      expect(a).not.toBe(b);
    });

    it('evicts idle replenished buckets after 5 minutes while preserving recently exhausted quotas', () => {
      const idle = getRateLimiter('evict-idle', 'read');
      const exhausted = getRateLimiter('evict-exhausted', 'screenshot');
      for (let i = 0; i < 10; i++) expect(exhausted.consume()).toBe(true);
      expect(exhausted.consume()).toBe(false);

      vi.advanceTimersByTime(4_000); // still < 6s refill interval for screenshot (10/min)
      expect(getRateLimiter('evict-exhausted', 'screenshot').consume()).toBe(false);

      vi.advanceTimersByTime(300_000); // evict-idle idle 304s >= 300s; evict-exhausted idle 300s
      const stillActive = getRateLimiter('evict-active-exhausted', 'screenshot');
      for (let i = 0; i < 10; i++) expect(stillActive.consume()).toBe(true);
      expect(stillActive.consume()).toBe(false);

      vi.advanceTimersByTime(1_000); // evict-idle idle 305s >= 300s; stillActive idle 1s < 300s
      getRateLimiter('evict-trigger', 'read');
      expect(getRateLimiter('evict-idle', 'read')).not.toBe(idle);
      expect(getRateLimiter('evict-active-exhausted', 'screenshot')).toBe(stillActive);
    });

    it('does not stall eviction behind a retained limiter calling consume() directly', () => {
      const retained = Array.from({ length: 16 }, (_, i) =>
        getRateLimiter(`hol-retained-${i}`, 'read')
      );
      const idleBehind = getRateLimiter('hol-idle-behind', 'read');

      vi.advanceTimersByTime(200_000);
      for (const bucket of retained) {
        expect(bucket.consume()).toBe(true);
      }

      vi.advanceTimersByTime(150_000); // retained active 150s ago; idleBehind idle 350s >= 300s
      getRateLimiter('hol-trigger-1', 'read');
      getRateLimiter('hol-trigger-2', 'read');
      expect(getRateLimiter('hol-idle-behind', 'read')).not.toBe(idleBehind);
      for (let i = 0; i < retained.length; i++) {
        expect(getRateLimiter(`hol-retained-${i}`, 'read')).toBe(retained[i]);
      }
    });

    it('caps total bucket count during a <5 minute burst of unique keys', () => {
      const victim = getRateLimiter('burst-victim', 'screenshot');
      for (let i = 0; i < 10; i++) expect(victim.consume()).toBe(true);

      for (let i = 0; i < MAX_LIMITER_BUCKETS + 5; i++) {
        getRateLimiter(`burst-fill-${i}`, 'read');
      }

      expect(getActiveRateLimiterCount()).toBeLessThanOrEqual(MAX_LIMITER_BUCKETS);
      expect(getRateLimiter('burst-victim', 'screenshot')).not.toBe(victim);
    });

    it('tracks retained limiter usage even within the same millisecond as construction or move', () => {
      const limiter = new RateLimiter({ maxTokens: 2, refillRate: 1 });
      expect(limiter.wasUsedSinceMove()).toBe(false);
      expect(limiter.consume()).toBe(true);
      expect(limiter.wasUsedSinceMove()).toBe(true);
      limiter.markMoved();
      expect(limiter.wasUsedSinceMove()).toBe(false);
    });
  });

  describe('rateLimitCategoryForTool', () => {
    it.each([
      'generate_video',
      'generate_image',
      'render_hyperframes',
      'execute_recipe',
      'plan_content_week',
      'extract_brand',
    ])('classifies %s as generation', tool =>
      expect(rateLimitCategoryForTool(tool)).toBe('generation')
    );

    it.each(['schedule_post', 'reschedule_post', 'post_comment', 'delete_comment'])(
      'classifies %s as posting',
      tool => expect(rateLimitCategoryForTool(tool)).toBe('posting')
    );

    it('fails new mutating tools into a strict mutation bucket instead of read', () => {
      expect(rateLimitCategoryForTool('save_brand_profile')).toBe('posting');
      expect(rateLimitCategoryForTool('refresh_platform_analytics')).toBe('posting');
      expect(rateLimitCategoryForTool('create_autopilot_config')).toBe('posting');
      expect(rateLimitCategoryForTool('start_platform_connection')).toBe('posting');
    });

    it('classifies upload, screenshot, and unknown/read tools', () => {
      expect(rateLimitCategoryForTool('upload_media')).toBe('upload');
      expect(rateLimitCategoryForTool('capture_screenshot')).toBe('screenshot');
      expect(rateLimitCategoryForTool('fetch_analytics')).toBe('read');
      expect(rateLimitCategoryForTool(undefined)).toBe('read');
    });
  });
});
