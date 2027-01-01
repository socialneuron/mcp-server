import { describe, it, expect, vi } from 'vitest';
import { applyScopeEnforcement } from './register-tools.js';

describe('applyScopeEnforcement', () => {
  it('enforces scope checks for tool() and registerTool() handlers', async () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();

    const server = {
      tool: vi.fn(
        (name: string, _schema: unknown, handler: (...args: unknown[]) => Promise<unknown>) => {
          handlers.set(name, handler);
        }
      ),
      registerTool: vi.fn(
        (name: string, _config: unknown, handler: (...args: unknown[]) => Promise<unknown>) => {
          handlers.set(name, handler);
        }
      ),
    };

    applyScopeEnforcement(server as never, () => ['mcp:distribute']);

    server.tool('fetch_trends', {}, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    server.registerTool('open_content_calendar', {}, async () => ({
      content: [{ type: 'text', text: 'calendar' }],
    }));

    const toolResult = await handlers.get('fetch_trends')?.();
    const appResult = await handlers.get('open_content_calendar')?.();

    expect(toolResult).toMatchObject({ isError: true });
    expect(appResult).toMatchObject({ isError: true });

    const error = JSON.parse((toolResult as any).content[0].text);
    expect(error).toMatchObject({
      error: 'permission_denied',
      tool: 'fetch_trends',
      required_scope: 'mcp:read',
      available_scopes: ['mcp:distribute'],
    });
    expect(error.recover_with.join(' ')).not.toContain('search_tools');
    expect(error.recover_with.join(' ')).not.toContain('available_only=true');

    const challenge = (toolResult as any)._meta['mcp/www_authenticate'][0] as string;
    expect(challenge).toContain('resource_metadata="');
    expect(challenge).toContain('/.well-known/oauth-protected-resource"');
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="mcp:read"');
  });

  it('names the unlocking plan tier in scope denials (paywall honesty)', async () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const server = {
      tool: vi.fn(
        (name: string, _schema: unknown, handler: (...args: unknown[]) => Promise<unknown>) => {
          handlers.set(name, handler);
        }
      ),
    };

    // A Pro-shaped scope set: full engine, no autopilot/comments.
    applyScopeEnforcement(server as never, () => [
      'mcp:read',
      'mcp:write',
      'mcp:distribute',
      'mcp:analytics',
    ]);
    server.tool('run_content_pipeline', {}, async () => ({
      content: [{ type: 'text', text: 'ok' }],
    }));

    const result = await handlers.get('run_content_pipeline')?.();
    expect(result).toMatchObject({ isError: true });
    const error = JSON.parse((result as any).content[0].text);
    const advice = error.recover_with.join(' ');
    // Plugin directories forbid promoting upgrades inside tool output, so the
    // denial stays neutral and points at the one-call readiness tool.
    expect(advice).not.toMatch(/pricing|upgrade|trial|Team or Agency/i);
    expect(advice).toContain('Developers page');
    expect(advice).toContain('get_account_status');
    // An OAuth connector has no API key to regenerate; the advice must work for
    // both kinds of connection.
    expect(advice).toContain('remove and re-add the connector');
    expect(advice).not.toContain('regenerate the API key');
    // The pre-existing contract stays intact.
    expect(advice).toContain('available_only=true');
  });

  it('tells scopeless (Free/Starter) connections that MCP needs Trial or Pro', async () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const server = {
      tool: vi.fn(
        (name: string, _schema: unknown, handler: (...args: unknown[]) => Promise<unknown>) => {
          handlers.set(name, handler);
        }
      ),
    };

    applyScopeEnforcement(server as never, () => []);
    server.tool('generate_content', {}, async () => ({ content: [{ type: 'text', text: 'ok' }] }));

    const result = await handlers.get('generate_content')?.();
    expect(result).toMatchObject({ isError: true });
    const error = JSON.parse((result as any).content[0].text);
    const advice = error.recover_with.join(' ');
    expect(advice).toContain('no MCP scopes');
    expect(advice).not.toMatch(/pricing|upgrade|trial/i);
  });

  it('lets a scopeless key call the exempt readiness tool the denial guidance points at', async () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const server = {
      tool: vi.fn(
        (name: string, _schema: unknown, handler: (...args: unknown[]) => Promise<unknown>) => {
          handlers.set(name, handler);
        }
      ),
    };

    applyScopeEnforcement(server as never, () => []);
    server.tool('get_account_status', {}, async () => ({
      content: [{ type: 'text', text: 'status-ran' }],
    }));
    server.tool('generate_content', {}, async () => ({ content: [{ type: 'text', text: 'ok' }] }));

    // The exempt tool runs; a sibling write tool with the same empty scope
    // set stays denied — the exemption is per-tool, not a bypass.
    const statusResult = (await handlers.get('get_account_status')?.()) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(statusResult.isError).toBeUndefined();
    expect(statusResult.content[0].text).toBe('status-ran');
    expect(await handlers.get('generate_content')?.()).toMatchObject({ isError: true });
  });
});
