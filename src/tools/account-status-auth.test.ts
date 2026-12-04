import { describe, it, expect, vi } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerAccountStatusTools } from './account-status.js';
import { requestContext } from '../lib/request-context.js';
import * as auth from '../lib/supabase.js';
import { callEdgeFunction } from '../lib/edge-function.js';

function status() {
  const server = createMockServer();
  registerAccountStatusTools(server as any);
  return server.getHandler('get_account_status')!({ response_format: 'json' });
}
function context(authMode?: 'oauth' | 'api-key' | 'jwt') {
  return {
    userId: 'test-user',
    scopes: [],
    token: 'not-inspected',
    creditsUsed: 0,
    assetsGenerated: 0,
    projectId: 'test-project',
    ...(authMode ? { authMode } : {}),
  };
}
function payload(result: any) {
  return JSON.parse(result.content[0].text).data;
}

describe('account authentication provenance', () => {
  it.each(['oauth', 'api-key', 'jwt'] as const)(
    'reports validated %s even with no scopes',
    async mode => {
      const result = await requestContext.run(context(mode), status);
      expect(payload(result).auth_mode).toBe(mode);
      expect(payload(result).default_project_id).toBe('test-project');
    }
  );
  it('does not guess an unlabeled HTTP credential from scopes or token', async () => {
    expect(payload(await requestContext.run(context(), status)).auth_mode).toBe('unknown');
  });
  it('retains stdio authentication reporting outside HTTP context', async () => {
    const spy = vi.spyOn(auth, 'getAuthMode').mockReturnValue('api-key');
    try {
      expect(payload(await status()).auth_mode).toBe('api-key');
    } finally {
      spy.mockRestore();
    }
  });
  it('keeps concurrent credential provenance separate across awaited tool calls', async () => {
    vi.mocked(callEdgeFunction).mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 1));
      return {
        data: { success: true, balance: 100, accounts: [], plan: 'test' },
        error: null,
      } as any;
    });
    const results = await Promise.all(
      (['oauth', 'api-key'] as const).map(mode =>
        requestContext.run({ ...context(mode), scopes: ['mcp:read'] }, async () => {
          await Promise.resolve();
          return payload(await status()).auth_mode;
        })
      )
    );
    expect(results).toEqual(['oauth', 'api-key']);
  });
});
