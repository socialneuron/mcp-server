import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import {
  mountMediaPreview,
  type PreviewBridge,
  type PreviewElements,
} from '../../apps/media-preview/src/preview.js';
import { MEDIA_PREVIEW_URI, registerMediaPreviewApp } from './media-preview.js';

const key = 'media/owner/cover.png';
const url =
  'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com/bucket/media/owner/cover.png?signature=one';
const result = (overrides: Record<string, unknown> = {}) => ({
  structuredContent: {
    signed_url: url,
    r2_key: key,
    expires_in: 3600,
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    preview: { status: 'available', rendering_verified: false },
    ...overrides,
  },
});
function fakeElement() {
  const listeners = new Map<string, () => unknown>();
  return {
    hidden: false,
    disabled: false,
    textContent: '',
    addEventListener: vi.fn((event: string, callback: () => unknown) =>
      listeners.set(event, callback)
    ),
    removeEventListener: vi.fn((event: string) => listeners.delete(event)),
    click: async () => {
      await listeners.get('click')?.();
    },
  };
}
function fixture() {
  const image = {
    ...fakeElement(),
    naturalWidth: 0,
    naturalHeight: 0,
    onload: null as (() => void) | null,
    onerror: null as (() => void) | null,
    removeAttribute: vi.fn(),
    assignments: [] as string[],
    set src(value: string) {
      this.assignments.push(value);
    },
  };
  const elements = {
    image,
    status: fakeElement(),
    expiry: fakeElement(),
    open: fakeElement(),
    refresh: fakeElement(),
  };
  const bridge = { callServerTool: vi.fn(), openLink: vi.fn().mockResolvedValue({}) };
  const controller = mountMediaPreview(
    bridge as PreviewBridge,
    elements as unknown as PreviewElements
  );
  return { controller, elements, bridge, image };
}
const mediaOrigin = 'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com';
beforeEach(() => vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', mediaOrigin));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('media preview App lifecycle without network image requests', () => {
  it.each(['not_requested', 'unavailable'])('never assigns image.src for %s', status => {
    const { controller, image, bridge, elements } = fixture();
    controller.acceptResult(result({ preview: { status, rendering_verified: false } }));
    expect(image.assignments).toEqual([]);
    expect(bridge.callServerTool).not.toHaveBeenCalled();
    expect(elements.refresh.disabled).toBe(true);
    controller.dispose();
  });

  it.each([
    'http://account.r2.cloudflarestorage.com/image.png',
    'javascript:alert(1)',
    url.replace('.com/', '.com.evil.test/'),
    url.replace('https://', 'https://nested.bucket.'),
    url.replace('https://', 'https://-bucket.'),
    url + '#fragment',
    'data:image/png;base64,abc',
    'https://r2.cloudflarestorage.com/image.png',
    'https://account.r2.cloudflarestorage.com.evil.test/image.png',
    'https://evil.test/image.png',
    'https://user:' + 'pass@account.r2.cloudflarestorage.com/image.png',
    'https://account.r2.cloudflarestorage.com:444/image.png',
    'https://account.r2.cloudflarestorage.com/image.png',
  ])('rejects unexpected media URL %s', signed_url => {
    const { controller, image, bridge, elements } = fixture();
    controller.acceptResult(result({ signed_url }));
    expect(image.assignments).toEqual([]);
    expect(elements.status.textContent).toContain('unavailable');
    expect(bridge.callServerTool).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('loads a bucket-prefixed R2 URL without claiming decode success early', () => {
    const { controller, image, elements, bridge } = fixture();
    const bucketUrl = url.replace('https://', 'https://review-media.');
    controller.acceptResult(result({ signed_url: bucketUrl }));
    expect(image.assignments).toEqual([bucketUrl]);
    expect(elements.status.textContent).toBe('Loading existing image…');
    expect(bridge.callServerTool).not.toHaveBeenCalled();
    image.naturalWidth = 10;
    image.naturalHeight = 10;
    image.onload?.();
    expect(image.hidden).toBe(false);
    expect(elements.status.textContent).toBe('Image loaded in this preview.');
    controller.dispose();
  });

  it('reports loaded only after image decode and opens through the host bridge', async () => {
    const { controller, image, bridge, elements } = fixture();
    controller.acceptResult(result());
    expect(image.assignments).toEqual([url]);
    expect(elements.status.textContent).toBe('Loading existing image…');
    expect(elements.expiry.textContent).toContain('does not delete the stored image');
    image.naturalWidth = 10;
    image.naturalHeight = 10;
    image.onload?.();
    expect(elements.status.textContent).toBe('Image loaded in this preview.');
    expect(image.hidden).toBe(false);
    await elements.open.click();
    expect(bridge.openLink).toHaveBeenCalledWith({ url });
    expect(bridge.callServerTool).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('retries an image error once with the same durable reference, never reports the error as success', async () => {
    const { controller, image, bridge, elements } = fixture();
    bridge.callServerTool.mockResolvedValue(result({ signed_url: url + '2' }));
    controller.acceptResult(result());
    image.onerror?.();
    await vi.waitFor(() => expect(image.assignments).toHaveLength(2));
    expect(bridge.callServerTool).toHaveBeenCalledExactlyOnceWith({
      name: 'get_media_url',
      arguments: { r2_key: key, include_preview: true, response_format: 'json' },
    });
    image.onerror?.();
    await Promise.resolve();
    expect(bridge.callServerTool).toHaveBeenCalledTimes(1);
    expect(elements.status.textContent).toContain('could not load');
    expect(elements.status.textContent).not.toContain('Image loaded');
    expect(image.hidden).toBe(true);
    controller.dispose();
  });

  it('renews expired access once, then offers an explicit refresh instead of looping', async () => {
    vi.useFakeTimers();
    const { controller, bridge, elements, image } = fixture();
    controller.acceptResult(result({ expires_at: new Date(Date.now() + 100).toISOString() }));
    bridge.callServerTool.mockResolvedValue(
      result({ expires_at: new Date(Date.now() + 200).toISOString() })
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(bridge.callServerTool).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(bridge.callServerTool).toHaveBeenCalledTimes(1);
    expect(elements.status.textContent).toContain('expired');
    expect(elements.refresh.disabled).toBe(false);
    expect(image.hidden).toBe(true);
    controller.dispose();
  });

  it('keeps a decoded image visible after link expiry without background renewal', async () => {
    vi.useFakeTimers();
    const { controller, bridge, elements, image } = fixture();
    controller.acceptResult(result({ expires_at: new Date(Date.now() + 100).toISOString() }));
    image.naturalWidth = 10;
    image.naturalHeight = 10;
    image.onload?.();
    await vi.advanceTimersByTimeAsync(100);
    expect(image.hidden).toBe(false);
    expect(bridge.callServerTool).not.toHaveBeenCalled();
    expect(elements.status.textContent).toContain('remains visible');
    expect(elements.open.disabled).toBe(true);
    expect(elements.refresh.disabled).toBe(false);
    controller.dispose();
  });

  it('rejects a refresh that changes the durable asset or returns an error', async () => {
    const { controller, bridge, image, elements } = fixture();
    controller.acceptResult(result());
    bridge.callServerTool.mockResolvedValueOnce(result({ r2_key: 'media/other.png' }));
    await elements.refresh.click();
    expect(image.assignments).toEqual([url]);
    expect(elements.status.textContent).toContain('unavailable');
    bridge.callServerTool.mockResolvedValueOnce({ isError: true, ...result() });
    await elements.refresh.click();
    expect(image.assignments).toEqual([url]);
    expect(elements.status.textContent).not.toContain('Image loaded');
    controller.dispose();
  });

  it('prefers the same job reference when present and accepts only recovery for that job', async () => {
    const { controller, bridge, image, elements } = fixture();
    const job = '11111111-1111-4111-8111-111111111111';
    controller.acceptResult(result({ job_id: job }));
    bridge.callServerTool.mockResolvedValueOnce(
      result({ job_id: job, r2_key: 'media/owner/recovered.png', signed_url: url + '2' })
    );
    await elements.refresh.click();
    expect(bridge.callServerTool).toHaveBeenCalledExactlyOnceWith({
      name: 'get_media_url',
      arguments: { job_id: job, include_preview: true, response_format: 'json' },
    });
    expect(image.assignments).toEqual([url, url + '2']);
    bridge.callServerTool.mockResolvedValueOnce(
      result({ job_id: '22222222-2222-4222-8222-222222222222', signed_url: url + '3' })
    );
    await elements.refresh.click();
    expect(image.assignments).toEqual([url, url + '2']);
    expect(elements.status.textContent).toContain('unavailable');
    controller.dispose();
  });

  it('tears down timers, image handlers, listeners and ignores an in-flight refresh', async () => {
    vi.useFakeTimers();
    const { controller, bridge, image, elements } = fixture();
    controller.acceptResult(result());
    let finish!: (value: unknown) => void;
    bridge.callServerTool.mockReturnValue(
      new Promise(resolve => {
        finish = resolve;
      })
    );
    const pending = elements.refresh.click();
    controller.dispose();
    finish(result({ signed_url: url + '2' }));
    await pending;
    await vi.runAllTimersAsync();
    expect(image.assignments).toEqual([url]);
    expect(image.onload).toBeNull();
    expect(image.onerror).toBeNull();
    expect(elements.open.removeEventListener).toHaveBeenCalledWith('click', expect.any(Function));
    expect(elements.refresh.removeEventListener).toHaveBeenCalledWith(
      'click',
      expect.any(Function)
    );
    controller.acceptResult(result());
    expect(image.assignments).toEqual([url]);
    expect(bridge.callServerTool).toHaveBeenCalledTimes(1);
  });
});

describe('media preview App resource', () => {
  it('registers a resource only, with R2 image access and no connect or frame domains', async () => {
    const registerResource = vi.fn();
    registerMediaPreviewApp({ registerResource } as never);
    expect(MEDIA_PREVIEW_URI).toBe('ui://media-preview/v1/mcp-app.html');
    const registration = registerResource.mock.calls[0];
    expect(registration[0]).toBe(MEDIA_PREVIEW_URI);
    expect(registration[2]._meta.ui.csp).toEqual({
      resourceDomains: [mediaOrigin],
      connectDomains: [],
      frameDomains: [],
    });
    const resource = await registration[3]();
    expect(resource.contents[0].uri).toBe(MEDIA_PREVIEW_URI);
    expect(resource.contents[0].text).not.toMatch(/<img[^>]+\bsrc=/);
  });
});

describe('media preview deployment origin boundary', () => {
  it.each([undefined, '', '   '])(
    'denies all image origins when unconfigured (%#)',
    async value => {
      vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', value);
      const registerResource = vi.fn();
      registerMediaPreviewApp({ registerResource } as never);
      const [, , config, read] = registerResource.mock.calls[0];
      expect(config._meta.ui.csp.resourceDomains).toEqual([]);
      expect((await read()).contents[0]._meta.ui.csp).toEqual(config._meta.ui.csp);
    }
  );

  it.each([
    'https://*.r2.cloudflarestorage.com',
    'https://example.com',
    'https://@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com',
    'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com/%2e%2e',
    'https://aaaaaaaaaaaaaaaa\naaaaaaaaaaaaaaaa.r2.cloudflarestorage.com',
    'http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com',
    'https://user:' + 'password@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com',
    'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com:8443',
    'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com:443',
    'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com/path',
    'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com/..',
    'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com?',
    'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com#',
    'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com.evil.test',
    String.raw`https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com\path`,
  ])('rejects invalid configured origins without exposing the value (%#)', value => {
    vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', value);
    const registerResource = vi.fn();
    expect(() => registerMediaPreviewApp({ registerResource } as never)).toThrow(
      /MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN/
    );
    expect(registerResource).not.toHaveBeenCalled();
    try {
      registerMediaPreviewApp({ registerResource } as never);
    } catch (error) {
      expect(String(error)).not.toContain(value);
    }
  });

  it.each([
    'https://review-media.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com',
    ' HTTPS://REVIEW-MEDIA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.R2.CLOUDFLARESTORAGE.COM/ ',
  ])('publishes only the normalized exact configured origin (%#)', async value => {
    vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', value);
    const registerResource = vi.fn();
    registerMediaPreviewApp({ registerResource } as never);
    const [, , config, read] = registerResource.mock.calls[0];
    const expected = {
      resourceDomains: [
        'https://review-media.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com',
      ],
      connectDomains: [],
      frameDomains: [],
    };
    expect(config._meta.ui.csp).toEqual(expected);
    expect((await read()).contents[0]._meta.ui.csp).toEqual(expected);
  });
});

it('keeps resource reads bound to the registered origin', async () => {
  const registerResource = vi.fn();
  registerMediaPreviewApp({ registerResource } as never);
  const [, , config, read] = registerResource.mock.calls[0];
  vi.stubEnv(
    'MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN',
    mediaOrigin.replace('a'.repeat(32), 'c'.repeat(32))
  );
  expect(config._meta.ui.csp.resourceDomains).toEqual([mediaOrigin]);
  expect((await read()).contents[0]._meta.ui.csp.resourceDomains).toEqual([mediaOrigin]);
});

it('does not load or open a refused refresh destination', async () => {
  const { controller, elements, image, bridge } = fixture();
  controller.acceptResult(result());
  const otherUrl = url.replace('a'.repeat(32), 'c'.repeat(32));
  bridge.callServerTool.mockResolvedValue(
    result({
      signed_url: otherUrl,
      preview: { status: 'unavailable', reason: 'unsupported_source', rendering_verified: false },
    })
  );
  await elements.refresh.click();
  expect(image.assignments).toEqual([url]);
  expect(elements.status.textContent).toContain('unavailable');
  await elements.open.click();
  expect(bridge.openLink).not.toHaveBeenCalledWith({ url: otherUrl });
  controller.dispose();
});

describe('preview configuration startup validation', () => {
  it('rejects malformed enabled configuration before session registration', async () => {
    vi.stubEnv('MCP_MEDIA_PREVIEW_APP_ENABLED', 'true');
    vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', mediaOrigin + ':8443');
    vi.resetModules();
    await expect(import('./media-preview.js')).rejects.toThrow('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN');
  });

  it('warns once at module load when enabled previews are unconfigured', async () => {
    vi.stubEnv('MCP_MEDIA_PREVIEW_APP_ENABLED', 'true');
    vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', undefined);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.resetModules();
    await import('./media-preview.js');
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      'MCP image previews are enabled without MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN; previews are unavailable, while URL signing remains enabled.'
    );
  });

  it('does not enforce disabled preview configuration at startup', async () => {
    vi.stubEnv('MCP_MEDIA_PREVIEW_APP_ENABLED', 'false');
    vi.stubEnv('MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN', 'invalid');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.resetModules();
    await expect(import('./media-preview.js')).resolves.toBeDefined();
    expect(warning).not.toHaveBeenCalled();
  });
});
