import { describe, it, expect, beforeEach } from 'vitest';
import {
  invokeToolRest,
  httpStatusForResult,
  extractRestError,
  restToolNames,
  __resetRestInvokeCache,
  type McpToolResult,
} from './rest-invoke.js';
import { requestContext } from './request-context.js';
import { TOOL_CATALOG } from './tool-catalog.js';
import { HIDDEN_FAILING_TOOLS } from './tool-profile.js';

describe('httpStatusForResult', () => {
  it('maps each error_type to the right HTTP status', () => {
    const cases: Array<[string, number]> = [
      ['validation_error', 400],
      ['policy_block', 400],
      ['billing_error', 402],
      ['permission_denied', 403],
      ['not_found', 404],
      ['rate_limited', 429],
      ['upstream_error', 502],
      ['server_error', 500],
    ];
    for (const [code, status] of cases) {
      const r: McpToolResult = {
        isError: true,
        structuredContent: { error: { error_type: code } },
      };
      expect(httpStatusForResult(r)).toBe(status);
    }
  });

  it('maps a body request_id idempotency conflict to 409 on both channels', () => {
    const errorObj = {
      error_type: 'validation_error',
      message: 'Idempotency key was already used for a different request.',
      code: 'idempotency_conflict',
      status: 409,
    };
    expect(httpStatusForResult({ isError: true, structuredContent: { error: errorObj } })).toBe(
      409
    );
    expect(
      httpStatusForResult({
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(errorObj) }],
      })
    ).toBe(409);
  });

  it('returns 200 for a non-error result', () => {
    expect(httpStatusForResult({ content: [{ type: 'text', text: 'ok' }] })).toBe(200);
  });

  it('classifies an opaque/unknown error as server_error (500)', () => {
    // No content, no structured error → we can't blame the client → server_error.
    expect(httpStatusForResult({ isError: true })).toBe(500);
    expect(
      httpStatusForResult({ isError: true, structuredContent: { error: { error_type: 'weird' } } })
    ).toBe(500);
  });

  it('recovers error_type from the mirrored text block when structuredContent is stripped', () => {
    // The SDK drops structuredContent for tools without an outputSchema; toolError
    // mirrors error_type into the text JSON so it still round-trips.
    const r = {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({ error_type: 'billing_error', message: 'no credits' }),
        },
      ],
    };
    expect(extractRestError(r).error_type).toBe('billing_error');
    expect(httpStatusForResult(r)).toBe(402);
  });

  it('maps the SDK input-validation error (-32602) to validation_error/400', () => {
    const r = {
      isError: true,
      content: [
        {
          type: 'text',
          text: 'MCP error -32602: Input validation error: Invalid arguments for tool x',
        },
      ],
    };
    expect(extractRestError(r).error_type).toBe('validation_error');
    expect(httpStatusForResult(r)).toBe(400);
  });
});

describe('restToolNames', () => {
  it('is the public surface (catalog minus internal, localOnly, and hidden-count)', () => {
    const names = restToolNames();
    const expected = TOOL_CATALOG.filter(
      t =>
        !t.localOnly && !t.internal && !t.hiddenFromPublicCount && !HIDDEN_FAILING_TOOLS.has(t.name)
    ).length;
    expect(names.size).toBe(expected);
  });
});

describe('invokeToolRest (projection reuses scope enforcement)', () => {
  beforeEach(() => __resetRestInvokeCache());

  // get_credit_balance takes no required args, so the SDK's input validation
  // passes on {} and the scope-enforcement wrapper (inside the handler) runs —
  // isolating the scope behavior from SDK input validation. error_type is read
  // via extractRestError because the SDK strips structuredContent for tools
  // without an outputSchema.
  const NOARG_READ_TOOL = 'get_credit_balance';

  it('denies a call with no scopes via the real scope-enforcement wrapper', async () => {
    const result = await requestContext.run(
      { userId: 'u1', scopes: [], token: 'tok', creditsUsed: 0, assetsGenerated: 0 },
      () => invokeToolRest(NOARG_READ_TOOL, {})
    );
    expect(result.isError).toBe(true);
    expect(extractRestError(result).error_type).toBe('permission_denied');
    expect(httpStatusForResult(result)).toBe(403);
  });

  it('opens the gate when the caller holds the scope (no permission_denied)', async () => {
    // With mcp:full the scope check passes; the handler then runs (and may fail
    // on the absent edge function) — but never with permission_denied.
    const result = await requestContext.run(
      { userId: 'u1', scopes: ['mcp:full'], token: 'tok', creditsUsed: 0, assetsGenerated: 0 },
      () => invokeToolRest(NOARG_READ_TOOL, {})
    );
    expect(extractRestError(result).error_type).not.toBe('permission_denied');
  });

  it('rejects an unknown tool name is handled by the router, not here', () => {
    // (router-level 404 lives in http.ts; documented for coverage intent)
    expect(restToolNames().has(NOARG_READ_TOOL)).toBe(true);
  });
});

it('isolates profile handler caches and rejects excluded recipe calls', async () => {
  __resetRestInvokeCache();
  const call = (profile: 'full' | 'openai-review', name: string, args: Record<string, unknown>) =>
    requestContext.run(
      {
        userId: 'profile-test',
        scopes: ['mcp:read', 'mcp:write'],
        token: 'test-token',
        creditsUsed: 0,
        assetsGenerated: 0,
      },
      () => invokeToolRest(name, args, profile)
    );
  await call('full', 'search_tools', { query: 'recipe', detail: 'name' });
  const review = await call('openai-review', 'search_tools', {
    query: 'execute_recipe',
    detail: 'name',
  });
  expect(JSON.parse(review.content![0].text!).tools).toEqual([]);
  const excluded = await call('openai-review', 'execute_recipe', {
    recipe_id: 'test',
    dry_run: true,
  });
  expect(excluded.isError).toBe(true);
  const full = await call('full', 'search_tools', { query: 'execute_recipe', detail: 'name' });
  expect(JSON.parse(full.content![0].text!).tools).toContain('execute_recipe');
});

describe('REST dispatch admission', () => {
  it('rejects profile exclusions and local tools before invocation', async () => {
    for (const name of [
      'request_upload_session',
      'wait_for_upload',
      'create_upload_url',
      'complete_upload_session',
      'get_skill',
    ]) {
      const result = await invokeToolRest(name, {}, 'anthropic-directory');
      expect(extractRestError(result).error_type).toBe('permission_denied');
    }
    for (const name of ['capture_screenshot', 'capture_app_page', 'render_demo_video']) {
      const result = await invokeToolRest(name, {}, 'full');
      expect(extractRestError(result).error_type).toBe('not_found');
      expect(JSON.stringify(result)).toContain(
        name === 'render_demo_video' ? 'render_template_video' : '@playwright/mcp'
      );
    }
  });
});
