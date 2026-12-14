import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { applyScopeEnforcement } from './register-tools.js';
import { logMcpToolInvocation } from './supabase.js';
import { createMockServer } from '../test-setup.js';
import { getToolFailureDiagnostic, runWithToolTelemetry } from './telemetry-context.js';

describe('registered tool gateway envelope', () => {
  beforeEach(() => {
    vi.stubEnv('SOCIALNEURON_API_KEY', 'test-only');
    vi.mocked(logMcpToolInvocation).mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('sends each registered tool name only on its own gateway envelope across concurrent calls', async () => {
    const { callEdgeFunction } =
      await vi.importActual<typeof import('./edge-function.js')>('./edge-function.js');
    const requests: Array<{ toolName?: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)));
      return Response.json({ success: true });
    });
    const server = createMockServer();
    applyScopeEnforcement(server as unknown as Parameters<typeof applyScopeEnforcement>[0], () => [
      'mcp:read',
    ]);
    for (const [name, action] of [
      ['get_performance_insights', 'performance-insights'],
      ['get_loop_summary', 'loop-summary'],
    ]) {
      server.tool(name, '', {}, async () => {
        await Promise.resolve();
        await callEdgeFunction('mcp-data', { action });
        return { content: [{ type: 'text', text: 'ok' }] };
      });
    }
    await Promise.all([
      server.getHandler('get_performance_insights')!({ toolName: 'ignored' }),
      server.getHandler('get_loop_summary')!({}),
    ]);
    await callEdgeFunction('mcp-data', { action: 'projects' });
    expect(requests).toHaveLength(3);
    expect(requests.map(r => [r.body.action, r.toolName])).toEqual(
      expect.arrayContaining([
        ['performance-insights', 'get_performance_insights'],
        ['loop-summary', 'get_loop_summary'],
        ['projects', undefined],
      ])
    );
    for (const request of requests) expect(request.body).not.toHaveProperty('toolName');
  });

  it('logs one classified refusal for the registered tool without forwarding free text', async () => {
    const { callEdgeFunction } =
      await vi.importActual<typeof import('./edge-function.js')>('./edge-function.js');
    vi.stubGlobal('fetch', async () =>
      Response.json({ code: 'CAPTION_TOO_LONG_FOR_PLATFORM', error: 'private copy' }, { status: 422 })
    );
    const server = createMockServer();
    applyScopeEnforcement(server as never, () => ['mcp:distribute']);
    server.registerTool('schedule_post', {}, async () => {
      const { error } = await callEdgeFunction('schedule-post', { caption: 'private copy' });
      return { isError: true, content: [{ type: 'text', text: error }] };
    });

    expect((await server.getHandler('schedule_post')!({})).isError).toBe(true);
    expect(logMcpToolInvocation).toHaveBeenCalledTimes(1);
    expect(logMcpToolInvocation).toHaveBeenCalledWith({
      toolName: 'schedule_post',
      status: 'error',
      durationMs: expect.any(Number),
      details: {
        source: 'wrapper',
        error_type: 'validation_error',
        error_class: 'caller_validation',
        error_origin: 'downstream_ef',
        error_code: 'caption_too_long_for_platform',
        http_status: 422,
      },
    });
  });

  it.each([
    [
      'schedule-post',
      422,
      { code: 'CAPTION_TOO_LONG_FOR_PLATFORM', error: 'private copy' },
      'caption_too_long_for_platform',
      'downstream_ef',
    ],
    ['mcp-data', 409, { error: 'not_reschedulable' }, 'not_reschedulable', 'mcp_data'],
  ] as const)(
    'keeps the %s refusal code in telemetry without copying the caption or message',
    async (route, status, response, errorCode, errorOrigin) => {
      const { callEdgeFunction } =
        await vi.importActual<typeof import('./edge-function.js')>('./edge-function.js');
      vi.stubGlobal('fetch', async () => Response.json(response, { status }));
      const diagnostic = await runWithToolTelemetry(async () => {
        await callEdgeFunction(
          route,
          route === 'schedule-post'
            ? { caption: 'private copy' }
            : { action: 'reschedule-scheduled-post' }
        );
        return getToolFailureDiagnostic();
      });
      expect(diagnostic).toEqual({
        httpStatus: status,
        errorCode,
        errorOrigin,
      });
    }
  );
});
