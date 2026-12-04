import { describe, it, expect, vi, beforeEach } from 'vitest';

const capture = vi.fn();
vi.mock('posthog-node', () => ({
  PostHog: class {
    capture = capture;
    shutdown = vi.fn();
  },
}));
const getDefaultUserId = vi.fn().mockResolvedValue('11111111-2222-4333-8444-555555555555');
vi.mock('./supabase.js', () => ({
  isTelemetryDisabled: () => false,
  getDefaultUserId: () => getDefaultUserId(),
}));
const surface = { value: 'mcp-http' };
vi.mock('./request-context.js', () => ({ resolveSurface: () => surface.value }));

// Usage events are counted as totals: one fixed id shared by all users and no
// person profile, never a per-user id (the privacy policy's MCP section).
describe('captureToolEvent', () => {
  beforeEach(() => {
    capture.mockClear();
    getDefaultUserId.mockClear();
    surface.value = 'mcp-http';
    process.env.POSTHOG_KEY = 'phc_test';
  });

  it('sends a fixed sentinel id with no person profile', async () => {
    const { initPostHog, captureToolEvent, MCP_EVENT_SENTINEL } = await import('./posthog.js');
    initPostHog();
    await captureToolEvent({ toolName: 'generate_content', status: 'success', durationMs: 12 });
    expect(MCP_EVENT_SENTINEL).toBe('server:mcp-counter');
    const arg = capture.mock.calls.map(c => c[0]).find(a => a.event === 'mcp_tool_success');
    for (const call of capture.mock.calls) expect(call[0].distinctId).toBe('server:mcp-counter');
    expect(arg.distinctId).toBe('server:mcp-counter');
    expect(arg.event).toBe('mcp_tool_success');
    expect(arg.properties.$process_person_profile).toBe(false);
    expect(arg.properties.tool_name).toBe('generate_content');
  });

  // PostHog's MCP Analytics UI (and its query-mcp-* tools) only read the standard
  // `$mcp_tool_call` event; the custom mcp_tool_* events alone left it empty.
  it('also emits the standard $mcp_tool_call event PostHog MCP Analytics reads', async () => {
    const { initPostHog, captureToolEvent } = await import('./posthog.js');
    initPostHog();
    await captureToolEvent({ toolName: 'generate_content', status: 'success', durationMs: 12 });

    const standard = capture.mock.calls.map(c => c[0]).find(a => a.event === '$mcp_tool_call');
    expect(standard).toBeDefined();
    expect(standard.distinctId).toBe('server:mcp-counter');
    expect(standard.properties).toMatchObject({
      $mcp_tool_name: 'generate_content',
      $mcp_duration_ms: 12,
      $mcp_is_error: false,
      // PostHog's per-tool MCP queries only count events carrying this marker.
      $mcp_source: 'posthog_mcp_analytics',
      surface: 'mcp-http',
      $process_person_profile: false,
    });
    expect(standard.properties).not.toHaveProperty('$mcp_error_type');
  });

  it('marks errors and rate limits on $mcp_tool_call with their error type', async () => {
    const { initPostHog, captureToolEvent } = await import('./posthog.js');
    initPostHog();
    await captureToolEvent({
      toolName: 'schedule_post',
      status: 'error',
      durationMs: 40,
      details: { source: 'wrapper', error_type: 'permission' },
    });
    await captureToolEvent({ toolName: 'generate_video', status: 'rate_limited', durationMs: 1 });

    const standard = capture.mock.calls
      .map(c => c[0])
      .filter(a => a.event === '$mcp_tool_call')
      .map(a => a.properties);
    expect(standard[0]).toMatchObject({
      $mcp_tool_name: 'schedule_post',
      $mcp_is_error: true,
      $mcp_error_type: 'permission',
    });
    expect(standard[1]).toMatchObject({ $mcp_is_error: true, $mcp_error_type: 'rate_limited' });
  });

  it.each(['rest', 'cli'])(
    'does not report %s calls as MCP tool calls (custom event only)',
    async viaSurface => {
      surface.value = viaSurface;
      const { initPostHog, captureToolEvent } = await import('./posthog.js');
      initPostHog();
      await captureToolEvent({ toolName: 'list_recent_posts', status: 'success', durationMs: 5 });

      const events = capture.mock.calls.map(c => c[0].event);
      expect(events).toEqual(['mcp_tool_success']);
    }
  );

  it('reports stdio MCP calls as MCP tool calls', async () => {
    surface.value = 'mcp-stdio';
    const { initPostHog, captureToolEvent } = await import('./posthog.js');
    initPostHog();
    await captureToolEvent({ toolName: 'list_recent_posts', status: 'success', durationMs: 5 });

    expect(capture.mock.calls.map(c => c[0].event)).toEqual(['mcp_tool_success', '$mcp_tool_call']);
  });

  it('never looks up or sends the user id', async () => {
    const { initPostHog, captureToolEvent } = await import('./posthog.js');
    initPostHog();
    await captureToolEvent({ toolName: 'list_recent_posts', status: 'error', durationMs: 3 });
    expect(getDefaultUserId).not.toHaveBeenCalled();
    expect(JSON.stringify(capture.mock.calls)).not.toContain(
      '11111111-2222-4333-8444-555555555555'
    );
  });

  it('drops non-allowlisted detail keys so user content or PII never reaches PostHog', async () => {
    const { initPostHog, captureToolEvent } = await import('./posthog.js');
    initPostHog();
    await captureToolEvent({
      toolName: 'schedule_post',
      status: 'error',
      durationMs: 15,
      details: {
        source: 'wrapper',
        error_type: 'validation',
        prompt: 'sensitive draft',
        email: 'user@example.com',
        surface: 'spoofed',
      },
    });

    const custom = capture.mock.calls.map(c => c[0]).find(a => a.event === 'mcp_tool_error');
    expect(custom.properties).toMatchObject({
      source: 'wrapper',
      error_type: 'validation',
      surface: 'mcp-http',
    });
    expect(custom.properties).not.toHaveProperty('prompt');
    expect(custom.properties).not.toHaveProperty('email');
  });
});
