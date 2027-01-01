import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockServer } from '../test-setup.js';
import {
  carouselViolationGuidance,
  deriveSignalSlideKind,
  registerCarouselTools,
  SLIDE_RATE_LIMIT_MAX_RETRIES,
  SLIDE_RATE_LIMIT_MAX_WAIT_MS,
  submitWithRateLimitRetry,
} from './carousel.js';
import { registerContentTools } from './content.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { IdempotencyCache, isNoStore, shouldStoreIdempotencyResult } from '../lib/idempotency.js';
import { httpStatusForResult } from '../lib/rest-invoke.js';
import { getDefaultUserId, resolveProjectStrict } from '../lib/supabase.js';

const mockCallEdge = vi.mocked(callEdgeFunction);
const mockGetUserId = vi.mocked(getDefaultUserId);
const mockResolveProjectStrict = vi.mocked(resolveProjectStrict);

vi.mock('../lib/edge-function.js', () => ({
  callEdgeFunction: vi.fn(),
}));

vi.mock('../lib/supabase.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../lib/supabase.js')>();
  return {
    ...actual,
    getSupabaseClient: vi.fn(),
    getDefaultUserId: vi.fn().mockResolvedValue('user_test_123'),
    resolveProjectStrict: vi.fn(async (explicitProjectId?: string) => ({
      projectId: explicitProjectId ?? 'test-project-id',
    })),
  };
});

function makeCarouselResponse(slideCount = 3) {
  return {
    data: {
      carousel: {
        id: `carousel_${Date.now()}`,
        slides: Array.from({ length: slideCount }, (_, i) => ({
          slideNumber: i + 1,
          headline: `Slide ${i + 1} Headline`,
          body: `Body text for slide ${i + 1}`,
          emphasisWords: ['KEY'],
        })),
        credits: { estimated: 10 + slideCount * 2, used: 10 + slideCount * 2 },
      },
    },
    error: null,
  };
}

describe('Signal Carousel positional kinds', () => {
  it('keeps every supported middle slide non-CTA and reserves CTA for the end', () => {
    expect(Array.from({ length: 8 }, (_, i) => deriveSignalSlideKind(i + 1, 8))).toEqual([
      'cover_hook',
      'problem',
      'insight',
      'framework',
      'example',
      'recap',
      'insight',
      'cta',
    ]);
  });
});

function makeBrandProfileResponse(
  opts: {
    name?: string;
    logoUrl?: string | null;
    colors?: Record<string, string>;
    tone?: string[];
  } = {}
) {
  return {
    data: {
      success: true,
      profile: {
        profile_data: {
          name: opts.name ?? 'TestBrand',
          logoUrl: opts.logoUrl ?? null,
          colorPalette: opts.colors ?? { primary: '#FF5733', secondary: '#1A1A2E' },
          voiceProfile: { tone: opts.tone ?? ['bold', 'confident'] },
        },
      },
    },
    error: null,
  };
}

function makeImageResponse(jobId: string) {
  return {
    data: {
      taskId: jobId,
      asyncJobId: jobId,
      status: 'processing',
      model: 'flux-pro',
    },
    error: null,
  };
}

describe('carousel tools', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    // Reset both call history and one-off implementations so tests remain
    // independent when Vitest shuffles their order. In particular, the
    // default-project test must not leak its resolved project into a later
    // no-project case and consume that case's first edge-function response as
    // an unexpected brand-profile lookup.
    mockCallEdge.mockReset();
    mockGetUserId.mockReset().mockResolvedValue('user_test_123');
    mockResolveProjectStrict.mockReset().mockImplementation(async explicitProjectId => ({
      projectId: explicitProjectId ?? 'test-project-id',
    }));
    server = createMockServer();
    registerCarouselTools(server as any);
  });

  describe('create_carousel', () => {
    it('refuses a blank topic before any project lookup or generation', async () => {
      mockCallEdge.mockResolvedValue({ data: null, error: null });
      const result = await server.getHandler('create_carousel')!({
        topic: '  \t ',
        image_model: 'flux-pro',
        slide_count: 3,
      });
      expect(result.structuredContent?.error?.error_type).toBe('validation_error');
      expect(mockResolveProjectStrict).not.toHaveBeenCalled();
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('generates text + kicks off image jobs for each slide', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      // Phase 1: carousel text
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(3));
      // Phase 2: 3 image jobs
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_job_1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_job_2'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_job_3'));

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: '5 pricing mistakes',
        image_model: 'flux-pro',
      });

      expect(result.isError).toBeUndefined();
      const text = result.content[0].text;
      expect(text).toContain('3 slides');
      expect(text).toContain('3 image jobs');
      expect(text).toContain('img_job_1');
      expect(text).toContain('img_job_2');
      expect(text).toContain('img_job_3');

      // Verify carousel EF call
      expect(mockCallEdge).toHaveBeenCalledWith(
        'generate-carousel',
        expect.objectContaining({
          topic: '5 pricing mistakes',
          templateId: 'hormozi-authority',
          slideCount: 7,
        }),
        { timeoutMs: 60_000 }
      );

      // Verify image EF calls
      const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
      expect(imageCalls).toHaveLength(3);
    });

    it('does not send templatePackId when template_pack_id is omitted', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(3));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_job_1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_job_2'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_job_3'));

      const handler = server.getHandler('create_carousel')!;
      await handler({ topic: '5 pricing mistakes', image_model: 'flux-pro' });

      const carouselCall = mockCallEdge.mock.calls.find(c => c[0] === 'generate-carousel')!;
      expect(carouselCall[1]).not.toHaveProperty('templatePackId');
    });

    it('threads template_pack_id through to generate-carousel and surfaces it in text output', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(5));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_a'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_b'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_c'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_d'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_e'));

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: 'Q3 growth recap',
        image_model: 'flux-pro',
        template_pack_id: 'sn_performance_recap_v1',
      });

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('Pack: sn_performance_recap_v1');

      expect(mockCallEdge).toHaveBeenCalledWith(
        'generate-carousel',
        expect.objectContaining({
          topic: 'Q3 growth recap',
          templatePackId: 'sn_performance_recap_v1',
        }),
        { timeoutMs: 60_000 }
      );
    });

    it('template_pack_id wins over template_id when both are provided (json output)', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(4));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('job_1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('job_2'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('job_3'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('job_4'));

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: 'launch showcase',
        image_model: 'imagen4',
        template_id: 'hormozi-authority',
        template_pack_id: 'sn_showcase_ad_v1',
        response_format: 'json',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.templateId).toBe('hormozi-authority');
      expect(parsed.data.templatePackId).toBe('sn_showcase_ad_v1');

      // Both are sent, but generate-carousel resolves templatePackId first
      // (server-side precedence) — this test asserts the MCP layer's contract:
      // it forwards both and does not silently drop template_id.
      expect(mockCallEdge).toHaveBeenCalledWith(
        'generate-carousel',
        expect.objectContaining({
          templateId: 'hormozi-authority',
          templatePackId: 'sn_showcase_ad_v1',
        }),
        { timeoutMs: 60_000 }
      );
    });

    it('registers template_pack_id as an enum of carousel-capable packs only', () => {
      const registrationCall = (server.tool as any).mock.calls.find(
        (c: any[]) => c[0] === 'create_carousel'
      );
      const schema = registrationCall?.[2];
      const packIdShape = schema?.template_pack_id;
      expect(packIdShape).toBeDefined();

      // Unwrap the ZodOptional to get at the enum values.
      const unwrapped =
        typeof packIdShape.unwrap === 'function' ? packIdShape.unwrap() : packIdShape;
      const values: string[] = unwrapped.options ?? unwrapped._def?.values ?? [];

      expect(values).toEqual(
        expect.arrayContaining([
          'sn_signal_carousel_v1',
          'sn_performance_recap_v1',
          'sn_showcase_ad_v1',
        ])
      );
      // sn_artifact_reel_v1 is a video pack — must never be exposed here.
      expect(values).not.toContain('sn_artifact_reel_v1');
    });

    it('returns json format with slide-level job mapping', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('job_a'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('job_b'));

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: 'test',
        image_model: 'imagen4',
        response_format: 'json',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBeDefined();
      expect(parsed.data.carouselId).toBeDefined();
      expect(parsed.data.slides).toHaveLength(2);
      expect(parsed.data.slides[0].imageJobId).toBe('job_a');
      expect(parsed.data.slides[1].imageJobId).toBe('job_b');
      expect(parsed.data.jobIds).toEqual(['job_a', 'job_b']);
      expect(parsed.data.failedSlides).toHaveLength(0);
    });

    it('handles partial image failures gracefully', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(3));
      // Slide 1: success
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('job_ok'));
      // Slide 2: failure
      mockCallEdge.mockResolvedValueOnce({ data: null, error: 'Model overloaded' });
      // Slide 3: success
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('job_ok2'));

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: 'test',
        image_model: 'flux-pro',
      });

      // Should not be a full error — partial success
      expect(result.isError).toBeUndefined();
      const text = result.content[0].text;
      expect(text).toContain('2/3 image jobs');
      expect(text).toContain('WARNING');
      expect(text).toContain('1/3 image generations failed');
      // Partial success is a real result and stays replayable.
      expect(isNoStore(result)).toBe(false);
    });

    it('reports full error when carousel text generation fails', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Gemini rate limited',
      });

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: 'test',
        image_model: 'flux-pro',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Carousel text generation failed');
    });

    it('appends image_style_suffix to each image prompt', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('j1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('j2'));

      const handler = server.getHandler('create_carousel')!;
      await handler({
        topic: 'test',
        image_model: 'imagen4',
        image_style_suffix: 'dark moody cinematic',
      });

      const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
      for (const call of imageCalls) {
        expect(call[1].prompt).toContain('dark moody cinematic');
      }
    });

    it('uses custom template and slide count', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(5));
      for (let i = 0; i < 5; i++) {
        mockCallEdge.mockResolvedValueOnce(makeImageResponse(`j${i}`));
      }

      const handler = server.getHandler('create_carousel')!;
      await handler({
        topic: 'productivity hacks',
        image_model: 'nano-banana',
        template_id: 'educational-series',
        slide_count: 5,
        style: 'minimal',
        aspect_ratio: '4:5',
      });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'generate-carousel',
        expect.objectContaining({
          templateId: 'educational-series',
          slideCount: 5,
          style: 'minimal',
          aspectRatio: '4:5',
        }),
        { timeoutMs: 60_000 }
      );

      // Images should use same aspect ratio
      const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
      expect(imageCalls).toHaveLength(5);
      for (const call of imageCalls) {
        expect(call[1].aspectRatio).toBe('4:5');
      }
    });

    // 2026-08-20: aspect_ratio's documented default was 1:1 while every
    // template pack this tool exposes renders its slides on a fixed 1080x1350
    // (4:5) canvas — the deck shipped 4:5 regardless, and the square hero art
    // the default asked for was centre-cropped into that frame. The default is
    // now the canvas ratio, so the description and the code agree.
    it('defaults aspect_ratio to 4:5 — the ratio every template pack renders at', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('j1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('j2'));

      const handler = server.getHandler('create_carousel')!;
      await handler({ topic: 'default ratio', image_model: 'nano-banana' });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'generate-carousel',
        expect.objectContaining({ aspectRatio: '4:5' }),
        { timeoutMs: 60_000 }
      );

      const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
      expect(imageCalls).toHaveLength(2);
      for (const call of imageCalls) {
        expect(call[1].aspectRatio).toBe('4:5');
      }
    });

    it.each([
      { imageModel: 'flux-pro' as const, requestedRatio: undefined },
      { imageModel: 'flux-pro' as const, requestedRatio: '4:5' as const },
      { imageModel: 'flux-max' as const, requestedRatio: undefined },
      { imageModel: 'flux-max' as const, requestedRatio: '4:5' as const },
      { imageModel: 'imagen4' as const, requestedRatio: undefined },
      { imageModel: 'imagen4' as const, requestedRatio: '4:5' as const },
      { imageModel: 'imagen4-fast' as const, requestedRatio: undefined },
      { imageModel: 'imagen4-fast' as const, requestedRatio: '4:5' as const },
      { imageModel: 'seedream' as const, requestedRatio: undefined },
      { imageModel: 'seedream' as const, requestedRatio: '4:5' as const },
      { imageModel: 'seedream-5.5' as const, requestedRatio: undefined },
      { imageModel: 'seedream-5.5' as const, requestedRatio: '4:5' as const },
    ])(
      'uses 3:4 art by default for $imageModel and refuses an explicit unsupported ratio ($requestedRatio)',
      async ({ imageModel, requestedRatio }) => {
        mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
        mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('j1'));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('j2'));

        const handler = server.getHandler('create_carousel')!;
        const result = await handler({
          topic: 'provider-safe portrait ratio',
          image_model: imageModel,
          ...(requestedRatio && { aspect_ratio: requestedRatio }),
        });
        if (requestedRatio) {
          expect(result.isError).toBe(true);
          expect(mockCallEdge).not.toHaveBeenCalled();
          return;
        }
        expect(result.content[0].text).toContain('3:4');

        expect(mockCallEdge).toHaveBeenCalledWith(
          'generate-carousel',
          expect.objectContaining({ aspectRatio: '4:5' }),
          { timeoutMs: 60_000 }
        );

        const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
        expect(imageCalls).toHaveLength(2);
        for (const call of imageCalls) {
          expect(call[1].aspectRatio).toBe('3:4');
        }
      }
    );

    it.each(['refunded', 'failed_no_charge'])(
      'excludes a queued slide with a valid job ID when billing is %s',
      async billing_status => {
        mockCallEdge
          .mockResolvedValueOnce({ data: null, error: null })
          .mockResolvedValueOnce(makeCarouselResponse(2))
          .mockResolvedValueOnce({
            data: { asyncJobId: 'rejected-job', status: 'queued', billing_status },
            error: null,
          })
          .mockResolvedValueOnce(makeImageResponse('accepted-job'));
        const result = await server.getHandler('create_carousel')!({
          topic: 'brief',
          image_model: 'flux-pro',
          response_format: 'json',
        });
        const { data } = JSON.parse(result.content[0].text);
        expect(data).toMatchObject({
          status: 'partial',
          imagesStarted: 1,
          jobIds: ['accepted-job'],
          failedSlides: [{ jobId: 'rejected-job', status: 'queued', billing_status }],
        });
        expect(data.slides[0].imageJobId).toBeNull();
      }
    );

    it.each([0, 1])(
      'reports %i/3 confirmed jobs without a scheduling or automatic retry instruction',
      async started => {
        for (const response_format of ['text', 'json']) {
          mockCallEdge
            .mockResolvedValueOnce({ data: null, error: null })
            .mockResolvedValueOnce(makeCarouselResponse())
            .mockResolvedValueOnce({
              data: {
                asyncJobId: 'failed-id',
                status: 'failed',
                creditsDeducted: 30,
                credits_charged: 0,
                credits_refunded: 30,
                billing_status: 'refunded',
                failure_reason: 'unavailable',
              },
              error: null,
            })
            .mockResolvedValueOnce(makeImageResponse('bad id!'))
            .mockResolvedValueOnce(
              started
                ? {
                    data: {
                      taskId: 'ok',
                      status: 'processing',
                      billing_status: 'reserved',
                      credits_reserved: 20,
                      credits_charged: 0,
                    },
                    error: null,
                  }
                : { data: null, error: 'timeout', failure: { kind: 'timeout' } }
            );
          const result = await server.getHandler('create_carousel')!({
            topic: 'brief',
            image_model: 'flux-pro',
            response_format,
          });
          const text = result.content[0].text;
          expect(text).not.toMatch(/schedule_post|generate_image manually|pending/i);
          expect(text).toContain('refunded');
          expect(
            shouldStoreIdempotencyResult(result, {
              kind: 'project-scoped',
              projectIds: ['test-project-id'],
            })
          ).toBe(true);
          if (response_format === 'text') {
            expect(text).toContain(started + '/3');
            expect(text.includes('check_status')).toBe(Boolean(started));
          } else {
            const { data } = JSON.parse(text);
            expect(data.jobIds).toEqual(started ? ['ok'] : []);
            expect(data.status).toBe(started ? 'partial' : 'failed');
            expect(data.failedSlides[0]).toMatchObject({
              jobId: 'failed-id',
              billing_status: 'refunded',
              credits_refunded: 30,
              credits_charged: 0,
              failure_reason: 'unavailable',
            });
            expect(data.credits).toMatchObject({ imagesCharged: 0, imagesRefunded: 30 });
            if (started)
              expect(data.slides[2]).toMatchObject({
                imageBillingStatus: 'reserved',
                credits_reserved: 20,
                credits_charged: 0,
              });
          }
        }
      }
    );

    it.each(['json', 'text'])(
      'retains replay protection after all slide timeouts in %s',
      async response_format => {
        mockCallEdge
          .mockResolvedValueOnce({ data: null, error: null })
          .mockResolvedValueOnce(makeCarouselResponse())
          .mockResolvedValue({ data: null, error: 'timeout', failure: { kind: 'timeout' } });
        const args = { topic: 'brief', image_model: 'flux-pro', response_format };
        const cache = new IdempotencyCache();
        const run = () =>
          cache.run(
            'test-user',
            'create_carousel',
            'key',
            args,
            () => server.getHandler('create_carousel')!(args),
            {
              expectedWrapperProjectId: 'test-project-id',
              projectScope: 'test-project-id',
              authorizeReplay: async () => 'ok' as const,
            }
          );
        vi.stubEnv('MCP_IDEMPOTENT_REPLAY', '1');
        try {
          const result = await run();
          expect(await run()).toEqual(result);
          expect(mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate')).toHaveLength(
            3
          );
          expect(
            shouldStoreIdempotencyResult(result, {
              kind: 'project-scoped',
              projectIds: ['test-project-id'],
            })
          ).toBe(true);
          expect(result.content[0].text).not.toContain('schedule_post');
        } finally {
          vi.unstubAllEnvs();
        }
      }
    );

    it('does not count duplicate IDs as separate confirmed starts', async () => {
      mockCallEdge
        .mockResolvedValueOnce({ data: null, error: null })
        .mockResolvedValueOnce(makeCarouselResponse())
        .mockResolvedValue(makeImageResponse('repeated'));
      const result = await server.getHandler('create_carousel')!({
        topic: 'brief',
        image_model: 'flux-pro',
      });
      expect(result.content[0].text).not.toContain('schedule_post');
      expect(result.content[0].text).toContain('1/3');
    });

    it('only permits uncached retry for proven pre-dispatch refusals', async () => {
      const deck = makeCarouselResponse();
      deck.data.carousel.credits.used = 0;
      const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
      try {
        for (const code of ['tool_rate_limit', 'other']) {
          mockCallEdge
            .mockResolvedValueOnce({ data: null, error: null })
            .mockResolvedValueOnce(deck)
            .mockResolvedValue({
              data: null,
              error: 'limited',
              failure: { kind: 'http', status: 429, code },
            });
          now.mockReturnValueOnce(0);
          const result = await server.getHandler('create_carousel')!({
            topic: 'brief',
            image_model: 'flux-pro',
          });
          expect(isNoStore(result)).toBe(code === 'tool_rate_limit');
        }
      } finally {
        now.mockRestore();
      }
    });

    it('rejects a different visual brand before fetching the profile or creating anything', async () => {
      mockCallEdge.mockResolvedValue({ data: null, error: 'unreachable' });
      const result = await server.getHandler('create_carousel')!({
        topic: 'brief',
        image_model: 'flux-pro',
        project_id: 'A',
        brand_id: 'B',
      });
      expect(mockCallEdge).not.toHaveBeenCalled();
      expect(result.structuredContent.error.error_type).toBe('validation_error');
    });

    it('handles all image failures as error status in log', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
      mockCallEdge.mockResolvedValueOnce({ data: null, error: 'fail 1' });
      mockCallEdge.mockResolvedValueOnce({ data: null, error: 'fail 2' });

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: 'test',
        image_model: 'flux-pro',
        response_format: 'json',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.jobIds).toHaveLength(0);
      expect(parsed.data.failedSlides).toHaveLength(2);
      // A generic error gives no evidence that dispatch never happened.
      expect(isNoStore(result)).toBe(false);
    });

    it('includes credit breakdown in json response', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(3));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('j1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('j2'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('j3'));

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: 'test',
        image_model: 'flux-pro',
        response_format: 'json',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.credits.textGeneration).toBeGreaterThan(0);
      expect(parsed.data.credits.imagesEstimated).toBe(3 * 30); // flux-pro = 30
      expect(parsed.data.credits.totalEstimated).toBe(
        parsed.data.credits.textGeneration + parsed.data.credits.imagesEstimated
      );
    });

    it('injects brand colors and visual mood into image prompts when brand_id provided', async () => {
      // brand-profile fetch
      mockCallEdge.mockResolvedValueOnce(
        makeBrandProfileResponse({
          name: 'Acme Corp',
          colors: { primary: '#FF0000', accent: '#00FF00' },
          tone: ['professional', 'modern'],
        })
      );
      // carousel text
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
      // image jobs
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('brand_j1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('brand_j2'));

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: 'brand test',
        image_model: 'flux-pro',
        project_id: 'proj_abc',
        brand_id: 'proj_abc',
      });

      // Brand profile should be fetched
      expect(mockCallEdge).toHaveBeenCalledWith('mcp-data', {
        action: 'brand-profile',
        projectId: 'proj_abc',
      });

      // Image prompts should carry brand mood as WORDS, never raw hex (#2567:
      // text-strong image models bake raw hex from the prompt onto the slide —
      // live repro "#0% #0F172A"). #FF0000 -> nearest curated word is "crimson red".
      const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
      expect(imageCalls).toHaveLength(2);
      for (const call of imageCalls) {
        const prompt = call[1].prompt as string;
        expect(prompt).not.toMatch(/#[0-9A-Fa-f]{3,8}/);
        expect(prompt).toContain('crimson red');
        expect(prompt).toContain('professional');

        // Topic dominance (#2567): the user's requested topic must lead the
        // prompt; brand context is styling guidance ONLY and must be clearly
        // scoped as such, appended after the subject.
        expect(prompt.indexOf('brand test')).toBeLessThan(prompt.indexOf('Style guidance only'));
        expect(prompt).toMatch(/Style guidance only.*do not change the subject/i);
      }

      // Text output should mention brand
      const text = result.content[0].text;
      expect(text).toContain('Acme Corp');
    });

    it('never instructs the model to draw a logo, even when the profile has a logoUrl (2026-07-23 dogfood: 7 slides, 7 invented logos)', async () => {
      mockCallEdge.mockResolvedValueOnce(
        makeBrandProfileResponse({
          name: 'Acme Corp',
          logoUrl: 'https://cdn.example/acme-logo.png',
          colors: { primary: '#FF0000' },
        })
      );
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('logo_j1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('logo_j2'));

      const handler = server.getHandler('create_carousel')!;
      await handler({
        topic: 'logo test',
        image_model: 'flux-pro',
        project_id: 'proj_abc',
        brand_id: 'proj_abc',
      });

      const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
      expect(imageCalls).toHaveLength(2);
      for (const call of imageCalls) {
        const prompt = call[1].prompt as string;
        expect(prompt).not.toMatch(/logo watermark/i);
        expect(prompt).not.toMatch(/include a small/i);
        expect(prompt).toContain('Do not render any logos, wordmarks, watermarks, or brand marks');
      }
    });

    it('appends the no-brand-marks guard to every image prompt even without brand context (models invent monograms from clean prompts)', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('nb_j1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('nb_j2'));

      const handler = server.getHandler('create_carousel')!;
      await handler({ topic: 'plain test', image_model: 'flux-pro' });

      const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
      expect(imageCalls).toHaveLength(2);
      for (const call of imageCalls) {
        expect(call[1].prompt as string).toContain(
          'Do not render any logos, wordmarks, watermarks, or brand marks'
        );
      }
    });

    it('places the topic ahead of brand style guidance in every image prompt (topic dominance, #2567)', async () => {
      mockCallEdge.mockResolvedValueOnce(
        makeBrandProfileResponse({
          name: 'Solstice',
          colors: { primary: '#0F172A' },
          tone: ['bold'],
        })
      );
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(1));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('topic_j1'));

      const handler = server.getHandler('create_carousel')!;
      await handler({
        topic: 'the moon landing conspiracy debunked',
        image_model: 'flux-pro',
        project_id: 'proj_solstice',
        brand_id: 'proj_solstice',
      });

      const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
      const prompt = imageCalls[0][1].prompt as string;
      expect(prompt).not.toContain('#0F172A');
      expect(prompt.indexOf('moon landing')).toBeGreaterThanOrEqual(0);
      expect(prompt.indexOf('moon landing')).toBeLessThan(prompt.indexOf('Style guidance only'));
    });

    it('reports hasLogo=false and keeps brand context even when logoUrl exists (logos are overlay-only, never drawn)', async () => {
      mockCallEdge.mockResolvedValueOnce(
        makeBrandProfileResponse({
          name: 'LogoCorp',
          logoUrl: 'https://example.com/logo.png',
        })
      );
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('logo_j1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('logo_j2'));

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: 'logo test',
        image_model: 'imagen4',
        project_id: 'proj_logo',
        brand_id: 'proj_logo',
        response_format: 'json',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.brandApplied).toBeTruthy();
      expect(parsed.data.brandApplied.brandName).toBe('LogoCorp');
      // The old behavior injected "Include a small logo watermark" into image
      // prompts — the model invented a different mark every slide (2026-07-23
      // dogfood). hasLogo is now always false: logos are never model-drawn.
      expect(parsed.data.brandApplied.hasLogo).toBe(false);
    });

    it('returns brandApplied=null for a logo-only profile (logoUrl contributes nothing to styling)', async () => {
      // Profile with ONLY a logoUrl — no palette, no tone. Since logos are
      // never model-drawn, no styling is derived, so no brand context applies.
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          profile: {
            profile_data: { name: 'LogoOnly', logoUrl: 'https://example.com/logo.png' },
          },
        },
        error: null,
      });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(1));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('lo_j1'));

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: 'logo only test',
        image_model: 'flux-pro',
        project_id: 'proj_logo_only',
        brand_id: 'proj_logo_only',
        response_format: 'json',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.brandApplied).toBeNull();
      // The no-brand-marks guard still applies to the slide prompt
      const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
      expect(imageCalls[0][1].prompt as string).toContain(
        'Do not render any logos, wordmarks, watermarks, or brand marks'
      );
    });

    it('gracefully skips brand context when profile fetch fails', async () => {
      // brand-profile fetch fails
      mockCallEdge.mockResolvedValueOnce({ data: null, error: 'Not found' });
      // carousel text
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
      // image jobs
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('no_brand_j1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('no_brand_j2'));

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: 'fallback test',
        image_model: 'flux-pro',
        project_id: 'proj_missing',
        brand_id: 'proj_missing',
        response_format: 'json',
      });

      // Should succeed without brand context
      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.brandApplied).toBeNull();
      expect(parsed.data.jobIds).toHaveLength(2);
    });

    it('returns brandApplied=null in json when no brand_id provided', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('nb1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('nb2'));

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: 'no brand',
        image_model: 'flux-pro',
        response_format: 'json',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.brandApplied).toBeNull();
    });
    // ── Regression: project threading (2026-07-18 upload-context incident) ──
    // Every per-slide kie-image-generate call MUST carry projectId, or the worker
    // uploads slide images with no project/org context and hardened upload-to-r2
    // rejects them.
    it('threads explicit project_id to generate-carousel and every image job', async () => {
      // A resolved project id triggers a brand-profile fetch first.
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(3));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('pj1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('pj2'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('pj3'));

      const handler = server.getHandler('create_carousel')!;
      await handler({
        topic: 'pricing mistakes',
        image_model: 'flux-pro',
        project_id: 'proj_explicit_123',
      });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'generate-carousel',
        expect.objectContaining({ projectId: 'proj_explicit_123' }),
        { timeoutMs: 60_000 }
      );

      const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
      expect(imageCalls).toHaveLength(3);
      for (const call of imageCalls) {
        expect(call[1].projectId).toBe('proj_explicit_123');
      }
    });

    it('falls back to the default project id on every image job when project_id omitted', async () => {
      mockResolveProjectStrict.mockResolvedValueOnce({ projectId: 'proj_default_999' });
      mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
      mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('df1'));
      mockCallEdge.mockResolvedValueOnce(makeImageResponse('df2'));

      const handler = server.getHandler('create_carousel')!;
      await handler({
        topic: 'default project test',
        image_model: 'flux-pro',
      });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'generate-carousel',
        expect.objectContaining({ projectId: 'proj_default_999' }),
        { timeoutMs: 60_000 }
      );

      const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
      expect(imageCalls).toHaveLength(2);
      for (const call of imageCalls) {
        expect(call[1].projectId).toBe('proj_default_999');
      }
    });

    it('fails closed before carousel text or slide generation when project scope is ambiguous', async () => {
      mockResolveProjectStrict.mockResolvedValueOnce({
        error: 'project_id is required — your account has 2 projects.',
      });

      const handler = server.getHandler('create_carousel')!;
      const result = await handler({
        topic: 'no project test',
        image_model: 'flux-pro',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('project_id is required');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    // ─────────────────────────────────────────────────────────────────────
    // Hard baked-text ceiling + OCR-tagging fields.
    // ─────────────────────────────────────────────────────────────────────
    describe('baked-text ceiling + OCR tagging', () => {
      function makeLongCarouselResponse(slideCount = 2) {
        const longHeadline = 'This Headline Runs On For Many More Than Eight Words Total';
        const longBody =
          'This body copy also runs on for many more than eight words so truncation has real work to do';
        return {
          data: {
            carousel: {
              id: 'carousel_test_999',
              slides: Array.from({ length: slideCount }, (_, i) => ({
                slideNumber: i + 1,
                headline: longHeadline,
                body: longBody,
                emphasisWords: ['KEY'],
              })),
              credits: { estimated: 10 + slideCount * 2, used: 10 + slideCount * 2 },
            },
          },
          error: null,
        };
      }

      it('sends rawImageMode: true on the generate-carousel call', async () => {
        mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
        mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_1'));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_2'));

        const handler = server.getHandler('create_carousel')!;
        await handler({ topic: 'test topic', image_model: 'flux-pro' });

        expect(mockCallEdge).toHaveBeenCalledWith(
          'generate-carousel',
          expect.objectContaining({ rawImageMode: true }),
          { timeoutMs: 60_000 }
        );
      });

      it('tags every kie-image-generate call with source, intendedText, and carouselId', async () => {
        mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
        mockCallEdge.mockResolvedValueOnce(makeLongCarouselResponse(2));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_1'));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_2'));

        const handler = server.getHandler('create_carousel')!;
        await handler({ topic: 'test topic', image_model: 'flux-pro' });

        const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
        expect(imageCalls).toHaveLength(2);
        for (const call of imageCalls) {
          const body = call[1] as Record<string, unknown>;
          expect(body.source).toBe('mcp_carousel_slide');
          expect(body.carouselId).toBe('carousel_test_999');
          expect(typeof body.intendedText).toBe('string');
          expect((body.intendedText as string).length).toBeGreaterThan(0);
        }
      });

      it('clamps the baked headline/body to <=8 words in BOTH the image prompt and intendedText', async () => {
        mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
        mockCallEdge.mockResolvedValueOnce(makeLongCarouselResponse(1));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_1'));

        const handler = server.getHandler('create_carousel')!;
        await handler({ topic: 'test topic', image_model: 'flux-pro' });

        const imageCall = mockCallEdge.mock.calls.find(c => c[0] === 'kie-image-generate')!;
        const body = imageCall[1] as { prompt: string; intendedText: string };

        // intendedText is exactly the two capped segments joined — max 16 words.
        expect(body.intendedText.split(/\s+/).length).toBeLessThanOrEqual(16);
        // The full 11-word headline and 20-word body must NOT appear verbatim
        // in the prompt sent to the image model — they were capped to 8 words
        // each before being joined into the prompt string.
        expect(body.prompt).not.toContain(
          'This Headline Runs On For Many More Than Eight Words Total'
        );
        expect(body.prompt).not.toContain(
          'This body copy also runs on for many more than eight words so truncation has real work to do'
        );
        // But the FIRST 8 words of the headline must still be present —
        // word-boundary truncation, not omission.
        expect(body.prompt).toContain('This Headline Runs On For Many More Than');
      });
    });

    // ─────────────────────────────────────────────────────────────────────
    // Issue #3134 Phase 2 — HTML-composite rail retarget (ship-dark, flag:
    // CREATE_CAROUSEL_COMPOSITE_RAIL). Default OFF: every test elsewhere in
    // this file runs with the flag unset and pins the legacy baked-text
    // behavior. This block covers both states explicitly.
    // ─────────────────────────────────────────────────────────────────────
    describe('#3134 Phase 2 — HTML composite rail', () => {
      const FLAG = 'CREATE_CAROUSEL_COMPOSITE_RAIL';
      let priorFlagValue: string | undefined;

      beforeEach(() => {
        priorFlagValue = process.env[FLAG];
      });

      afterEach(() => {
        if (priorFlagValue === undefined) delete process.env[FLAG];
        else process.env[FLAG] = priorFlagValue;
      });

      function makeUniqueTextCarouselResponse(slideCount = 2) {
        return {
          data: {
            carousel: {
              id: 'carousel_composite_test',
              slides: Array.from({ length: slideCount }, (_, i) => ({
                slideNumber: i + 1,
                headline: `UniqueHeadlineMarker${i + 1}`,
                body: `UniqueBodyMarker${i + 1} with several more words trailing on past eight`,
                emphasisWords: ['KEY'],
                ...(i === slideCount - 1 ? { ctaText: 'UniqueCtaMarker' } : {}),
              })),
              credits: { estimated: 10 + slideCount * 2, used: 10 + slideCount * 2 },
            },
          },
          error: null,
        };
      }

      it('flag OFF (default/unset): legacy raw-bake path is byte-for-byte unchanged — no compositeSlide field, rawImageMode still true, headline baked into the prompt', async () => {
        delete process.env[FLAG];
        mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
        mockCallEdge.mockResolvedValueOnce(makeUniqueTextCarouselResponse(2));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_1'));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_2'));

        const handler = server.getHandler('create_carousel')!;
        await handler({ topic: 'test topic', image_model: 'flux-pro' });

        expect(mockCallEdge).toHaveBeenCalledWith(
          'generate-carousel',
          expect.objectContaining({ rawImageMode: true }),
          { timeoutMs: 60_000 }
        );

        const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
        expect(imageCalls).toHaveLength(2);
        for (const call of imageCalls) {
          const body = call[1] as Record<string, unknown>;
          expect(body).not.toHaveProperty('compositeSlide');
          // Legacy path still bakes the (capped) headline directly into the prompt.
          expect(body.prompt as string).toContain('UniqueHeadlineMarker');
        }
      });

      it('flag explicitly "false": treated identically to unset (legacy path)', async () => {
        process.env[FLAG] = 'false';
        mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
        mockCallEdge.mockResolvedValueOnce(makeUniqueTextCarouselResponse(1));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_1'));

        const handler = server.getHandler('create_carousel')!;
        await handler({ topic: 'test topic', image_model: 'flux-pro' });

        const imageCall = mockCallEdge.mock.calls.find(c => c[0] === 'kie-image-generate')!;
        const body = imageCall[1] as Record<string, unknown>;
        expect(body).not.toHaveProperty('compositeSlide');
        expect(body.prompt as string).toContain('UniqueHeadlineMarker');
      });

      it('flag ON: the image prompt sent to the model contains ZERO slide text (headline/body absent)', async () => {
        process.env[FLAG] = 'true';
        mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
        mockCallEdge.mockResolvedValueOnce(makeUniqueTextCarouselResponse(2));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_1'));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_2'));

        const handler = server.getHandler('create_carousel')!;
        await handler({ topic: 'test topic', image_model: 'flux-pro' });

        const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
        expect(imageCalls).toHaveLength(2);
        const slides = makeUniqueTextCarouselResponse(2).data.carousel.slides;
        imageCalls.forEach((call, i) => {
          const body = call[1] as Record<string, unknown>;
          const prompt = body.prompt as string;
          expect(prompt).not.toContain(slides[i].headline);
          expect(prompt).not.toContain(slides[i].body);
          // Still carries the topic + the mirrored no-text contract.
          expect(prompt).toContain('test topic');
          expect(prompt).toContain(
            'Absolutely NO text, letters, words, numbers, captions, labels, logos, watermarks, or signage'
          );
        });
      });

      it('flag ON: the composite request carries the EXACT (untruncated) slide text — no MAX_BAKED_TEXT_WORDS clamp', async () => {
        process.env[FLAG] = 'true';
        const longHeadline =
          'This Headline Runs On For Many More Than Eight Words Total And Then Some More';
        const longBody =
          'This body copy also runs on for many more than eight words so truncation would have real work to do here';
        mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
        mockCallEdge.mockResolvedValueOnce({
          data: {
            carousel: {
              id: 'carousel_exact_text',
              slides: [
                { slideNumber: 1, headline: longHeadline, body: longBody, emphasisWords: [] },
              ],
              credits: { estimated: 12, used: 12 },
            },
          },
          error: null,
        });
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_1'));

        const handler = server.getHandler('create_carousel')!;
        await handler({ topic: 'test topic', image_model: 'flux-pro' });

        const imageCall = mockCallEdge.mock.calls.find(c => c[0] === 'kie-image-generate')!;
        const body = imageCall[1] as {
          compositeSlide: { headline: string; body: string; kind: string; packId: string };
          intendedText: string;
        };
        expect(body.compositeSlide).toBeDefined();
        // Exact, untruncated — every word of both the 14-word headline and the
        // 21-word body must survive verbatim, unlike the legacy 8-word clamp.
        expect(body.compositeSlide.headline).toBe(longHeadline);
        expect(body.compositeSlide.body).toBe(longBody);
        expect(body.compositeSlide.kind).toBe('cover_hook'); // slide 1 of 1
        expect(body.compositeSlide.packId).toBe('sn_signal_carousel_v1');
        // intendedText (OCR read-back target) is also the full, uncapped text.
        expect(body.intendedText).toBe(`${longHeadline} ${longBody}`);
      });

      it('flag ON: omits rawImageMode from the generate-carousel call (template-composited caller)', async () => {
        process.env[FLAG] = 'true';
        mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
        mockCallEdge.mockResolvedValueOnce(makeUniqueTextCarouselResponse(1));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_1'));

        const handler = server.getHandler('create_carousel')!;
        await handler({ topic: 'test topic', image_model: 'flux-pro' });

        const carouselCall = mockCallEdge.mock.calls.find(c => c[0] === 'generate-carousel')!;
        expect(carouselCall[1]).not.toHaveProperty('rawImageMode');
      });

      it('flag ON: derives the correct positional slide kind (cover_hook / interior / cta)', async () => {
        process.env[FLAG] = 'true';
        mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
        mockCallEdge.mockResolvedValueOnce(makeUniqueTextCarouselResponse(3));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_1'));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_2'));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_3'));

        const handler = server.getHandler('create_carousel')!;
        await handler({ topic: 'test topic', image_model: 'flux-pro' });

        const imageCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate');
        const kinds = imageCalls.map(
          call => (call[1] as { compositeSlide: { kind: string } }).compositeSlide.kind
        );
        expect(kinds).toEqual(['cover_hook', 'problem', 'cta']);
        expect(imageCalls[2]?.[1]).toMatchObject({
          intendedText:
            'UniqueHeadlineMarker3 UniqueBodyMarker3 with several more words trailing on past eight UniqueCtaMarker',
          compositeSlide: {
            body: expect.stringContaining('UniqueBodyMarker3'),
            ctaText: 'UniqueCtaMarker',
          },
        });
      });

      it('flag ON but a non-default template_pack_id: falls back to the legacy baked-text path (compositing is Signal-pack-only for this cut)', async () => {
        process.env[FLAG] = 'true';
        mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
        mockCallEdge.mockResolvedValueOnce(makeUniqueTextCarouselResponse(1));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_1'));

        const handler = server.getHandler('create_carousel')!;
        await handler({
          topic: 'test topic',
          image_model: 'flux-pro',
          template_pack_id: 'sn_showcase_ad_v1',
        });

        const imageCall = mockCallEdge.mock.calls.find(c => c[0] === 'kie-image-generate')!;
        const body = imageCall[1] as Record<string, unknown>;
        expect(body).not.toHaveProperty('compositeSlide');
        expect(body.prompt as string).toContain('UniqueHeadlineMarker1');

        const carouselCall = mockCallEdge.mock.calls.find(c => c[0] === 'generate-carousel')!;
        expect(carouselCall[1]).toHaveProperty('rawImageMode', true);
      });

      // #3255 review (P2): an omitted template_pack_id must NOT imply Signal
      // when the caller explicitly overrides template_id — generate-carousel
      // only resolves Signal-pack geometry when templatePackId is explicitly
      // sent; an explicit template_id (e.g. 'product-showcase') otherwise
      // always takes the legacy TEMPLATES[template_id] path server-side, so
      // forcing the Signal HTML layout on top of that text would use the
      // wrong template geometry.
      it('flag ON + explicit template_id override (no template_pack_id): falls back to the legacy baked-text path', async () => {
        process.env[FLAG] = 'true';
        mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
        mockCallEdge.mockResolvedValueOnce(makeUniqueTextCarouselResponse(1));
        mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_1'));

        const handler = server.getHandler('create_carousel')!;
        await handler({
          topic: 'test topic',
          image_model: 'flux-pro',
          template_id: 'product-showcase',
        });

        const imageCall = mockCallEdge.mock.calls.find(c => c[0] === 'kie-image-generate')!;
        const body = imageCall[1] as Record<string, unknown>;
        expect(body).not.toHaveProperty('compositeSlide');
        expect(body.prompt as string).toContain('UniqueHeadlineMarker1');

        const carouselCall = mockCallEdge.mock.calls.find(c => c[0] === 'generate-carousel')!;
        expect(carouselCall[1]).toHaveProperty('rawImageMode', true);
        expect(carouselCall[1]).toHaveProperty('templateId', 'product-showcase');
      });
    });
  });
});

describe('models our supplier stopped serving are not offered', () => {
  const server = createMockServer();
  registerCarouselTools(server as any);
  registerContentTools(server as any);
  // Preserve the registered schemas when another suite clears mock history.
  const registrations = [...server.tool.mock.calls];
  const field = (tool: string, name: string) =>
    registrations.find(call => call[0] === tool)![2][name];

  it('Midjourney, for a carousel or a picture', () => {
    expect(field('create_carousel', 'image_model').safeParse('midjourney').success).toBe(false);
    expect(field('generate_image', 'model').safeParse('midjourney').success).toBe(false);
    expect(field('generate_image', 'model').safeParse('nano-banana').success).toBe(true);
  });

  it('Veo Fast and Veo Quality', () => {
    expect(field('generate_video', 'model').safeParse('veo3-fast').success).toBe(false);
    expect(field('generate_video', 'model').safeParse('veo3-quality').success).toBe(false);
    expect(field('generate_video', 'model').safeParse('grok-imagine').success).toBe(true);
  });
});

/**
 * 2026-11-10: every other tool names this platform 'twitter'; the two carousel
 * tools alone used 'x', so a client that carried 'twitter' over was rejected
 * by input validation (-32602) before the handler ran. The alias is applied
 * before validation and must not change the advertised enum (tools.lock).
 */
describe.each([
  ['create_carousel', registerCarouselTools],
  ['generate_carousel', registerContentTools],
])('%s platform alias', (toolName, register) => {
  const server = createMockServer();
  register(server as any);
  const registration = server.tool.mock.calls.find(call => call[0] === toolName)!;
  const platform = registration[2].platform;

  it("accepts 'twitter' and normalises it to 'x'", () => {
    const parsed = platform.safeParse('twitter');
    expect(parsed.success).toBe(true);
    expect(parsed.data).toBe('x');
  });

  it.each(['linkedin', 'instagram', 'tiktok', 'x'])('still accepts %s unchanged', value => {
    expect(platform.safeParse(value)).toMatchObject({ success: true, data: value });
  });

  it('stays optional and still rejects unknown platforms', () => {
    expect(platform.safeParse(undefined).success).toBe(true);
    expect(platform.safeParse('facebook').success).toBe(false);
  });
});

describe.each([
  ['create_carousel', registerCarouselTools, { image_model: 'flux-pro' }],
  ['generate_carousel', registerContentTools, {}],
] as const)('%s for a platform that cannot publish carousels', (toolName, register, extra) => {
  const args = { topic: 'Five onboarding mistakes', slide_count: 3, ...extra };
  let handler: (input: Record<string, unknown>) => Promise<{
    isError?: boolean;
    content: Array<{ text: string }>;
  }>;

  beforeEach(() => {
    vi.clearAllMocks();
    const server = createMockServer();
    register(server as any);
    handler = server.getHandler(toolName)! as typeof handler;
    mockCallEdge.mockResolvedValue(makeCarouselResponse() as any);
  });

  it.each([
    ['linkedin', 'LinkedIn'],
    ['tiktok', 'TikTok'],
    ['x', 'X'],
  ])('refuses %s before any paid call', async (platform, name) => {
    const result = await handler({ ...args, platform });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(`can't publish a multi-slide post to ${name}`);
    expect(result.content[0].text).toContain('no credits were used');
    expect(mockCallEdge).not.toHaveBeenCalled();
  });

  it('answers 400 over REST, without looking up the project', async () => {
    const result = await handler({ ...args, platform: 'linkedin', request_id: 'req-carousel-1' });
    // The SDK drops structuredContent for these tools, so check the text on its own too.
    expect(httpStatusForResult(result as never)).toBe(400);
    expect(httpStatusForResult({ isError: true, content: result.content } as never)).toBe(400);
    expect(mockResolveProjectStrict).not.toHaveBeenCalled();
  });

  it.each(['instagram', undefined])('still generates for platform %s', async platform => {
    await handler({ ...args, platform });
    expect(mockCallEdge.mock.calls.some(call => call[0] === 'generate-carousel')).toBe(true);
  });
});

describe('carouselViolationGuidance', () => {
  it('says nothing when there are no violations to show', () => {
    expect(carouselViolationGuidance(undefined)).toBe('');
    expect(carouselViolationGuidance([])).toBe('');
  });

  it('lists each broken rule with its text and says how to retry', () => {
    const text = carouselViolationGuidance([
      { rule: 'unsupported_number', text: 'Save 40% today' },
      { rule: 'unsupported_url', text: 'Visit [link]' },
    ]);
    expect(text).toContain('Rules the generated text broke (2):');
    expect(text).toContain('- unsupported_number: "Save 40% today"');
    expect(text).toContain('- unsupported_url: "Visit [link]"');
    expect(text).toContain('No credits were charged.');
    expect(text).toContain('then call create_carousel again.');
  });
});

describe('create_carousel: a constraint failure names the rules', () => {
  it('appends the allowlisted violations to the error the assistant sees', async () => {
    const server = createMockServer();
    registerCarouselTools(server as never);
    vi.mocked(resolveProjectStrict).mockResolvedValue({ projectId: 'proj-1' } as never);
    vi.mocked(getDefaultUserId).mockResolvedValue('user-1');
    vi.mocked(callEdgeFunction).mockResolvedValue({
      data: null,
      error:
        'carousel_text_violates_constraints: Generated carousel text violates the supplied constraints.',
      failure: {
        kind: 'http',
        status: 422,
        details: { violations: [{ rule: 'unsupported_number', text: '3 signs' }] },
      },
    });
    const handler = server.getHandler('create_carousel')!;
    const result = await handler({
      topic: 'Reuse your best post idea',
      slide_count: 3,
      image_model: 'nano-banana',
    });
    expect(result.isError).toBe(true);
    const text = result.content[0].text as string;
    expect(text).toContain('Carousel text generation failed: carousel_text_violates_constraints');
    expect(text).toContain('- unsupported_number: "3 signs"');
    expect(text).toContain('then call create_carousel again.');
  });
});

describe('create_carousel: relays the server text check', () => {
  const run = async (ruleCheck: unknown) => {
    vi.clearAllMocks();
    const server = createMockServer();
    registerCarouselTools(server as any);
    const response = makeCarouselResponse(2);
    if (ruleCheck !== undefined)
      (response.data.carousel as Record<string, unknown>).rule_check = ruleCheck;
    mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
    mockCallEdge.mockResolvedValueOnce(response);
    mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_job_1'));
    mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_job_2'));
    const result = await server.getHandler('create_carousel')!({
      topic: '5 pricing mistakes',
      image_model: 'flux-pro',
      response_format: 'json',
    });
    return JSON.parse(result.content[0].text as string).data;
  };

  it('passes rule_check through, including the rewrite counts', async () => {
    const check = { passed: true, attempts: 1, baked_rewrite: { over: 7, fixed: 7, rounds: 1 } };
    expect((await run(check)).ruleCheck).toEqual(check);
  });

  it('reports null when the server sent none', async () => {
    expect((await run(undefined)).ruleCheck).toBeNull();
  });
});

describe('create_carousel: a rate-limited slide waits and retries', () => {
  const ok = (jobId: string) => ({
    data: { taskId: jobId, asyncJobId: jobId, status: 'processing', creditsDeducted: 15 },
    error: null,
  });
  const limited = (retryAfterMs?: number) => ({
    data: null,
    error: 'Rate limit exceeded (HTTP 429). Wait 13s before retrying. Reduce request frequency.',
    // The gateway's own per-tool limit: refused before anything is reserved, and labelled.
    failure: {
      kind: 'http' as const,
      status: 429,
      code: 'tool_rate_limit',
      ...(retryAfterMs ? { retryAfterMs } : {}),
    },
  });

  describe('submitWithRateLimitRetry', () => {
    const run = (replies: unknown[], startedAt = 0, clock = () => 0) => {
      const call = vi.fn(
        async () => replies[Math.min(call.mock.calls.length - 1, replies.length - 1)]
      );
      const sleep = vi.fn(async (_ms: number) => undefined);
      return {
        call,
        sleep,
        done: submitWithRateLimitRetry(call as never, { startedAt, now: clock, sleep }),
      };
    };

    it('returns a first success without waiting', async () => {
      const { call, sleep, done } = run([ok('a')]);
      expect(await done).toEqual(ok('a'));
      expect(call).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it('waits the stated time, then retries', async () => {
      const { call, sleep, done } = run([limited(13_000), ok('a')]);
      expect(await done).toEqual(ok('a'));
      expect(sleep).toHaveBeenCalledWith(13_250);
      expect(call).toHaveBeenCalledTimes(2);
    });

    it('caps a long stated wait and uses a default when none is stated', async () => {
      const long = run([limited(120_000), ok('a')]);
      await long.done;
      expect(long.sleep).toHaveBeenCalledWith(SLIDE_RATE_LIMIT_MAX_WAIT_MS);
      const none = run([limited(), ok('a')]);
      await none.done;
      expect(none.sleep).toHaveBeenCalledWith(15_250);
    });

    it('stops after the retry cap and returns the rate-limit failure', async () => {
      const { call, done } = run([limited(1_000)]);
      expect(await done).toEqual(limited(1_000));
      expect(call).toHaveBeenCalledTimes(1 + SLIDE_RATE_LIMIT_MAX_RETRIES);
    });

    it('does not wait when the wait would pass the tool deadline', async () => {
      const { call, sleep, done } = run([limited(13_000), ok('a')], 0, () => 40_000);
      expect(await done).toEqual(limited(13_000));
      expect(sleep).not.toHaveBeenCalled();
      expect(call).toHaveBeenCalledTimes(1);
    });

    it('does not retry a 429 that is not the gateway tool limit', async () => {
      // A 429 from the image function arrives after the gateway reserved the key's daily
      // allowance, and that reservation is not released: repeating it would hold more.
      const downstream = {
        data: null,
        error:
          'Rate limit exceeded (HTTP 429). Wait 13s before retrying. Reduce request frequency.',
        failure: { kind: 'http' as const, status: 429, retryAfterMs: 13_000 },
      };
      const { call, sleep, done } = run([downstream, ok('a')]);
      expect(await done).toEqual(downstream);
      expect(call).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it('does not retry other failures', async () => {
      const injection = {
        data: null,
        error: 'INJECTION_DETECTED: Request rejected',
        failure: { kind: 'http' as const, status: 400 },
      };
      const { call, done } = run([injection, ok('a')]);
      expect(await done).toEqual(injection);
      expect(call).toHaveBeenCalledTimes(1);
    });
  });

  it('the retry deadline counts from the start of the tool call, including a slow brand lookup', async () => {
    vi.clearAllMocks();
    const server = createMockServer();
    registerCarouselTools(server as any);
    mockResolveProjectStrict.mockResolvedValueOnce({ projectId: 'brand-1' });
    // The lookup before the text call takes 46 s: past the 45 s deadline before any slide is sent.
    mockCallEdge.mockImplementationOnce(
      () =>
        new Promise(resolve =>
          setTimeout(() => resolve({ data: null, error: null }), 46_000)
        ) as never
    );
    mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(2));
    mockCallEdge.mockResolvedValueOnce(limited(2_000) as never);
    mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_job_2'));
    // No reply is queued for a retry: a third image request would be the bug.

    vi.useFakeTimers();
    try {
      const pending = server.getHandler('create_carousel')!({
        topic: '5 pricing mistakes',
        image_model: 'flux-pro',
        brand_id: 'brand-1',
      });
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await pending;
      const text = result.content[0].text as string;
      expect(mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate')).toHaveLength(2);
      expect(text).toContain('WARNING: 1/2 image generations failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a slide refused with 429 gets its image on the retry, and the carousel reports no failed slide', async () => {
    vi.clearAllMocks();
    const server = createMockServer();
    registerCarouselTools(server as any);
    mockCallEdge.mockResolvedValueOnce({ data: null, error: null });
    mockCallEdge.mockResolvedValueOnce(makeCarouselResponse(3));
    mockCallEdge.mockResolvedValueOnce(limited(2_000) as never);
    mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_job_2'));
    mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_job_3'));
    mockCallEdge.mockResolvedValueOnce(makeImageResponse('img_job_1'));

    vi.useFakeTimers();
    try {
      const pending = server.getHandler('create_carousel')!({
        topic: '5 pricing mistakes',
        image_model: 'flux-pro',
      });
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;
      const text = result.content[0].text as string;
      expect(text).toContain('3 image jobs');
      expect(text).toContain('img_job_1');
      expect(text).not.toContain('WARNING');
      expect(mockCallEdge.mock.calls.filter(c => c[0] === 'kie-image-generate')).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
