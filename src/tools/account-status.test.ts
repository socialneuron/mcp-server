import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerAccountStatusTools } from './account-status.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { getRequestScopes } from '../lib/request-context.js';
import {
  getCredentialProjectIds,
  listAccessibleProjectsWithAccountStatus,
  resolveProjectForConnectedAccountTool,
} from '../lib/supabase.js';

vi.mock('../lib/request-context.js', () => ({
  getRequestScopes: vi.fn(() => ['mcp:read']),
  getRequestAuthMode: vi.fn(() => 'api-key'),
  getRequestProjectId: vi.fn(() => null),
}));

const mockCallEdge = vi.mocked(callEdgeFunction);
const mockScopes = vi.mocked(getRequestScopes);

const BALANCE_OK = {
  data: { success: true, balance: 850, monthlyUsed: 650, monthlyLimit: 1500, plan: 'pro' },
  error: null,
};

const ACCOUNTS_OK = {
  data: {
    success: true,
    accounts: [
      {
        id: 'acc-1',
        platform: 'instagram',
        status: 'active',
        username: 'sn_brand',
        created_at: '2026-01-01T00:00:00Z',
        access_token: 'SECRET-TOKEN',
        connection_rail: 'native',
      },
      {
        id: 'acc-2',
        platform: 'youtube',
        status: 'active',
        effective_status: 'expired',
        username: null,
        created_at: '2026-01-01T00:00:00Z',
      },
    ],
  },
  error: null,
};

describe('get_account_status', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockScopes.mockReturnValue(['mcp:read', 'mcp:write', 'mcp:distribute', 'mcp:analytics']);
    server = createMockServer();
    registerAccountStatusTools(server as any);
  });

  it('overlaps three reads and requests expired connections', async () => {
    let active = 0,
      peak = 0;
    const read = async (_fn: string, body: any) => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 100));
      active--;
      if (body.action === 'credit-balance') return BALANCE_OK;
      if (body.action === 'connected-accounts')
        return body.includeAll
          ? ACCOUNTS_OK
          : { data: { success: true, accounts: [] }, error: null };
      return { data: { success: true, profile: {} }, error: null };
    };
    for (let i = 0; i < 3; i++) mockCallEdge.mockImplementationOnce(read as never);
    const start = performance.now();
    const response = await server.getHandler('get_account_status')!({});
    expect(performance.now() - start).toBeLessThan(220);
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(response.content[0].text).toContain('expired');
  });

  it('drops revoked bridge row when an active native row exists for the same platform (including directory profile)', async () => {
    const accounts = {
      data: {
        success: true,
        accounts: [
          {
            id: 'acc-bridge',
            platform: 'instagram',
            status: 'revoked',
            username: 'brand',
            connection_rail: 'composio',
            created_at: '2026-01-01T00:00:00Z',
          },
          {
            id: 'acc-native',
            platform: 'instagram',
            status: 'active',
            username: 'brand',
            connection_rail: 'native',
            created_at: '2026-01-02T00:00:00Z',
          },
          {
            id: 'acc-native-2',
            platform: 'Instagram',
            status: 'active',
            username: 'brand_backup',
            connection_rail: 'native',
            created_at: '2026-01-03T00:00:00Z',
          },
        ],
      },
      error: null,
    };
    const profile = { data: { success: true, profile: { id: 'bp-1' } }, error: null };
    mockCallEdge
      .mockResolvedValueOnce(BALANCE_OK)
      .mockResolvedValueOnce(accounts)
      .mockResolvedValueOnce(profile);

    const response = await server.getHandler('get_account_status')!({ response_format: 'json' });
    const body = JSON.parse(response.content[0].text as string);
    expect(body.data.connected_platforms).toHaveLength(2);
    expect(
      body.data.connected_platforms.every((p: { status: string }) => p.status === 'active')
    ).toBe(true);
    expect(body.data.next_steps[0]).toContain('Ready.');
    expect(JSON.stringify(body.data.next_steps)).not.toContain('Reconnect');

    const directoryServer = createMockServer();
    registerAccountStatusTools(directoryServer as any, 'anthropic-directory');
    mockCallEdge
      .mockResolvedValueOnce(BALANCE_OK)
      .mockResolvedValueOnce(accounts)
      .mockResolvedValueOnce(profile);
    const dirResponse = await directoryServer.getHandler('get_account_status')!({
      response_format: 'json',
    });
    const dirBody = JSON.parse(dirResponse.content[0].text as string);
    expect(dirBody.data.connected_platforms).toHaveLength(2);
    expect(dirBody.data.next_steps).toEqual(['Everything is ready.']);
  });

  it('drops standalone revoked rows with no active connection', async () => {
    mockCallEdge
      .mockResolvedValueOnce(BALANCE_OK)
      .mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [
            {
              id: 'acc-revoked',
              platform: 'instagram',
              status: 'revoked',
              username: 'brand',
              created_at: '2026-01-01T00:00:00Z',
            },
          ],
        },
        error: null,
      })
      .mockResolvedValueOnce({ data: { success: true, profile: { id: 'bp-1' } }, error: null });

    const response = await server.getHandler('get_account_status')!({ response_format: 'json' });
    const body = JSON.parse(response.content[0].text as string);
    expect(body.data.connected_platforms).toEqual([]);
    expect(JSON.stringify(body.data.next_steps)).not.toMatch(/revoked|Reconnect/i);
  });

  it('preserves standalone expired rows and asks to reconnect', async () => {
    mockCallEdge
      .mockResolvedValueOnce(BALANCE_OK)
      .mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [
            {
              id: 'acc-exp',
              platform: 'youtube',
              status: 'active',
              effective_status: 'expired',
              username: null,
              created_at: '2026-01-01T00:00:00Z',
            },
          ],
        },
        error: null,
      })
      .mockResolvedValueOnce({ data: { success: true, profile: { id: 'bp-1' } }, error: null });

    const response = await server.getHandler('get_account_status')!({ response_format: 'json' });
    const body = JSON.parse(response.content[0].text as string);
    expect(body.data.connected_platforms).toHaveLength(1);
    expect(body.data.connected_platforms[0].status).toBe('expired');
    expect(JSON.stringify(body.data.next_steps)).toContain('Reconnect youtube (status: expired)');
  });

  it('suppresses stale expired rows when an active row exists on the same canonical platform', async () => {
    mockCallEdge
      .mockResolvedValueOnce(BALANCE_OK)
      .mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [
            {
              id: 'acc-x-exp',
              platform: 'x',
              status: 'expired',
              username: 'old_x',
              created_at: '2026-01-01T00:00:00Z',
            },
            {
              id: 'acc-tw-act',
              platform: 'twitter',
              status: 'active',
              username: 'new_tw',
              created_at: '2026-01-02T00:00:00Z',
            },
          ],
        },
        error: null,
      })
      .mockResolvedValueOnce({ data: { success: true, profile: { id: 'bp-1' } }, error: null });

    const response = await server.getHandler('get_account_status')!({ response_format: 'json' });
    const body = JSON.parse(response.content[0].text as string);
    expect(body.data.connected_platforms).toHaveLength(1);
    expect(body.data.connected_platforms[0]).toMatchObject({
      platform: 'twitter',
      status: 'active',
    });
    expect(body.data.next_steps[0]).toContain('Ready.');
    expect(JSON.stringify(body.data.next_steps)).not.toContain('Reconnect');
  });

  describe('a credential holding several brands', () => {
    beforeEach(() => {
      vi.mocked(getCredentialProjectIds).mockReturnValue(['brand-a', 'brand-b']);
      vi.mocked(listAccessibleProjectsWithAccountStatus).mockResolvedValueOnce([
        { id: 'brand-a', name: 'Alpha', hasConnectedAccounts: true, platforms: ['youtube'] },
        { id: 'brand-b', name: 'Beta', hasConnectedAccounts: false, platforms: [] },
      ]);
      vi.mocked(resolveProjectForConnectedAccountTool).mockResolvedValueOnce({
        error: 'project_id is required: this connection can act on several brands.',
      });
      mockCallEdge.mockResolvedValueOnce(BALANCE_OK);
    });

    afterEach(() => {
      vi.mocked(getCredentialProjectIds).mockReturnValue(null);
    });

    it('lists the brands and says writes must name one', async () => {
      const result = await server.getHandler('get_account_status')!({});
      const text = result.content[0].text as string;
      expect(text).toContain('Brands: Alpha (brand-a), Beta (brand-b)');
      expect(text).toContain('pass project_id on every write');
    });

    it('returns the brands in JSON with ids and names', async () => {
      const result = await server.getHandler('get_account_status')!({ response_format: 'json' });
      const body = JSON.parse(result.content[0].text as string);
      expect(body.data.brands).toEqual([
        { id: 'brand-a', name: 'Alpha' },
        { id: 'brand-b', name: 'Beta' },
      ]);
      expect(body.data.default_project_id).toBeNull();
    });

    it('still lists ids when a name cannot be loaded', async () => {
      vi.mocked(listAccessibleProjectsWithAccountStatus).mockReset();
      vi.mocked(listAccessibleProjectsWithAccountStatus).mockResolvedValue([]);
      const result = await server.getHandler('get_account_status')!({ response_format: 'json' });
      const body = JSON.parse(result.content[0].text as string);
      expect(body.data.brands).toEqual([
        { id: 'brand-a', name: null },
        { id: 'brand-b', name: null },
      ]);
    });
  });

  it('adds no brand fields for a credential with no set', async () => {
    mockCallEdge.mockResolvedValueOnce(BALANCE_OK).mockResolvedValueOnce(ACCOUNTS_OK);
    const result = await server.getHandler('get_account_status')!({ response_format: 'json' });
    const body = JSON.parse(result.content[0].text as string);
    expect(body.data).not.toHaveProperty('brands');
  });

  it('composes plan, scopes, credits, and platform status in one call', async () => {
    mockCallEdge.mockResolvedValueOnce(BALANCE_OK).mockResolvedValueOnce(ACCOUNTS_OK);

    const handler = server.getHandler('get_account_status')!;
    const result = await handler({});
    const text = result.content[0].text as string;

    expect(result.isError).toBeUndefined();
    expect(text).not.toContain('Plan:');
    expect(text).toContain('mcp:write');
    expect(text).toContain('850');
    expect(text).toContain('instagram');
    // Effective status wins over raw status.
    expect(text).toContain('expired');
    // Missing scopes are listed without naming plans (Pro lacks comments/autopilot).
    expect(text).toContain('mcp:autopilot');
    expect(text).not.toMatch(/Team or Agency|pricing|upgrade|trial/i);
    // Expired platform produces a reconnect next step.
    expect(text).toContain('start_platform_connection');
  });

  it('never leaks tokens or account ids into the output', async () => {
    mockCallEdge.mockResolvedValueOnce(BALANCE_OK).mockResolvedValueOnce(ACCOUNTS_OK);

    const handler = server.getHandler('get_account_status')!;
    const result = await handler({ response_format: 'json' });
    const text = result.content[0].text as string;

    expect(text).not.toContain('SECRET-TOKEN');
    expect(text).not.toContain('access_token');
    expect(text).not.toContain('acc-1');
  });

  it.each([{ scopes: [] }, { scopes: ['mcp:write'] }, { scopes: ['mcp:read'] }])(
    'omits plan tiers while retaining readiness and credit data for scopes %j',
    async ({ scopes }) => {
      mockScopes.mockReturnValue(scopes);
      if (scopes.includes('mcp:read')) {
        mockCallEdge.mockResolvedValueOnce(BALANCE_OK).mockResolvedValueOnce(ACCOUNTS_OK);
      }
      const result = await server.getHandler('get_account_status')!({ response_format: 'json' });
      const { data } = JSON.parse(result.content[0].text);
      expect(data).not.toHaveProperty('plan');
      expect(data).toHaveProperty('scopes');
      expect(data).toHaveProperty('next_steps');
      if (scopes.includes('mcp:read')) {
        expect(data.credits).toEqual({ balance: 850, monthly_used: 650, monthly_limit: 1500 });
      } else {
        expect(data.credits).toBeNull();
        expect(mockCallEdge).not.toHaveBeenCalled();
      }
    }
  );

  it('degrades to a note when the platform check fails, instead of erroring', async () => {
    mockCallEdge
      .mockResolvedValueOnce(BALANCE_OK)
      .mockResolvedValueOnce({ data: null, error: 'mcp-data unreachable' });

    const handler = server.getHandler('get_account_status')!;
    const result = await handler({});
    const text = result.content[0].text as string;

    expect(result.isError).toBeUndefined();
    expect(text).not.toContain('Plan:');
    expect(text).toContain('Connected-platform check unavailable');
  });

  it('tells scopeless (Free/Starter) connections exactly how to unlock MCP — without a doomed gateway call', async () => {
    mockScopes.mockReturnValue([]);

    const handler = server.getHandler('get_account_status')!;
    const result = await handler({});
    const text = result.content[0].text as string;

    expect(result.isError).toBeUndefined();
    expect(text).toContain('Scopes: none');
    expect(text).not.toMatch(/pricing|upgrade|trial/i);
    // The gateway rejects scopeless keys at its tier gate (402), so the
    // handler must answer locally — no network call at all.
    expect(mockCallEdge).not.toHaveBeenCalled();
  });

  it('suppresses the low-credit warning for unlimited plans (negative allocation sentinel)', async () => {
    mockCallEdge
      .mockResolvedValueOnce({
        data: { success: true, balance: 5, monthlyUsed: 900, monthlyLimit: -1, plan: 'business' },
        error: null,
      })
      .mockResolvedValueOnce(ACCOUNTS_OK);

    const handler = server.getHandler('get_account_status')!;
    const result = await handler({});
    const text = result.content[0].text as string;

    expect(text).not.toContain('Credits are low');
  });

  it('warns on low credits for metered plans (the suppression is sentinel-gated, not unconditional)', async () => {
    mockCallEdge
      .mockResolvedValueOnce({
        data: { success: true, balance: 5, monthlyUsed: 1495, monthlyLimit: 1500, plan: 'pro' },
        error: null,
      })
      .mockResolvedValueOnce(ACCOUNTS_OK);

    const handler = server.getHandler('get_account_status')!;
    const result = await handler({});
    const text = result.content[0].text as string;

    expect(text).toContain('Credits are low (5)');
    expect(text).not.toMatch(/upgrade/i);
  });

  it('never recommends tools the granted scopes cannot call (read-only connection)', async () => {
    mockScopes.mockReturnValue(['mcp:read', 'mcp:analytics']);
    mockCallEdge.mockResolvedValueOnce(BALANCE_OK).mockResolvedValueOnce({
      data: { success: true, accounts: [] },
      error: null,
    });

    const handler = server.getHandler('get_account_status')!;
    const result = await handler({});
    const text = result.content[0].text as string;

    // Empty platforms without mcp:distribute must not push start_platform_connection.
    expect(text).not.toContain('start_platform_connection');
    expect(text).toContain('mcp:distribute');
    // And the ready ideas never include write-scoped tools.
    expect(text).not.toContain('generate_content');
  });

  it('returns a structured upstream_error when the balance call fails', async () => {
    mockCallEdge.mockResolvedValueOnce({ data: null, error: 'gateway 502' });

    const handler = server.getHandler('get_account_status')!;
    const result = await handler({});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Could not load account status');
    expect(result.structuredContent?.error?.error_type).toBe('upstream_error');
  });

  it('reports ready next-steps when everything is healthy', async () => {
    mockCallEdge.mockResolvedValueOnce(BALANCE_OK).mockResolvedValueOnce({
      data: {
        success: true,
        accounts: [
          {
            id: 'acc-1',
            platform: 'instagram',
            status: 'active',
            username: 'sn_brand',
            created_at: '2026-01-01T00:00:00Z',
          },
        ],
      },
      error: null,
    });

    const handler = server.getHandler('get_account_status')!;
    const result = await handler({});
    const text = result.content[0].text as string;

    expect(text).toContain('Ready.');
    expect(text).toContain('generate_content');
  });

  describe('first-run guidance: no brand profile yet', () => {
    const ONE_ACTIVE = {
      data: {
        success: true,
        accounts: [
          {
            id: 'acc-1',
            platform: 'instagram',
            status: 'active',
            username: 'sn_brand',
            created_at: '2026-01-01T00:00:00Z',
          },
        ],
      },
      error: null,
    };
    const NO_ACCOUNTS = { data: { success: true, accounts: [] }, error: null };
    const NO_PROFILE = { data: { success: true, profile: null }, error: null };
    const HAS_PROFILE = { data: { success: true, profile: { id: 'bp-1' } }, error: null };

    it('puts the brand step first, before connecting a social account', async () => {
      mockCallEdge
        .mockResolvedValueOnce(BALANCE_OK)
        .mockResolvedValueOnce(NO_ACCOUNTS)
        .mockResolvedValueOnce(NO_PROFILE);

      const result = await server.getHandler('get_account_status')!({ response_format: 'json' });
      const body = JSON.parse(result.content[0].text as string);

      expect(body.data.brand_profile).toBe('none');
      expect(body.data.next_steps[0]).toBe(
        'No brand profile saved yet. Ask for their website, call extract_brand with it, show them what was found, and call save_brand_profile once they agree. Do this before generating content.'
      );
      expect(body.data.next_steps[1]).toContain('No social platforms connected');
      expect(mockCallEdge).toHaveBeenNthCalledWith(
        3,
        'mcp-data',
        expect.objectContaining({ action: 'brand-profile' }),
        expect.anything()
      );
    });

    it('does not say Ready while the brand step is outstanding', async () => {
      mockCallEdge
        .mockResolvedValueOnce(BALANCE_OK)
        .mockResolvedValueOnce(ONE_ACTIVE)
        .mockResolvedValueOnce(NO_PROFILE);

      const result = await server.getHandler('get_account_status')!({});
      const text = result.content[0].text as string;

      expect(text).toContain('Brand profile: none saved');
      expect(text).toContain('extract_brand');
      expect(text).not.toContain('Ready.');
    });

    it('does not send a connection without mcp:write into extract_brand', async () => {
      mockScopes.mockReturnValue(['mcp:read', 'mcp:analytics']);
      mockCallEdge
        .mockResolvedValueOnce(BALANCE_OK)
        .mockResolvedValueOnce(ONE_ACTIVE)
        .mockResolvedValueOnce(NO_PROFILE);

      const result = await server.getHandler('get_account_status')!({});
      const text = result.content[0].text as string;

      expect(text).not.toContain('extract_brand');
      expect(text).toContain('No brand profile saved yet. Saving one needs the mcp:write scope');
    });

    it('says nothing about the brand when one is saved', async () => {
      mockCallEdge
        .mockResolvedValueOnce(BALANCE_OK)
        .mockResolvedValueOnce(ONE_ACTIVE)
        .mockResolvedValueOnce(HAS_PROFILE);

      const result = await server.getHandler('get_account_status')!({ response_format: 'json' });
      const body = JSON.parse(result.content[0].text as string);

      expect(body.data.brand_profile).toBe('saved');
      expect(JSON.stringify(body.data.next_steps)).not.toContain('brand profile');
      expect(body.data.next_steps[0]).toContain('Ready.');
    });

    it('stays silent when the brand check fails: unknown is not "none"', async () => {
      mockCallEdge
        .mockResolvedValueOnce(BALANCE_OK)
        .mockResolvedValueOnce(ONE_ACTIVE)
        .mockResolvedValueOnce({ data: null, error: 'gateway 502' });

      const result = await server.getHandler('get_account_status')!({ response_format: 'json' });
      const body = JSON.parse(result.content[0].text as string);

      expect(body.data.brand_profile).toBeNull();
      expect(JSON.stringify(body.data.next_steps)).not.toContain('brand profile');
    });
  });

  it('a brand check that throws does not fail the status call', async () => {
    mockCallEdge
      .mockResolvedValueOnce(BALANCE_OK)
      .mockResolvedValueOnce(ACCOUNTS_OK)
      .mockRejectedValueOnce(new Error('socket hang up'));

    const result = await server.getHandler('get_account_status')!({ response_format: 'json' });
    const body = JSON.parse(result.content[0].text as string);

    expect(result.isError).toBeUndefined();
    expect(body.data.brand_profile).toBeNull();
    expect(body.data.credits.balance).toBe(850);
  });

  it('caps the brand check at five seconds', async () => {
    mockCallEdge
      .mockResolvedValueOnce(BALANCE_OK)
      .mockResolvedValueOnce(ACCOUNTS_OK)
      .mockResolvedValueOnce({ data: { success: true, profile: null }, error: null });

    await server.getHandler('get_account_status')!({});

    expect(mockCallEdge).toHaveBeenNthCalledWith(
      3,
      'mcp-data',
      expect.objectContaining({ action: 'brand-profile' }),
      { timeoutMs: 5000 }
    );
  });

  it('makes no brand check when no single project is resolved', async () => {
    vi.mocked(resolveProjectForConnectedAccountTool).mockResolvedValueOnce({
      projectId: null,
      error: 'project_id is required: this account has several projects.',
    } as never);
    mockCallEdge.mockResolvedValueOnce(BALANCE_OK);

    const result = await server.getHandler('get_account_status')!({ response_format: 'json' });
    const body = JSON.parse(result.content[0].text as string);

    expect(body.data.brand_profile).toBeNull();
    expect(mockCallEdge).toHaveBeenCalledTimes(1);
    expect(mockCallEdge).not.toHaveBeenCalledWith(
      'mcp-data',
      expect.objectContaining({ action: 'brand-profile' }),
      expect.anything()
    );
  });

  it('the low-credit note states the fact without telling anyone to add credits', async () => {
    mockCallEdge
      .mockResolvedValueOnce({
        data: { success: true, balance: 5, monthlyUsed: 1495, monthlyLimit: 1500, plan: 'pro' },
        error: null,
      })
      .mockResolvedValueOnce(ACCOUNTS_OK);

    const result = await server.getHandler('get_account_status')!({});
    const text = result.content[0].text as string;

    expect(text).toContain(
      'Credits are low (5). Generation will fail once they run out; credits refresh monthly.'
    );
    expect(text).not.toMatch(/add credits|buy|purchase|upgrade|pricing|trial/i);
  });

  it('avoids printing undefined when credit balance fields are missing', async () => {
    mockCallEdge
      .mockResolvedValueOnce({
        data: { success: true },
        error: null,
      })
      .mockResolvedValueOnce(ACCOUNTS_OK);

    const result = await server.getHandler('get_account_status')!({});
    const text = result.content[0].text as string;

    expect(text).toContain('Credits: unavailable');
    expect(text).not.toMatch(/\b(undefined|NaN)\b/);
  });
});
