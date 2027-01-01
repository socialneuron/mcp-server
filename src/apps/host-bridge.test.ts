import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createHostBridge,
  createProposalLedger,
  draftInChat,
  PREFILL_FAILED,
  PREFILL_NOTICE,
  PREFILL_PENDING,
  type AppLike,
} from '../../apps/shared/host-bridge.js';
import { appToolMetadata } from './ui-metadata.js';

type Handlers = {
  ontoolresult?: (result: unknown) => void;
  onteardown?: () => unknown;
  onhostcontextchanged?: (context: unknown) => void;
};

function fakeApp(overrides: Partial<AppLike> = {}) {
  const app = {
    connect: vi.fn(() => Promise.resolve()),
    callServerTool: vi.fn(async () => ({ structuredContent: { via: 'mcp' } })),
    sendMessage: vi.fn(async () => ({})),
    openLink: vi.fn(async () => ({})),
    getHostContext: vi.fn(() => ({ theme: 'dark' })),
    ...overrides,
  };
  return app as typeof app & Handlers & AppLike;
}

function callbacks() {
  return { onResult: vi.fn(), onTimeout: vi.fn(), onHostContext: vi.fn(), onTeardown: vi.fn() };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

/** The node test environment has no window: give the bridge one to listen on. */
function stubWindow(): EventTarget {
  const target = new EventTarget();
  vi.stubGlobal('window', target);
  return target;
}
const announceGlobals = (target: EventTarget) =>
  target.dispatchEvent(new Event('openai:set_globals'));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('tool metadata contract', () => {
  it('links a tool to its view in every spelling a host reads', () => {
    expect(appToolMetadata('ui://example/v1/mcp-app.html')).toEqual({
      'ui/resourceUri': 'ui://example/v1/mcp-app.html',
      ui: { resourceUri: 'ui://example/v1/mcp-app.html' },
      'openai/outputTemplate': 'ui://example/v1/mcp-app.html',
    });
  });
});

describe('host bridge over MCP Apps', () => {
  it('installs handlers before connecting and delivers the host result', async () => {
    const app = fakeApp();
    app.connect = vi.fn(() => {
      // A host may tear down or deliver the moment it is connected.
      expect(typeof app.onteardown).toBe('function');
      expect(typeof app.ontoolresult).toBe('function');
      return Promise.resolve();
    });
    const options = callbacks();
    createHostBridge(app, options);
    expect(app.connect).toHaveBeenCalledOnce();

    app.ontoolresult?.({ structuredContent: { week: 1 } });
    await flush();
    expect(options.onResult).toHaveBeenCalledWith({ structuredContent: { week: 1 } });
    expect(options.onHostContext).toHaveBeenCalledWith({ theme: 'dark' });

    // A delivered payload cancels the loading timeout.
    await vi.advanceTimersByTimeAsync(5000);
    expect(options.onTimeout).not.toHaveBeenCalled();
  });

  it('routes tool calls, chat drafts and links through the connected app', async () => {
    const app = fakeApp();
    const bridge = createHostBridge(app, callbacks());
    await flush();
    await expect(bridge.callTool('open_x', { a: 1 })).resolves.toEqual({
      structuredContent: { via: 'mcp' },
    });
    expect(app.callServerTool).toHaveBeenCalledWith({ name: 'open_x', arguments: { a: 1 } });
    await expect(bridge.prefillChat('hello')).resolves.toBe(true);
    expect(app.sendMessage).toHaveBeenCalledWith({
      role: 'user',
      content: [{ type: 'text', text: 'hello' }],
    });
    await expect(bridge.openLink('https://example.com/a')).resolves.toBe(true);
  });

  it('preserves record _meta on tool results and callTool replies, and drops non-record _meta', async () => {
    const privateMeta = {
      image_access: {
        url: 'https://mcp.socialneuron.com/preview/image?token=' + 'a'.repeat(48),
        job_id: 'cccccccc-cccc-4ccc-cccc-cccccccccccc',
      },
    };
    const refreshedMeta = {
      image_access: {
        url: 'https://mcp.socialneuron.com/preview/image?token=' + 'b'.repeat(48),
        job_id: 'cccccccc-cccc-4ccc-cccc-cccccccccccc',
      },
    };
    const app = fakeApp({
      callServerTool: vi
        .fn()
        .mockResolvedValueOnce({ structuredContent: { ok: true }, _meta: refreshedMeta })
        .mockResolvedValueOnce({ structuredContent: { ok: true }, _meta: 'bad' })
        .mockResolvedValueOnce({ structuredContent: { ok: true }, _meta: ['arr'] })
        .mockResolvedValueOnce({ structuredContent: { ok: true }, _meta: null }),
    });
    const options = callbacks();
    const bridge = createHostBridge(app, options);
    await flush();

    app.ontoolresult?.({ structuredContent: { ok: true }, _meta: privateMeta });
    expect(options.onResult).toHaveBeenLastCalledWith({
      structuredContent: { ok: true },
      _meta: privateMeta,
    });

    await expect(bridge.callTool('get_media_url', { include_preview: true })).resolves.toEqual({
      structuredContent: { ok: true },
      _meta: refreshedMeta,
    });
    for (let i = 0; i < 3; i++) {
      const normalized = await bridge.callTool('get_media_url', { include_preview: true });
      expect(normalized).toEqual({ structuredContent: { ok: true } });
      expect('_meta' in normalized).toBe(false);
    }

    for (const bad of ['bad', ['arr'], null]) {
      app.ontoolresult?.({ structuredContent: { ok: true }, _meta: bad });
      const last = options.onResult.mock.calls.at(-1)?.[0];
      expect(last).toEqual({ structuredContent: { ok: true } });
      expect('_meta' in last).toBe(false);
    }
  });

  it('retires the view at teardown: nothing is delivered, called or handed on afterwards', async () => {
    vi.stubGlobal('openai', {
      toolOutput: { project_id: 'p', posts: [] },
      callTool: vi.fn(async () => ({})),
      sendFollowUpMessage: vi.fn(async () => undefined),
      openExternal: vi.fn(),
    });
    const host = stubWindow();
    const app = fakeApp();
    const options = callbacks();
    const bridge = createHostBridge(app, options);
    await flush();
    options.onResult.mockClear();
    options.onHostContext.mockClear();

    expect(app.onteardown?.()).toEqual({});
    expect(options.onTeardown).toHaveBeenCalledOnce();
    // A second teardown is acknowledged and not replayed to the view.
    expect(app.onteardown?.()).toEqual({});
    expect(options.onTeardown).toHaveBeenCalledOnce();

    app.ontoolresult?.({ structuredContent: { week: 2 } });
    app.onhostcontextchanged?.({ theme: 'light' });
    announceGlobals(host);
    await vi.advanceTimersByTimeAsync(5000);
    expect(options.onResult).not.toHaveBeenCalled();
    expect(options.onHostContext).not.toHaveBeenCalled();
    expect(options.onTimeout).not.toHaveBeenCalled();

    await expect(bridge.callTool('open_x', {})).rejects.toThrow('host_unavailable');
    await expect(bridge.prefillChat('hello')).resolves.toBe(false);
    await expect(bridge.openLink('https://example.com/a')).resolves.toBe(false);
    expect(app.callServerTool).not.toHaveBeenCalled();
    expect(app.sendMessage).not.toHaveBeenCalled();
    expect(app.openLink).not.toHaveBeenCalled();
  });

  it('survives a teardown the host sends inside connect, and arms nothing after it', async () => {
    const options = callbacks();
    const app = fakeApp();
    app.connect = vi.fn(() => {
      expect(app.onteardown?.()).toEqual({});
      return Promise.resolve();
    });
    vi.stubGlobal('openai', { toolOutput: { project_id: 'p', posts: [] } });
    const bridge = createHostBridge(app, options);
    await vi.advanceTimersByTimeAsync(5000);
    expect(options.onTeardown).toHaveBeenCalledOnce();
    expect(options.onResult).not.toHaveBeenCalled();
    expect(options.onTimeout).not.toHaveBeenCalled();
    expect(options.onHostContext).not.toHaveBeenCalled();
    await expect(bridge.callTool('open_x', {})).rejects.toThrow('host_unavailable');
  });

  it('drops a tool answer that lands after teardown', async () => {
    let answer!: (value: unknown) => void;
    const app = fakeApp({
      callServerTool: vi.fn(() => new Promise(resolve => (answer = resolve))),
    });
    const bridge = createHostBridge(app, callbacks());
    await flush();
    const call = bridge.callTool('open_x', {});
    app.onteardown?.();
    answer({ structuredContent: { late: true } });
    await expect(call).rejects.toThrow('host_unavailable');
  });

  it('reports a refused chat draft or link as false instead of success', async () => {
    const app = fakeApp({
      sendMessage: vi.fn(async () => ({ isError: true })),
      openLink: vi.fn(async () => {
        throw new Error('denied');
      }),
    });
    const bridge = createHostBridge(app, callbacks());
    await flush();
    await expect(bridge.prefillChat('hello')).resolves.toBe(false);
    await expect(bridge.openLink('https://example.com/a')).resolves.toBe(false);
  });
});

describe('host bridge loading timeout', () => {
  it('shows guidance after 3 seconds when no payload arrives', async () => {
    const options = callbacks();
    createHostBridge(fakeApp(), options);
    await vi.advanceTimersByTimeAsync(2999);
    expect(options.onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(options.onTimeout).toHaveBeenCalledOnce();
  });

  it('handles a rejected or throwing connect without an unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      for (const connect of [
        () => Promise.reject(new Error('no host')),
        () => {
          throw new Error('no host');
        },
      ]) {
        const options = callbacks();
        const bridge = createHostBridge(fakeApp({ connect }), options);
        await flush();
        // The view says so at once rather than waiting out the timer.
        expect(options.onTimeout).toHaveBeenCalledOnce();
        await expect(bridge.callTool('open_x', {})).rejects.toThrow('host_unavailable');
        await expect(bridge.prefillChat('hello')).resolves.toBe(false);
        await expect(bridge.openLink('https://example.com/a')).resolves.toBe(false);
      }
      await vi.advanceTimersByTimeAsync(10);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('stops delivering after dispose', async () => {
    const app = fakeApp();
    const options = callbacks();
    const bridge = createHostBridge(app, options);
    bridge.dispose();
    app.ontoolresult?.({ structuredContent: {} });
    await vi.advanceTimersByTimeAsync(5000);
    expect(options.onResult).not.toHaveBeenCalled();
    expect(options.onTimeout).not.toHaveBeenCalled();
  });
});

describe('host bridge window.openai fallback', () => {
  const noHost = () => fakeApp({ connect: () => Promise.reject(new Error('no MCP Apps host')) });

  it('reads toolOutput when ontoolresult never fires', async () => {
    vi.stubGlobal('openai', { toolOutput: { project_id: 'p', posts: [] } });
    const options = callbacks();
    createHostBridge(noHost(), options);
    // Deferred one microtask, so the caller's module can finish its own setup first.
    expect(options.onResult).not.toHaveBeenCalled();
    await flush();
    expect(options.onResult).toHaveBeenCalledWith({
      structuredContent: { project_id: 'p', posts: [] },
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(options.onTimeout).not.toHaveBeenCalled();
  });

  it('delivers a toolOutput that is already there to a handler wired up after the bridge', async () => {
    // The media-preview regression: the view assigned its controller AFTER createHostBridge.
    vi.stubGlobal('openai', { toolOutput: { ok: true } });
    let controller: { accept(result: unknown): void } | undefined;
    const options = { ...callbacks(), onResult: vi.fn(result => controller?.accept(result)) };
    createHostBridge(fakeApp({ connect: () => new Promise(() => undefined) }), options);
    controller = { accept: vi.fn() };
    await flush();
    expect(controller.accept).toHaveBeenCalledExactlyOnceWith({ structuredContent: { ok: true } });
    await vi.advanceTimersByTimeAsync(5000);
    expect(options.onTimeout).not.toHaveBeenCalled();
  });

  it.each([
    [
      'window.openai.toolOutput',
      (app: ReturnType<typeof fakeApp>) => {
        vi.stubGlobal('openai', { toolOutput: { isError: true, content: [] } });
        return app;
      },
    ],
    [
      'ontoolresult',
      (app: ReturnType<typeof fakeApp>) => {
        queueMicrotask(() => app.ontoolresult?.({ structuredContent: { other: 'tool' } }));
        return app;
      },
    ],
  ])('keeps the timeout alive when the view refuses a payload from %s', async (_route, arrange) => {
    const options = { ...callbacks(), onResult: vi.fn(() => false) };
    createHostBridge(arrange(fakeApp()), options);
    await flush();
    expect(options.onResult).toHaveBeenCalled();
    expect(options.onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(options.onTimeout).toHaveBeenCalledOnce();
  });

  it('accepts a good payload after refusing a bad one, and then cancels the timeout', async () => {
    const app = fakeApp();
    const options = {
      ...callbacks(),
      onResult: vi.fn((result: { isError?: boolean }) => !result.isError),
    };
    createHostBridge(app, options);
    await flush();
    app.ontoolresult?.({ isError: true });
    app.ontoolresult?.({ structuredContent: { good: true } });
    await vi.advanceTimersByTimeAsync(5000);
    expect(options.onResult).toHaveBeenCalledTimes(2);
    expect(options.onTimeout).not.toHaveBeenCalled();
  });

  it('picks up toolOutput that appears before the timeout fires', async () => {
    const openai: Record<string, unknown> = {};
    vi.stubGlobal('openai', openai);
    const options = callbacks();
    // connect() never settles: the host is neither MCP Apps nor ready yet.
    createHostBridge(fakeApp({ connect: () => new Promise(() => undefined) }), options);
    expect(options.onResult).not.toHaveBeenCalled();
    openai.toolOutput = { structuredContent: { late: true } };
    await vi.advanceTimersByTimeAsync(3000);
    expect(options.onResult).toHaveBeenCalledWith({ structuredContent: { late: true } });
    expect(options.onTimeout).not.toHaveBeenCalled();
  });

  it('uses callTool, sendFollowUpMessage and openExternal', async () => {
    const openai = {
      callTool: vi.fn(async () => ({ days: 7 })),
      sendFollowUpMessage: vi.fn(async () => undefined),
      openExternal: vi.fn(),
    };
    vi.stubGlobal('openai', openai);
    const bridge = createHostBridge(noHost(), callbacks());
    await flush();
    await expect(bridge.callTool('open_x', { days: 7 })).resolves.toEqual({
      structuredContent: { days: 7 },
    });
    expect(openai.callTool).toHaveBeenCalledWith('open_x', { days: 7 });
    await expect(bridge.prefillChat('plan it')).resolves.toBe(true);
    expect(openai.sendFollowUpMessage).toHaveBeenCalledWith({ prompt: 'plan it' });
    await expect(bridge.openLink('https://example.com/a')).resolves.toBe(true);
    expect(openai.openExternal).toHaveBeenCalledWith({ href: 'https://example.com/a' });
  });
});

describe('chat draft feedback', () => {
  it('never claims the message is draft-only: some hosts send it at once', async () => {
    expect(PREFILL_NOTICE).toBe(
      'Requested in chat (if waiting in your composer, review and press Send). Nothing changes until you confirm.'
    );
    for (const copy of [PREFILL_NOTICE, PREFILL_PENDING, PREFILL_FAILED]) {
      expect(copy).not.toMatch(/draft|never send|not sent|won.t send/i);
    }
  });

  it('tells the user to press Send, since some hosts only fill the composer', async () => {
    const bridge = createHostBridge(fakeApp(), callbacks());
    await flush();
    const status = { textContent: '' as string | null };
    await expect(draftInChat(bridge, 'Plan next week', status)).resolves.toBe(true);
    expect(status.textContent).toBe(PREFILL_NOTICE);
    expect(PREFILL_NOTICE).toMatch(/press Send/);
  });

  it('shows the request to copy when the host has no chat route, never a spinner', async () => {
    const bridge = createHostBridge(
      fakeApp({ connect: () => Promise.reject(new Error('no host')) }),
      callbacks()
    );
    await flush();
    const status = { textContent: '' as string | null };
    await expect(draftInChat(bridge, 'Plan next week', status)).resolves.toBe(false);
    expect(status.textContent).toBe(`${PREFILL_FAILED} Plan next week`);
  });
});

describe('host bridge: a refusal is final', () => {
  const routes = () => ({
    callTool: vi.fn(async () => ({ via: 'openai' })),
    sendFollowUpMessage: vi.fn(async () => undefined),
    openExternal: vi.fn(),
  });

  it.each([
    ['an error result', () => Promise.resolve({ isError: true })],
    ['a rejection', () => Promise.reject(new Error('denied'))],
  ])('does not retry a chat hand-off or link on window.openai after %s', async (_how, refuse) => {
    const openai = routes();
    vi.stubGlobal('openai', openai);
    const app = fakeApp({ sendMessage: vi.fn(refuse), openLink: vi.fn(refuse) });
    const bridge = createHostBridge(app, callbacks());
    await flush();
    await expect(bridge.prefillChat('plan it')).resolves.toBe(false);
    await expect(bridge.openLink('https://example.com/a')).resolves.toBe(false);
    expect(app.sendMessage).toHaveBeenCalledOnce();
    expect(app.openLink).toHaveBeenCalledOnce();
    expect(openai.sendFollowUpMessage).not.toHaveBeenCalled();
    expect(openai.openExternal).not.toHaveBeenCalled();
  });

  it('does not retry a refused or failed tool call on window.openai', async () => {
    const openai = routes();
    vi.stubGlobal('openai', openai);
    const app = fakeApp({
      callServerTool: vi
        .fn()
        .mockResolvedValueOnce({ isError: true, content: [{ type: 'text', text: 'denied' }] })
        .mockRejectedValueOnce(new Error('offline')),
    });
    const bridge = createHostBridge(app, callbacks());
    await flush();
    await expect(bridge.callTool('open_x', {})).resolves.toEqual({
      isError: true,
      content: [{ type: 'text', text: 'denied' }],
    });
    await expect(bridge.callTool('open_x', {})).rejects.toThrow('offline');
    expect(openai.callTool).not.toHaveBeenCalled();
  });

  it('reports a window.openai hand-off that answers with an error as refused', async () => {
    vi.stubGlobal('openai', {
      sendFollowUpMessage: vi.fn(async () => ({ isError: true })),
      openExternal: vi.fn(() => {
        throw new Error('blocked');
      }),
    });
    const bridge = createHostBridge(
      fakeApp({ connect: () => Promise.reject(new Error('no MCP Apps host')) }),
      callbacks()
    );
    await flush();
    await expect(bridge.prefillChat('plan it')).resolves.toBe(false);
    await expect(bridge.openLink('https://example.com/a')).resolves.toBe(false);
  });
});

describe('host bridge: one hand-off at a time', () => {
  it('shares one host call between repeats of a pending request, then allows a new one', async () => {
    const accept: Array<(value: unknown) => void> = [];
    const app = fakeApp({
      sendMessage: vi.fn(() => new Promise(resolve => accept.push(resolve))),
    });
    const bridge = createHostBridge(app, callbacks());
    await flush();
    const first = bridge.prefillChat('move it');
    const second = bridge.prefillChat('move it');
    void bridge.prefillChat('something else');
    // Two different requests, one host call each: the repeat made none.
    expect(app.sendMessage).toHaveBeenCalledTimes(2);
    accept[0]({});
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    // Settled: the same words may be sent again when the user asks again.
    void bridge.prefillChat('move it');
    expect(app.sendMessage).toHaveBeenCalledTimes(3);
  });
});

describe('host bridge: window.openai payloads are checked, and a replay is not a result', () => {
  const noHost = () => fakeApp({ connect: () => Promise.reject(new Error('no MCP Apps host')) });
  let host: EventTarget;
  beforeEach(() => {
    host = stubWindow();
  });
  const announce = () => announceGlobals(host);

  it.each([
    ['a string', 'calendar'],
    ['a number', 7],
    ['a list', [{ project_id: 'p' }]],
    ['null', null],
    ['a function', () => ({ project_id: 'p' })],
  ])('ignores a toolOutput that is %s', async (_what, toolOutput) => {
    vi.stubGlobal('openai', { toolOutput });
    const options = callbacks();
    createHostBridge(noHost(), options);
    announce();
    await vi.advanceTimersByTimeAsync(5000);
    expect(options.onResult).not.toHaveBeenCalled();
    expect(options.onTimeout).toHaveBeenCalled();
  });

  it.each([
    ['a string', 'openai'],
    ['a list', []],
    ['a number', 1],
  ])('treats window.openai as absent when it is %s', async (_what, value) => {
    vi.stubGlobal('openai', value);
    const options = callbacks();
    const bridge = createHostBridge(noHost(), options);
    await flush();
    expect(options.onTimeout).toHaveBeenCalledOnce();
    await expect(bridge.callTool('open_x', {})).rejects.toThrow('host_unavailable');
    await expect(bridge.prefillChat('hello')).resolves.toBe(false);
  });

  it('keeps only checked fields of a wrapped result, and reads a truthy error marker as an error', async () => {
    const openai = {
      callTool: vi
        .fn()
        .mockResolvedValueOnce({
          structuredContent: ['not', 'an', 'object'],
          content: [{ type: 'text', text: 'ok' }, { type: 'text', text: 5 }, 'junk', { text: 'x' }],
          isError: 'yes',
          extra: 'dropped',
        })
        .mockResolvedValueOnce('not a result')
        // A bare payload may carry its own `content` field: it is the payload, not a wrapper.
        .mockResolvedValueOnce({ content: 'caption text', platform: 'x' }),
    };
    vi.stubGlobal('openai', openai);
    const bridge = createHostBridge(noHost(), callbacks());
    await flush();
    await expect(bridge.callTool('open_x', {})).resolves.toEqual({
      content: [{ type: 'text', text: 'ok' }, { type: 'text' }],
      isError: true,
    });
    await expect(bridge.callTool('open_x', {})).resolves.toEqual({});
    await expect(bridge.callTool('open_x', {})).resolves.toEqual({
      structuredContent: { content: 'caption text', platform: 'x' },
    });
  });

  it('does not deliver the same toolOutput again when the host re-announces its globals', async () => {
    const openai: Record<string, unknown> = { toolOutput: { week: 1 } };
    vi.stubGlobal('openai', openai);
    const options = callbacks();
    createHostBridge(noHost(), options);
    await flush();
    expect(options.onResult).toHaveBeenCalledExactlyOnceWith({ structuredContent: { week: 1 } });

    // A theme or layout change re-announces every global; the host may hand over a fresh
    // copy of the same payload each time.
    announce();
    openai.toolOutput = structuredClone(openai.toolOutput);
    announce();
    openai.toolOutput = JSON.parse(JSON.stringify(openai.toolOutput));
    announce();
    expect(options.onResult).toHaveBeenCalledOnce();

    // A payload that really is new still arrives.
    openai.toolOutput = { week: 2 };
    announce();
    expect(options.onResult).toHaveBeenLastCalledWith({ structuredContent: { week: 2 } });
    expect(options.onResult).toHaveBeenCalledTimes(2);
  });

  it('keeps split private image delivery opt-in, job-bound and one-shot', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const output = {
      job_id: id,
      signed_url: null,
      r2_key: null,
      preview: { status: 'available' },
      expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    const globals: Record<string, unknown> = { toolOutput: output };
    vi.stubGlobal('openai', globals);
    const ordinary = callbacks();
    const studio = callbacks();
    createHostBridge(noHost(), ordinary);
    createHostBridge(noHost(), { ...studio, allowLatePrivateImageMetadata: true });
    await flush();
    globals.toolResponseMetadata = {
      image_access: { job_id: id, url: 'nonempty placeholder for the loader' },
    };
    announce();
    announce();
    expect(ordinary.onResult).toHaveBeenCalledOnce();
    expect(studio.onResult).toHaveBeenCalledTimes(2);
    expect(studio.onResult).toHaveBeenLastCalledWith({
      structuredContent: output,
      _meta: globals.toolResponseMetadata,
    });
    globals.toolResponseMetadata = undefined;
    announce();
    globals.toolResponseMetadata = { image_access: { job_id: id, url: 'later placeholder' } };
    announce();
    expect(studio.onResult).toHaveBeenCalledTimes(2);
  });

  it('never lets toolOutput replace a result the MCP Apps route delivered', async () => {
    const app = fakeApp();
    // The MCP Apps result lands first, as on a host that speaks both.
    app.connect = vi.fn(() => {
      app.ontoolresult?.({ structuredContent: { week: 1 } });
      return Promise.resolve();
    });
    const openai: Record<string, unknown> = { toolOutput: { week: 1 } };
    vi.stubGlobal('openai', openai);
    const options = callbacks();
    createHostBridge(app, options);
    await flush();
    announce();
    openai.toolOutput = { week: 0 };
    announce();
    await vi.advanceTimersByTimeAsync(5000);
    expect(options.onResult).toHaveBeenCalledExactlyOnceWith({ structuredContent: { week: 1 } });
  });

  it('passes a host context change on as context only, whatever else it carries', async () => {
    const app = fakeApp();
    const options = callbacks();
    createHostBridge(app, options);
    await flush();
    options.onResult.mockClear();
    app.onhostcontextchanged?.({ theme: 'dark', toolOutput: { week: 0 } });
    app.onhostcontextchanged?.('dark');
    expect(options.onResult).not.toHaveBeenCalled();
    expect(options.onHostContext).toHaveBeenLastCalledWith({});
  });
});

describe('proposal ledger', () => {
  function deferred() {
    let resolve!: (value: boolean) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<boolean>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  it('sends a pending proposal once however often it is asked, and reports each change', async () => {
    const host = deferred();
    const send = vi.fn(() => host.promise);
    const changed = vi.fn();
    const ledger = createProposalLedger(send, changed);
    const first = ledger.send('move:p1', 'Move it');
    await expect(ledger.send('move:p1', 'Move it')).resolves.toBe(false);
    await expect(ledger.send('move:p1', 'Move it, reworded')).resolves.toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith('Move it');
    expect(ledger.get('move:p1')).toEqual({ pending: true, message: PREFILL_PENDING });

    host.resolve(true);
    await expect(first).resolves.toBe(true);
    expect(ledger.get('move:p1')).toEqual({ pending: false, message: PREFILL_NOTICE });
    expect(changed.mock.calls).toEqual([['move:p1'], ['move:p1']]);

    // Settled: asking again is a new request.
    void ledger.send('move:p1', 'Move it');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['refuses', (host: ReturnType<typeof deferred>) => host.resolve(false)],
    ['throws', (host: ReturnType<typeof deferred>) => host.reject(new Error('gone'))],
  ])(
    'shows the request to copy when the host %s, and does not send it again by itself',
    async (_how, settle) => {
      const host = deferred();
      const send = vi.fn(() => host.promise);
      const ledger = createProposalLedger(send, vi.fn());
      const sent = ledger.send('plan', 'Plan next week');
      settle(host);
      await expect(sent).resolves.toBe(false);
      expect(ledger.get('plan')).toEqual({
        pending: false,
        message: `${PREFILL_FAILED} Plan next week`,
      });
      expect(send).toHaveBeenCalledOnce();
    }
  );

  it('keeps separate proposals apart', async () => {
    const send = vi.fn(() => new Promise<boolean>(() => undefined));
    const ledger = createProposalLedger(send, vi.fn());
    void ledger.send('move:p1', 'Move one');
    void ledger.send('move:p2', 'Move two');
    expect(send).toHaveBeenCalledTimes(2);
    expect(ledger.get('draft:2026-07-15')).toBeUndefined();
  });

  it('reports nothing for a proposal that settles after a reset', async () => {
    const host = deferred();
    const changed = vi.fn();
    const ledger = createProposalLedger(() => host.promise, changed);
    const sent = ledger.send('move:p1', 'Move it');
    ledger.reset();
    expect(ledger.get('move:p1')).toBeUndefined();
    changed.mockClear();
    host.resolve(true);
    await sent;
    expect(ledger.get('move:p1')).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
  });
});

describe('host bridge: recovery after a host error on window.openai', () => {
  it('delivers the earlier payload again once an error the view took has replaced it', async () => {
    const host = stubWindow();
    const openai: Record<string, unknown> = { toolOutput: { week: 1 } };
    vi.stubGlobal('openai', openai);
    // The view takes every result here, as a view does for an error after its first payload.
    const options = callbacks();
    createHostBridge(
      fakeApp({ connect: () => Promise.reject(new Error('no MCP Apps host')) }),
      options
    );
    await flush();
    openai.toolOutput = { isError: true, content: [{ type: 'text', text: 'failed' }] };
    announceGlobals(host);
    expect(options.onResult).toHaveBeenLastCalledWith({
      isError: true,
      content: [{ type: 'text', text: 'failed' }],
    });
    openai.toolOutput = { week: 1 };
    announceGlobals(host);
    expect(options.onResult).toHaveBeenLastCalledWith({ structuredContent: { week: 1 } });
    expect(options.onResult).toHaveBeenCalledTimes(3);
  });
});

describe('host bridge: explicit MCP errors are authoritative over cached window.openai', () => {
  it.each([
    ['boolean isError', { isError: true, content: [{ type: 'text', text: 'failed' }] }],
    ['truthy isError marker', { isError: 'yes', content: [{ type: 'text', text: 'failed' }] }],
  ])(
    'blocks stale window.openai.toolOutput on initial load, later globals, and timeout after a refused MCP %s during connect, then allows MCP recovery',
    async (_label, errorResult) => {
      const host = stubWindow();
      const openai: Record<string, unknown> = {
        toolOutput: { project_id: 'old-project', week: 1 },
      };
      vi.stubGlobal('openai', openai);
      const app = fakeApp();
      app.connect = vi.fn(() => {
        app.ontoolresult?.(errorResult);
        return Promise.resolve();
      });
      const options = {
        ...callbacks(),
        // Refuses initial error just as Calendar and Pulse do to keep timeout guidance alive.
        onResult: vi.fn((result: { isError?: boolean }) => !result.isError),
      };
      createHostBridge(app, options);

      // Initial microtask must not fall back to cached window.openai.toolOutput.
      await flush();
      expect(options.onResult).toHaveBeenCalledExactlyOnceWith({
        isError: true,
        content: [{ type: 'text', text: 'failed' }],
      });
      expect(options.onTimeout).not.toHaveBeenCalled();

      // Later openai:set_globals and host context changes must not deliver stale globals.
      announceGlobals(host);
      openai.toolOutput = { project_id: 'older-project', week: 2 };
      announceGlobals(host);
      app.onhostcontextchanged?.({ theme: 'dark', toolOutput: { project_id: 'old-project' } });
      expect(options.onResult).toHaveBeenCalledOnce();
      expect(options.onHostContext).toHaveBeenLastCalledWith({
        theme: 'dark',
        toolOutput: { project_id: 'old-project' },
      });

      // Timeout fires guidance instead of falling back to window.openai.toolOutput.
      await vi.advanceTimersByTimeAsync(3000);
      expect(options.onResult).toHaveBeenCalledOnce();
      expect(options.onTimeout).toHaveBeenCalledOnce();

      // MCP recovery still works and keeps window.openai locked out.
      app.ontoolresult?.({ structuredContent: { project_id: 'new-project', week: 3 } });
      expect(options.onResult).toHaveBeenCalledTimes(2);
      expect(options.onResult).toHaveBeenLastCalledWith({
        structuredContent: { project_id: 'new-project', week: 3 },
      });
      openai.toolOutput = { project_id: 'stale-after-recovery', week: 4 };
      announceGlobals(host);
      expect(options.onResult).toHaveBeenCalledTimes(2);
    }
  );

  it('preserves normal refusal of an unrelated non-error MCP result without falsely marking an error', async () => {
    const host = stubWindow();
    const openai: Record<string, unknown> = {};
    vi.stubGlobal('openai', openai);
    const app = fakeApp();
    app.connect = vi.fn(() => {
      app.ontoolresult?.({ structuredContent: { other: 'tool' } });
      return Promise.resolve();
    });
    const options = {
      ...callbacks(),
      onResult: vi.fn((result: { structuredContent?: unknown }) => {
        const data = result.structuredContent as { project_id?: string } | undefined;
        return Boolean(data?.project_id);
      }),
    };
    createHostBridge(app, options);
    await flush();
    expect(options.onResult).toHaveBeenCalledOnce();
    expect(options.onTimeout).not.toHaveBeenCalled();

    // Unrelated non-error result leaves fallback available if no MCP payload arrives.
    openai.toolOutput = { project_id: 'fallback-project' };
    announceGlobals(host);
    expect(options.onResult).toHaveBeenCalledTimes(2);
    expect(options.onResult).toHaveBeenLastCalledWith({
      structuredContent: { project_id: 'fallback-project' },
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(options.onTimeout).not.toHaveBeenCalled();
  });

  it('keeps ordinary window.openai fallback recovery working after an initial window.openai error', async () => {
    const host = stubWindow();
    const openai: Record<string, unknown> = {
      toolOutput: { isError: true, content: [{ type: 'text', text: 'transient' }] },
    };
    vi.stubGlobal('openai', openai);
    const options = {
      ...callbacks(),
      onResult: vi.fn((result: { isError?: boolean }) => !result.isError),
    };
    createHostBridge(
      fakeApp({ connect: () => Promise.reject(new Error('no MCP Apps host')) }),
      options
    );
    await flush();
    expect(options.onTimeout).toHaveBeenCalledOnce();

    openai.toolOutput = { project_id: 'openai-recovered' };
    announceGlobals(host);
    expect(options.onResult).toHaveBeenLastCalledWith({
      structuredContent: { project_id: 'openai-recovered' },
    });
  });
});
