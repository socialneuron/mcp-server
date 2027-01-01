import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerDistributionTools } from './distribution.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { getDefaultProjectId, getDefaultUserId } from '../lib/supabase.js';
import { MCP_VERSION } from '../lib/version.js';

// Stub SSRF so tests against fictional hosts (example.com variants, r2-signed.example.com)
// don't actually resolve DNS. Individual tests override for rejection cases.
vi.mock('../lib/ssrf.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/ssrf.js')>('../lib/ssrf.js');
  return {
    ...actual,
    validateUrlForSSRF: vi.fn(async (url: string) => {
      // Reject the same patterns the real validator would, using synchronous
      // heuristics (IP literals, non-https, credentials). For anything else,
      // pass through with a stable sanitized URL.
      try {
        const u = new URL(url);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') {
          return { isValid: false, error: `Invalid protocol: ${u.protocol}` };
        }
        if (u.username || u.password) {
          return { isValid: false, error: 'URL contains credentials' };
        }
        // Block private-range IP literals explicitly.
        if (
          /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(u.hostname) ||
          u.hostname === 'localhost'
        ) {
          return { isValid: false, error: `Private/metadata IP: ${u.hostname}` };
        }
        return { isValid: true, sanitizedUrl: url, resolvedIP: '203.0.113.1' };
      } catch {
        return { isValid: false, error: 'Invalid URL' };
      }
    }),
  };
});

const mockCallEdge = vi.mocked(callEdgeFunction);
const mockGetUserId = vi.mocked(getDefaultUserId);
const mockGetProjectId = vi.mocked(getDefaultProjectId);

describe('distribution tools', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks only clears call history; queued mockResolvedValueOnce values
    // survive and can leak into later tests when validation exits early.
    mockCallEdge.mockReset();
    mockGetUserId.mockReset();
    mockGetProjectId.mockReset();
    mockCallEdge.mockResolvedValue({ data: null, error: null });
    mockGetUserId.mockResolvedValue('user-1');
    mockGetProjectId.mockResolvedValue('11111111-1111-4111-8111-111111111111');
    server = createMockServer();
    registerDistributionTools(server as any);
  });

  // =========================================================================
  // schedule_post
  // =========================================================================
  describe('schedule_post', () => {
    // Helper: build a connected_accounts preflight response with active accounts for given platforms
    const mockPreflightAccounts = (
      platforms: string[],
      projectId = '11111111-1111-4111-8111-111111111111'
    ) => ({
      data: {
        accounts: platforms.map((p, i) => ({
          id: `acct-${i}`,
          platform: p,
          project_id: projectId,
          username: `user-${p.toLowerCase()}`,
          status: 'active',
          expires_at: null,
          has_refresh_token: true,
        })),
      },
      error: null,
    });

    it('fails closed before connected-account lookup or publishing when project scope is ambiguous', async () => {
      mockGetProjectId.mockResolvedValueOnce(null);

      const result = await server.getHandler('schedule_post')!({
        media_url: 'https://example.com/video.mp4',
        caption: 'Do not guess the brand',
        platforms: ['tiktok'],
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('project_id is required');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('normalizes platform names to capitalized convention', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['YouTube', 'TikTok']));
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, results: {}, scheduledAt: '2027-03-01T12:00:00Z' },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      await handler({
        media_url: 'https://example.com/video.mp4',
        caption: 'Test post',
        platforms: ['youtube', 'tiktok'],
        auto_rehost: false,
      });

      expect(mockCallEdge).toHaveBeenCalledTimes(2);
      // Second call is the actual schedule-post EF
      const callArgs = mockCallEdge.mock.calls[1];
      expect(callArgs[0]).toBe('schedule-post');
      expect(callArgs[1].platforms).toEqual(['YouTube', 'TikTok']);
      expect(callArgs[1].mediaType).toBe('VIDEO');
      expect(callArgs[1]).toEqual(
        expect.objectContaining({
          projectId: '11111111-1111-4111-8111-111111111111',
          project_id: '11111111-1111-4111-8111-111111111111',
          connectedAccountIds: { YouTube: 'acct-0', TikTok: 'acct-1' },
        })
      );
    });

    // =========================================================================
    // confirm_resend_after_unknown: a resend after an unknown outcome
    // =========================================================================
    describe('confirm_resend_after_unknown', () => {
      const EARLIER_ID = '22222222-2222-4222-8222-222222222222';
      const sendWith = async (extra: Record<string, unknown>) => {
        mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['TikTok']));
        mockCallEdge.mockResolvedValueOnce({
          data: { success: true, results: {}, scheduledAt: '2027-03-01T12:00:00Z' },
          error: null,
        });
        await server.getHandler('schedule_post')!({
          media_url: 'https://example.com/video.mp4',
          caption: 'Sample caption',
          platforms: ['tiktok'],
          auto_rehost: false,
          ...extra,
        });
        return mockCallEdge.mock.calls[1][1] as Record<string, unknown>;
      };

      it('sends no confirmResendAfterUnknown key when the input is absent', async () => {
        const body = await sendWith({});
        expect(body).not.toHaveProperty('confirmResendAfterUnknown');
      });

      it('sends no confirmResendAfterUnknown key when the input is false', async () => {
        const body = await sendWith({ confirm_resend_after_unknown: false });
        expect(body).not.toHaveProperty('confirmResendAfterUnknown');
      });

      it('sends confirmResendAfterUnknown as the boolean true when the input is true', async () => {
        const body = await sendWith({ confirm_resend_after_unknown: true });
        expect(body.confirmResendAfterUnknown).toBe(true);
      });

      it('a confirmed resend derives a different idempotency key than the plain request', async () => {
        const plain = await sendWith({});
        mockCallEdge.mockReset();
        mockGetUserId.mockResolvedValue('user-1');
        mockGetProjectId.mockResolvedValue('11111111-1111-4111-8111-111111111111');
        const confirmed = await sendWith({ confirm_resend_after_unknown: true });
        expect(confirmed.idempotencyKey).not.toBe(plain.idempotencyKey);
      });

      it('declares an optional boolean input that is described as user-confirmed only', () => {
        const call = (server.tool as any).mock.calls.find(
          (c: unknown[]) => c[0] === 'schedule_post'
        );
        const field = call[2].confirm_resend_after_unknown;
        expect(field).toBeDefined();
        expect(field.safeParse(undefined).success).toBe(true);
        expect(field.safeParse(true).success).toBe(true);
        expect(field.safeParse('true').success).toBe(false);
        expect(field.description).toMatch(/only after the user/i);
        expect(field.description).toMatch(/never on your own initiative/i);
      });

      it('surfaces a refused resend with message, earlier post id and next steps', async () => {
        mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['TikTok']));
        mockCallEdge.mockResolvedValueOnce({
          data: null,
          error: `POSSIBLE_DUPLICATE_OUTCOME_UNKNOWN: An earlier post with this content has an unknown outcome and may already be live (post ${EARLIER_ID}).`,
          failure: { kind: 'http', status: 409 },
        });
        const result = await server.getHandler('schedule_post')!({
          media_url: 'https://example.com/video.mp4',
          caption: 'Sample caption',
          platforms: ['tiktok'],
          auto_rehost: false,
        });
        const text = result.content[0].text as string;
        expect(result.isError).toBe(true);
        expect(text).toContain('may already be live');
        expect(text).toContain(EARLIER_ID);
        expect(text).toMatch(/check the platform/i);
        expect(text).toContain('confirm_resend_after_unknown=true');
        expect(text).not.toMatch(/^Failed to schedule post/);
      });

      it('reads the earlier post id from structured failure details when present', async () => {
        mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['TikTok']));
        mockCallEdge.mockResolvedValueOnce({
          data: null,
          error: 'POSSIBLE_DUPLICATE_OUTCOME_UNKNOWN: An earlier post may already be live.',
          failure: { kind: 'http', status: 409, details: { earlier_post_id: EARLIER_ID } },
        });
        const result = await server.getHandler('schedule_post')!({
          media_url: 'https://example.com/video.mp4',
          caption: 'Sample caption',
          platforms: ['tiktok'],
          auto_rehost: false,
        });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(EARLIER_ID);
      });

      it('leaves other server errors as a generic failure', async () => {
        mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['TikTok']));
        mockCallEdge.mockResolvedValueOnce({
          data: null,
          error: 'SOME_OTHER_CODE: nope',
          failure: { kind: 'http', status: 409 },
        });
        const result = await server.getHandler('schedule_post')!({
          media_url: 'https://example.com/video.mp4',
          caption: 'Sample caption',
          platforms: ['tiktok'],
          auto_rehost: false,
        });
        expect(result.content[0].text).toContain('Failed to schedule post');
        expect(result.content[0].text).not.toContain('confirm_resend_after_unknown');
      });
    });

    // =========================================================================
    // account_id/account_ids auto-bind (E3, 2026-07-15)
    // =========================================================================
    it('auto-binds when omitted and exactly one active account exists for the platform', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['TikTok']));
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, results: {}, scheduledAt: '2027-03-01T12:00:00Z' },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://example.com/video.mp4',
        caption: 'Test post',
        platforms: ['tiktok'],
        auto_rehost: false,
      });

      expect(result.isError).toBe(false);
      const callArgs = mockCallEdge.mock.calls[1];
      expect(callArgs[1].connectedAccountIds).toEqual({ TikTok: 'acct-0' });
    });

    it('fails closed with a clear error when neither account_id nor account_ids is given and 2+ accounts exist', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          accounts: [
            {
              id: 'acct-tiktok-1',
              platform: 'TikTok',
              project_id: '11111111-1111-4111-8111-111111111111',
              username: 'brand-one',
              status: 'active',
              expires_at: null,
              has_refresh_token: true,
            },
            {
              id: 'acct-tiktok-2',
              platform: 'TikTok',
              project_id: '11111111-1111-4111-8111-111111111111',
              username: 'brand-two',
              status: 'active',
              expires_at: null,
              has_refresh_token: true,
            },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://example.com/video.mp4',
        caption: 'Test post',
        platforms: ['tiktok'],
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('multiple active accounts');
      // The schedule-post EF must never be called when routing is ambiguous.
      expect(mockCallEdge).toHaveBeenCalledTimes(1);
    });

    it('maps snake_case params to camelCase in edge function body', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['Instagram'], 'proj-123'));
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, results: {}, scheduledAt: '2027-03-15T14:00:00Z' },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      await handler({
        media_url: 'https://cdn.example.com/img.png',
        caption: 'Hello world',
        platforms: ['instagram'],
        title: 'My Post',
        hashtags: ['ai', 'social'],
        schedule_at: '2027-03-15T14:00:00Z',
        project_id: 'proj-123',
        auto_rehost: false,
      });

      // Second call (index 1) is schedule-post; first is the connected-accounts preflight
      const body = mockCallEdge.mock.calls[1][1];
      expect(body).toEqual(
        expect.objectContaining({
          mediaUrl: 'https://cdn.example.com/img.png',
          mediaType: 'IMAGE',
          caption: 'Hello world',
          platforms: ['Instagram'],
          title: 'My Post',
          hashtags: ['ai', 'social'],
          scheduledAt: '2027-03-15T14:00:00Z',
          projectId: 'proj-123',
        })
      );
    });

    it('accepts the scheduled_at alias (#2601) and forwards it as scheduledAt', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['Instagram'], 'proj-123'));
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, results: {}, scheduledAt: '2027-03-15T14:00:00Z' },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://cdn.example.com/img.png',
        caption: 'Hello world',
        platforms: ['instagram'],
        scheduled_at: '2027-03-15T14:00:00Z',
        project_id: 'proj-123',
        auto_rehost: false,
      });

      expect(result.isError).toBeFalsy();
      const body = mockCallEdge.mock.calls[1][1];
      expect(body).toEqual(expect.objectContaining({ scheduledAt: '2027-03-15T14:00:00Z' }));
    });

    it('errors on an unparseable schedule_at instead of publishing immediately (#2601)', async () => {
      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://cdn.example.com/img.png',
        caption: 'Hello world',
        platforms: ['instagram'],
        schedule_at: 'definitely-not-a-date',
        project_id: 'proj-123',
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('not a parseable');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('errors on a past schedule_at instead of publishing immediately (#2601)', async () => {
      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://cdn.example.com/img.png',
        caption: 'Hello world',
        platforms: ['instagram'],
        schedule_at: '2020-01-01T00:00:00Z',
        project_id: 'proj-123',
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('in the past');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('forwards YouTube synthetic-media disclosure and idempotency safely', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['YouTube']));
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, results: {}, scheduledAt: '2099-08-15T14:00:00Z' },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      await handler({
        media_url: 'https://cdn.example.com/audit.mp4',
        media_type: 'VIDEO',
        caption: 'Audit upload',
        platforms: ['youtube'],
        schedule_at: '2099-08-15T14:00:00Z',
        idempotency_key: 'audit-youtube-20260815',
        platform_metadata: {
          youtube: {
            privacy_status: 'private',
            made_for_kids: false,
            notify_subscribers: false,
            contains_synthetic_media: true,
          },
        },
        auto_rehost: false,
      });

      const body = mockCallEdge.mock.calls[1][1];
      expect(body.idempotencyKey).toBe('audit-youtube-20260815');
      expect(body.platformMetadata).toEqual({
        youtube: {
          privacyStatus: 'private',
          madeForKids: false,
          notifySubscribers: false,
          containsSyntheticMedia: true,
        },
      });
      expect(body).not.toHaveProperty('visualGateResult');
      expect(body).not.toHaveProperty('origin');
      expect(body).not.toHaveProperty(['her', 'mes', 'RunId'].join(''));
    });

    it('derives and always sends an idempotency key when none is provided (P1-8)', async () => {
      // A 30s client timeout + agent retry used to mint a duplicate live
      // publish. The tool now derives a stable key from the logical request,
      // so identical retries collapse server-side.
      const invoke = async () => {
        mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['YouTube']));
        mockCallEdge.mockResolvedValueOnce({
          data: { success: true, results: {}, scheduledAt: '2099-08-15T14:00:00Z' },
          error: null,
        });
        const handler = server.getHandler('schedule_post')!;
        await handler({
          media_url: 'https://cdn.example.com/audit.mp4',
          media_type: 'VIDEO',
          caption: 'Audit upload',
          platforms: ['youtube'],
          schedule_at: '2099-08-15T14:00:00Z',
          auto_rehost: false,
        });
        return mockCallEdge.mock.calls[mockCallEdge.mock.calls.length - 1][1] as {
          idempotencyKey?: string;
        };
      };

      const first = await invoke();
      const second = await invoke();
      expect(first.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
      // Stable: the same logical request derives the same key on retry.
      expect(second.idempotencyKey).toBe(first.idempotencyKey);
    });

    it('derives a different key when platform_metadata changes (retry-after-correction)', async () => {
      const invoke = async (platform_metadata: Record<string, unknown>) => {
        mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['TikTok']));
        mockCallEdge.mockResolvedValueOnce({
          data: { success: true, results: {}, scheduledAt: '2099-08-15T14:00:00Z' },
          error: null,
        });
        const handler = server.getHandler('schedule_post')!;
        await handler({
          media_url: 'https://cdn.example.com/audit.mp4',
          media_type: 'VIDEO',
          caption: 'Audit upload',
          platforms: ['tiktok'],
          schedule_at: '2099-08-15T14:00:00Z',
          auto_rehost: false,
          platform_metadata,
        });
        return (
          mockCallEdge.mock.calls[mockCallEdge.mock.calls.length - 1][1] as {
            idempotencyKey: string;
          }
        ).idempotencyKey;
      };
      const rejected = await invoke({ tiktok: { privacy_status: 'PUBLIC_TO_EVERYONE' } });
      const corrected = await invoke({ tiktok: { privacy_status: 'SELF_ONLY' } });
      expect(corrected).not.toBe(rejected);
      // Key order inside the metadata must not change the key.
      const a = await invoke({ tiktok: { privacy_status: 'SELF_ONLY', disable_duet: true } });
      const b = await invoke({ tiktok: { disable_duet: true, privacy_status: 'SELF_ONLY' } });
      expect(a).toBe(b);
    });

    describe('job_id / job_ids idempotency key derivation (#5413)', () => {
      const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
      const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
      const SCHEDULED_AT = '2099-08-15T14:00:00Z';

      const mockJobSignedMedia = (jobToR2Key: Record<string, string>, sigSuffix: string) => {
        mockCallEdge.mockImplementation(async (fnName, body) => {
          if (fnName === 'mcp-data') {
            const payload = body as { action?: string; jobId?: string; projectId?: string };
            if (payload.action === 'job-status') {
              const key =
                jobToR2Key[payload.jobId ?? ''] ?? `r2://org/default-${payload.jobId}.png`;
              return {
                data: { success: true, job: { result_url: key, status: 'completed' } },
                error: null,
              };
            }
            if (payload.action === 'connected-accounts') {
              return {
                data: {
                  accounts: [
                    {
                      id: ACCOUNT_ID,
                      platform: 'Instagram',
                      project_id: PROJECT_ID,
                      username: 'user-ig',
                      status: 'active',
                      expires_at: null,
                      has_refresh_token: true,
                    },
                  ],
                },
                error: null,
              };
            }
          }
          if (fnName === 'get-signed-url') {
            const { r2Key } = body as { r2Key: string };
            return {
              data: {
                signedUrl: `https://r2-signed.example.com/${r2Key}?X-Amz-Signature=${sigSuffix}&X-Amz-Expires=3600`,
              },
              error: null,
            };
          }
          if (fnName === 'schedule-post') {
            return {
              data: {
                success: true,
                scheduledAt: SCHEDULED_AT,
                results: { Instagram: { success: true, jobId: 'pub-1', postId: 'post-1' } },
              },
              error: null,
            };
          }
          return { data: null, error: null };
        });
      };

      const callSchedulePostAndCaptureBody = async (args: Record<string, unknown>) => {
        const handler = server.getHandler('schedule_post')!;
        const result = await handler({
          project_id: PROJECT_ID,
          platforms: ['instagram'],
          account_id: ACCOUNT_ID,
          caption: 'Same caption across images',
          title: 'Same title',
          scheduled_at: SCHEDULED_AT,
          platform_metadata: { instagram: { is_ai_generated: true, location: 'NYC' } },
          ...args,
        });
        expect(result.isError).not.toBe(true);
        const scheduleCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'schedule-post');
        expect(scheduleCalls.length).toBeGreaterThan(0);
        return scheduleCalls[scheduleCalls.length - 1][1] as { idempotencyKey: string };
      };

      it('derives different idempotency keys for different job_id values with identical caption, account, and time', async () => {
        mockJobSignedMedia(
          { 'job-img-1': 'r2://org/img1.png', 'job-img-2': 'r2://org/img2.png' },
          'sig1'
        );
        const first = await callSchedulePostAndCaptureBody({ job_id: 'job-img-1' });
        const second = await callSchedulePostAndCaptureBody({ job_id: 'job-img-2' });

        expect(first.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
        expect(second.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
        expect(first.idempotencyKey).not.toBe(second.idempotencyKey);
      });

      it('derives different idempotency keys for different job_ids arrays', async () => {
        mockJobSignedMedia(
          {
            'job-a': 'r2://org/a.png',
            'job-b': 'r2://org/b.png',
            'job-c': 'r2://org/c.png',
          },
          'sig1'
        );
        const first = await callSchedulePostAndCaptureBody({ job_ids: ['job-a', 'job-b'] });
        const second = await callSchedulePostAndCaptureBody({ job_ids: ['job-a', 'job-c'] });
        const reordered = await callSchedulePostAndCaptureBody({ job_ids: ['job-b', 'job-a'] });

        expect(first.idempotencyKey).not.toBe(second.idempotencyKey);
        expect(first.idempotencyKey).not.toBe(reordered.idempotencyKey);
      });

      it('derives the exact same idempotency key on retry with job_id or job_ids even when signed URLs change', async () => {
        mockJobSignedMedia({ 'job-img-1': 'r2://org/img1.png' }, 'sig-attempt-1-expires-100');
        const singleAttempt1 = await callSchedulePostAndCaptureBody({ job_id: 'job-img-1' });

        mockJobSignedMedia({ 'job-img-1': 'r2://org/img1.png' }, 'sig-attempt-2-expires-999');
        const singleAttempt2 = await callSchedulePostAndCaptureBody({ job_id: 'job-img-1' });

        expect(singleAttempt2.idempotencyKey).toBe(singleAttempt1.idempotencyKey);

        mockJobSignedMedia(
          { 'job-a': 'r2://org/a.png', 'job-b': 'r2://org/b.png' },
          'sig-carousel-1'
        );
        const carouselAttempt1 = await callSchedulePostAndCaptureBody({
          job_ids: ['job-a', 'job-b'],
        });

        mockJobSignedMedia(
          { 'job-a': 'r2://org/a.png', 'job-b': 'r2://org/b.png' },
          'sig-carousel-2'
        );
        const carouselAttempt2 = await callSchedulePostAndCaptureBody({
          job_ids: ['job-a', 'job-b'],
        });

        expect(carouselAttempt2.idempotencyKey).toBe(carouselAttempt1.idempotencyKey);
      });

      it('allows explicit idempotency_key to override the derived default key for job_id/job_ids', async () => {
        mockJobSignedMedia({ 'job-img-1': 'r2://org/img1.png' }, 'sig1');
        const single = await callSchedulePostAndCaptureBody({
          job_id: 'job-img-1',
          idempotency_key: 'explicit-override-key-1234',
        });
        const carousel = await callSchedulePostAndCaptureBody({
          job_ids: ['job-a', 'job-b'],
          idempotency_key: 'explicit-override-key-5678',
        });

        expect(single.idempotencyKey).toBe('explicit-override-key-1234');
        expect(carousel.idempotencyKey).toBe('explicit-override-key-5678');
      });

      it('follows resolvePublishMedia precedence (r2_key over job_id, r2_keys over job_ids), ignores empty job_ids, and keys combined single + collection inputs', async () => {
        mockJobSignedMedia({}, 'sig1');

        // r2_key overrides job_id in resolvePublishMedia
        const r2Only = await callSchedulePostAndCaptureBody({ r2_key: 'org/fixed.png' });
        const r2PlusJobA = await callSchedulePostAndCaptureBody({
          r2_key: 'org/fixed.png',
          job_id: 'job-ignored-a',
        });
        const r2PlusJobB = await callSchedulePostAndCaptureBody({
          r2_key: 'org/fixed.png',
          job_id: 'job-ignored-b',
        });
        expect(r2PlusJobA.idempotencyKey).toBe(r2Only.idempotencyKey);
        expect(r2PlusJobB.idempotencyKey).toBe(r2Only.idempotencyKey);

        // r2_keys overrides job_ids in resolvePublishMedia
        const r2KeysOnly = await callSchedulePostAndCaptureBody({
          r2_keys: ['org/1.png', 'org/2.png'],
        });
        const r2KeysPlusJobsA = await callSchedulePostAndCaptureBody({
          r2_keys: ['org/1.png', 'org/2.png'],
          job_ids: ['job-1', 'job-2'],
        });
        const r2KeysPlusJobsB = await callSchedulePostAndCaptureBody({
          r2_keys: ['org/1.png', 'org/2.png'],
          job_ids: ['job-3', 'job-4'],
        });
        expect(r2KeysPlusJobsA.idempotencyKey).toBe(r2KeysOnly.idempotencyKey);
        expect(r2KeysPlusJobsB.idempotencyKey).toBe(r2KeysOnly.idempotencyKey);

        // Empty job_ids: [] resolves no collection media and matches omitting job_ids
        const noMedia = await callSchedulePostAndCaptureBody({});
        const emptyJobIds = await callSchedulePostAndCaptureBody({ job_ids: [] });
        expect(emptyJobIds.idempotencyKey).toBe(noMedia.idempotencyKey);

        const r2WithEmptyJobIds = await callSchedulePostAndCaptureBody({
          r2_key: 'org/fixed.png',
          job_ids: [],
        });
        expect(r2WithEmptyJobIds.idempotencyKey).toBe(r2Only.idempotencyKey);

        // Combining single + collection media includes both channels in the key
        const combined1 = await callSchedulePostAndCaptureBody({
          media_url: 'https://cdn.example.com/cover.png',
          job_ids: ['job-a', 'job-b'],
          auto_rehost: false,
        });
        const combined2 = await callSchedulePostAndCaptureBody({
          media_url: 'https://cdn.example.com/cover.png',
          job_ids: ['job-a', 'job-c'],
          auto_rehost: false,
        });
        expect(combined1.idempotencyKey).not.toBe(combined2.idempotencyKey);
      });
    });

    it('defaults platform AI disclosures on and preserves explicit false', async () => {
      mockCallEdge.mockResolvedValueOnce(
        mockPreflightAccounts(['TikTok', 'Instagram', 'YouTube', 'Twitter'])
      );
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, results: {}, scheduledAt: '2099-08-15T14:00:00Z' },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      await handler({
        media_url: 'https://cdn.example.com/audit.mp4',
        media_type: 'VIDEO',
        caption: 'Audit upload',
        title: 'Audit upload',
        platforms: ['tiktok', 'instagram', 'youtube', 'twitter'],
        platform_metadata: { instagram: { is_ai_generated: false } },
        auto_rehost: false,
      });

      const body = mockCallEdge.mock.calls[1][1] as Record<string, any>;
      expect(body.platformMetadata.tiktok.isAiGenerated).toBe(true);
      expect(body.platformMetadata.tiktok.useInbox).toBeUndefined();
      expect(body.platformMetadata.instagram.isAiGenerated).toBe(false);
      expect(body.platformMetadata.youtube.containsSyntheticMedia).toBe(true);
      // X (Twitter) made_with_ai — same default-true-unless-opted-out contract.
      expect(body.platformMetadata.twitter.isAiGenerated).toBe(true);
    });

    it('forwards TikTok ai_disclosure_delegated as camelCase platformMetadata', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['TikTok']));
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, results: {}, scheduledAt: '2099-08-15T14:00:00Z' },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      await handler({
        media_url: 'https://cdn.example.com/audit.mp4',
        media_type: 'VIDEO',
        caption: 'Inbox draft',
        platforms: ['tiktok'],
        platform_metadata: {
          tiktok: {
            use_inbox: true,
            is_ai_generated: true,
            ai_disclosure_delegated: true,
          },
        },
        auto_rehost: false,
      });

      const body = mockCallEdge.mock.calls[1][1] as Record<string, any>;
      expect(body.platformMetadata.tiktok.useInbox).toBe(true);
      expect(body.platformMetadata.tiktok.isAiGenerated).toBe(true);
      expect(body.platformMetadata.tiktok.aiDisclosureDelegated).toBe(true);
    });

    it('preserves an explicit X made_with_ai opt-out (platform_metadata.twitter.is_ai_generated: false)', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['Twitter']));
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, results: {}, scheduledAt: '2099-08-15T14:00:00Z' },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      await handler({
        media_url: 'https://cdn.example.com/audit.mp4',
        caption: 'Human-shot upload',
        platforms: ['twitter'],
        platform_metadata: { twitter: { is_ai_generated: false } },
        auto_rehost: false,
      });

      const body = mockCallEdge.mock.calls[1][1] as Record<string, any>;
      expect(body.platformMetadata.twitter.isAiGenerated).toBe(false);
    });

    it('rejects ambiguous media instead of bypassing the visual gate with an undefined type', async () => {
      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://cdn.example.com/download',
        caption: 'Ambiguous media',
        platforms: ['youtube'],
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('media_type is required');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('scopes account preflight by project_id and rejects account IDs outside that brand', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          accounts: [
            {
              id: 'vpn-twitter',
              platform: 'Twitter',
              status: 'active',
              effective_status: 'active',
              username: 'thevpnmatrix',
              created_at: '2027-06-01T00:00:00Z',
              project_id: 'vpn-project',
              expires_at: null,
              has_refresh_token: true,
            },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://example.com/post.png',
        caption: 'VPN Matrix post',
        platforms: ['twitter'],
        project_id: 'vpn-project',
        account_id: 'social-neuron-twitter',
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('social-neuron-twitter');
      expect(result.content[0].text).toContain('project_id vpn-project');
      expect(mockCallEdge).toHaveBeenCalledTimes(1);
      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({
          action: 'connected-accounts',
          projectId: 'vpn-project',
          project_id: 'vpn-project',
        }),
        expect.any(Object)
      );
    });

    it('fails closed when account inventory verification errors', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: 'inventory unavailable' });

      const result = await server.getHandler('schedule_post')!({
        media_url: 'https://example.com/post.png',
        caption: 'Do not route by guess',
        platforms: ['instagram'],
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Connected-account verification failed');
      expect(result.content[0].text).toContain('inventory unavailable');
      expect(mockCallEdge.mock.calls.some(call => call[0] === 'schedule-post')).toBe(false);
    });

    it.each([
      ['bare success object', { success: true }],
      ['missing boolean success', { scheduledAt: '2027-06-01T12:00:00Z', results: { YouTube: { success: true } } }],
      ['array results', { success: true, scheduledAt: '2027-06-01T12:00:00Z', results: [] }],
      [
        'blank scheduledAt',
        {
          success: true,
          scheduledAt: '   ',
          results: { Instagram: { success: true, jobId: 'pub-1', postId: 'post-1' } },
        },
      ],
      ['null platform entry', { success: true, scheduledAt: '2027-06-01T12:00:00Z', results: { YouTube: null } }],
      ['platform entry missing success', { success: true, scheduledAt: '2027-06-01T12:00:00Z', results: { YouTube: {} } }],
      [
        'wrong jobId type',
        { success: true, scheduledAt: '2027-06-01T12:00:00Z', results: { YouTube: { success: true, jobId: 123 } } },
      ],
      [
        'incomplete aiDisclosure',
        { success: true, scheduledAt: '2027-06-01T12:00:00Z', results: { YouTube: { success: true, aiDisclosure: {} } } },
      ],
      [
        'missing native_flag_value',
        {
          success: true,
          scheduledAt: '2027-06-01T12:00:00Z',
          results: {
            YouTube: {
              success: true,
              aiDisclosure: {
                platform_flags: {
                  platform: 'youtube',
                  native_flag_name: 'containsSyntheticMedia',
                  caption_disclosure_added: true,
                },
                c2pa_status: 'embedded',
              },
            },
          },
        },
      ],
      [
        'object native_flag_value',
        {
          success: true,
          scheduledAt: '2027-06-01T12:00:00Z',
          results: {
            YouTube: {
              success: true,
              aiDisclosure: {
                platform_flags: {
                  platform: 'youtube',
                  native_flag_name: 'containsSyntheticMedia',
                  native_flag_value: {},
                  caption_disclosure_added: true,
                },
                c2pa_status: 'embedded',
              },
            },
          },
        },
      ],
      [
        'string caption_disclosure_added',
        {
          success: true,
          scheduledAt: '2027-06-01T12:00:00Z',
          results: {
            YouTube: {
              success: true,
              aiDisclosure: {
                platform_flags: {
                  platform: 'youtube',
                  native_flag_name: null,
                  native_flag_value: null,
                  caption_disclosure_added: 'false',
                },
                c2pa_status: 'skipped',
              },
            },
          },
        },
      ],
      [
        'invalid caption_label_decision',
        {
          success: true,
          scheduledAt: '2027-06-01T12:00:00Z',
          results: {
            YouTube: {
              success: true,
              aiDisclosure: {
                platform_flags: {
                  platform: 'youtube',
                  native_flag_name: null,
                  native_flag_value: null,
                  caption_disclosure_added: false,
                  caption_label_decision: 'bogus',
                },
                c2pa_status: 'skipped',
              },
            },
          },
        },
      ],
      [
        'missing c2pa_status',
        {
          success: true,
          scheduledAt: '2027-06-01T12:00:00Z',
          results: {
            YouTube: {
              success: true,
              aiDisclosure: {
                platform_flags: {
                  platform: 'youtube',
                  native_flag_name: null,
                  native_flag_value: null,
                  caption_disclosure_added: false,
                },
              },
            },
          },
        },
      ],
      [
        'undefined native_flag_name',
        {
          success: true,
          scheduledAt: '2027-06-01T12:00:00Z',
          results: {
            YouTube: {
              success: true,
              aiDisclosure: {
                platform_flags: {
                  platform: 'youtube',
                  native_flag_value: null,
                  caption_disclosure_added: false,
                },
                c2pa_status: 'skipped',
              },
            },
          },
        },
      ],
    ])('returns upstream_error for incomplete schedule-post response (%s)', async (_label, payload) => {
      mockCallEdge
        .mockResolvedValueOnce({
          data: {
            accounts: [
              {
                id: 'acct-ig',
                platform: 'Instagram',
                project_id: '11111111-1111-4111-8111-111111111111',
                status: 'active',
              },
            ],
          },
          error: null,
        })
        .mockResolvedValueOnce({ data: payload, error: null });

      const result = await server.getHandler('schedule_post')!({
        media_url: 'https://example.com/post.png',
        caption: 'Incomplete upstream response',
        platforms: ['instagram'],
        project_id: '11111111-1111-4111-8111-111111111111',
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent?.error?.error_type).toBe('upstream_error');
      expect(result.content[0].text).toContain('upstream_error');
      expect(result.content[0].text).toContain('list_recent_posts');
      expect(result.content[0].text).not.toMatch(/\b(undefined|NaN)\b/);
    });

    it('renders clean unavailable ID note when a valid success receipt omits jobId and postId', async () => {
      mockCallEdge
        .mockResolvedValueOnce(mockPreflightAccounts(['YouTube']))
        .mockResolvedValueOnce({
          data: {
            success: true,
            scheduledAt: '2027-03-01T12:00:00Z',
            results: { YouTube: { success: true } },
          },
          error: null,
        });

      const result = await server.getHandler('schedule_post')!({
        media_url: 'https://example.com/v.mp4',
        caption: 'Cap',
        platforms: ['youtube'],
        auto_rehost: false,
      });

      expect(result.isError).toBe(false);
      expect(result.content[0].text).toContain('YouTube: OK (receipt IDs unavailable)');
      expect(result.content[0].text).not.toMatch(/\b(undefined|NaN)\b/);
    });

    it('preserves per-platform failures when success is false and scheduledAt is omitted', async () => {
      mockCallEdge
        .mockResolvedValueOnce(mockPreflightAccounts(['TikTok']))
        .mockResolvedValueOnce({
          data: {
            success: false,
            results: { TikTok: { success: false, error: 'Token expired' } },
          },
          error: null,
        });

      const result = await server.getHandler('schedule_post')!({
        media_url: 'https://example.com/v.mp4',
        caption: 'Cap',
        platforms: ['tiktok'],
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content[0].text).toContain('Scheduled for: not scheduled');
      expect(result.content[0].text).toContain('TikTok: FAILED - Token expired');
      expect(result.content[0].text).not.toMatch(/\b(undefined|NaN)\b/);
    });

    it('rejects unassigned accounts even when the backend returns them for a project query', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          accounts: [
            {
              id: 'unassigned-instagram',
              platform: 'Instagram',
              project_id: null,
              status: 'active',
            },
          ],
        },
        error: null,
      });

      const result = await server.getHandler('schedule_post')!({
        media_url: 'https://example.com/post.png',
        caption: 'Do not use an unassigned account',
        platforms: ['instagram'],
        account_id: 'unassigned-instagram',
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('not bound to project_id');
      expect(mockCallEdge.mock.calls.some(call => call[0] === 'schedule-post')).toBe(false);
    });

    it('rejects conflicting account_id and account_ids before any API call', async () => {
      const result = await server.getHandler('schedule_post')!({
        media_url: 'https://example.com/post.png',
        caption: 'Ambiguous route',
        platforms: ['instagram'],
        account_id: 'account-one',
        account_ids: { instagram: 'account-two' },
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('either account_id or account_ids');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('returns formatted success text with platform results', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['YouTube', 'TikTok']));
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          scheduledAt: '2027-03-01T12:00:00Z',
          results: {
            YouTube: { success: true, jobId: 'j1', postId: 'p1' },
            TikTok: { success: false, error: 'Token expired' },
          },
        },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://example.com/v.mp4',
        caption: 'Cap',
        platforms: ['youtube', 'tiktok'],
        auto_rehost: false,
      });

      const text = result.content[0].text;
      expect(text).toContain('Post scheduled successfully.');
      expect(text).toContain('YouTube: OK (jobId=j1, postId=p1)');
      expect(text).toContain('TikTok: FAILED - Token expired');
      expect(result.isError).toBe(false);
    });

    it('renders the per-platform AI-disclosure receipt when present', async () => {
      // Pilot feedback 2026-07-28: aiDisclosureAdded:false was read as "no
      // disclosure happened" — the receipt spells out where it actually went.
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['Instagram', 'YouTube']));
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          scheduledAt: '2027-03-01T12:00:00Z',
          results: {
            Instagram: {
              success: true,
              jobId: 'j1',
              postId: 'p1',
              aiDisclosureAdded: false,
              aiDisclosure: {
                schema_version: 1,
                policy_version: 'article50-2026-08-02-v1',
                is_ai_generated: true,
                source_class: 'trained_algorithmic_media',
                platform_flags: {
                  platform: 'instagram',
                  native_flag_name: 'isAiGenerated',
                  native_flag_value: true,
                  caption_disclosure_added: false,
                },
                c2pa_status: 'skipped',
                signer_identity: null,
                validation_result: 'not_run',
                failure_reason: 'no_embedding_path',
              },
            },
            YouTube: {
              success: true,
              jobId: 'j2',
              postId: 'p2',
              aiDisclosure: {
                schema_version: 1,
                policy_version: 'article50-2026-08-02-v1',
                is_ai_generated: true,
                source_class: 'trained_algorithmic_media',
                platform_flags: {
                  platform: 'youtube',
                  native_flag_name: 'containsSyntheticMedia',
                  native_flag_value: null,
                  caption_disclosure_added: true,
                },
                c2pa_status: 'embedded',
                signer_identity: null,
                validation_result: 'not_run',
                failure_reason: null,
              },
            },
          },
        },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://example.com/v.mp4',
        caption: 'Cap',
        platforms: ['instagram', 'youtube'],
        auto_rehost: false,
      });

      const text = result.content[0].text;
      expect(text).toContain('AI disclosure: native flag isAiGenerated=true');
      expect(text).toContain('caption label not appended');
      expect(text).toContain('native flag containsSyntheticMedia=not transmitted');
      expect(text).toContain('caption label appended');
      expect(text).toContain('c2pa=embedded');
      expect(result.isError).toBe(false);
    });

    it('renders delegated-to-user as an in-app TikTok toggle, not a missing caption', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['TikTok']));
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          scheduledAt: '2027-03-01T12:00:00Z',
          results: {
            TikTok: {
              success: true,
              jobId: 'j-tt',
              postId: 'p-tt',
              aiDisclosureAdded: false,
              aiDisclosure: {
                schema_version: 1,
                policy_version: 'article50-2026-08-02-v1',
                is_ai_generated: true,
                source_class: 'trained_algorithmic_media',
                platform_flags: {
                  platform: 'tiktok',
                  native_flag_name: null,
                  native_flag_value: null,
                  caption_disclosure_added: false,
                  caption_label_decision: 'delegated-to-user',
                },
                c2pa_status: 'skipped',
                signer_identity: null,
                validation_result: 'not_run',
                failure_reason: 'inbox_no_caption',
              },
            },
          },
        },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://example.com/v.mp4',
        caption: 'Cap',
        platforms: ['tiktok'],
        auto_rehost: false,
      });

      const text = result.content[0].text;
      expect(text).toContain('caption/AI label NOT sent');
      expect(text).toContain('TikTok inbox mode carries neither');
      expect(text).toContain('AI-generated content');
      expect(text).not.toContain(
        'caption label not appended (already present, opted out, or covered by the native flag)'
      );
      expect(result.isError).toBe(false);
    });

    it('passes the disclosure receipt through structured and json consumers', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['TikTok']));
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          scheduledAt: '2027-03-01T12:00:00Z',
          results: {
            TikTok: {
              success: true,
              jobId: 'j-tt',
              postId: 'p-tt',
              aiDisclosureAdded: false,
              aiDisclosure: {
                schema_version: 1,
                policy_version: 'article50-2026-08-02-v1',
                is_ai_generated: true,
                source_class: 'trained_algorithmic_media',
                platform_flags: {
                  platform: 'tiktok',
                  native_flag_name: null,
                  native_flag_value: null,
                  caption_disclosure_added: false,
                  caption_label_decision: 'delegated-to-user',
                },
                c2pa_status: 'skipped',
                signer_identity: null,
                validation_result: 'not_run',
                failure_reason: 'inbox_no_caption',
              },
            },
          },
        },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://example.com/v.mp4',
        caption: 'Cap',
        platforms: ['tiktok'],
        auto_rehost: false,
        response_format: 'json',
      });

      const receipt = (result.structuredContent as { data?: { results?: Record<string, any> } })
        ?.data?.results?.TikTok?.aiDisclosure;
      expect(receipt?.platform_flags?.caption_label_decision).toBe('delegated-to-user');
      const parsed = JSON.parse(result.content[0].text) as {
        data?: { results?: Record<string, any> };
      };
      expect(
        parsed.data?.results?.TikTok?.aiDisclosure?.platform_flags?.caption_label_decision
      ).toBe('delegated-to-user');
      expect(result.content[0].text).toContain('aiDisclosure');
      expect(result.isError).toBe(false);
    });

    it('returns isError true on edge function failure', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['YouTube']));
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Network timeout',
      });

      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://example.com/v.mp4',
        caption: 'Cap',
        platforms: ['youtube'],
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Failed to schedule post');
      expect(result.content[0].text).toContain('Network timeout');
    });

    // Phase 5 (2026-07-18): TikTok compliance parity. The schedule-post EF gate
    // rejects a TikTok post with no privacy_status and no use_inbox via a
    // structured 400 { code, error }. callEdgeFunction surfaces "CODE: message";
    // the tool must relay it as a clean tool error (isError), NOT throw a 500 or
    // collapse it into a generic failure — so the agent can self-correct.
    it('surfaces the TikTok privacy-required compliance error as a structured tool error', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['TikTok']));
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error:
          'TIKTOK_PRIVACY_LEVEL_REQUIRED: TikTok requires a privacy level to be selected. Please choose a privacy level before posting.',
      });

      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://example.com/v.mp4',
        caption: 'Cap',
        platforms: ['tiktok'],
        platform_metadata: { tiktok: { is_ai_generated: true } },
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('TIKTOK_PRIVACY_LEVEL_REQUIRED');
      expect(result.content[0].text).toContain('Failed to schedule post');
    });

    it('surfaces the TikTok branded/SELF_ONLY conflict compliance error', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['TikTok']));
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error:
          'TIKTOK_BRANDED_SELF_ONLY_CONFLICT: Branded content visibility cannot be set to private on TikTok. Please select a different privacy level.',
      });

      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://example.com/v.mp4',
        caption: 'Cap',
        platforms: ['tiktok'],
        platform_metadata: {
          tiktok: { privacy_status: 'SELF_ONLY', brand_content: true, use_inbox: false },
        },
        auto_rehost: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('TIKTOK_BRANDED_SELF_ONLY_CONFLICT');
    });

    it('returns JSON envelope when response_format=json', async () => {
      mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['YouTube']));
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          scheduledAt: '2027-03-01T12:00:00Z',
          results: { YouTube: { success: true } },
        },
        error: null,
      });

      const handler = server.getHandler('schedule_post')!;
      const result = await handler({
        media_url: 'https://example.com/v.mp4',
        caption: 'Cap',
        platforms: ['youtube'],
        response_format: 'json',
        auto_rehost: false,
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBe(MCP_VERSION);
      expect(parsed.data.success).toBe(true);
    });

    // =======================================================================
    // auto_rehost (URL -> R2 persistence)
    // =======================================================================
    describe('auto_rehost', () => {
      it('rehosts external media_url via upload-to-r2 before posting', async () => {
        mockCallEdge
          .mockResolvedValueOnce({
            data: {
              success: true,
              url: 'https://r2-signed.example.com/org_1/user_1/rehosted.png?X-Amz-Signature=abc',
              key: 'org_1/user_1/images/2026-04-21/rehosted.png',
              size: 512000,
              contentType: 'image/png',
            },
            error: null,
          })
          .mockResolvedValueOnce(mockPreflightAccounts(['YouTube']))
          .mockResolvedValueOnce({
            data: {
              success: true,
              scheduledAt: '2027-04-21T14:00:00Z',
              results: { YouTube: { success: true, jobId: 'j1', postId: 'p1' } },
            },
            error: null,
          });

        const handler = server.getHandler('schedule_post')!;
        const result = await handler({
          media_url: 'https://replicate.delivery/xyz/ephemeral.png',
          caption: 'hi',
          platforms: ['youtube'],
        });

        expect(result.isError).toBe(false);
        expect(mockCallEdge).toHaveBeenNthCalledWith(
          1,
          'upload-to-r2',
          expect.objectContaining({ url: 'https://replicate.delivery/xyz/ephemeral.png' }),
          expect.any(Object)
        );
        const scheduleCall = mockCallEdge.mock.calls.find(c => c[0] === 'schedule-post');
        expect(scheduleCall).toBeDefined();
        expect(scheduleCall![1]).toEqual(
          expect.objectContaining({
            mediaUrl: 'https://r2-signed.example.com/org_1/user_1/rehosted.png?X-Amz-Signature=abc',
          })
        );
      });

      it('does not trust an X-Amz-Signature query parameter as R2 provenance', async () => {
        mockCallEdge
          .mockResolvedValueOnce({
            data: {
              success: true,
              url: 'https://r2-signed.example.com/org_1/user_1/rehosted.png?X-Amz-Signature=server',
              key: 'org_1/user_1/images/2026-04-21/rehosted.png',
              size: 512000,
              contentType: 'image/png',
            },
            error: null,
          })
          .mockResolvedValueOnce(mockPreflightAccounts(['YouTube']))
          .mockResolvedValueOnce({
            data: {
              success: true,
              scheduledAt: '2027-04-21T14:00:00Z',
              results: { YouTube: { success: true } },
            },
            error: null,
          });

        const handler = server.getHandler('schedule_post')!;
        const result = await handler({
          media_url: 'https://r2.example.com/key.png?X-Amz-Signature=deadbeef',
          caption: 'hi',
          platforms: ['youtube'],
        });

        expect(result.isError).toBe(false);
        expect(mockCallEdge.mock.calls.some(c => c[0] === 'upload-to-r2')).toBe(true);
        const scheduleCall = mockCallEdge.mock.calls.find(c => c[0] === 'schedule-post');
        expect(scheduleCall?.[1]).toEqual(
          expect.objectContaining({
            mediaUrl:
              'https://r2-signed.example.com/org_1/user_1/rehosted.png?X-Amz-Signature=server',
          })
        );
      });

      it('skips rehost entirely when auto_rehost=false', async () => {
        mockCallEdge
          .mockResolvedValueOnce(mockPreflightAccounts(['YouTube']))
          .mockResolvedValueOnce({
            data: {
              success: true,
              scheduledAt: '2027-04-21T14:00:00Z',
              results: { YouTube: { success: true } },
            },
            error: null,
          });

        const handler = server.getHandler('schedule_post')!;
        await handler({
          media_url: 'https://replicate.delivery/xyz/ephemeral.png',
          caption: 'hi',
          platforms: ['youtube'],
          auto_rehost: false,
        });

        expect(mockCallEdge.mock.calls.some(c => c[0] === 'upload-to-r2')).toBe(false);
      });

      it('rejects media_url that fails the SSRF guard (localhost)', async () => {
        const handler = server.getHandler('schedule_post')!;
        const result = await handler({
          media_url: 'http://localhost:8080/steal.png',
          caption: 'hi',
          platforms: ['youtube'],
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('Failed to persist media URL');
        expect(mockCallEdge).not.toHaveBeenCalled();
      });

      it('rejects media_url pointing at the AWS metadata endpoint', async () => {
        const handler = server.getHandler('schedule_post')!;
        const result = await handler({
          media_url: 'http://169.254.169.254/latest/meta-data/',
          caption: 'hi',
          platforms: ['youtube'],
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('Failed to persist media URL');
        expect(mockCallEdge).not.toHaveBeenCalled();
      });

      it('rejects SSRF attempt disguised with X-Amz-Signature query param', async () => {
        // Regression: the isAlreadyR2Signed() short-circuit previously fired
        // BEFORE the SSRF check, so an attacker could append ?X-Amz-Signature=x
        // to an internal URL and slip past both the check and the rehost.
        const handler = server.getHandler('schedule_post')!;
        const result = await handler({
          media_url: 'http://169.254.169.254/latest/meta-data/?X-Amz-Signature=forged',
          caption: 'hi',
          platforms: ['youtube'],
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('Failed to persist media URL');
        // Critical: the spoofed URL must NOT be forwarded to schedule-post.
        expect(mockCallEdge).not.toHaveBeenCalled();
      });

      it('rejects non-https protocols (data:, file:, ftp:)', async () => {
        const handler = server.getHandler('schedule_post')!;
        for (const badUrl of [
          'file:///etc/passwd',
          'ftp://example.com/a.png',
          'data:image/png;base64,AAAA',
        ]) {
          mockCallEdge.mockClear();
          const result = await handler({
            media_url: badUrl,
            caption: 'hi',
            platforms: ['youtube'],
          });
          expect(result.isError).toBe(true);
          expect(mockCallEdge).not.toHaveBeenCalled();
        }
      });

      it('surfaces a useful error when the rehost EF fails', async () => {
        mockCallEdge.mockResolvedValueOnce({
          data: null,
          error: 'R2 quota exceeded',
        });

        const handler = server.getHandler('schedule_post')!;
        const result = await handler({
          media_url: 'https://replicate.delivery/xyz/ephemeral.png',
          caption: 'hi',
          platforms: ['youtube'],
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('Failed to persist media URL');
        expect(result.content[0].text).toContain('R2 quota exceeded');
        expect(result.content[0].text).toContain('upload_media');
      });

      it('rehosts every URL in media_urls for carousels', async () => {
        // 3 rehost calls, then preflight, then schedule-post
        for (let i = 0; i < 3; i++) {
          mockCallEdge.mockResolvedValueOnce({
            data: {
              success: true,
              url: `https://r2-signed.example.com/k${i}.png?X-Amz-Signature=s${i}`,
              key: `org_1/user_1/images/2026-04-21/k${i}.png`,
              size: 1000,
              contentType: 'image/png',
            },
            error: null,
          });
        }
        mockCallEdge.mockResolvedValueOnce(mockPreflightAccounts(['Instagram']));
        mockCallEdge.mockResolvedValueOnce({
          data: {
            success: true,
            scheduledAt: '2027-04-21T14:00:00Z',
            results: { Instagram: { success: true } },
          },
          error: null,
        });

        const handler = server.getHandler('schedule_post')!;
        const result = await handler({
          media_urls: [
            'https://replicate.delivery/a.png',
            'https://replicate.delivery/b.png',
            'https://replicate.delivery/c.png',
          ],
          caption: 'carousel',
          platforms: ['instagram'],
          media_type: 'CAROUSEL_ALBUM',
        });

        expect(result.isError).toBe(false);
        // Exactly 3 upload-to-r2 calls
        const uploads = mockCallEdge.mock.calls.filter(c => c[0] === 'upload-to-r2');
        expect(uploads).toHaveLength(3);
        const scheduleCall = mockCallEdge.mock.calls.find(c => c[0] === 'schedule-post');
        expect(scheduleCall).toBeDefined();
        const schedBody = scheduleCall![1] as { mediaUrls: string[] };
        expect(schedBody.mediaUrls).toHaveLength(3);
        schedBody.mediaUrls.forEach((u: string) => {
          expect(u).toContain('X-Amz-Signature');
        });
      });

      it('rehosts a raw (non-R2) result_url returned by a kie.ai job_id', async () => {
        // kie.ai job that returned an ephemeral CDN URL rather than an R2 key
        mockCallEdge
          .mockResolvedValueOnce({
            data: {
              success: true,
              job: {
                result_url: 'https://tempfile.kie.ai/abc/generated.mp4',
                status: 'completed',
              },
            },
            error: null,
          })
          .mockResolvedValueOnce({
            data: {
              success: true,
              url: 'https://r2-signed.example.com/k.mp4?X-Amz-Signature=sig',
              key: 'org_1/user_1/videos/2026-04-21/k.mp4',
              size: 2_000_000,
              contentType: 'video/mp4',
            },
            error: null,
          })
          .mockResolvedValueOnce(mockPreflightAccounts(['YouTube']))
          .mockResolvedValueOnce({
            data: {
              success: true,
              scheduledAt: '2027-04-21T14:00:00Z',
              results: { YouTube: { success: true, jobId: 'j1', postId: 'p1' } },
            },
            error: null,
          });

        const handler = server.getHandler('schedule_post')!;
        const result = await handler({
          job_id: 'kie-job-123',
          caption: 'ai-made',
          platforms: ['youtube'],
        });

        expect(result.isError).toBe(false);
        const callNames = mockCallEdge.mock.calls.map(c => c[0]);
        expect(callNames[0]).toBe('mcp-data'); // job-status lookup
        expect(callNames[1]).toBe('upload-to-r2'); // rehost
        const uploadCall = mockCallEdge.mock.calls[1];
        expect(uploadCall[1]).toEqual(
          expect.objectContaining({ url: 'https://tempfile.kie.ai/abc/generated.mp4' })
        );
        const scheduleCall = mockCallEdge.mock.calls.find(c => c[0] === 'schedule-post');
        expect(scheduleCall).toBeDefined();
        expect(scheduleCall![1]).toEqual(
          expect.objectContaining({
            mediaUrl: 'https://r2-signed.example.com/k.mp4?X-Amz-Signature=sig',
          })
        );
      });

      it('does not rehost a kie.ai job_id that already resolved to an R2 key', async () => {
        // R2 key path: mcp-data returns r2_key (no http prefix) -> signR2Key ->
        // already R2-signed -> no rehost needed.
        mockCallEdge
          .mockResolvedValueOnce({
            data: {
              success: true,
              job: {
                result_url: 'org_1/user_1/videos/2026-04-21/k.mp4',
                status: 'completed',
              },
            },
            error: null,
          })
          .mockResolvedValueOnce({
            data: { signedUrl: 'https://r2.example.com/k.mp4?X-Amz-Signature=sig' },
            error: null,
          })
          .mockResolvedValueOnce(mockPreflightAccounts(['YouTube']))
          .mockResolvedValueOnce({
            data: {
              success: true,
              scheduledAt: '2027-04-21T14:00:00Z',
              results: { YouTube: { success: true } },
            },
            error: null,
          });

        const handler = server.getHandler('schedule_post')!;
        const result = await handler({
          job_id: 'kie-job-456',
          caption: 'from-r2',
          platforms: ['youtube'],
        });

        expect(result.isError).toBe(false);
        // No upload-to-r2 call
        expect(mockCallEdge.mock.calls.some(c => c[0] === 'upload-to-r2')).toBe(false);
      });

      it('does not rehost when r2_key is already provided', async () => {
        mockCallEdge
          .mockResolvedValueOnce({
            data: { signedUrl: 'https://r2.example.com/object?X-Amz-Signature=sig' },
            error: null,
          })
          .mockResolvedValueOnce(mockPreflightAccounts(['YouTube']))
          .mockResolvedValueOnce({
            data: {
              success: true,
              scheduledAt: '2027-04-21T14:00:00Z',
              results: { YouTube: { success: true } },
            },
            error: null,
          });

        const handler = server.getHandler('schedule_post')!;
        const result = await handler({
          r2_key: 'org_1/user_1/images/2026-04-21/k.png',
          caption: 'hi',
          platforms: ['youtube'],
        });

        expect(result.isError).toBe(false);
        expect(mockCallEdge.mock.calls.some(c => c[0] === 'upload-to-r2')).toBe(false);
        expect(mockCallEdge.mock.calls[0][0]).toBe('get-signed-url');
        expect(mockCallEdge).toHaveBeenLastCalledWith(
          'schedule-post',
          expect.objectContaining({ mediaType: 'IMAGE' }),
          { timeoutMs: 30_000 }
        );
      });
    });
  });

  // =========================================================================
  // list_connected_accounts
  // =========================================================================
  describe('list_connected_accounts', () => {
    it('calls mcp-data EF with connected-accounts action', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [
            {
              id: 'a1',
              platform: 'YouTube',
              project_id: '11111111-1111-4111-8111-111111111111',
              status: 'active',
              username: 'mychan',
              created_at: '2027-01-10T00:00:00Z',
            },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('list_connected_accounts')!;
      await handler({});

      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({ action: 'connected-accounts' })
      );
    });

    it('surfaces the bridge rail + upgrade nudge without any disconnect language', async () => {
      // 2026-08-04: bridge (Composio) IG accounts can upgrade to native by
      // reconnecting. The nudge must make clear the bridge keeps working —
      // live accounts are never disconnected by the migration.
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [
            {
              id: 'a1',
              platform: 'Instagram',
              project_id: '11111111-1111-4111-8111-111111111111',
              status: 'active',
              username: 'bridgeacct',
              created_at: '2027-01-10T00:00:00Z',
              connection_rail: 'bridge',
              upgrade_available: true,
            },
            {
              id: 'a2',
              platform: 'YouTube',
              project_id: '11111111-1111-4111-8111-111111111111',
              status: 'active',
              username: 'nativechan',
              created_at: '2027-01-10T00:00:00Z',
              connection_rail: 'native',
              upgrade_available: false,
            },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('list_connected_accounts')!;
      const result = await handler({});
      const text = result.content[0].text;
      expect(text).toContain('rail=bridge — reconnect to upgrade to the native rail');
      expect(text).toContain('the bridge keeps working until then');
      // Native rows carry no rail note.
      expect(text).not.toContain('nativechan | id=a2 | rail');
      // Structured content passes the fields through for programmatic callers.
      const accounts = (result.structuredContent as any)?.data?.accounts ?? [];
      expect(accounts[0].connection_rail).toBe('bridge');
      expect(accounts[0].upgrade_available).toBe(true);
      expect(accounts[1].connection_rail).toBe('native');
    });

    it('keeps connection_rail and upgrade_available in the json text consumer', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [
            {
              id: 'a1',
              platform: 'Instagram',
              project_id: '11111111-1111-4111-8111-111111111111',
              status: 'active',
              username: 'bridgeacct',
              created_at: '2027-01-10T00:00:00Z',
              connection_rail: 'bridge',
              upgrade_available: true,
            },
          ],
        },
        error: null,
      });

      const result = await server.getHandler('list_connected_accounts')!({
        response_format: 'json',
      });
      const parsed = JSON.parse(result.content[0].text) as {
        data?: { accounts?: Array<Record<string, unknown>> };
      };
      expect(parsed.data?.accounts?.[0]?.connection_rail).toBe('bridge');
      expect(parsed.data?.accounts?.[0]?.upgrade_available).toBe(true);
      expect(result.content[0].text).toContain('"connection_rail": "bridge"');
      expect(result.content[0].text).toContain('"upgrade_available": true');
    });

    it('does not invent connection_rail when the backend omits it', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [
            {
              id: 'a1',
              platform: 'YouTube',
              project_id: '11111111-1111-4111-8111-111111111111',
              status: 'active',
              username: 'nativechan',
              created_at: '2027-01-10T00:00:00Z',
            },
          ],
        },
        error: null,
      });

      const result = await server.getHandler('list_connected_accounts')!({
        response_format: 'json',
      });
      const parsed = JSON.parse(result.content[0].text) as {
        data?: { accounts?: Array<Record<string, unknown>> };
      };
      expect(parsed.data?.accounts?.[0]).not.toHaveProperty('connection_rail');
      expect(parsed.data?.accounts?.[0]).not.toHaveProperty('upgrade_available');
    });

    it('returns lowercase platform names in output', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [
            {
              id: 'a1',
              platform: 'YouTube',
              project_id: '11111111-1111-4111-8111-111111111111',
              status: 'active',
              username: 'mychannel',
              created_at: '2027-01-15T10:00:00Z',
            },
            {
              id: 'a2',
              platform: 'TikTok',
              project_id: '11111111-1111-4111-8111-111111111111',
              status: 'active',
              username: 'tikuser',
              created_at: '2027-02-01T08:00:00Z',
            },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('list_connected_accounts')!;
      const result = await handler({});

      const text = result.content[0].text;
      expect(text).toContain('2 connected account(s)');
      expect(text).toContain('youtube: mychannel');
      expect(text).toContain('tiktok: tikuser');
    });

    it('passes project_id and includes account routing fields in text output', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [
            {
              id: 'vpn-x',
              platform: 'Twitter',
              status: 'active',
              effective_status: 'active',
              username: 'thevpnmatrix',
              created_at: '2027-06-01T00:00:00Z',
              project_id: 'vpn-project',
              expires_at: null,
              has_refresh_token: true,
            },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('list_connected_accounts')!;
      const result = await handler({ project_id: 'vpn-project' });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({
          action: 'connected-accounts',
          projectId: 'vpn-project',
          project_id: 'vpn-project',
        })
      );
      const text = result.content[0].text;
      expect(text).toContain('1 connected account(s) for project vpn-project');
      expect(text).toContain('twitter: thevpnmatrix');
      expect(text).toContain('id=vpn-x');
      expect(text).toContain('project_id=vpn-project');
    });

    it('returns "No connected accounts" message when empty', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, accounts: [] },
        error: null,
      });

      const handler = server.getHandler('list_connected_accounts')!;
      const result = await handler({});

      expect(result.content[0].text).toContain('No connected social media accounts found');
      expect(result.isError).toBeUndefined();
    });

    it('returns isError true on EF error', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Service temporarily unavailable',
      });

      const handler = server.getHandler('list_connected_accounts')!;
      const result = await handler({});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Failed to list connected accounts');
    });

    it('allowlists public fields instead of relaying OAuth secrets or new backend fields', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [
            {
              id: 'a-secret-test',
              platform: 'Instagram',
              project_id: '11111111-1111-4111-8111-111111111111',
              status: 'active',
              username: 'brand',
              created_at: '2027-07-14T00:00:00Z',
              access_token: 'must-not-leak',
              refresh_token: 'must-not-leak-either',
              provider_diagnostics: { raw: true },
            },
          ],
        },
        error: null,
      });

      const result = await server.getHandler('list_connected_accounts')!({
        response_format: 'json',
      });
      const text = result.content[0].text;
      expect(text).toContain('a-secret-test');
      expect(text).not.toContain('must-not-leak');
      expect(text).not.toContain('provider_diagnostics');
      expect(result.structuredContent).toBeDefined();
    });
  });

  // =========================================================================
  // list_recent_posts
  // =========================================================================
  describe('list_recent_posts', () => {
    it('calls mcp-data EF with recent-posts action', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          posts: [
            {
              id: 'p1',
              platform: 'YouTube',
              status: 'published',
              title: 'My Video',
              external_post_id: 'yt-123',
              published_at: '2027-02-08T12:00:00Z',
              scheduled_at: null,
              created_at: '2027-02-07T10:00:00Z',
            },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('list_recent_posts')!;
      await handler({ days: 14 });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({
          action: 'recent-posts',
          days: 14,
          project_id: '11111111-1111-4111-8111-111111111111',
        })
      );
    });

    it('passes platform filter to mcp-data', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: { success: true, posts: [] }, error: null });

      const handler = server.getHandler('list_recent_posts')!;
      await handler({ platform: 'instagram' });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({ platform: 'instagram' })
      );
    });

    it('maps status values to correct icons', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          posts: [
            {
              id: '1',
              platform: 'YouTube',
              status: 'published',
              title: 'Published Video',
              external_post_id: null,
              published_at: '2027-02-10T00:00:00Z',
              scheduled_at: null,
              created_at: '2027-02-09T00:00:00Z',
            },
            {
              id: '2',
              platform: 'Instagram',
              status: 'scheduled',
              title: 'Scheduled Post',
              external_post_id: null,
              published_at: null,
              scheduled_at: '2027-02-15T09:00:00Z',
              created_at: '2027-02-09T00:00:00Z',
            },
            {
              id: '3',
              platform: 'TikTok',
              status: 'draft',
              title: 'Draft Clip',
              external_post_id: null,
              published_at: null,
              scheduled_at: null,
              created_at: '2027-02-08T00:00:00Z',
            },
            {
              id: '4',
              platform: 'Twitter',
              status: 'failed',
              title: 'Failed Tweet',
              external_post_id: null,
              published_at: null,
              scheduled_at: null,
              created_at: '2027-02-08T00:00:00Z',
            },
          ],
        },
        error: null,
      });

      const handler = server.getHandler('list_recent_posts')!;
      const result = await handler({});

      const text = result.content[0].text;
      expect(text).toContain('[OK] [YouTube] Published Video');
      expect(text).toContain('[SCHEDULED] [Instagram] Scheduled Post');
      expect(text).toContain('[DRAFT] [TikTok] Draft Clip');
      expect(text).toContain('[FAILED] [Twitter] Failed Tweet');
    });

    it('surfaces a failed or truncated Instagram first comment (#4524)', async () => {
      const row = {
        platform: 'instagram',
        status: 'published',
        external_post_id: null,
        published_at: '2027-02-10T00:00:00Z',
        scheduled_at: null,
        created_at: '2027-02-09T00:00:00Z',
      };
      const posts = [
        {
          ...row,
          id: 'a',
          title: 'Failed Comment',
          first_comment_status: 'failed',
          first_comment_error_code: 'rate_limited',
        },
        { ...row, id: 'b', title: 'Cut Comment', first_comment_status: 'truncated' },
        { ...row, id: 'c', title: 'Fine Comment', first_comment_status: 'posted' },
        {
          ...row,
          id: 'd',
          title: 'Odd Values',
          first_comment_status: 'bogus',
          first_comment_error_code: 'raw provider text',
        },
      ];
      mockCallEdge.mockResolvedValueOnce({ data: { success: true, posts }, error: null });
      const handler = server.getHandler('list_recent_posts')!;
      const text = (await handler({})).content[0].text as string;
      expect(text).toContain('Failed Comment (2027-02-10) | first comment failed (rate_limited)');
      expect(text).toContain('Cut Comment (2027-02-10) | first comment truncated');
      expect(text).not.toMatch(/Fine Comment.*first comment/);
      expect(text).not.toMatch(/Odd Values.*first comment/);
      expect(text).not.toContain('raw provider text');

      mockCallEdge.mockResolvedValueOnce({ data: { success: true, posts }, error: null });
      const json = await handler({ response_format: 'json' });
      const out = json.structuredContent.data.posts;
      expect(out[0]).toMatchObject({
        first_comment_status: 'failed',
        first_comment_error_code: 'rate_limited',
      });
      expect(out[1].first_comment_status).toBe('truncated');
      expect(out[1]).not.toHaveProperty('first_comment_error_code');
      expect(out[2].first_comment_status).toBe('posted');
      expect(out[3]).not.toHaveProperty('first_comment_status');
      expect(out[3]).not.toHaveProperty('first_comment_error_code');
    });

    describe('unknown publish outcome', () => {
      const base = {
        platform: 'tiktok',
        external_post_id: null,
        published_at: null,
        scheduled_at: null,
        created_at: '2027-02-09T00:00:00Z',
      };
      const run = async (posts: unknown[], args: Record<string, unknown> = {}) => {
        mockCallEdge.mockResolvedValueOnce({ data: { success: true, posts }, error: null });
        return server.getHandler('list_recent_posts')!(args);
      };

      it('reports a failed post with an ambiguous_publish reason as outcome unknown', async () => {
        const posts = [
          {
            ...base,
            id: 'u1',
            status: 'failed',
            title: 'Sample A',
            failure_reason: 'ambiguous_publish: platform did not confirm',
          },
        ];
        const json = await run(posts, { response_format: 'json' });
        expect(json.structuredContent.data.posts[0]).toMatchObject({
          status: 'failed',
          outcome: 'unknown',
          may_be_live: true,
        });
        const text = (await run(posts)).content[0].text as string;
        expect(text).toContain('[FAILED] [tiktok] Sample A');
        expect(text).toContain('may already be live on tiktok');
        expect(text).toMatch(/check tiktok before posting the same content again/i);
        expect(text).toMatch(/only resend if the user confirms it is not there/i);
      });

      it('reads the reason from metadata.error when failure_reason is absent', async () => {
        const json = await run(
          [
            {
              ...base,
              id: 'u2',
              status: 'failed',
              title: 'B',
              metadata: { error: 'ambiguous_publish: x' },
            },
          ],
          { response_format: 'json' }
        );
        expect(json.structuredContent.data.posts[0]).toMatchObject({
          outcome: 'unknown',
          may_be_live: true,
        });
      });

      it('accepts an Error: or [tag] prefix, any case, and surrounding whitespace', async () => {
        const reasons = [
          'Error: ambiguous_publish: x',
          '  [publish] AMBIGUOUS_PUBLISH: x',
          '[worker] Error: ambiguous_publish: x',
        ];
        const posts = reasons.map((failure_reason, i) => ({
          ...base,
          id: `p${i}`,
          status: 'failed',
          title: `T${i}`,
          failure_reason,
        }));
        const json = await run(posts, { response_format: 'json' });
        for (const post of json.structuredContent.data.posts) {
          expect(post.outcome).toBe('unknown');
        }
      });

      it('leaves an ordinary failure that mentions the word mid-sentence unchanged', async () => {
        const posts = [
          {
            ...base,
            id: 'o1',
            status: 'failed',
            title: 'Plain failure',
            failure_reason: 'upload rejected, see note about ambiguous_publish: later',
          },
        ];
        const json = await run(posts, { response_format: 'json' });
        const post = json.structuredContent.data.posts[0];
        expect(post).not.toHaveProperty('outcome');
        expect(post).not.toHaveProperty('may_be_live');
        const text = (await run(posts)).content[0].text as string;
        expect(text).not.toMatch(/may already be live/i);
      });

      it('leaves a published post unchanged even if a stale reason is attached', async () => {
        const posts = [
          {
            ...base,
            id: 'ok1',
            status: 'published',
            title: 'Fine',
            published_at: '2027-02-10T00:00:00Z',
            failure_reason: 'ambiguous_publish: x',
          },
        ];
        const json = await run(posts, { response_format: 'json' });
        expect(json.structuredContent.data.posts[0]).not.toHaveProperty('outcome');
        const text = (await run(posts)).content[0].text as string;
        expect(text).toContain('[OK] [tiktok] Fine');
        expect(text).not.toMatch(/may already be live/i);
      });

      it('honours a marker the server already computed', async () => {
        const json = await run(
          [
            {
              ...base,
              id: 's1',
              status: 'failed',
              title: 'S',
              outcome: 'unknown',
              may_be_live: true,
            },
          ],
          { response_format: 'json' }
        );
        expect(json.structuredContent.data.posts[0]).toMatchObject({
          outcome: 'unknown',
          may_be_live: true,
        });
      });

      it('ignores a server marker on a post that is not failed or is malformed', async () => {
        const json = await run(
          [
            {
              ...base,
              id: 's2',
              status: 'published',
              title: 'P',
              outcome: 'unknown',
              may_be_live: true,
            },
            {
              ...base,
              id: 's3',
              status: 'failed',
              title: 'Q',
              outcome: 'other',
              may_be_live: true,
            },
          ],
          { response_format: 'json' }
        );
        for (const post of json.structuredContent.data.posts) {
          expect(post).not.toHaveProperty('outcome');
        }
      });

      it('never relays the raw failure reason', async () => {
        const json = await run(
          [
            {
              ...base,
              id: 'r1',
              status: 'failed',
              title: 'R',
              failure_reason: 'ambiguous_publish: internal-detail-xyz',
            },
          ],
          { response_format: 'json' }
        );
        expect(JSON.stringify(json)).not.toContain('internal-detail-xyz');
      });
    });

    it('returns empty message with correct lookback days', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: { success: true, posts: [] }, error: null });

      const handler = server.getHandler('list_recent_posts')!;
      const result = await handler({ days: 30, platform: 'linkedin', status: 'published' });

      const text = result.content[0].text;
      expect(text).toContain('No posts found in the last 30 days');
      expect(text).toContain('on linkedin');
      expect(text).toContain('with status "published"');
      expect(result.isError).toBeUndefined();
    });

    it('allowlists post fields and drops captions, tenant ids, and backend metadata', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          posts: [
            {
              id: 'post-public',
              platform: 'instagram',
              status: 'scheduled',
              title: 'Public title',
              external_post_id: null,
              published_at: null,
              scheduled_at: '2099-07-14T12:00:00Z',
              created_at: '2027-07-14T00:00:00Z',
              caption: 'private caption not requested',
              user_id: 'private-user-id',
              metadata: { provider_task_id: 'private-provider-id' },
            },
          ],
        },
        error: null,
      });

      const result = await server.getHandler('list_recent_posts')!({ response_format: 'json' });
      const text = result.content[0].text;
      expect(text).toContain('post-public');
      expect(text).not.toContain('private caption');
      expect(text).not.toContain('private-user-id');
      expect(text).not.toContain('private-provider-id');
    });
  });

  describe('reschedule_post', () => {
    it('calls the atomic project-scoped backend action with optimistic concurrency', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          post_id: '22222222-2222-4222-8222-222222222222',
          project_id: '11111111-1111-4111-8111-111111111111',
          previous_scheduled_at: '2099-07-14T12:00:00.000Z',
          scheduled_at: '2099-07-15T12:00:00.000Z',
        },
        error: null,
      });

      const result = await server.getHandler('reschedule_post')!({
        post_id: '22222222-2222-4222-8222-222222222222',
        project_id: '11111111-1111-4111-8111-111111111111',
        scheduled_at: '2099-07-15T12:00:00Z',
        expected_scheduled_at: '2099-07-14T12:00:00Z',
        response_format: 'json',
      });

      expect(result.isError).toBeUndefined();
      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({
          action: 'reschedule-scheduled-post',
          post_id: '22222222-2222-4222-8222-222222222222',
          project_id: '11111111-1111-4111-8111-111111111111',
          scheduled_at: '2099-07-15T12:00:00.000Z',
          expected_scheduled_at: '2099-07-14T12:00:00.000Z',
        })
      );
    });

    it('reports stale-calendar conflicts without exposing backend details', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: false,
          error: 'schedule_conflict',
          current_scheduled_at: '2099-07-16T09:00:00Z',
          internal_sql: 'must-not-leak',
        },
        error: null,
      });
      const result = await server.getHandler('reschedule_post')!({
        post_id: '22222222-2222-4222-8222-222222222222',
        scheduled_at: '2099-07-15T12:00:00Z',
        expected_scheduled_at: '2099-07-14T12:00:00Z',
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('changed in another client');
      expect(result.content[0].text).not.toContain('must-not-leak');
    });
  });

  // =========================================================================
  // schedule_content_plan
  // =========================================================================
  describe('schedule_content_plan', () => {
    /** Helper to mock callEdgeFunction for plan-related actions in sequence */
    function mockPlanEdgeCalls(
      planData: { data: any; error: any },
      approvalsData?: { data: any; error: any },
      safetyData?: { data: any; error: any },
      updateData?: { data: any; error: any }
    ) {
      // The approvals backend stores each post as submitted in original_post.
      // Rows that do not set one explicitly get a copy of the matching stored
      // plan post — what submitting an unchanged plan for approval produces.
      const storedPosts: Array<Record<string, unknown>> =
        planData.data?.plan?.plan_payload?.posts ?? [];
      const withOriginalPosts = (response: { data: any; error: any }) => {
        const items = response?.data?.items;
        if (!Array.isArray(items)) return response;
        return {
          ...response,
          data: {
            ...response.data,
            items: items.map((item: Record<string, unknown>) => {
              if ('original_post' in item) return item;
              const stored = storedPosts.find(post => post.id === item.post_id);
              return stored ? { ...item, original_post: structuredClone(stored) } : item;
            }),
          },
        };
      };
      mockCallEdge.mockImplementation(async (fn: string, body: any) => {
        if (fn === 'mcp-data' && body.action === 'get-content-plan') {
          return planData;
        }
        // The server's claim feature is switched off in these tests, so every
        // assertion below is the behaviour before the claim path existed.
        if (fn === 'mcp-data' && body.action === 'plan-schedule-claim') {
          return {
            data: null,
            error: 'Backend request failed (HTTP 503).',
            failure: { kind: 'http', status: 503, code: 'plan_schedule_disabled' },
          };
        }
        if (fn === 'mcp-data' && body.action === 'list-plan-approvals') {
          return withOriginalPosts(
            approvalsData ?? { data: { success: true, items: [] }, error: null }
          );
        }
        if (fn === 'mcp-data' && body.action === 'content-safety-settings') {
          return (
            safetyData ?? {
              data: {
                success: true,
                quality_threshold: undefined,
                custom_banned_terms: [],
                brand_avoid_patterns: [],
              },
              error: null,
            }
          );
        }
        if (fn === 'mcp-data' && body.action === 'connected-accounts') {
          return {
            data: {
              success: true,
              accounts: [
                {
                  id: 'twitter-account-1',
                  platform: 'Twitter',
                  project_id:
                    planData.data?.plan?.project_id ?? '11111111-1111-4111-8111-111111111111',
                  status: 'active',
                },
              ],
            },
            error: null,
          };
        }
        if (fn === 'mcp-data' && body.action === 'update-plan-status') {
          return updateData ?? { data: { success: true }, error: null };
        }
        if (fn === 'schedule-post') {
          return {
            data: {
              success: true,
              results: {
                Twitter: {
                  success: true,
                  postId: '88888888-8888-4888-8888-888888888888',
                  jobId: 'job-1',
                },
              },
              scheduledAt: '2027-03-20T10:00:00Z',
            },
            error: null,
          };
        }
        return { data: null, error: 'Unknown call' };
      });
    }

    it('fails closed before plan scheduling when project scope is ambiguous', async () => {
      mockGetProjectId.mockResolvedValueOnce(null);

      const result = await server.getHandler('schedule_content_plan')!({
        plan: {
          posts: [
            {
              id: 'ambiguous-project-post',
              caption: 'Never infer a brand from connected-account state.',
              platform: 'twitter',
            },
          ],
        },
        auto_slot: false,
        dry_run: true,
        enforce_quality: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('project_id is required');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('filters to approved/edited posts when plan approvals exist', async () => {
      const planId = '11111111-1111-1111-1111-111111111111';
      const posts = [
        {
          id: 'day1-twitter-1',
          caption: 'Approved post caption with enough content to pass baseline checks.',
          platform: 'twitter',
          schedule_at: '2027-03-20T10:00:00Z',
          hashtags: ['#one'],
        },
        {
          id: 'day1-linkedin-1',
          caption: 'Original edited caption that should be replaced by edited_post.',
          platform: 'linkedin',
          schedule_at: '2027-03-20T12:00:00Z',
          hashtags: ['#two'],
        },
        {
          id: 'day1-facebook-1',
          caption: 'Rejected post should never be sent to schedule-post.',
          platform: 'facebook',
          schedule_at: '2027-03-20T14:00:00Z',
          hashtags: ['#three'],
        },
      ];

      mockPlanEdgeCalls(
        {
          data: { success: true, plan: { id: planId, plan_payload: { posts } } },
          error: null,
        },
        {
          data: {
            success: true,
            items: [
              { post_id: 'day1-twitter-1', status: 'approved', edited_post: null },
              {
                post_id: 'day1-linkedin-1',
                status: 'edited',
                edited_post: {
                  caption: 'Edited approved caption',
                  title: 'Edited Title',
                  hashtags: ['#edited'],
                },
              },
              { post_id: 'day1-facebook-1', status: 'rejected', edited_post: null },
            ],
          },
          error: null,
        }
      );

      const handler = server.getHandler('schedule_content_plan')!;
      const result = await handler({
        plan_id: planId,
        auto_slot: false,
        dry_run: true,
        enforce_quality: false,
        response_format: 'json',
      });

      expect(result.isError).toBe(false);
      const envelope = JSON.parse(result.content[0].text);
      const returnedPosts = envelope.data.posts as Array<{ id: string; caption: string }>;
      expect(returnedPosts).toHaveLength(2);
      expect(returnedPosts.map(p => p.id)).toContain('day1-twitter-1');
      expect(returnedPosts.map(p => p.id)).toContain('day1-linkedin-1');
      expect(returnedPosts.map(p => p.id)).not.toContain('day1-facebook-1');
      expect(returnedPosts.map(p => p.caption)).toContain('Edited approved caption');
      // Verify schedule-post was NOT called (dry_run)
      const schedulePostCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'schedule-post');
      expect(schedulePostCalls).toHaveLength(0);
    });

    it('fails CLOSED when the approvals lookup returns a non-success/malformed response (P1-7)', async () => {
      const planId = '11111111-1111-1111-1111-111111111111';
      mockPlanEdgeCalls(
        {
          data: {
            success: true,
            plan: {
              id: planId,
              plan_payload: {
                posts: [
                  {
                    id: 'p1',
                    caption: 'A caption long enough to pass baseline validation checks.',
                    platform: 'twitter',
                    schedule_at: '2027-03-20T10:00:00Z',
                  },
                ],
              },
            },
          },
          error: null,
        },
        // Approvals EF replies 200 but success:false / missing items — the old
        // code treated this as "no approvals" and scheduled everything.
        { data: { success: false }, error: null }
      );

      const handler = server.getHandler('schedule_content_plan')!;
      const result = await handler({
        plan_id: planId,
        auto_slot: false,
        dry_run: true,
        enforce_quality: false,
        response_format: 'json',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/Could not verify plan approvals/);
    });

    it('fails CLOSED when content-safety settings cannot be loaded (P1-7)', async () => {
      const planId = '11111111-1111-1111-1111-111111111111';
      mockPlanEdgeCalls(
        {
          data: {
            success: true,
            plan: {
              id: planId,
              project_id: '22222222-2222-4222-8222-222222222222',
              plan_payload: {
                posts: [
                  {
                    id: 'p1',
                    caption: 'A caption long enough to pass baseline validation checks.',
                    platform: 'twitter',
                    schedule_at: '2027-03-20T10:00:00Z',
                  },
                ],
              },
            },
          },
          error: null,
        },
        { data: { success: true, items: [] }, error: null },
        // Safety settings EF errors — the old code swallowed this and fell
        // back to default safety config (no banned terms, default threshold).
        { data: null, error: 'EF timeout' }
      );

      const handler = server.getHandler('schedule_content_plan')!;
      const result = await handler({
        plan_id: planId,
        auto_slot: false,
        dry_run: true,
        enforce_quality: false,
        response_format: 'json',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/content-safety settings/);
    });

    it('returns error when approvals exist but none are approved/edited', async () => {
      const planId = '22222222-2222-2222-2222-222222222222';

      mockPlanEdgeCalls(
        {
          data: {
            success: true,
            plan: {
              id: planId,
              plan_payload: {
                posts: [
                  {
                    id: 'day1-twitter-1',
                    caption: 'Pending post',
                    platform: 'twitter',
                    schedule_at: '2027-03-20T10:00:00Z',
                  },
                ],
              },
            },
          },
          error: null,
        },
        {
          data: {
            success: true,
            items: [{ post_id: 'day1-twitter-1', status: 'pending', edited_post: null }],
          },
          error: null,
        }
      );

      const handler = server.getHandler('schedule_content_plan')!;
      const result = await handler({
        plan_id: planId,
        auto_slot: false,
        dry_run: false,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('none are approved/edited');
      // Verify schedule-post was NOT called
      const schedulePostCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'schedule-post');
      expect(schedulePostCalls).toHaveLength(0);
    });

    it('schedules with plan_id input without crashing', async () => {
      const planId = '55555555-5555-5555-5555-555555555555';

      mockPlanEdgeCalls({
        data: {
          success: true,
          plan: {
            id: planId,
            project_id: '11111111-1111-1111-1111-111111111111',
            plan_payload: {
              posts: [
                {
                  id: 'day1-twitter-1',
                  caption: 'High quality caption with clear CTA for audience growth.',
                  platform: 'twitter',
                  schedule_at: '2027-03-20T10:00:00Z',
                },
              ],
            },
          },
        },
        error: null,
      });

      const handler = server.getHandler('schedule_content_plan')!;
      const result = await handler({
        plan_id: planId,
        auto_slot: false,
        dry_run: false,
        enforce_quality: false,
        response_format: 'json',
      });

      expect(result.isError).toBe(false);
      const envelope = JSON.parse(result.content[0].text);
      expect(envelope.data.plan_id).toBe(planId);
      const schedulePostCall = mockCallEdge.mock.calls.find(call => call[0] === 'schedule-post');
      expect(schedulePostCall?.[1]).toEqual(
        expect.objectContaining({
          projectId: '11111111-1111-1111-1111-111111111111',
          project_id: '11111111-1111-1111-1111-111111111111',
          connectedAccountIds: { Twitter: 'twitter-account-1' },
        })
      );
    });

    describe('approval binding', () => {
      const PLAN_ID = '66666666-6666-4666-8666-666666666666';
      const PROJECT_ID = '11111111-1111-1111-1111-111111111111';

      function storedPlan(posts: Array<Record<string, unknown>>, status = 'draft') {
        return {
          data: {
            success: true,
            plan: { id: PLAN_ID, project_id: PROJECT_ID, status, plan_payload: { posts } },
          },
          error: null,
        };
      }

      function approvals(items: Array<Record<string, unknown>>) {
        return { data: { success: true, items }, error: null };
      }

      function schedulePostBodies(): Array<Record<string, unknown>> {
        return mockCallEdge.mock.calls
          .filter(call => call[0] === 'schedule-post')
          .map(call => call[1] as Record<string, unknown>);
      }

      function scheduleStoredPlan(overrides: Record<string, unknown> = {}) {
        return server.getHandler('schedule_content_plan')!({
          plan_id: PLAN_ID,
          auto_slot: false,
          dry_run: false,
          enforce_quality: false,
          response_format: 'json',
          ...overrides,
        });
      }

      it('refuses an inline plan when the plan_id has approval records', async () => {
        const approvedPost = {
          id: 'p1',
          caption: 'The caption a reviewer approved for this plan.',
          platform: 'twitter',
          schedule_at: '2027-03-20T10:00:00Z',
        };
        mockPlanEdgeCalls(
          { data: null, error: 'stored plan must not be loaded' },
          approvals([
            { post_id: 'p1', status: 'approved', original_post: approvedPost, edited_post: null },
          ])
        );

        const result = await server.getHandler('schedule_content_plan')!({
          plan: {
            posts: [{ ...approvedPost, caption: 'A caption nobody approved, swapped in inline.' }],
          },
          plan_id: PLAN_ID,
          auto_slot: false,
          dry_run: false,
          enforce_quality: false,
          response_format: 'json',
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('inline_plan_not_allowed_with_approvals');
        expect(schedulePostBodies()).toHaveLength(0);
      });

      it('keeps scheduling an inline plan when its plan_id has no approval records', async () => {
        mockPlanEdgeCalls({ data: null, error: 'stored plan must not be loaded' }, approvals([]));

        const result = await server.getHandler('schedule_content_plan')!({
          plan: {
            posts: [
              {
                id: 'p1',
                caption: 'An inline post for a plan with no approval workflow.',
                platform: 'twitter',
                schedule_at: '2027-03-20T10:00:00Z',
              },
            ],
          },
          plan_id: PLAN_ID,
          auto_slot: false,
          dry_run: false,
          enforce_quality: false,
          response_format: 'json',
        });

        expect(result.isError).toBe(false);
        const bodies = schedulePostBodies();
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toEqual(
          expect.objectContaining({
            caption: 'An inline post for a plan with no approval workflow.',
            planId: PLAN_ID,
          })
        );
      });

      it('refuses an in-review stored plan when no owner approval rows are visible', async () => {
        const posts = [
          {
            id: 'p1',
            caption: 'A stored post awaiting human approval.',
            platform: 'twitter',
            schedule_at: '2027-03-20T10:00:00Z',
          },
          {
            id: 'p2',
            caption: 'Another stored post awaiting human approval.',
            platform: 'twitter',
            schedule_at: '2027-03-20T14:00:00Z',
          },
        ];
        mockPlanEdgeCalls(storedPlan(posts, 'in_review'), approvals([]));

        const result = await scheduleStoredPlan();

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('in_review');
        expect(result.content[0].text).toContain('approval');
        expect(schedulePostBodies()).toHaveLength(0);
      });

      it('keeps legacy draft plans with no approval rows schedulable', async () => {
        const posts = [
          {
            id: 'p1',
            caption: 'A legacy draft with no approval workflow.',
            platform: 'twitter',
            schedule_at: '2027-03-20T10:00:00Z',
          },
        ];
        mockPlanEdgeCalls(storedPlan(posts, 'draft'), approvals([]));

        const result = await scheduleStoredPlan();

        expect(result.isError).toBe(false);
        expect(schedulePostBodies()).toHaveLength(1);
      });

      it('still schedules a stored in-review plan after its owned post is approved', async () => {
        const approvedPost = {
          id: 'p1',
          caption: 'The caption the owner submitted and approved.',
          platform: 'twitter',
          schedule_at: '2027-03-20T10:00:00Z',
        };
        mockPlanEdgeCalls(
          storedPlan([approvedPost], 'in_review'),
          approvals([
            { post_id: 'p1', status: 'approved', original_post: approvedPost, edited_post: null },
          ])
        );

        const result = await scheduleStoredPlan();

        expect(result.isError).toBe(false);
        expect(schedulePostBodies()).toHaveLength(1);
        expect(schedulePostBodies()[0].caption).toBe(approvedPost.caption);
      });

      it('refuses the whole batch when approved posts no longer match the approved snapshot', async () => {
        const captionApproved = {
          id: 'p1',
          caption: 'The caption a reviewer approved for this plan.',
          platform: 'twitter',
          schedule_at: '2027-03-20T10:00:00Z',
        };
        const untouched = {
          id: 'p2',
          caption: 'An approved post that was not edited after approval.',
          platform: 'twitter',
          schedule_at: '2027-03-20T14:00:00Z',
        };
        const slotApproved = {
          id: 'p3',
          caption: 'A post approved for one slot and then moved to another.',
          platform: 'twitter',
          schedule_at: '2027-03-21T10:00:00Z',
        };
        mockPlanEdgeCalls(
          storedPlan([
            { ...captionApproved, caption: 'Edited after approval: a caption nobody reviewed.' },
            untouched,
            { ...slotApproved, schedule_at: '2027-03-22T10:00:00Z' },
          ]),
          approvals([
            {
              post_id: 'p1',
              status: 'approved',
              original_post: captionApproved,
              edited_post: null,
            },
            { post_id: 'p2', status: 'approved', edited_post: null },
            { post_id: 'p3', status: 'approved', original_post: slotApproved, edited_post: null },
          ])
        );

        const result = await scheduleStoredPlan();

        expect(result.isError).toBe(true);
        const envelope = JSON.parse(result.content[0].text);
        expect(envelope.data.refused).toEqual([
          { post_id: 'p1', reason: 'approval_snapshot_mismatch', fields: ['caption'] },
          { post_id: 'p3', reason: 'approval_snapshot_mismatch', fields: ['schedule_at'] },
        ]);
        // p2 still matches, but nothing is scheduled while any post is refused.
        expect(schedulePostBodies()).toHaveLength(0);
      });

      it('schedules an edited post whose fields equal the original plus the partial edit', async () => {
        mockPlanEdgeCalls(
          storedPlan([
            {
              id: 'p1',
              caption: 'The caption as first submitted for review.',
              title: 'Submitted title',
              platform: 'twitter',
              schedule_at: '2027-03-20T10:00:00Z',
              hashtags: ['#submitted'],
            },
          ]),
          approvals([
            {
              post_id: 'p1',
              status: 'edited',
              edited_post: {
                caption: 'The caption the reviewer rewrote.',
                hashtags: ['#reviewed'],
              },
            },
          ])
        );

        const result = await scheduleStoredPlan();

        expect(result.isError).toBe(false);
        expect(JSON.parse(result.content[0].text).data.refused).toBeUndefined();
        const bodies = schedulePostBodies();
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toEqual(
          expect.objectContaining({
            caption: 'The caption the reviewer rewrote.',
            title: 'Submitted title',
            hashtags: ['#reviewed'],
            scheduledAt: '2027-03-20T10:00:00Z',
          })
        );
      });

      it('refuses an edited post when a field the edit did not cover changed after approval', async () => {
        const original = {
          id: 'p1',
          caption: 'The caption as first submitted for review.',
          title: 'Submitted title',
          platform: 'twitter',
          schedule_at: '2027-03-20T10:00:00Z',
        };
        mockPlanEdgeCalls(
          storedPlan([{ ...original, title: 'A title changed after the review' }]),
          approvals([
            {
              post_id: 'p1',
              status: 'edited',
              original_post: original,
              edited_post: { caption: 'The caption the reviewer rewrote.' },
            },
          ])
        );

        const result = await scheduleStoredPlan();

        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0].text).data.refused).toEqual([
          { post_id: 'p1', reason: 'approval_snapshot_mismatch', fields: ['title'] },
        ]);
        expect(schedulePostBodies()).toHaveLength(0);
      });

      it('fails closed when an approved row carries no snapshot', async () => {
        mockPlanEdgeCalls(
          storedPlan([
            {
              id: 'p1',
              caption: 'A post approved before snapshots were recorded.',
              platform: 'twitter',
              schedule_at: '2027-03-20T10:00:00Z',
            },
          ]),
          approvals([{ post_id: 'p1', status: 'approved', original_post: {}, edited_post: null }])
        );

        const result = await scheduleStoredPlan();

        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0].text).data.refused).toEqual([
          { post_id: 'p1', reason: 'approval_snapshot_missing', fields: [] },
        ]);
        expect(schedulePostBodies()).toHaveLength(0);
      });

      it('ignores "#" prefixes, whitespace, platform case and empty optional fields', async () => {
        mockPlanEdgeCalls(
          storedPlan([
            {
              id: 'p1',
              caption: 'A caption approved with stray whitespace.',
              platform: 'twitter',
              schedule_at: '2027-03-20T10:00:00.000Z',
              hashtags: ['alpha', '#beta'],
            },
            {
              id: 'p2',
              caption: 'A post approved without a slot, slotted at scheduling time.',
              platform: 'twitter',
            },
          ]),
          approvals([
            {
              post_id: 'p1',
              status: 'approved',
              original_post: {
                id: 'p1',
                caption: '  A caption approved with stray whitespace.  ',
                title: '',
                platform: 'Twitter',
                media_url: null,
                schedule_at: '2027-03-20T10:00:00Z',
                hashtags: ['#alpha', ' beta '],
              },
              edited_post: null,
            },
            { post_id: 'p2', status: 'approved', edited_post: null },
          ])
        );

        const result = await scheduleStoredPlan({ auto_slot: true });

        expect(result.isError).toBe(false);
        expect(JSON.parse(result.content[0].text).data.refused).toBeUndefined();
        expect(schedulePostBodies()).toHaveLength(2);
      });

      it('schedules nothing while one unslotted post is refused, then all once it is restored', async () => {
        const approvedFirst = {
          id: 'p1',
          caption: 'The first unslotted post a reviewer approved.',
          platform: 'twitter',
        };
        const approvedSecond = {
          id: 'p2',
          caption: 'The second unslotted post a reviewer approved.',
          platform: 'twitter',
        };
        const approvalRows = [
          { post_id: 'p1', status: 'approved', original_post: approvedFirst, edited_post: null },
          { post_id: 'p2', status: 'approved', original_post: approvedSecond, edited_post: null },
        ];
        mockPlanEdgeCalls(
          storedPlan([
            { ...approvedFirst, caption: 'Edited after approval: a caption nobody reviewed.' },
            { ...approvedSecond },
          ]),
          approvals(approvalRows)
        );

        const refusedRun = await scheduleStoredPlan({ auto_slot: true });

        expect(refusedRun.isError).toBe(true);
        expect(JSON.parse(refusedRun.content[0].text).data.refused).toEqual([
          { post_id: 'p1', reason: 'approval_snapshot_mismatch', fields: ['caption'] },
        ]);
        expect(schedulePostBodies()).toHaveLength(0);

        mockCallEdge.mockClear();
        mockPlanEdgeCalls(
          storedPlan([{ ...approvedFirst }, { ...approvedSecond }]),
          approvals(approvalRows)
        );

        const restoredRun = await scheduleStoredPlan({ auto_slot: true });

        expect(restoredRun.isError).toBe(false);
        const bodies = schedulePostBodies();
        expect(bodies.map(body => body.caption)).toEqual([
          approvedFirst.caption,
          approvedSecond.caption,
        ]);
        expect(bodies.every(body => typeof body.scheduledAt === 'string')).toBe(true);
      });

      it('lists refusals in a dry run without an error and previews nothing', async () => {
        const approvedPost = {
          id: 'p1',
          caption: 'The caption a reviewer approved for this plan.',
          platform: 'twitter',
          schedule_at: '2027-03-20T10:00:00Z',
        };
        const untouched = {
          id: 'p2',
          caption: 'An approved post that was not edited after approval.',
          platform: 'twitter',
          schedule_at: '2027-03-20T14:00:00Z',
        };
        mockPlanEdgeCalls(
          storedPlan([{ ...approvedPost, caption: 'Edited after approval.' }, untouched]),
          approvals([
            { post_id: 'p1', status: 'approved', original_post: approvedPost, edited_post: null },
            { post_id: 'p2', status: 'approved', edited_post: null },
          ])
        );

        const result = await scheduleStoredPlan({ dry_run: true });

        expect(result.isError).toBe(false);
        const envelope = JSON.parse(result.content[0].text);
        expect(envelope.data.dry_run).toBe(true);
        expect(envelope.data.refused).toEqual([
          { post_id: 'p1', reason: 'approval_snapshot_mismatch', fields: ['caption'] },
        ]);
        expect(envelope.data.posts).toEqual([]);
        expect(schedulePostBodies()).toHaveLength(0);
      });

      it('uses an embedded plan.plan_id as the plan identity when plan_id is omitted', async () => {
        const approvedPost = {
          id: 'p1',
          caption: 'The caption a reviewer approved for this plan.',
          platform: 'twitter',
          schedule_at: '2027-03-20T10:00:00Z',
        };
        mockPlanEdgeCalls(
          { data: null, error: 'stored plan must not be loaded' },
          approvals([
            { post_id: 'p1', status: 'approved', original_post: approvedPost, edited_post: null },
          ])
        );

        const result = await server.getHandler('schedule_content_plan')!({
          plan: {
            plan_id: PLAN_ID,
            posts: [{ ...approvedPost, caption: 'A caption nobody approved, swapped in inline.' }],
          },
          auto_slot: false,
          dry_run: false,
          enforce_quality: false,
          response_format: 'json',
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('inline_plan_not_allowed_with_approvals');
        const approvalLookups = mockCallEdge.mock.calls.filter(
          call => call[0] === 'mcp-data' && (call[1] as any)?.action === 'list-plan-approvals'
        );
        expect(approvalLookups.map(call => (call[1] as any).plan_id)).toEqual([PLAN_ID]);
        expect(schedulePostBodies()).toHaveLength(0);
      });

      it('refuses a top-level plan_id that conflicts with the embedded plan.plan_id', async () => {
        mockPlanEdgeCalls({ data: null, error: 'stored plan must not be loaded' }, approvals([]));

        const result = await server.getHandler('schedule_content_plan')!({
          plan: {
            plan_id: '77777777-7777-4777-8777-777777777777',
            posts: [
              {
                id: 'p1',
                caption: 'An inline post claiming a different plan than the request.',
                platform: 'twitter',
                schedule_at: '2027-03-20T10:00:00Z',
              },
            ],
          },
          plan_id: PLAN_ID,
          auto_slot: false,
          dry_run: false,
          enforce_quality: false,
          response_format: 'json',
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('plan_id_conflict');
        expect(schedulePostBodies()).toHaveLength(0);
      });

      it('refuses an embedded plan.plan_id that is not a plan UUID', async () => {
        mockPlanEdgeCalls({ data: null, error: 'stored plan must not be loaded' }, approvals([]));

        const result = await server.getHandler('schedule_content_plan')!({
          plan: {
            plan_id: 'week-42',
            posts: [
              {
                id: 'p1',
                caption: 'An inline post with a made-up plan identifier.',
                platform: 'twitter',
                schedule_at: '2027-03-20T10:00:00Z',
              },
            ],
          },
          auto_slot: false,
          dry_run: false,
          enforce_quality: false,
          response_format: 'json',
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('invalid_plan_id');
        expect(schedulePostBodies()).toHaveLength(0);
      });
    });
  });
});
