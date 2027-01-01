import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { createMockServer } from '../test-setup.js';
import { registerContentTools } from './content.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import {
  getSupabaseClient,
  getDefaultUserId,
  getDefaultProjectId,
  listAccessibleProjectsWithAccountStatus,
  resolveProjectStrict,
} from '../lib/supabase.js';
import { MCP_VERSION } from '../lib/version.js';

const mockCallEdge = vi.mocked(callEdgeFunction);
const mockGetClient = vi.mocked(getSupabaseClient);
const mockGetUserId = vi.mocked(getDefaultUserId);
const mockGetProjectId = vi.mocked(getDefaultProjectId);
const mockListProjects = vi.mocked(listAccessibleProjectsWithAccountStatus);
const mockResolveProjectStrict = vi.mocked(resolveProjectStrict);

// Build a chainable Supabase query that resolves to a custom value.
function chainMock(resolvedValue = { data: null, error: null }) {
  const c: Record<string, any> = {};
  ['select', 'eq', 'or', 'limit', 'maybeSingle', 'order', 'gte', 'in'].forEach(m => {
    c[m] = vi.fn().mockReturnValue(c);
  });
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  c.then = (resolve: Function) => resolve(resolvedValue);
  c.catch = () => c;
  c.finally = () => c;
  return c;
}

describe('content tools', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('MCP_IMAGE_CREDIT_LIMIT_ENABLED', undefined);
    mockResolveProjectStrict.mockImplementation(async explicitProjectId => ({
      projectId: explicitProjectId ?? 'test-project-id',
    }));
    server = createMockServer();
    registerContentTools(server as any);
  });

  afterEach(() => vi.unstubAllEnvs());

  // -------------------------------------------------------------------------
  // generate_video
  // -------------------------------------------------------------------------
  describe('generate_video', () => {
    it('accepts seedance-2.5 for a 30-second single shot with native audio', async () => {
      const registrationCall = (server.tool as any).mock.calls.find(
        (call: unknown[]) => call[0] === 'generate_video'
      );
      const shape = registrationCall![2] as Record<string, z.ZodTypeAny>;
      expect(shape.model.safeParse('seedance-2.5').success).toBe(true);
      expect(shape.duration.safeParse(30).success).toBe(true);
      expect(shape.duration.description).toContain('seedance-2.5: 4–30 s single shot');

      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'job-sd25',
          taskId: 'task-sd25',
          model: 'seedance-2.5',
          creditsDeducted: 1890,
          estimatedTime: 60,
          status: 'pending',
        },
        error: null,
      });
      await server.getHandler('generate_video')!({
        prompt: 'test',
        model: 'seedance-2.5',
        duration: 30,
      });
      expect(mockCallEdge).toHaveBeenCalledWith(
        'kie-video-generate',
        expect.objectContaining({ model: 'seedance-2.5', duration: 30, enableAudio: true }),
        { timeoutMs: 30_000 }
      );
    });

    it('accepts common duration bounds of 1–30 seconds', () => {
      const registration = server.tool.mock.calls.find(call => call[0] === 'generate_video')!;
      const duration = registration[2].duration;
      expect(duration.safeParse(1).success).toBe(true);
      expect(duration.safeParse(4.5).success).toBe(false);
      expect(duration.safeParse(5.01).success).toBe(false);
      expect(duration.safeParse(30).success).toBe(true);
      expect(duration.safeParse(0).success).toBe(false);
      expect(duration.safeParse(31).success).toBe(false);
    });

    it.each([
      ['veo3-lite', 8, true],
      ['muse-2', 5, true],
      ['seedance-2.6-flash', 5, true],
      ['seedance-2.6', 5, true],
      ['grok-imagine-1.5', 5, true],
      ['minimax-h3', 5, false],
      ['wan-3.0', 5, true],
      ['kling-4-flash', 5, false],
    ])('sends the default duration and audio for %s', async (model, duration, enableAudio) => {
      mockCallEdge.mockResolvedValueOnce({
        data: { asyncJobId: 'video-job' },
        error: null,
      });
      await server.getHandler('generate_video')!({ prompt: 'test', model });
      expect(mockCallEdge.mock.lastCall?.[1]).toMatchObject({ model, duration, enableAudio });
    });

    it('rejects unsupported veo3-lite resolution overrides before dispatch and dispatches valid 8s/1080p settings', async () => {
      const rejected = await server.getHandler('generate_video')!({
        prompt: 'test',
        model: 'veo3-lite',
        duration: 15,
        resolution: '480p',
        enable_audio: false,
      });
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent?.error?.error_type).toBe('validation_error');
      expect(mockCallEdge).not.toHaveBeenCalled();

      mockCallEdge.mockResolvedValueOnce({ data: { asyncJobId: 'video-job' }, error: null });
      await server.getHandler('generate_video')!({
        prompt: 'test',
        model: 'veo3-lite',
        resolution: '1080p',
        enable_audio: true,
      });
      expect(mockCallEdge.mock.lastCall?.[1]).toMatchObject({
        duration: 8,
        resolution: '1080p',
        enableAudio: true,
      });
    });

    it('describes the balance check and the accepted-job charge without promising an estimate', () => {
      const registrationCall = (server.tool as any).mock.calls.find(
        (call: unknown[]) => call[0] === 'generate_video'
      );
      expect(registrationCall).toBeTruthy();

      const description = registrationCall![1] as string;
      expect(description).toContain('get_credit_balance');
      expect(description).toContain('credits charged');
      expect(description).not.toMatch(/returned estimate|preflight estimate/i);

      const shape = registrationCall![2] as Record<string, z.ZodTypeAny>;
      expect(shape.enable_audio.description).toContain('confirm sufficient balance');
      expect(shape.enable_audio.description).not.toMatch(/inspect the estimate/i);
    });

    it('calls kie-video-generate with correct default params', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'job-1',
          taskId: 'task-1',
          model: 'kling-3',
          creditsDeducted: 10,
          estimatedTime: 60,
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      await handler({ prompt: 'a sunset over the ocean', model: 'kling-3' });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'kie-video-generate',
        {
          prompt: 'a sunset over the ocean',
          model: 'kling-3',
          duration: 5,
          aspectRatio: '16:9',
          // 2026-07-13: enable_audio now defaults FALSE (cost control — the old
          // `?? true` default silently multiplied kling-family costs).
          enableAudio: false,
          projectId: 'test-project-id',
        },
        { timeoutMs: 30_000 }
      );
    });

    it('passes project_id through to the EF as projectId', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'job-p1',
          taskId: 'task-p1',
          model: 'veo3-lite',
          creditsDeducted: 35,
          estimatedTime: 60,
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      await handler({ prompt: 'brand clip', model: 'veo3-lite', project_id: 'proj-123' });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'kie-video-generate',
        expect.objectContaining({ projectId: 'proj-123' }),
        { timeoutMs: 30_000 }
      );
    });

    it('fails closed before provider work when video project scope is ambiguous', async () => {
      mockResolveProjectStrict.mockResolvedValueOnce({
        error: 'project_id is required — your account has 2 projects.',
      });

      const handler = server.getHandler('generate_video')!;
      const result = await handler({ prompt: 'brand clip', model: 'veo3-lite' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('project_id is required');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('honors an explicit enable_audio: true', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'job-a1',
          taskId: 'task-a1',
          model: 'kling-3',
          creditsDeducted: 150,
          estimatedTime: 60,
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      await handler({ prompt: 'test', model: 'kling-3', enable_audio: true });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'kie-video-generate',
        expect.objectContaining({ enableAudio: true }),
        { timeoutMs: 30_000 }
      );
    });

    it('defaults enable_audio to TRUE for seedance-2 (native audio-video, no cost multiplier)', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'job-sd1',
          taskId: 'task-sd1',
          model: 'seedance-2',
          creditsDeducted: 328,
          estimatedTime: 60,
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      await handler({ prompt: 'test', model: 'seedance-2' });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'kie-video-generate',
        expect.objectContaining({ enableAudio: true }),
        { timeoutMs: 30_000 }
      );
    });

    it('defaults enable_audio to TRUE for seedance-2-fast', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'job-sd2',
          taskId: 'task-sd2',
          model: 'seedance-2-fast',
          creditsDeducted: 264,
          estimatedTime: 60,
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      await handler({ prompt: 'test', model: 'seedance-2-fast' });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'kie-video-generate',
        expect.objectContaining({ enableAudio: true }),
        { timeoutMs: 30_000 }
      );
    });

    it('honors an explicit enable_audio: false for seedance-2 (opt-out still works)', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'job-sd3',
          taskId: 'task-sd3',
          model: 'seedance-2',
          creditsDeducted: 328,
          estimatedTime: 60,
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      await handler({ prompt: 'test', model: 'seedance-2', enable_audio: false });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'kie-video-generate',
        expect.objectContaining({ enableAudio: false }),
        { timeoutMs: 30_000 }
      );
    });

    it('returns asyncJobId preferentially over taskId', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'async-1',
          taskId: 'task-1',
          model: 'veo3-lite',
          creditsDeducted: 10,
          estimatedTime: 60,
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      const result = await handler({ prompt: 'test', model: 'veo3-lite' });

      const text = result.content[0].text;
      expect(text).toContain('Job ID: async-1');
      expect(text).not.toContain('Job ID: task-1');
      expect(text).toContain('Credits used: 10');
      expect(text).toContain('Estimated time: ~60 seconds');
    });

    it('falls back cleanly when response omits model and creditsDeducted', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'async-sparse',
          taskId: 'task-sparse',
          status: 'queued',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      const result = await handler({ prompt: 'test', model: 'veo3-fast' });
      const text = result.content[0].text as string;

      expect(result.isError).toBeFalsy();
      expect(text).toContain('Model: veo3-fast');
      expect(text).not.toMatch(/\b(undefined|NaN)\b/);
    });

    it('returns isError when edge function errors', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Rate limit exceeded',
      });

      const handler = server.getHandler('generate_video')!;
      const result = await handler({ prompt: 'test', model: 'kling' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Rate limit exceeded');
    });

    it('returns isError when no job ID in response', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: null,
          taskId: null,
          model: 'veo3-lite',
          creditsDeducted: 0,
          estimatedTime: 0,
          status: 'failed',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      const result = await handler({ prompt: 'test', model: 'veo3-lite' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('no job ID returned');
    });

    it('returns JSON envelope when response_format=json', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'vid-json-1',
          taskId: 'task-json-1',
          model: 'veo3-lite',
          creditsDeducted: 120,
          estimatedTime: 60,
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      const result = await handler({
        prompt: 'test json',
        model: 'veo3-lite',
        response_format: 'json',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBe(MCP_VERSION);
      expect(parsed.data.jobId).toBe('vid-json-1');
      expect(parsed.data.model).toBe('veo3-lite');
      expect(parsed.data.estimatedTime).toBe(60);
      expect(result.isError).toBeUndefined();
    });

    it('passes optional image_url and end_frame_url when provided', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'vid-frame-1',
          taskId: null,
          model: 'kling-3',
          creditsDeducted: 100,
          estimatedTime: 90,
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      await handler({
        prompt: 'seamless loop',
        model: 'kling-3',
        image_url: 'https://cdn.example.com/start.png',
        end_frame_url: 'https://cdn.example.com/end.png',
      });

      const callBody = mockCallEdge.mock.calls[0][1];
      expect(callBody.imageUrl).toBe('https://cdn.example.com/start.png');
      expect(callBody.endFrameUrl).toBe('https://cdn.example.com/end.png');
    });

    it('includes enable_audio in edge function call', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'vid-audio-1',
          taskId: null,
          model: 'kling-3',
          creditsDeducted: 150,
          estimatedTime: 90,
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      await handler({
        prompt: 'music video',
        model: 'kling-3',
        enable_audio: true,
      });

      const callBody = mockCallEdge.mock.calls[0][1];
      expect(callBody.enableAudio).toBe(true);
    });

    it.each([
      ['grok-imagine', { model: 'grok-imagine', enable_audio: true }, /does not support/i],
      ['wan-2.6', { model: 'wan-2.6', enable_audio: true }, /does not support/i],
      [
        'hailuo-02-standard',
        { model: 'hailuo-02-standard', enable_audio: true },
        /does not support/i,
      ],
      ['seedance-1.5-pro', { model: 'seedance-1.5-pro', enable_audio: true }, /does not support/i],
      [
        'kling-4-flash without reference_image_urls',
        { model: 'kling-4-flash', enable_audio: true },
        /reference_image_urls/i,
      ],
    ])(
      'rejects explicit enable_audio on %s before upstream dispatch',
      async (_label, extra, expected) => {
        const handler = server.getHandler('generate_video')!;
        const res = await handler({ prompt: 'audio request', ...extra });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toMatch(expected);
        expect(mockCallEdge).not.toHaveBeenCalled();
      }
    );

    it('allows kling-4-flash with enable_audio: true and reference_image_urls', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'vid-kling4-audio-1',
          taskId: null,
          model: 'kling-4-flash',
          creditsDeducted: 85,
          estimatedTime: 90,
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      const res = await handler({
        prompt: 'reference clip with original sound',
        model: 'kling-4-flash',
        enable_audio: true,
        reference_image_urls: ['https://cdn.example.com/ref.png'],
      });

      expect(res.isError).toBeFalsy();
      expect(mockCallEdge.mock.calls[0][1].enableAudio).toBe(true);
    });

    it.each([
      [
        'seedance-2.6 end_frame_url without image_url',
        { model: 'seedance-2.6', end_frame_url: 'https://cdn.example.com/end.png' },
        /requires image_url/i,
      ],
      [
        'wan-3.0 end_frame_url without image_url',
        { model: 'wan-3.0', end_frame_url: 'https://cdn.example.com/end.png' },
        /requires image_url/i,
      ],
      [
        'muse-2 with start and end frames',
        {
          model: 'muse-2',
          image_url: 'https://cdn.example.com/start.png',
          end_frame_url: 'https://cdn.example.com/end.png',
        },
        /does not support end_frame_url/i,
      ],
    ])('rejects %s before upstream dispatch', async (_label, extra, expected) => {
      const handler = server.getHandler('generate_video')!;
      const res = await handler({ prompt: 'frame transition', ...extra });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(expected);
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    // 2026-09-15 P0 plumbing (agent-storyboard long-form video plan, step 1 —
    // internal audit notes; this tree is published, so no private-repo path is
    // named here). The prompt cap was 2500 chars and there was no
    // reference-image array at
    // all, so a founder could not send a 5-ref, ~16.7k-char Seedance 2.5 montage
    // prompt through this tool.
    it('accepts a prompt over 2500 chars, up to 30,000 characters', () => {
      const registrationCall = (server.tool as any).mock.calls.find(
        (call: unknown[]) => call[0] === 'generate_video'
      );
      const shape = registrationCall![2] as Record<string, z.ZodTypeAny>;
      const longPrompt = 'a'.repeat(16717);
      expect(shape.prompt.safeParse(longPrompt).success).toBe(true);
      expect(shape.prompt.safeParse('a'.repeat(30000)).success).toBe(true);
      expect(shape.prompt.safeParse('a'.repeat(30001)).success).toBe(false);
    });

    it('describes reference image limits and Seedance ordering semantics', () => {
      const registrationCall = (server.tool as any).mock.calls.find(
        (call: unknown[]) => call[0] === 'generate_video'
      );
      const shape = registrationCall![2] as Record<string, z.ZodTypeAny>;
      const description = shape.reference_image_urls.description as string;
      expect(description).toContain('Seedance 2.5');
      expect(description).toContain('@imageN');
      expect(description).toContain('@image1');
    });

    it('accepts up to 30 reference_image_urls and rejects a 31st', () => {
      const registrationCall = (server.tool as any).mock.calls.find(
        (call: unknown[]) => call[0] === 'generate_video'
      );
      const shape = registrationCall![2] as Record<string, z.ZodTypeAny>;
      const thirty = Array.from({ length: 30 }, (_, i) => `https://cdn.example.com/ref${i}.png`);
      const thirtyOne = [...thirty, 'https://cdn.example.com/ref30.png'];
      expect(shape.reference_image_urls.safeParse(thirty).success).toBe(true);
      expect(shape.reference_image_urls.safeParse(thirtyOne).success).toBe(false);
      expect(shape.reference_image_urls.safeParse(['not-a-url']).success).toBe(false);
    });

    it('forwards reference_image_urls to kie-video-generate as referenceImageUrls, in order', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'job-sd25-refs',
          taskId: null,
          model: 'seedance-2.5',
          creditsDeducted: 1890,
          estimatedTime: 60,
          status: 'pending',
        },
        error: null,
      });

      const referenceImageUrls = [
        'https://cdn.example.com/character.png',
        'https://cdn.example.com/product.png',
        'https://cdn.example.com/location.png',
      ];
      const handler = server.getHandler('generate_video')!;
      await handler({
        prompt: 'multi-reference montage',
        model: 'seedance-2.5',
        duration: 20,
        reference_image_urls: referenceImageUrls,
      });

      const callBody = mockCallEdge.mock.calls[0][1];
      expect(callBody.referenceImageUrls).toEqual(referenceImageUrls);
    });

    it('omits referenceImageUrls from the EF call when reference_image_urls is not provided', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'job-no-refs',
          taskId: null,
          model: 'veo3-lite',
          creditsDeducted: 10,
          estimatedTime: 60,
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_video')!;
      await handler({ prompt: 'no refs here', model: 'veo3-lite' });

      const callBody = mockCallEdge.mock.calls[0][1];
      expect(callBody).not.toHaveProperty('referenceImageUrls');
    });
  });

  // -------------------------------------------------------------------------
  // generate_image
  // -------------------------------------------------------------------------
  describe('generate_image', () => {
    describe('image credit-limit rollout', () => {
      it.each([
        { flag: undefined, maximum: 0 },
        { flag: undefined, maximum: 15 },
        { flag: 'false', maximum: 0 },
        { flag: 'false', maximum: 15 },
        { flag: 'TRUE', maximum: 15 },
        { flag: '1', maximum: 15 },
      ])(
        'rejects capped calls with flag=$flag maximum=$maximum before dispatch',
        async ({ flag, maximum }) => {
          vi.stubEnv('MCP_IMAGE_CREDIT_LIMIT_ENABLED', flag);
          const bound = createMockServer();
          registerContentTools(bound as any);
          const result = await bound.getHandler('generate_image')!({
            prompt: 'test',
            model: 'nano-banana',
            max_credits: maximum,
          });
          expect(result.isError).toBe(true);
          expect(result.structuredContent.error).toMatchObject({
            error_type: 'policy_block',
            reason: 'image_credit_limit_unconfigured',
          });
          expect(result.content[0].text).toContain('No generation was started');
          expect(mockCallEdge).not.toHaveBeenCalled();
          expect(mockResolveProjectStrict).not.toHaveBeenCalled();
        }
      );

      it.each([undefined, 'false', 'true'])(
        'preserves uncapped legacy calls with flag=%s',
        async flag => {
          vi.stubEnv('MCP_IMAGE_CREDIT_LIMIT_ENABLED', flag);
          const bound = createMockServer();
          registerContentTools(bound as any);
          mockCallEdge.mockResolvedValueOnce({
            data: { asyncJobId: 'legacy-image', status: 'pending' },
            error: null,
          });
          const result = await bound.getHandler('generate_image')!({
            prompt: 'test',
            model: 'nano-banana',
          });
          expect(result.isError).toBeUndefined();
          expect(mockCallEdge).toHaveBeenCalledWith(
            'kie-image-generate',
            expect.not.objectContaining({ max_credits: expect.anything() }),
            { timeoutMs: 30_000 }
          );
          expect(mockCallEdge.mock.calls[0][1]).not.toHaveProperty('max_credits');
        }
      );

      it('keeps an off registration blocked after the environment changes to true', async () => {
        vi.stubEnv('MCP_IMAGE_CREDIT_LIMIT_ENABLED', 'false');
        const bound = createMockServer();
        registerContentTools(bound as any);
        vi.stubEnv('MCP_IMAGE_CREDIT_LIMIT_ENABLED', 'true');
        const result = await bound.getHandler('generate_image')!({
          prompt: 'test',
          model: 'nano-banana',
          max_credits: 15,
        });
        expect(result.structuredContent.error.reason).toBe('image_credit_limit_unconfigured');
        expect(mockCallEdge).not.toHaveBeenCalled();
      });

      it('binds an enabled registration until the MCP instance is replaced', async () => {
        vi.stubEnv('MCP_IMAGE_CREDIT_LIMIT_ENABLED', 'true');
        const bound = createMockServer();
        registerContentTools(bound as any);
        vi.stubEnv('MCP_IMAGE_CREDIT_LIMIT_ENABLED', 'false');
        mockCallEdge.mockResolvedValueOnce({
          data: { asyncJobId: 'bound-image', status: 'pending' },
          error: null,
        });
        await bound.getHandler('generate_image')!({
          prompt: 'test',
          model: 'nano-banana',
          max_credits: 15,
        });
        expect(mockCallEdge).toHaveBeenCalledWith(
          'kie-image-generate',
          expect.objectContaining({ max_credits: 15 }),
          { timeoutMs: 30_000 }
        );
      });
    });

    it.each([15, 0])('forwards the approved image ceiling %s unchanged', async max_credits => {
      vi.stubEnv('MCP_IMAGE_CREDIT_LIMIT_ENABLED', 'true');
      server = createMockServer();
      registerContentTools(server as any);
      mockCallEdge.mockResolvedValueOnce({
        data: { asyncJobId: 'img-cap', status: 'pending' },
        error: null,
      });
      await server.getHandler('generate_image')!({
        prompt: 'test',
        model: 'nano-banana',
        max_credits,
      });
      expect(mockCallEdge).toHaveBeenCalledWith(
        'kie-image-generate',
        expect.objectContaining({ max_credits, model: 'nano-banana' }),
        { timeoutMs: 30_000 }
      );
    });

    it('calls kie-image-generate with correct default params', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'img-1',
          taskId: 'task-img-1',
          model: 'muse-image-2',
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_image')!;
      await handler({ prompt: 'a cat in space', model: 'muse-image-2' });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'kie-image-generate',
        {
          prompt: 'a cat in space',
          model: 'muse-image-2',
          aspectRatio: '1:1',
          imageUrl: undefined,
          projectId: 'test-project-id',
        },
        { timeoutMs: 30_000 }
      );
    });

    it('returns job ID on success', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'img-42',
          taskId: null,
          model: 'flux-pro',
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_image')!;
      const result = await handler({ prompt: 'test', model: 'flux-pro' });

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('Job ID: img-42');
      expect(result.content[0].text).toContain('Model: flux-pro');
    });

    it('falls back cleanly when response omits model', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'img-sparse',
          taskId: null,
          status: 'queued',
        },
        error: null,
      });

      const handler = server.getHandler('generate_image')!;
      const result = await handler({ prompt: 'test', model: 'flux-pro' });
      const text = result.content[0].text as string;

      expect(result.isError).toBeFalsy();
      expect(text).toContain('Model: flux-pro');
      expect(text).not.toMatch(/\b(undefined|NaN)\b/);
    });

    it('returns isError on failure', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Service unavailable',
      });

      const handler = server.getHandler('generate_image')!;
      const result = await handler({ prompt: 'test', model: 'imagen4' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Service unavailable');
    });

    it('returns JSON envelope when response_format=json', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'img-json-1',
          taskId: 'task-img-json-1',
          model: 'muse-image-2',
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_image')!;
      const result = await handler({
        prompt: 'test json',
        model: 'muse-image-2',
        response_format: 'json',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBe(MCP_VERSION);
      expect(parsed.data.jobId).toBe('img-json-1');
      expect(parsed.data.model).toBe('muse-image-2');
      expect(result.isError).toBeUndefined();
    });

    it('passes image_url for image-to-image generation', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'img-i2i-1',
          taskId: null,
          model: 'flux-pro',
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_image')!;
      await handler({
        prompt: 'enhance this photo',
        model: 'flux-pro',
        image_url: 'https://cdn.example.com/reference.png',
      });

      const callBody = mockCallEdge.mock.calls[0][1];
      expect(callBody.imageUrl).toBe('https://cdn.example.com/reference.png');
    });

    it('handles aspect_ratio override (non-default)', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          asyncJobId: 'img-ar-1',
          taskId: null,
          model: 'imagen4',
          status: 'pending',
        },
        error: null,
      });

      const handler = server.getHandler('generate_image')!;
      await handler({
        prompt: 'landscape photo',
        model: 'imagen4',
        aspect_ratio: '16:9',
      });

      const callBody = mockCallEdge.mock.calls[0][1];
      expect(callBody.aspectRatio).toBe('16:9');
    });

    it('passes project_id to the generation worker', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { asyncJobId: 'img-project-1', model: 'imagen4', status: 'pending' },
        error: null,
      });

      await server.getHandler('generate_image')!({
        prompt: 'brand asset',
        model: 'imagen4',
        project_id: 'project-123',
      });

      expect(mockCallEdge.mock.calls[0][1]).toEqual(
        expect.objectContaining({ projectId: 'project-123' })
      );
    });

    it('fails closed before image spend when project scope is ambiguous', async () => {
      mockResolveProjectStrict.mockResolvedValueOnce({
        error: 'project_id is required — your account has 2 projects.',
      });

      const result = await server.getHandler('generate_image')!({
        prompt: 'brand asset',
        model: 'imagen4',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('project_id is required');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // check_status
  // -------------------------------------------------------------------------
  describe('check_status', () => {
    const completedJob = {
      id: 'job-abc',
      external_id: 'ext-123',
      status: 'completed',
      job_type: 'video',
      model: 'veo3-fast',
      result_url: 'https://r2.example.com/video.mp4',
      error_message: null,
      credits_cost: 10,
      created_at: '2026-02-10T12:00:00Z',
      completed_at: '2026-02-10T12:01:30Z',
    };

    describe('stored result precedence', () => {
      beforeEach(() => mockCallEdge.mockReset().mockResolvedValue({ data: null, error: null }));
      afterEach(() => mockCallEdge.mockReset().mockResolvedValue({ data: null, error: null }));
      it.each(['text', 'json'])(
        'prefers stored media over live provider results (%s)',
        async format => {
          const stored = 'r2://org_test/user_test/project_test/images/result.webp';
          mockCallEdge
            .mockResolvedValueOnce({
              data: {
                success: true,
                job: { ...completedJob, status: 'processing', result_url: stored },
              },
              error: null,
            })
            .mockResolvedValueOnce({
              data: {
                status: 'completed',
                progress: 100,
                resultUrl: 'https://provider.example/temp.webp',
                allImageUrls: ['https://provider.example/temp.webp'],
                error: null,
              },
              error: null,
            });
          const result = await server.getHandler('check_status')!({
            job_id: 'job-abc',
            response_format: format,
          });
          const text = result.content[0].text;
          expect(text).not.toContain('provider.example');
          if (format === 'json') {
            expect(JSON.parse(text).data).toMatchObject({
              result_url: stored,
              resultUrl: stored,
              r2_key: stored,
              rehost_pending: false,
            });
          } else {
            expect(text).toContain('Media ready: result.webp');
            expect(text).toContain('get_media_url');
            expect(text).not.toContain('org_test');
          }
        }
      );

      it.each(['text', 'json'])(
        'refreshes storage after a provider completes (%s)',
        async format => {
          const stored = 'r2://org_test/user_test/project_test/images/result.webp';
          mockCallEdge
            .mockResolvedValueOnce({
              data: {
                success: true,
                job: { ...completedJob, status: 'processing', result_url: null },
              },
              error: null,
            })
            .mockResolvedValueOnce({
              data: {
                status: 'completed',
                progress: 100,
                resultUrl: 'https://provider.example/temp.webp',
                error: null,
              },
              error: null,
            })
            .mockResolvedValueOnce({
              data: { success: true, job: { ...completedJob, result_url: stored } },
              error: null,
            });
          const result = await server.getHandler('check_status')!({
            job_id: 'job-abc',
            response_format: format,
          });
          expect(result.content[0].text).not.toContain('provider.example');
          expect(mockCallEdge).toHaveBeenNthCalledWith(3, 'mcp-data', {
            action: 'job-status',
            jobId: 'job-abc',
          });
          if (format === 'json') {
            expect(JSON.parse(result.content[0].text).data).toMatchObject({
              result_url: stored,
              r2_key: stored,
              rehost_pending: false,
            });
          } else {
            expect(result.content[0].text).toContain('Media ready: result.webp');
          }
        }
      );

      it('keeps all four stored outputs after a racing completion', async () => {
        const stored = [1, 2, 3, 4].map(
          n => `r2://org_test/user_test/project_test/images/${n}.webp`
        );
        const provider = [1, 2, 3, 4].map(n => `https://provider.example/${n}.webp`);
        // Literal job-status response once every output is stored.
        const completed = {
          success: true,
          job: {
            ...completedJob,
            id: '00000000-0000-4000-8000-000000000001',
            job_type: 'image',
            result_url: stored[0],
            result_metadata: { all_urls: stored },
          },
        };
        mockCallEdge
          .mockResolvedValueOnce({
            data: {
              success: true,
              job: {
                ...completed.job,
                status: 'processing',
                result_url: null,
                result_metadata: null,
              },
            },
            error: null,
          })
          .mockResolvedValueOnce({
            data: {
              status: 'completed',
              progress: 100,
              resultUrl: provider[0],
              allImageUrls: provider,
              error: null,
            },
            error: null,
          })
          .mockResolvedValueOnce({ data: completed, error: null });
        const result = await server.getHandler('check_status')!({
          job_id: completed.job.id,
          response_format: 'json',
        });
        const payload = JSON.parse(result.content[0].text).data;
        expect(payload.all_urls).toEqual(stored);
        expect(payload.allImageUrls).toEqual(stored);
        expect(payload.r2_key).toBe(stored[0]);
        expect(result.content[0].text).not.toContain('provider.example');
        expect(result.content[0].text).not.toContain('provider_diagnostics');
      });

      it('does not invent a singleton when the complete stored list is unavailable', async () => {
        const stored = 'r2://org_test/user_test/project_test/images/1.webp';
        const completed = {
          success: true,
          job: {
            ...completedJob,
            id: '00000000-0000-4000-8000-000000000001',
            user_id: 'test-user-id',
            result_url: stored,
            result_metadata: null,
          },
        };
        mockCallEdge
          .mockResolvedValueOnce({
            data: {
              success: true,
              job: { ...completed.job, status: 'processing', result_url: null },
            },
            error: null,
          })
          .mockResolvedValueOnce({
            data: {
              status: 'completed',
              progress: 100,
              resultUrl: 'https://provider.example/temp.webp',
              allImageUrls: ['https://provider.example/temp.webp'],
              error: null,
            },
            error: null,
          })
          .mockResolvedValueOnce({ data: completed, error: null });
        const result = await server.getHandler('check_status')!({
          job_id: completed.job.id,
          response_format: 'json',
        });
        const payload = JSON.parse(result.content[0].text).data;
        expect(payload.all_urls).toBeNull();
        expect(payload.allImageUrls).toBeNull();
        expect(payload.r2_key).toBe(stored);
        expect(result.content[0].text).not.toContain('provider.example');
      });

      it('labels a live provider URL temporary when storage refresh fails', async () => {
        mockCallEdge
          .mockResolvedValueOnce({
            data: {
              success: true,
              job: { ...completedJob, status: 'processing', result_url: null },
            },
            error: null,
          })
          .mockResolvedValueOnce({
            data: {
              status: 'completed',
              progress: 100,
              resultUrl: 'https://provider.example/temp.webp',
              error: null,
            },
            error: null,
          })
          .mockResolvedValueOnce({ data: null, error: 'Unavailable' });
        const result = await server.getHandler('check_status')!({ job_id: 'job-abc' });
        expect(result.content[0].text).toContain('temporary provider URL');
      });
    });

    it('returns completed job with result_url via mcp-data EF', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, job: completedJob },
        error: null,
      });

      const handler = server.getHandler('check_status')!;
      const result = await handler({ job_id: 'job-abc' });

      expect(result.isError).toBeUndefined();
      const text = result.content[0].text;
      expect(text).toContain('Job: job-abc');
      expect(text).toContain('Status: completed');
      expect(text).toContain('Result URL: https://r2.example.com/video.mp4');
      expect(text).toContain('Completed: 2026-02-10T12:01:30Z');
      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({ action: 'job-status', jobId: 'job-abc' })
      );
    });

    it('polls live status via kie-task-status when job is pending with external_id', async () => {
      const pendingJob = {
        id: 'job-xyz',
        external_id: 'kie-task-99',
        status: 'pending',
        job_type: 'image',
        model: 'midjourney',
        result_url: null,
        error_message: null,
        credits_cost: 5,
        created_at: '2026-02-10T14:00:00Z',
        completed_at: null,
      };

      // First call: mcp-data job lookup; Second call: kie-task-status live poll
      mockCallEdge
        .mockResolvedValueOnce({ data: { success: true, job: pendingJob }, error: null })
        .mockResolvedValueOnce({
          data: {
            taskId: 'kie-task-99',
            status: 'processing',
            progress: 45,
            resultUrl: null,
            allImageUrls: null,
            creditsUsed: null,
            error: null,
          },
          error: null,
        });

      const handler = server.getHandler('check_status')!;
      const result = await handler({ job_id: 'job-xyz' });

      expect(mockCallEdge).toHaveBeenCalledWith('kie-task-status', {
        taskId: 'kie-task-99',
        model: 'midjourney',
      });

      const text = result.content[0].text;
      expect(text).toContain('Status: processing');
      expect(text).toContain('Progress: 45%');
    });

    it('returns "No job found" for unknown ID', async () => {
      // mcp-data returns 404 → callEdgeFunction returns error string
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Job not found',
      });

      const handler = server.getHandler('check_status')!;
      const result = await handler({ job_id: 'nonexistent-id' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('No job found');
      expect(result.content[0].text).not.toMatch(/start the generation again|nonexistent-id/i);
      expect(result.structuredContent.error).toMatchObject({
        error_type: 'not_found',
        recover_with: [expect.stringMatching(/job_id/)],
      });
      expect(mockCallEdge).toHaveBeenCalledTimes(1);
    });

    it('rejects invalid job_id format (special chars)', async () => {
      const handler = server.getHandler('check_status')!;
      const result = await handler({ job_id: 'job; DROP TABLE async_jobs;--' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Invalid job_id format');
      expect(result.structuredContent.error).toMatchObject({
        error_type: 'validation_error',
        recover_with: [expect.stringMatching(/job_id/)],
      });
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('looks up by external_id when UUID lookup returns null', async () => {
      const extJob = {
        id: 'uuid-abc-123',
        external_id: 'kie-ext-456',
        status: 'completed',
        job_type: 'image',
        model: 'midjourney',
        result_url: 'https://r2.example.com/img.png',
        error_message: null,
        credits_cost: 20,
        created_at: '2026-02-12T10:00:00Z',
        completed_at: '2026-02-12T10:01:00Z',
      };

      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, job: extJob },
        error: null,
      });

      const handler = server.getHandler('check_status')!;
      const result = await handler({ job_id: 'kie-ext-456' });

      expect(result.isError).toBeUndefined();
      const text = result.content[0].text;
      expect(text).toContain('Job: uuid-abc-123');
      expect(text).toContain('Status: completed');
      expect(text).toContain('Result URL: https://r2.example.com/img.png');
    });

    it('returns JSON envelope when response_format=json', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, job: completedJob },
        error: null,
      });

      const handler = server.getHandler('check_status')!;
      const result = await handler({ job_id: 'job-json', response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBe(MCP_VERSION);
      expect(parsed.data.id).toBe('job-abc');
      expect(parsed.data.status).toBe('completed');
    });

    it('shows R2 Key label when result_url is an R2 key (not http)', async () => {
      const r2Job = {
        ...completedJob,
        result_url: 'org_1/user_1/images/2026-04-03/abc.png',
      };
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, job: r2Job },
        error: null,
      });

      const handler = server.getHandler('check_status')!;
      const result = await handler({ job_id: 'job-r2' });
      const text = result.content[0].text;
      expect(text).toContain('Media ready:');
      expect(text).toContain('abc.png');
      expect(text).toContain('schedule_post');
      expect(text).not.toContain('org_1/user_1');
    });

    it('includes r2_key in JSON envelope when result_url is R2 key', async () => {
      const r2Job = {
        ...completedJob,
        result_url: 'org_1/user_1/videos/2026-04-03/vid.mp4',
      };
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, job: r2Job },
        error: null,
      });

      const handler = server.getHandler('check_status')!;
      const result = await handler({ job_id: 'job-r2-json', response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.r2_key).toBe('org_1/user_1/videos/2026-04-03/vid.mp4');
    });

    it('surfaces all_urls from result_metadata for multi-output jobs', async () => {
      const multiJob = {
        ...completedJob,
        result_url: 'org_1/user_1/images/2026-04-03/batch_1.png',
        result_metadata: {
          all_urls: [
            'org_1/user_1/images/2026-04-03/batch_1.png',
            'org_1/user_1/images/2026-04-03/batch_2.png',
            'org_1/user_1/images/2026-04-03/batch_3.png',
          ],
        },
      };
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, job: multiJob },
        error: null,
      });

      const handler = server.getHandler('check_status')!;
      const result = await handler({ job_id: 'job-multi' });
      const text = result.content[0].text;
      expect(text).toContain('Media files: 3 outputs available');
      expect(text).not.toContain('org_1/user_1');
    });

    it('includes all_urls in JSON envelope', async () => {
      const multiJob = {
        ...completedJob,
        result_url: 'org_1/user_1/images/abc.png',
        result_metadata: {
          all_urls: ['url1', 'url2'],
        },
      };
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, job: multiJob },
        error: null,
      });

      const handler = server.getHandler('check_status')!;
      const result = await handler({ job_id: 'job-multi-json', response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.all_urls).toEqual(['url1', 'url2']);
    });

    // =========================================================================
    // project discovery disclosure (F1, 2026-07-15)
    // =========================================================================
    describe('projects disclosure', () => {
      it('attaches the projects list when the caller is unscoped (ambiguous)', async () => {
        mockGetProjectId.mockResolvedValueOnce(null);
        mockListProjects.mockResolvedValueOnce([
          { id: 'proj-a', name: 'Brand A', hasConnectedAccounts: true },
          { id: 'proj-b', name: 'Brand B', hasConnectedAccounts: false },
        ]);
        mockCallEdge.mockResolvedValueOnce({
          data: { success: true, job: completedJob },
          error: null,
        });

        const handler = server.getHandler('check_status')!;
        const result = await handler({ job_id: 'job-abc', response_format: 'json' });
        const parsed = JSON.parse(result.content[0].text);
        expect(parsed.data.projects).toEqual([
          { id: 'proj-a', name: 'Brand A', hasConnectedAccounts: true },
          { id: 'proj-b', name: 'Brand B', hasConnectedAccounts: false },
        ]);
      });

      it('omits the projects list when the caller is already scoped', async () => {
        mockCallEdge.mockResolvedValueOnce({
          data: { success: true, job: completedJob },
          error: null,
        });

        const handler = server.getHandler('check_status')!;
        const result = await handler({ job_id: 'job-abc', response_format: 'json' });
        const parsed = JSON.parse(result.content[0].text);
        expect(parsed.data.projects).toBeUndefined();
        // The extra DB round-trip must not run for a well-scoped key.
        expect(mockListProjects).not.toHaveBeenCalled();
      });
    });
  });

  // -------------------------------------------------------------------------
  // generate_carousel
  // -------------------------------------------------------------------------
  describe('generate_carousel', () => {
    it('calls generate-carousel EF with correct params', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          carousel: {
            id: 'carousel_123',
            slides: [
              { slideNumber: 1, headline: 'STOP BEING BROKE', emphasisWords: ['BROKE'] },
              { slideNumber: 2, headline: 'MONEY IS SIMPLE', emphasisWords: ['SIMPLE'] },
            ],
            credits: { estimated: 24, used: 24 },
          },
        },
        error: null,
      });

      const handler = server.getHandler('generate_carousel')!;
      await handler({ topic: 'wealth building' });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'generate-carousel',
        {
          topic: 'wealth building',
          templateId: 'hormozi-authority',
          slideCount: 7,
          aspectRatio: '1:1',
          style: 'hormozi',
          projectId: 'test-project-id',
        },
        { timeoutMs: 60_000 }
      );
    });

    it('returns carousel slides in json format by default', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          carousel: {
            id: 'carousel_456',
            slides: [{ slideNumber: 1, headline: 'TEST', emphasisWords: ['TEST'] }],
            credits: { estimated: 12, used: 12 },
          },
        },
        error: null,
      });

      const handler = server.getHandler('generate_carousel')!;
      const result = await handler({ topic: 'test topic' });

      const text = result.content[0].text;
      const parsed = JSON.parse(text);
      expect(parsed.data.carouselId).toBe('carousel_456');
      expect(parsed.data.slides).toHaveLength(1);
      expect(parsed.data.templateId).toBe('hormozi-authority');
    });

    it('returns text format when requested', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          carousel: {
            id: 'carousel_789',
            slides: [{ slideNumber: 1, headline: 'HELLO WORLD', emphasisWords: ['WORLD'] }],
            credits: { estimated: 12, used: 12 },
          },
        },
        error: null,
      });

      const handler = server.getHandler('generate_carousel')!;
      const result = await handler({ topic: 'greeting', response_format: 'text' });

      const text = result.content[0].text;
      expect(text).toContain('Carousel generated successfully');
      expect(text).toContain('HELLO WORLD');
    });

    it('handles EF error gracefully', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Gemini API error',
      });

      const handler = server.getHandler('generate_carousel')!;
      const result = await handler({ topic: 'test' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Carousel generation failed');
    });

    it('uses custom template and style when provided', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          carousel: {
            id: 'carousel_edu',
            slides: Array.from({ length: 5 }, (_, i) => ({
              slideNumber: i + 1,
              headline: `Tip ${i + 1}`,
            })),
            credits: { estimated: 20, used: 20 },
          },
        },
        error: null,
      });

      const handler = server.getHandler('generate_carousel')!;
      await handler({
        topic: 'productivity tips',
        template_id: 'educational-series',
        style: 'minimal',
        slide_count: 5,
        aspect_ratio: '4:5',
      });

      expect(mockCallEdge).toHaveBeenCalledWith(
        'generate-carousel',
        expect.objectContaining({
          templateId: 'educational-series',
          style: 'minimal',
          slideCount: 5,
          aspectRatio: '4:5',
        }),
        { timeoutMs: 60_000 }
      );
    });

    it('fails closed before carousel spend when project scope is ambiguous', async () => {
      mockResolveProjectStrict.mockResolvedValueOnce({
        error: 'project_id is required — your account has 2 projects.',
      });

      const result = await server.getHandler('generate_carousel')!({ topic: 'test topic' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('project_id is required');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // create_storyboard
  // -------------------------------------------------------------------------
  describe('create_storyboard', () => {
    it('accepts the canonical social-neuron-ai text response and forwards project_id', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          content: '',
          text: JSON.stringify({
            title: 'Launch',
            totalDuration: 15,
            aspectRatio: '9:16',
            characterDescription: 'Creator at a desk',
            frames: [],
          }),
          model: 'gemini-2.5-flash',
        },
        error: null,
      });

      const result = await server.getHandler('create_storyboard')!({
        concept: 'Product launch',
        platform: 'instagram-reels',
        project_id: 'project-123',
        response_format: 'json',
      });

      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.content[0].text).data.title).toBe('Launch');
      expect(mockCallEdge.mock.calls[0][1]).toEqual(
        expect.objectContaining({ projectId: 'project-123' })
      );
    });

    it('returns an error when the AI service returns no storyboard content', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: { text: '' }, error: null });

      const result = await server.getHandler('create_storyboard')!({
        concept: 'Product launch',
        platform: 'tiktok',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('empty response');
    });

    it('fails closed before storyboard spend when project scope is ambiguous', async () => {
      mockResolveProjectStrict.mockResolvedValueOnce({
        error: 'project_id is required — your account has 2 projects.',
      });

      const result = await server.getHandler('create_storyboard')!({
        concept: 'Product launch',
        platform: 'tiktok',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('project_id is required');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // generate_voiceover (2026-07-15: re-routed from the official ElevenLabs API
  // (`elevenlabs-tts`, requires a key SN doesn't hold) onto the kie.ai
  // aggregator pair `kie-tts-generate` (createTask) + `kie-tts-status`
  // (recordInfo poll) — matching image/video/music. See
  // internal audit notes.)
  // -------------------------------------------------------------------------
  describe('generate_voiceover', () => {
    beforeEach(() => {
      // mockReset (not just the outer clearAllMocks) so a leftover
      // mockResolvedValueOnce queue from one test can never leak into the
      // next — several tests here queue many bounded once-responses.
      mockCallEdge.mockReset();
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Drive the fake-timer poll loop until the handler's promise settles. */
    async function flushPolls<T>(promise: Promise<T>, maxTicks = 30): Promise<T> {
      for (let i = 0; i < maxTicks; i++) {
        await vi.advanceTimersByTimeAsync(2_000);
      }
      return promise;
    }

    it('calls kie-tts-generate (NOT elevenlabs-tts) with the voice NAME and forwards speed', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', taskId: 'task-1' },
        error: null,
      });
      mockCallEdge.mockResolvedValueOnce({
        data: {
          status: 'completed',
          resultUrl: 'https://r2.example/audio.mp3',
          durationSeconds: 5,
        },
        error: null,
      });

      const promise = server.getHandler('generate_voiceover')!({
        text: 'Hello world',
        voice: 'adam',
        speed: 1.1,
        response_format: 'text',
      });
      const result = await flushPolls(promise);

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('https://r2.example/audio.mp3');

      const [genFn, genBody] = mockCallEdge.mock.calls[0] as [string, Record<string, unknown>];
      expect(genFn).toBe('kie-tts-generate');
      expect(genFn).not.toBe('elevenlabs-tts');
      expect(genBody.voice).toBe('Adam'); // kie.ai model wants the capitalized NAME, not a voiceId
      expect(genBody.voiceId).toBeUndefined();
      expect(genBody.speed).toBe(1.1);

      const [statusFn, statusBody] = mockCallEdge.mock.calls[1] as [
        string,
        Record<string, unknown>,
      ];
      expect(statusFn).toBe('kie-tts-status');
      expect(statusBody.taskId).toBe('task-1');
    });

    it('fails closed before fresh voiceover spend when project scope is ambiguous', async () => {
      mockResolveProjectStrict.mockResolvedValueOnce({
        error: 'project_id is required — your account has 2 projects.',
      });

      const result = await server.getHandler('generate_voiceover')!({ text: 'Hello world' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('project_id is required');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('never calls elevenlabs-tts for generate_voiceover (regression guard)', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', taskId: 'task-2' },
        error: null,
      });
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'completed', resultUrl: 'https://r2.example/b.mp3' },
        error: null,
      });

      const promise = server.getHandler('generate_voiceover')!({ text: 'Hi' });
      await flushPolls(promise);

      const calledFns = mockCallEdge.mock.calls.map(c => c[0]);
      expect(calledFns).not.toContain('elevenlabs-tts');
    });

    it('polls kie-tts-status multiple times while processing, then returns audioUrl', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', taskId: 'task-3' },
        error: null,
      });
      // First two status polls: still processing.
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', progress: 10 },
        error: null,
      });
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', progress: 50 },
        error: null,
      });
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'completed', resultUrl: 'https://r2.example/c.mp3', durationSeconds: 12 },
        error: null,
      });

      const promise = server.getHandler('generate_voiceover')!({ text: 'Long-ish script' });
      const result = await flushPolls(promise);

      expect(result.isError).toBeFalsy();
      const statusCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-tts-status');
      expect(statusCalls.length).toBe(3);
      expect(result.content[0].text).toContain('https://r2.example/c.mp3');
      expect(result.content[0].text).toContain('12s');
    });

    it('completes a slow voiceover without triggering the gateway identical-call limit', async () => {
      const acceptedPolls: number[] = [];
      let rejectedPolls = 0;
      mockCallEdge.mockImplementation(async (fn: string) => {
        if (fn === 'kie-tts-generate') {
          return { data: { status: 'processing', taskId: 'slow-task' }, error: null };
        }
        if (fn !== 'kie-tts-status') throw new Error(`Unexpected function: ${fn}`);
        const now = Date.now();
        // Gateway check_mcp_loop denies when five identical successful polls
        // already exist in the preceding 30 seconds. Keep that control intact.
        if (acceptedPolls.filter(time => time > now - 30_000).length >= 5) {
          rejectedPolls += 1;
          return { data: null, error: 'LOOP_DETECTED' };
        }
        acceptedPolls.push(now);
        return {
          data:
            acceptedPolls.length >= 6
              ? { status: 'completed', resultUrl: 'https://r2.example/slow.mp3' }
              : { status: 'processing' },
          error: null,
        };
      });

      const result = await flushPolls(
        server.getHandler('generate_voiceover')!({ text: 'Long script' })
      );

      expect(rejectedPolls).toBe(0);
      expect(acceptedPolls).toHaveLength(6);
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('https://r2.example/slow.mp3');
      expect(mockCallEdge.mock.calls.filter(call => call[0] === 'kie-tts-generate')).toHaveLength(
        1
      );
    });

    it('surfaces a failure when kie-tts-status reports status=failed', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', taskId: 'task-4' },
        error: null,
      });
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'failed', error: 'Task failed upstream' },
        error: null,
      });

      const promise = server.getHandler('generate_voiceover')!({ text: 'Hi' });
      const result = await flushPolls(promise);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Task failed upstream');
    });

    it('surfaces a failure when kie-tts-generate itself fails to start a task', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'failed', error: 'Kie.ai createTask failed' },
        error: null,
      });

      const result = await server.getHandler('generate_voiceover')!({ text: 'Hi' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Kie.ai createTask failed');
      // Never reaches the poll loop — only one call made.
      expect(mockCallEdge).toHaveBeenCalledTimes(1);
    });

    // -------------------------------------------------------------------------
    // 2026-07-15 money-safety fix (independent review, same day): credits are
    // debited server-side in kie-tts-generate BEFORE the poll loop starts.
    // Reporting a timeout or a transport-level poll error as TERMINAL invited
    // "try again", which double-charges 15 credits for the same job. Timeout
    // and transient poll errors must now return a non-terminal PENDING result
    // carrying the taskId, never advise a fresh call, and transient errors get
    // a few retries within the same poll budget before giving up.
    // -------------------------------------------------------------------------
    it('timeout returns a PENDING result (NOT terminal) carrying the taskId — never advises "try again"', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', taskId: 'task-5' },
        error: null,
      });
      // Always processing — never resolves. Queue bounded Once() responses
      // (rather than a persistent mockResolvedValue) so this test's mock state
      // never leaks into a later test via the shared mockCallEdge instance.
      for (let i = 0; i < 30; i++) {
        mockCallEdge.mockResolvedValueOnce({
          data: { status: 'processing', progress: 10 },
          error: null,
        });
      }

      const promise = server.getHandler('generate_voiceover')!({ text: 'Hi' });
      const result = await flushPolls(promise, 30); // 30 * 2s = 60s > the 45s poll timeout

      // NOT an error — the job is real, charged, and still running.
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('task-5');
      expect(result.content[0].text).toContain('still generating');
      expect(result.content[0].text).toContain('already been charged');
      expect(result.content[0].text).toContain('resume_task_id="task-5"');
      // Never invites a fresh (re-charging) call.
      expect(result.content[0].text).not.toMatch(/try again/i);
    });

    it('a timeout in json format surfaces status:"pending" and taskId structurally', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', taskId: 'task-5b' },
        error: null,
      });
      for (let i = 0; i < 30; i++) {
        mockCallEdge.mockResolvedValueOnce({
          data: { status: 'processing', progress: 10 },
          error: null,
        });
      }

      const promise = server.getHandler('generate_voiceover')!({
        text: 'Hi',
        response_format: 'json',
      });
      const result = await flushPolls(promise, 30);

      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.status).toBe('pending');
      expect(parsed.data.taskId).toBe('task-5b');
      expect(parsed.data.resumeTaskId).toBe('task-5b');
    });

    it('resume_task_id skips kie-tts-generate entirely (no new charge) and polls the SAME task', async () => {
      // Only kie-tts-status calls expected — kie-tts-generate must NEVER be
      // called when resuming an existing job.
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'completed', resultUrl: 'https://r2.example/resumed.mp3' },
        error: null,
      });

      const promise = server.getHandler('generate_voiceover')!({
        resume_task_id: 'task-existing',
      });
      const result = await flushPolls(promise);

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('https://r2.example/resumed.mp3');
      expect(mockCallEdge).toHaveBeenCalledTimes(1);
      const [fn, body] = mockCallEdge.mock.calls[0] as [string, Record<string, unknown>];
      expect(fn).toBe('kie-tts-status');
      expect(fn).not.toBe('kie-tts-generate');
      expect(body.taskId).toBe('task-existing');
    });

    it('resume_task_id without text does not error (text is optional when resuming)', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', progress: 20 },
        error: null,
      });
      for (let i = 0; i < 30; i++) {
        mockCallEdge.mockResolvedValueOnce({
          data: { status: 'processing', progress: 20 },
          error: null,
        });
      }

      const promise = server.getHandler('generate_voiceover')!({
        resume_task_id: 'task-still-going',
      });
      const result = await flushPolls(promise, 30);

      expect(result.isError).toBeFalsy(); // pending, not an error
      expect(result.content[0].text).toContain('task-still-going');
    });

    it('neither text nor resume_task_id is rejected before any charge', async () => {
      const result = await server.getHandler('generate_voiceover')!({});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/text is required/i);
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('a transient error polling kie-tts-status is retried within the SAME poll budget, then succeeds', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', taskId: 'task-transient' },
        error: null,
      });
      // Two transient transport-level errors (network/gateway), then success.
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Network request failed. Please retry.',
      });
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Network request failed. Please retry.',
      });
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'completed', resultUrl: 'https://r2.example/after-retry.mp3' },
        error: null,
      });

      const promise = server.getHandler('generate_voiceover')!({ text: 'Hi' });
      const result = await flushPolls(promise);

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('https://r2.example/after-retry.mp3');
      const statusCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-tts-status');
      expect(statusCalls.length).toBe(3); // 2 failed attempts + 1 success — retried, not abandoned
    });

    it('a transient error polling kie-tts-status that never recovers gives up as PENDING, not terminal', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', taskId: 'task-transient-2' },
        error: null,
      });
      for (let i = 0; i < 30; i++) {
        mockCallEdge.mockResolvedValueOnce({
          data: null,
          error: 'Network request failed. Please retry.',
        });
      }

      const promise = server.getHandler('generate_voiceover')!({ text: 'Hi' });
      const result = await flushPolls(promise, 30);

      expect(result.isError).toBeFalsy(); // NOT terminal — no charge was ever confirmed lost
      expect(result.content[0].text).toContain('task-transient-2');
      expect(result.content[0].text).toContain('still generating');
      // Gave up after a bounded number of consecutive transient errors, not
      // after exhausting the whole 45s budget one-by-one with zero retries.
      const statusCalls = mockCallEdge.mock.calls.filter(c => c[0] === 'kie-tts-status');
      expect(statusCalls.length).toBeLessThanOrEqual(3);
    });

    it('passes project_id to kie-tts-generate', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', taskId: 'task-6' },
        error: null,
      });
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'completed', resultUrl: 'https://r2.example/project-audio.mp3' },
        error: null,
      });

      const promise = server.getHandler('generate_voiceover')!({
        text: 'Hello project',
        project_id: 'project-123',
      });
      await flushPolls(promise);

      expect(mockCallEdge.mock.calls[0][1]).toEqual(
        expect.objectContaining({ projectId: 'project-123' })
      );
    });

    it('defaults to the Rachel voice name when no voice is given', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', taskId: 'task-7' },
        error: null,
      });
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'completed', resultUrl: 'https://r2.example/a.mp3' },
        error: null,
      });

      const promise = server.getHandler('generate_voiceover')!({
        text: 'Hi',
        response_format: 'text',
      });
      await flushPolls(promise);

      const body = mockCallEdge.mock.calls[0][1] as Record<string, unknown>;
      expect(body.voice).toBe('Rachel');
    });

    it('rejects an invalid voice at the zod schema boundary', () => {
      // The mock server harness bypasses real zod validation (it records the
      // raw shape + handler and calls the handler directly — see
      // test-setup.ts). Pull the actual shape registered for generate_voiceover
      // and validate it the way the real McpServer/SDK would at request time.
      const registrationCall = (server.tool as any).mock.calls.find(
        (c: unknown[]) => c[0] === 'generate_voiceover'
      );
      expect(registrationCall).toBeTruthy();
      const shape = registrationCall![2] as Record<string, z.ZodTypeAny>;
      const schema = z.object(shape);

      const invalid = schema.safeParse({ text: 'Hi', voice: 'domi' });
      expect(invalid.success).toBe(false);

      const valid = schema.safeParse({ text: 'Hi', voice: 'gigi' });
      expect(valid.success).toBe(true);
    });

    it('every friendly voice name in the zod enum has a corresponding entry in KIE_TTS_VOICE_NAMES', () => {
      const contentSrc = readFileSync(resolve(process.cwd(), 'src/tools/content.ts'), 'utf8');

      const enumMatch = contentSrc.match(/voice: z\s*[\s\S]*?\.enum\(\[([\s\S]*?)\]\)/);
      expect(enumMatch).toBeTruthy();
      const enumNames = Array.from(enumMatch![1].matchAll(/'(\w+)'/g)).map(m => m[1]);
      expect(enumNames.length).toBeGreaterThanOrEqual(5);
      // 'domi' was previously advertised with no backing allow-listed ID and
      // must never come back without a verified kie.ai voice name behind it.
      expect(enumNames).not.toContain('domi');

      const catalogMatch = contentSrc.match(
        /const KIE_TTS_VOICE_NAMES: Record<string, string> = \{([\s\S]*?)\};/
      );
      expect(catalogMatch).toBeTruthy();
      const catalogNames = Array.from(catalogMatch![1].matchAll(/(\w+):\s*'[A-Za-z]+'/g)).map(
        m => m[1]
      );

      for (const name of enumNames) {
        expect(
          catalogNames.includes(name),
          `voice '${name}' is offered in the tool schema but has no entry in KIE_TTS_VOICE_NAMES`
        ).toBe(true);
      }
    });

    // -------------------------------------------------------------------------
    // 09-15 receipt: "asked charlotte, got rachel". An unresolvable
    // voice key (enum/map drift, or a caller bypassing the zod schema) fell
    // through to `voice: undefined` in the kie-tts-generate request body —
    // which silently substitutes its OWN default voice with no error surfaced.
    // Fix: resolve explicitly and fail loudly (400) instead of forwarding
    // `undefined`.
    // -------------------------------------------------------------------------
    it('forwards the charlotte voice name to kie-tts-generate untouched', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', taskId: 'task-charlotte' },
        error: null,
      });
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'completed', resultUrl: 'https://r2.example/charlotte.mp3' },
        error: null,
      });

      const promise = server.getHandler('generate_voiceover')!({
        text: 'Hello world',
        voice: 'charlotte',
      });
      await flushPolls(promise);

      const body = mockCallEdge.mock.calls[0][1] as Record<string, unknown>;
      expect(body.voice).toBe('Charlotte');
    });

    it('returns a clear error instead of silently forwarding an unresolvable voice (defense-in-depth: zod normally blocks this before the handler runs)', async () => {
      const result = await server.getHandler('generate_voiceover')!({
        text: 'Hi',
        voice: 'nonexistent-voice',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/unknown voice/i);
      // Never silently forwards `voice: undefined` to kie-tts-generate — no
      // charge, no dispatch, no substituted-without-warning default voice.
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    // -------------------------------------------------------------------------
    // 09-15 receipt: "asked charlotte, got rachel". The audio was correctly
    // generated with a substituted voice (ElevenLabs is dead upstream — see
    // _shared/kieTtsRequest.ts — 'charlotte' maps to the Gemini voice
    // 'Vindemiatrix'), but the tool reported the raw request key ('rachel' by
    // default, or whatever the caller passed) instead of what was actually
    // delivered. kie-tts-status now echoes deliveredVoice/fallbackReason back
    // from async_jobs.request_payload; the tool must surface THAT, never a
    // fabricated/default voice name.
    // -------------------------------------------------------------------------
    it('reports the DELIVERED voice + substitution notice, never the raw request key (fresh call)', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { status: 'processing', taskId: 'task-charlotte-2' },
        error: null,
      });
      mockCallEdge.mockResolvedValueOnce({
        data: {
          status: 'completed',
          resultUrl: 'https://r2.example/charlotte-2.mp3',
          requestedVoice: 'charlotte',
          deliveredVoice: 'Vindemiatrix',
          fallbackReason:
            'ElevenLabs voice "charlotte" is unavailable (kie upstream outage, #3683); ' +
            'substituted the closest verified Gemini voice "Vindemiatrix".',
        },
        error: null,
      });

      const promise = server.getHandler('generate_voiceover')!({
        text: 'Hello world',
        voice: 'charlotte',
      });
      const result = await flushPolls(promise);

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Vindemiatrix');
      expect(result.content[0].text).not.toMatch(/voice:\s*rachel/i);
    });

    it('reports the DELIVERED voice + substitution notice on the resume_task_id path (no local voice argument at all)', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          status: 'completed',
          resultUrl: 'https://r2.example/resumed-charlotte.mp3',
          requestedVoice: 'charlotte',
          deliveredVoice: 'Vindemiatrix',
          fallbackReason:
            'ElevenLabs voice "charlotte" is unavailable (kie upstream outage, #3683); ' +
            'substituted the closest verified Gemini voice "Vindemiatrix".',
        },
        error: null,
      });

      const promise = server.getHandler('generate_voiceover')!({
        resume_task_id: 'task-existing-charlotte',
      });
      const result = await flushPolls(promise);

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Vindemiatrix');
      expect(result.content[0].text).not.toMatch(/voice:\s*rachel/i);
    });

    // Codex P2 follow-up: on the resume_task_id + json path, `requestedVoice`
    // was sourced from the local `voice` argument — always undefined on a
    // resume call, so the JSON envelope reported `requestedVoice: null` even
    // though kie-tts-status now echoes the real requested voice from the job
    // row. Must come from the status payload, not the (absent) local arg.
    it('reports requestedVoice from the job row, not null, on a resumed JSON call', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          status: 'completed',
          resultUrl: 'https://r2.example/resumed-json-charlotte.mp3',
          requestedVoice: 'charlotte',
          deliveredVoice: 'Vindemiatrix',
          fallbackReason:
            'ElevenLabs voice "charlotte" is unavailable (kie upstream outage, #3683); ' +
            'substituted the closest verified Gemini voice "Vindemiatrix".',
        },
        error: null,
      });

      const promise = server.getHandler('generate_voiceover')!({
        resume_task_id: 'task-existing-charlotte-json',
        response_format: 'json',
      });
      const result = await flushPolls(promise);

      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.requestedVoice).toBe('charlotte');
      expect(parsed.data.voice).toBe('Vindemiatrix');
    });
  });

  // -------------------------------------------------------------------------
  // create_storyboard (regression: 2026-07-15 anti-slop 422s + empty output)
  // -------------------------------------------------------------------------
  describe('create_storyboard', () => {
    const storyboardJson = JSON.stringify({
      title: 'Tiny croissant',
      totalDuration: 16,
      aspectRatio: '9:16',
      characterDescription: 'a pair of fine steel tweezers',
      frames: [
        {
          id: 'scene-1',
          frameNumber: 1,
          shotType: 'CU',
          cameraMovement: 'static',
          duration: 4,
          imagePrompt: 'macro dough on marble',
          videoPrompt: 'tweezers roll the dough',
          caption: 'rolled by hand',
          voiceover: 'It starts smaller than a coin.',
          notes: 'warm light',
        },
      ],
    });

    it('marks the EF call as structured output so the prose anti-slop gate is skipped', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: { text: storyboardJson }, error: null });
      await server.getHandler('create_storyboard')!({
        concept: 'tiny croissant bake',
        platform: 'instagram-reels',
      });
      const body = mockCallEdge.mock.calls[0][1] as Record<string, unknown>;
      expect(body.config).toEqual({ responseMimeType: 'application/json' });
      expect(mockCallEdge.mock.calls[0][0]).toBe('social-neuron-ai');
    });

    it('reads the storyboard from the EF `text` key (not `content`)', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: { text: storyboardJson }, error: null });
      const result = await server.getHandler('create_storyboard')!({
        concept: 'tiny croissant bake',
        platform: 'instagram-reels',
        response_format: 'json',
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data?.frames ?? parsed.frames).toBeDefined();
      expect(result.isError).toBeUndefined();
    });

    it('strips markdown code fences before parsing', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { text: '```json\n' + storyboardJson + '\n```' },
        error: null,
      });
      const result = await server.getHandler('create_storyboard')!({
        concept: 'tiny croissant bake',
        platform: 'instagram-reels',
        response_format: 'json',
      });
      expect(result.content[0].text).toContain('frames');
      expect(result.content[0].text).not.toContain('```');
    });

    it('text mode includes the storyboard body, never a bare header', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: { text: storyboardJson }, error: null });
      const result = await server.getHandler('create_storyboard')!({
        concept: 'tiny croissant bake',
        platform: 'instagram-reels',
        response_format: 'text',
      });
      expect(result.content[0].text).toContain('tweezers roll the dough');
    });
  });
});

// ---------------------------------------------------------------------------
// generate_video — reference-image contract (#4104 gate-review P2).
//
// Two contracts the schema DOCUMENTED but never ENFORCED:
//   1. `reference_image_urls` is mutually exclusive with first/last-frame mode
//      (`image_url` / `end_frame_url`). The Seedance request builder gives
//      `reference_image_urls` precedence and silently discards the start frame,
//      so a caller that sent both got a render that honoured only one input.
//   2. kie-video-generate rejects every non-`https:` reference URL (400,
//      zero credits) — but `z.string().url()` accepts `http:`, so a payload
//      that passed this public tool contract failed downstream.
// Both now fail fast here, before any project lookup, budget check or EF call.
// ---------------------------------------------------------------------------
describe('generate_video reference-image contract', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveProjectStrict.mockImplementation(async explicitProjectId => ({
      projectId: explicitProjectId ?? 'test-project-id',
    }));
    server = createMockServer();
    registerContentTools(server as any);
  });

  it('rejects reference_image_urls combined with image_url, without calling the EF', async () => {
    const r = await server.getHandler('generate_video')!({
      prompt: 'montage',
      model: 'seedance-2.5',
      reference_image_urls: ['https://cdn.example.com/a.png'],
      image_url: 'https://cdn.example.com/start.png',
    });

    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/mutually exclusive/i);
    expect(r.content[0].text).toContain('image_url');
    expect(mockCallEdge).not.toHaveBeenCalled();
  });

  it('rejects reference_image_urls combined with end_frame_url, without calling the EF', async () => {
    const r = await server.getHandler('generate_video')!({
      prompt: 'montage',
      model: 'seedance-2.5',
      reference_image_urls: ['https://cdn.example.com/a.png'],
      end_frame_url: 'https://cdn.example.com/end.png',
    });

    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/mutually exclusive/i);
    expect(mockCallEdge).not.toHaveBeenCalled();
  });

  it('rejects an http:// reference image URL with the index and the protocol', async () => {
    const r = await server.getHandler('generate_video')!({
      prompt: 'montage',
      model: 'seedance-2.5',
      reference_image_urls: ['https://cdn.example.com/a.png', 'http://cdn.example.com/b.png'],
    });

    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('reference_image_urls[1]');
    expect(r.content[0].text).toContain('https');
    expect(mockCallEdge).not.toHaveBeenCalled();
  });

  it.each([
    ['muse-2', 20],
    ['seedance-2.6-flash', 10],
    ['grok-imagine-1.5', 7],
    ['minimax-h3', 3],
    ['wan-3.0', 5],
    ['kling-4-flash', 5],
  ])('enforces the %s limit of %i reference images before project lookup', async (model, limit) => {
    const refs = Array.from({ length: limit + 1 }, (_, i) => `https://cdn.example.com/${i}.png`);
    const handler = server.getHandler('generate_video')!;
    const result = await handler({ prompt: 'montage', model, reference_image_urls: refs });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(`up to ${limit}`);
    expect(mockResolveProjectStrict).not.toHaveBeenCalled();
    expect(mockCallEdge).not.toHaveBeenCalled();

    mockCallEdge.mockResolvedValueOnce({ data: { asyncJobId: 'video-job' }, error: null });
    const allowed = refs.slice(0, limit);
    await handler({ prompt: 'montage', model, reference_image_urls: allowed });
    expect(mockCallEdge.mock.lastCall?.[1]).toMatchObject({ referenceImageUrls: allowed });
  });

  it('documents the https-only requirement and the frame-mode exclusivity in the schema', () => {
    const registrationCall = (server.tool as any).mock.calls.find(
      (call: unknown[]) => call[0] === 'generate_video'
    );
    const shape = registrationCall![2] as Record<string, z.ZodTypeAny>;
    expect(shape.reference_image_urls.description).toContain('https://');
    expect(shape.reference_image_urls.description).toMatch(/mutually exclusive/i);
  });

  it('still dispatches a valid https-only multi-reference call', async () => {
    mockCallEdge.mockResolvedValueOnce({
      data: { asyncJobId: 'job-refs', taskId: 'task-refs', creditsDeducted: 900 },
      error: null,
    });
    const refs = ['https://cdn.example.com/a.png', 'https://cdn.example.com/b.png'];

    await server.getHandler('generate_video')!({
      prompt: 'montage',
      model: 'seedance-2.5',
      reference_image_urls: refs,
    });

    expect(mockCallEdge).toHaveBeenCalledWith(
      'kie-video-generate',
      expect.objectContaining({ referenceImageUrls: refs }),
      { timeoutMs: 30_000 }
    );
  });
});
