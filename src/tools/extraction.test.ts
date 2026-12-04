import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { z } from 'zod';
import { createMockServer } from '../test-setup.js';
import { registerExtractionTools } from './extraction.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { MCP_VERSION } from '../lib/version.js';
import { YOUTUBE_UNSUPPORTED_MESSAGE } from '../lib/urlExtraction.js';

vi.mock('../lib/edge-function.js');
vi.mock('../lib/supabase.js');
vi.mock('../lib/ssrf.js', () => ({
  validateUrlForSSRF: vi.fn(async (url: string) => ({
    isValid: true,
    sanitizedUrl: url,
  })),
}));

// fetch-url-content returns a { success, data } envelope at HTTP 200. Mock by
// (functionName, body) so each test controls exactly which edge calls succeed.
function mockEf(map: (fn: string, body: Record<string, unknown>) => unknown) {
  vi.mocked(callEdgeFunction).mockImplementation(((fn: string, body: Record<string, unknown>) =>
    Promise.resolve(map(fn, body) as { data: unknown; error: string | null })) as never);
}

const YOUTUBE_ERROR = YOUTUBE_UNSUPPORTED_MESSAGE;

// Every edge function answers successfully, including scrape-youtube, so a
// YouTube link only fails if the tool refuses it before making any call.
function mockAllEdgeFunctionsAnswering() {
  mockEf((fn, body) => {
    if (fn === 'scrape-youtube') {
      const data =
        body.action === 'channel_videos'
          ? { videos: [{ title: 'V1' }], totalVideos: 1 }
          : { title: 'Test Video', segments: [{ text: 'Hello' }] };
      return { data: { success: true, data }, error: null };
    }
    if (fn === 'fetch-url-content') {
      return {
        data: { success: true, data: { name: 'Page', description: 'Summary' } },
        error: null,
      };
    }
    return { data: null, error: 'unexpected call' };
  });
}

function edgeFunctionNamesCalled(): string[] {
  return vi.mocked(callEdgeFunction).mock.calls.map(c => String(c[0]));
}

describe('extract_url_content', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerExtractionTools(server as any);
  });

  it.each([
    ['video', 'https://youtube.com/watch?v=abc123'],
    ['short-link video', 'https://youtu.be/abc123'],
    ['mobile video', 'https://m.youtube.com/watch?v=abc123'],
    ['Shorts', 'https://www.youtube.com/shorts/abc123'],
    ['channel handle', 'https://youtube.com/@testchannel'],
    ['channel id', 'https://www.youtube.com/channel/UC1234567890'],
    ['privacy-enhanced embed', 'https://www.youtube-nocookie.com/embed/abc123'],
  ])('YouTube %s URL returns the unsupported error without any edge call', async (_kind, url) => {
    mockAllEdgeFunctionsAnswering();
    const result = await server.getHandler('extract_url_content')!({
      url,
      extract_type: 'auto',
      response_format: 'text',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(YOUTUBE_ERROR);
    expect(edgeFunctionNamesCalled()).not.toContain('scrape-youtube');
    // No fallback to fetch-url-content either: the YouTube page is never fetched.
    expect(vi.mocked(callEdgeFunction)).not.toHaveBeenCalled();
  });

  it('extract_type=transcript returns the same error without any edge call', async () => {
    mockAllEdgeFunctionsAnswering();
    const result = await server.getHandler('extract_url_content')!({
      url: 'https://example.com/podcast/episode-1',
      extract_type: 'transcript',
      response_format: 'json',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(YOUTUBE_ERROR);
    expect(edgeFunctionNamesCalled()).not.toContain('scrape-youtube');
    expect(vi.mocked(callEdgeFunction)).not.toHaveBeenCalled();
  });

  it('a non-YouTube URL that mentions YouTube is still extracted', async () => {
    mockAllEdgeFunctionsAnswering();
    const result = await server.getHandler('extract_url_content')!({
      url: 'https://example.com/blog/youtube-growth-tips?ref=youtube.com',
      extract_type: 'article',
      response_format: 'text',
    });

    expect(result.isError).toBe(false);
    expect(result.content[0].text).toContain('Page');
    expect(edgeFunctionNamesCalled()).toEqual(['fetch-url-content']);
  });

  it('describes article and product extraction and says YouTube links are not supported', () => {
    const registration = (server.tool as any).mock.calls.find(
      (call: unknown[]) => call[0] === 'extract_url_content'
    );
    expect(registration).toBeTruthy();
    const description = registration![1] as string;
    const shape = registration![2] as Record<string, z.ZodTypeAny>;
    const extractTypeDescription = shape.extract_type.description ?? '';

    for (const text of [description, extractTypeDescription]) {
      expect(text).not.toMatch(/transcript \+ metadata|auto-route|recent-video list/i);
      expect(text).not.toMatch(/transcript = YouTube/i);
    }
    expect(description).toMatch(/article/i);
    expect(description).toMatch(/product/i);
    expect(description).toContain('YouTube links are not supported');
    expect(extractTypeDescription).toContain('transcript = not supported');
    // 'transcript' stays a valid value so existing callers get the error, not a schema failure.
    expect(shape.extract_type.safeParse('transcript').success).toBe(true);
  });

  it('non-YouTube: sends extractType (not type) and unwraps data.name/description', async () => {
    mockEf(fn => {
      if (fn === 'fetch-url-content') {
        return {
          data: { success: true, data: { name: 'Article Title', description: 'Summary' } },
          error: null,
        };
      }
      return { data: null, error: 'unexpected call' };
    });
    const handler = server.getHandler('extract_url_content');
    const result = await handler({
      url: 'https://example.com/article',
      extract_type: 'auto',
      response_format: 'text',
    });

    expect(result.isError).toBe(false);
    expect(result.content[0].text).toContain('Article Title');
    expect(vi.mocked(callEdgeFunction)).toHaveBeenCalledWith(
      'fetch-url-content',
      expect.objectContaining({ extractType: 'product' }),
      expect.any(Object)
    );
  });

  it('extract_type=article forwards extractType:article (EF runs the article prompt)', async () => {
    mockEf(fn => {
      if (fn === 'fetch-url-content') {
        return {
          data: {
            success: true,
            data: { name: 'Headline', description: 'Summary', features: ['point 1'] },
          },
          error: null,
        };
      }
      return { data: null, error: 'unexpected call' };
    });
    const handler = server.getHandler('extract_url_content');
    const result = await handler({
      url: 'https://example.com/blog/post',
      extract_type: 'article',
      response_format: 'json',
    });

    expect(result.isError).toBe(false);
    const envelope = JSON.parse(result.content[0].text);
    expect(envelope.data.source_type).toBe('article');
    expect(vi.mocked(callEdgeFunction)).toHaveBeenCalledWith(
      'fetch-url-content',
      expect.objectContaining({ extractType: 'article' }),
      expect.any(Object)
    );
  });

  it.each(['product', 'auto'] as const)(
    '%s extraction maps features/benefits/usp and sets source_type=product',
    async extractType => {
      mockEf(fn => {
        if (fn === 'fetch-url-content') {
          return {
            data: {
              success: true,
              data: {
                name: 'Product',
                description: 'Desc',
                features: ['Fast'],
                benefits: ['Saves time'],
                usp: 'Best in class',
                suggestedHookAngles: ['Hook A'],
              },
            },
            error: null,
          };
        }
        return { data: null, error: 'unexpected call' };
      });
      const handler = server.getHandler('extract_url_content');
      const result = await handler({
        url: 'https://example.com/product',
        extract_type: extractType,
        response_format: 'json',
      });

      expect(result.isError).toBe(false);
      const envelope = JSON.parse(result.content[0].text);
      expect(envelope.data.source_type).toBe('product');
      expect(envelope.data.features).toEqual(['Fast']);
      expect(envelope.data.suggested_hooks).toEqual(['Hook A']);
    }
  );

  it('non-YouTube {success:false} envelope surfaces as an error', async () => {
    mockEf(fn => {
      if (fn === 'fetch-url-content')
        return { data: { success: false, error: 'paywall blocked' }, error: null };
      return { data: null, error: 'unexpected call' };
    });
    const handler = server.getHandler('extract_url_content');
    const result = await handler({
      url: 'https://example.com/x',
      extract_type: 'article',
      response_format: 'text',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('paywall blocked');
  });

  it('returns JSON envelope with version + source_type', async () => {
    mockEf(fn => {
      if (fn === 'fetch-url-content') {
        return {
          data: { success: true, data: { name: 'Test', description: 'Body' } },
          error: null,
        };
      }
      return { data: null, error: 'unexpected call' };
    });
    const handler = server.getHandler('extract_url_content');
    const result = await handler({
      url: 'https://example.com/blog/test',
      extract_type: 'article',
      response_format: 'json',
    });

    const envelope = JSON.parse(result.content[0].text);
    expect(envelope._meta.version).toBe(MCP_VERSION);
    expect(envelope.data.source_type).toBe('article');
  });

  it('returns error on transport failure', async () => {
    mockEf(() => ({ data: null, error: 'Network timeout' }));
    const handler = server.getHandler('extract_url_content');
    const result = await handler({
      url: 'https://example.com/fail',
      extract_type: 'auto',
      response_format: 'text',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Network timeout');
  });
});
