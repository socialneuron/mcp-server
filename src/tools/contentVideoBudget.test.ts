import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createMockServer } from '../test-setup.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.clearAllMocks();
});

describe('generate_video request-shaped credit budget', () => {
  it('checks the default five seconds and explicit eight seconds for Seedance 2.6 before dispatch', async () => {
    vi.stubEnv('SOCIALNEURON_MAX_CREDITS_PER_RUN', '334');
    vi.resetModules();
    const { registerContentTools } = await import('./content.js');
    const { callEdgeFunction } = await import('../lib/edge-function.js');
    const server = createMockServer();
    registerContentTools(server as any);
    const rejected5 = await server.getHandler('generate_video')!({
      prompt: 'test',
      model: 'seedance-2.6',
    });
    expect(rejected5.isError).toBe(true);
    expect(rejected5.content[0].text).toContain('estimated at ~335 more');
    expect(callEdgeFunction).not.toHaveBeenCalled();

    const rejected8 = await server.getHandler('generate_video')!({
      prompt: 'test',
      model: 'seedance-2.6',
      duration: 8,
    });
    expect(rejected8.isError).toBe(true);
    expect(rejected8.content[0].text).toContain('estimated at ~536 more');
    expect(callEdgeFunction).not.toHaveBeenCalled();
  });

  it('admits resolution and forwards it into both the budget estimate and generation request', async () => {
    vi.stubEnv('SOCIALNEURON_MAX_CREDITS_PER_RUN', '1500');
    vi.resetModules();
    const { registerContentTools } = await import('./content.js');
    const { callEdgeFunction } = await import('../lib/edge-function.js');
    vi.mocked(callEdgeFunction).mockResolvedValue({
      data: { asyncJobId: 'job', creditsDeducted: 1256 },
      error: null,
    });
    const server = createMockServer();
    registerContentTools(server as any);
    const registration = vi
      .mocked(server.tool)
      .mock.calls.find(call => call[0] === 'generate_video')!;
    const shape = registration[2] as Record<string, z.ZodTypeAny>;
    expect(shape.resolution?.safeParse('1080p').success).toBe(true);
    await server.getHandler('generate_video')!({
      prompt: 'test',
      model: 'seedance-2.5',
      duration: 8,
      resolution: '1080p',
    });
    expect(callEdgeFunction).toHaveBeenCalledWith(
      'kie-video-generate',
      expect.objectContaining({ resolution: '1080p' }),
      { timeoutMs: 30_000 }
    );
    vi.mocked(callEdgeFunction).mockClear();
    const rejected = await server.getHandler('generate_video')!({
      prompt: 'test',
      model: 'seedance-2.5',
      duration: 8,
      resolution: '1080p',
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.content[0].text).toContain('estimated at ~1256 more');
    expect(callEdgeFunction).not.toHaveBeenCalled();
  });
  it('rejects a 1890-credit 30-second Seedance 2.5 request against a 1000-credit run budget', async () => {
    vi.stubEnv('SOCIALNEURON_MAX_CREDITS_PER_RUN', '1000');
    vi.resetModules();
    const { registerContentTools } = await import('./content.js');
    const { callEdgeFunction } = await import('../lib/edge-function.js');
    vi.mocked(callEdgeFunction).mockResolvedValue({
      data: { asyncJobId: 'job', creditsDeducted: 1890 },
      error: null,
    });
    const server = createMockServer();
    registerContentTools(server as any);
    const result = await server.getHandler('generate_video')!({
      prompt: 'test',
      model: 'seedance-2.5',
      duration: 30,
      resolution: '720p',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('estimated at ~1890 more');
    expect(result.content[0].text).toContain('1890 > 1000');
    expect(callEdgeFunction).not.toHaveBeenCalled();
  });
});
