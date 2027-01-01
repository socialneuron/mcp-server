import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountMediaPreview, type PreviewElements } from '../../apps/media-preview/src/preview.js';
import { connectStudioView } from '../../apps/shared/studio-host.js';

function open(app: Record<string, unknown> = {}) {
  const view = { accept: vi.fn(), dispose: vi.fn(), silent: 'Nothing arrived.' };
  const host = {
    connect: vi.fn(async () => undefined),
    callServerTool: vi.fn(async () => ({ structuredContent: { ok: true } })),
    sendMessage: vi.fn(async () => ({})),
    openLink: vi.fn(async () => ({})),
    updateModelContext: vi.fn(async () => ({})),
    ...app,
  } as Record<string, unknown> & {
    ontoolresult?: (result: unknown) => void;
    onteardown?: () => unknown;
  };
  return { view, app: host, bridge: connectStudioView(host as never, view) };
}
const flush = () => vi.advanceTimersByTimeAsync(0);
const message = (text: string) => ({
  role: 'user' as const,
  content: [{ type: 'text' as const, text }],
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Studio views and their host', () => {
  it('keeps the picture references a result carries for the view alone', async () => {
    const { app, view } = open();
    const result = { structuredContent: { posts: [] }, _meta: { media_keys: { p1: 'k' } } };
    app.ontoolresult?.(result);
    expect(view.accept).toHaveBeenCalledWith(result);
  });

  it('shows a result that only reached window.openai', async () => {
    vi.stubGlobal('openai', { toolOutput: { drafts: [] } });
    const { view } = open({ connect: vi.fn(() => Promise.reject(new Error('no host'))) });
    await flush();
    expect(view.accept).toHaveBeenCalledWith({ structuredContent: { drafts: [] } });
  });

  it('keeps the picture references of a result that only reached window.openai', async () => {
    const meta = { media_keys: { p1: 'k' } };
    vi.stubGlobal('openai', { toolOutput: { posts: [] }, toolResponseMetadata: meta });
    const { view } = open();
    await flush();
    expect(view.accept).toHaveBeenCalledWith({ structuredContent: { posts: [] }, _meta: meta });
  });

  it('waits for a slow tool, then says so, and still takes the late answer', async () => {
    const { app, view } = open();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(view.accept).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(view.accept).toHaveBeenCalledWith({
      isError: true,
      content: [{ type: 'text', text: 'Nothing arrived.' }],
    });
    app.ontoolresult?.({ structuredContent: { drafts: [] } });
    expect(view.accept).toHaveBeenLastCalledWith({ structuredContent: { drafts: [] } });
  });

  it('reports a chat or link the host refused', async () => {
    const { bridge } = open({
      sendMessage: vi.fn(async () => ({ isError: true })),
      openLink: vi.fn(async () => ({ isError: true })),
    });
    await flush();
    expect(await bridge.sendMessage(message('hi'))).toEqual({ isError: true });
    await expect(bridge.openLink({ url: 'https://example.com' })).rejects.toThrow();
  });

  it('passes tools, chat and context through, and closes with the host', async () => {
    const { app, bridge, view } = open();
    await flush();
    expect(await bridge.callServerTool({ name: 'x', arguments: { a: 1 } })).toEqual({
      structuredContent: { ok: true },
    });
    expect(await bridge.sendMessage(message('hi'))).toEqual({ isError: false });
    await bridge.updateModelContext({ content: [{ type: 'text', text: 'approved' }] });
    expect(app.updateModelContext).toHaveBeenCalledOnce();
    app.onteardown?.();
    expect(view.dispose).toHaveBeenCalledOnce();
  });
});

describe('late Studio private image metadata', () => {
  const first = '11111111-1111-4111-8111-111111111111';
  const second = '22222222-2222-4222-8222-222222222222';
  const photo = (job_id = first) => ({
    job_id,
    signed_url: null,
    r2_key: null,
    expires_at: new Date(Date.now() + 120000).toISOString(),
    preview: { status: 'available', rendering_verified: false },
  });
  const metadata = (job_id = first, byte = 'a') => ({
    image_access: {
      job_id,
      url: 'https://mcp.socialneuron.com/preview/image?token=' + byte.repeat(48),
    },
  });
  function fallback(output: unknown) {
    const host = new EventTarget();
    vi.stubGlobal('window', host);
    const globals: Record<string, unknown> = { toolOutput: output };
    vi.stubGlobal('openai', globals);
    const announce = (meta?: unknown) => {
      globals.toolResponseMetadata = meta;
      host.dispatchEvent(new Event('openai:set_globals'));
    };
    return { ...open(), globals, announce };
  }

  it.each(['direct', 'mcp_tool_result', 'call_tool_result'])(
    'allows only one matching %s metadata completion through the actual loader',
    async shape => {
      const { view, globals, announce, app } = fallback(photo());
      const load = vi.fn();
      const image = {
        removeAttribute: vi.fn(),
        set src(value: string) {
          load(value);
        },
      };
      const loader = mountMediaPreview({ callServerTool: vi.fn(), openLink: vi.fn() }, {
        image,
        status: {},
        expiry: {},
        open: new EventTarget(),
        refresh: new EventTarget(),
      } as unknown as PreviewElements);
      view.accept.mockImplementation(result => {
        loader.acceptResult(result);
      });
      await flush();
      announce();
      announce({ theme: 'light' });
      announce(metadata(second));
      announce({ image_access: { job_id: first } });
      expect(view.accept).toHaveBeenCalledTimes(1);
      expect(load).not.toHaveBeenCalled();
      const meta = shape === 'direct' ? metadata() : { [shape]: { _meta: metadata() } };
      globals.toolOutput = structuredClone(globals.toolOutput);
      announce(meta);
      expect(load).toHaveBeenCalledTimes(1);
      expect(load.mock.calls[0][0] === metadata().image_access.url).toBe(true);
      announce(meta);
      announce(metadata(first, 'b'));
      expect(view.accept).toHaveBeenCalledTimes(2);
      expect(app.callServerTool).not.toHaveBeenCalled();
      loader.dispose();
      app.onteardown?.();
    }
  );

  it('accepts split access with an empty inline record and respects an initial match', async () => {
    const { view, globals, announce } = fallback({ structuredContent: photo(), _meta: {} });
    await flush();
    announce(metadata());
    expect(view.accept).toHaveBeenLastCalledWith({
      structuredContent: photo(),
      _meta: metadata(),
    });
    globals.toolOutput = { structuredContent: photo(second), _meta: metadata(second) };
    announce(metadata());
    expect(view.accept).toHaveBeenLastCalledWith({
      structuredContent: photo(second),
      _meta: metadata(second),
    });
    announce(metadata(second, 'b'));
    expect(view.accept).toHaveBeenCalledTimes(3);
  });

  it('keeps prior private access out of later link-only and public picture replies', async () => {
    const { view, globals, announce } = fallback(photo());
    await flush();
    const saved = {
      ...photo(second),
      signed_url: 'https://example.com/photo.png',
      r2_key: 'photo.png',
    };
    for (const output of [{ ...saved, preview: { status: 'not_requested' } }, saved]) {
      globals.toolOutput = output;
      announce({ call_tool_result: { _meta: metadata() } });
      expect(view.accept.mock.lastCall?.[0]?.structuredContent).toEqual(output);
      expect(view.accept.mock.lastCall?.[0]?._meta === undefined).toBe(true);
    }
  });

  it('closes a pending result when the job expires before access arrives', async () => {
    const { view, announce } = fallback(photo());
    await flush();
    await vi.advanceTimersByTimeAsync(120001);
    announce(metadata());
    expect(view.accept).toHaveBeenCalledOnce();
  });

  it('does not combine a later job with a previous job’s metadata or cross explicit refusal', async () => {
    const { view, globals, announce } = fallback(photo());
    await flush();
    announce({ mcp_tool_result: { isError: true, _meta: metadata() } });
    announce(metadata());
    expect(view.accept).toHaveBeenCalledTimes(1);
    globals.toolOutput = photo(second);
    announce(metadata());
    expect(view.accept.mock.lastCall?.[0]?._meta?.image_access === undefined).toBe(true);
    announce(metadata(second));
    expect(view.accept).toHaveBeenCalledTimes(3);
    expect(view.accept.mock.lastCall?.[0]?._meta?.image_access?.job_id).toBe(second);
  });

  it.each(['MCP result', 'MCP error', 'teardown'])(
    'does not complete a pending fallback after %s',
    async mode => {
      const { app, view, announce, globals } = fallback({ structuredContent: photo() });
      await flush();
      announce(metadata());
      expect(view.accept).toHaveBeenCalledTimes(2);
      globals.toolOutput = { structuredContent: photo(second) };
      announce();
      if (mode === 'teardown') app.onteardown?.();
      else
        app.ontoolresult?.(
          mode === 'MCP error' ? { isError: true } : { structuredContent: { ok: true } }
        );
      const before = view.accept.mock.calls.length;
      announce(metadata(second));
      await vi.advanceTimersByTimeAsync(13000);
      expect(view.accept).toHaveBeenCalledTimes(before);
    }
  );

  it('does not replay calendars, public images, link-only results, refusals or expired jobs', async () => {
    const { view, announce, globals } = fallback(photo());
    await flush();
    announce(metadata());
    expect(view.accept).toHaveBeenCalledTimes(2);
    for (const output of [
      { posts: [] },
      { ...photo(), r2_key: 'asset.png', signed_url: 'https://example.com/asset.png' },
      { ...photo(), preview: { status: 'not_requested' } },
      { structuredContent: photo(), isError: true },
      { ...photo(), expires_at: '2000-01-01T00:00:00Z' },
      { structuredContent: photo(), _meta: { status: 'failed' } },
    ]) {
      globals.toolOutput = output;
      announce();
      const before = view.accept.mock.calls.length;
      announce(metadata());
      expect(view.accept).toHaveBeenCalledTimes(before);
    }
  });
});
