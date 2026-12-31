import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createMockServer } from '../test-setup.js';
import { registerGenerationOptionsTools } from './generation-options.js';
import { registerContentTools } from './content.js';
import { callEdgeFunction } from '../lib/edge-function.js';

const options = (credits: unknown = 15) => ({
  modality: 'image',
  generatedAt: '2026-10-27T12:00:00.000Z',
  bindingQuote: false,
  generationScope: 'mcp:write',
  accessVerified: false,
  providerAvailabilityVerified: false,
  models: [{ id: 'nano-banana', credits, costType: 'per_image' }],
  limitations: ['One request only'],
});

const videoOptions = (id = 'muse-2', credits: unknown = 30) => ({
  modality: 'video',
  generatedAt: '2026-12-31T12:00:00.000Z',
  bindingQuote: false,
  generationScope: 'mcp:write',
  accessVerified: false,
  providerAvailabilityVerified: false,
  models: [
    {
      id,
      credits,
      costType: 'dynamic',
      defaultSeconds: 5,
      minSeconds: 4,
      maxSeconds: 30,
      resolutions: ['720p'],
      audioMode: 'always',
      maxReferenceImages: 20,
      supportsKeyframes: false,
    },
  ],
  limitations: ['Estimate only'],
});

describe('image generation options tool', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());
  it('reads estimates while the cap rollout is off without claiming enforcement', async () => {
    vi.stubEnv('MCP_IMAGE_CREDIT_LIMIT_ENABLED', 'false');
    const server = createMockServer();
    registerGenerationOptionsTools(server as unknown as McpServer);
    vi.mocked(callEdgeFunction).mockResolvedValueOnce({
      data: { success: true, options: { ...options(), maxCreditsEnforced: true } },
      error: null,
    });
    const result = await server.getHandler('get_generation_options')!({ modality: 'image' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(options());
    expect(result.structuredContent).not.toHaveProperty('maxCreditsEnforced');
    expect(callEdgeFunction).toHaveBeenCalledTimes(1);
    expect(callEdgeFunction).toHaveBeenCalledWith('mcp-data', {
      action: 'generation-options',
      modality: 'image',
    });
  });

  it('fetches fresh backend prices and projects only the public response', async () => {
    const server = createMockServer();
    registerGenerationOptionsTools(server as unknown as McpServer);
    for (const credits of [15, 16]) {
      vi.mocked(callEdgeFunction).mockResolvedValueOnce({
        data: { success: true, options: { ...options(credits), privateProviderCost: 0.2 } },
        error: null,
      });
      const result = await server.getHandler('get_generation_options')!({
        modality: 'image',
        model: 'nano-banana',
      });
      expect(result.structuredContent).toEqual(options(credits));
      expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    }
    expect(callEdgeFunction).toHaveBeenCalledWith('mcp-data', {
      action: 'generation-options',
      modality: 'image',
      model: 'nano-banana',
    });
  });

  it.each([undefined, null, NaN, Infinity, -1, '15'])(
    'fails closed on malformed backend price %s',
    async credits => {
      const server = createMockServer();
      registerGenerationOptionsTools(server as unknown as McpServer);
      const payload = options(credits);
      if (credits === undefined) delete (payload.models[0] as { credits?: unknown }).credits;
      vi.mocked(callEdgeFunction).mockResolvedValueOnce({
        data: { success: true, options: payload },
        error: null,
      });
      expect(
        (await server.getHandler('get_generation_options')!({ modality: 'image' })).isError
      ).toBe(true);
    }
  );

  it('fails closed on unavailable pricing without dispatching generation', async () => {
    const server = createMockServer();
    registerGenerationOptionsTools(server as unknown as McpServer);
    vi.mocked(callEdgeFunction).mockResolvedValueOnce({ data: null, error: 'unavailable' });
    const result = await server.getHandler('get_generation_options')!({ modality: 'image' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      'Current image credit estimates are unavailable. Do not use remembered estimates or generate until this check succeeds.'
    );
    expect(result.content[0].text).not.toMatch(/pricing|\bprice\b/i);
    expect(callEdgeFunction).toHaveBeenCalledTimes(1);
  });

  it('returns video options and fails closed on modality or model mismatch', async () => {
    const server = createMockServer();
    registerGenerationOptionsTools(server as unknown as McpServer);
    vi.mocked(callEdgeFunction).mockResolvedValueOnce({
      data: { success: true, options: videoOptions('muse-2', 30) },
      error: null,
    });
    const ok = await server.getHandler('get_generation_options')!({
      modality: 'video',
      model: 'muse-2',
    });
    expect(ok.isError).toBeUndefined();
    expect(ok.structuredContent).toEqual(videoOptions('muse-2', 30));

    vi.mocked(callEdgeFunction).mockResolvedValueOnce({
      data: { success: true, options: options(15) },
      error: null,
    });
    expect(
      (await server.getHandler('get_generation_options')!({ modality: 'video' })).isError
    ).toBe(true);

    vi.mocked(callEdgeFunction).mockResolvedValueOnce({
      data: { success: true, options: videoOptions('wan-3.0', 80) },
      error: null,
    });
    expect(
      (
        await server.getHandler('get_generation_options')!({
          modality: 'video',
          model: 'muse-2',
        })
      ).isError
    ).toBe(true);
  });

  it('accepts 768p resolution and reference_only audioMode video capabilities', async () => {
    const server = createMockServer();
    registerGenerationOptionsTools(server as unknown as McpServer);
    const hailuo = {
      ...videoOptions('hailuo-02-standard', 110),
      models: [
        {
          ...videoOptions('hailuo-02-standard', 110).models[0],
          defaultSeconds: 6,
          minSeconds: 6,
          maxSeconds: 10,
          resolutions: ['768p'],
          audioMode: 'off',
          maxReferenceImages: 0,
          supportsKeyframes: true,
        },
      ],
    };
    const klingFlash = {
      ...videoOptions('kling-4-flash', 100),
      models: [
        {
          ...videoOptions('kling-4-flash', 100).models[0],
          maxSeconds: 20,
          resolutions: ['720p'],
          audioMode: 'reference_only',
          maxReferenceImages: 5,
        },
      ],
    };
    vi.mocked(callEdgeFunction)
      .mockResolvedValueOnce({ data: { success: true, options: hailuo }, error: null })
      .mockResolvedValueOnce({ data: { success: true, options: klingFlash }, error: null });

    const r1 = await server.getHandler('get_generation_options')!({
      modality: 'video',
      model: 'hailuo-02-standard',
    });
    expect(r1.isError).toBeUndefined();
    expect(r1.structuredContent).toEqual(hailuo);

    const r2 = await server.getHandler('get_generation_options')!({
      modality: 'video',
      model: 'kling-4-flash',
    });
    expect(r2.isError).toBeUndefined();
    expect(r2.structuredContent).toEqual(klingFlash);
  });

  it('declares read-only image/video schemas and keeps cap validation on generate_image', () => {
    const server = createMockServer();
    registerGenerationOptionsTools(server as unknown as McpServer);
    registerContentTools(server as unknown as McpServer);
    const config = server.registerTool.mock.calls.find(
      ([name]) => name === 'get_generation_options'
    )![1];
    expect(config.annotations.readOnlyHint).toBe(true);
    expect(z.object(config.inputSchema).safeParse({ modality: 'video' }).success).toBe(true);
    expect(z.object(config.inputSchema).safeParse({ modality: 'audio' }).success).toBe(false);
    const schema = server.tool.mock.calls.find(([name]) => name === 'generate_image')![2];
    for (const max_credits of [-1, Infinity, NaN, '15', null]) {
      expect(
        z.object(schema).safeParse({ prompt: 'test', model: 'nano-banana', max_credits }).success
      ).toBe(false);
    }
    expect(
      z.object(schema).safeParse({ prompt: 'test', model: 'nano-banana', max_credits: 0 }).success
    ).toBe(true);
  });
});
