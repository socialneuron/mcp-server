import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerCreditsTools } from './credits.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { requestContext } from '../lib/request-context.js';
import { addCreditsUsed } from '../lib/budget.js';
import { MCP_VERSION } from '../lib/version.js';

const mockCallEdge = vi.mocked(callEdgeFunction);

describe('credits tools', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerCreditsTools(server as any);
  });

  // =========================================================================
  // get_credit_balance
  // =========================================================================
  describe('get_credit_balance', () => {
    it('returns active subscription credits via mcp-data EF', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, balance: 1234, monthlyUsed: 50, monthlyLimit: 2000, plan: 'pro' },
        error: null,
      });

      const handler = server.getHandler('get_credit_balance')!;
      const result = await handler({});
      expect(result.content[0].text).not.toContain('Plan: pro');
      expect(result.content[0].text).toContain('Balance: 1234');
      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({ action: 'credit-balance' })
      );
    });

    it.each([
      'free',
      'trial',
      'starter',
      'pro',
      'team',
      'agency',
      'business',
      'unlimited',
      'mcp_api',
      'unknown',
    ])('omits unbound limits from stale backend responses for %s', async plan => {
      const full = {
        success: true,
        balance: 900,
        monthlyUsed: 1000,
        monthlyLimit: 1500,
        monthlyRemaining: 500,
        dailyUsed: 40,
        dailyLimit: 2500,
        spendingCap: 300,
        spendingCapRemaining: 100,
        plan,
      };
      const handler = server.getHandler('get_credit_balance')!;
      mockCallEdge.mockResolvedValueOnce({ data: full, error: null });
      const text = (await handler({})).content[0].text as string;
      expect(text).toContain('Monthly allocation remaining: 500');
      expect(text).toContain('Today: 40');
      expect(text).not.toContain('Today: 40 /');
      expect(text).not.toContain('Spending cap');
      mockCallEdge.mockResolvedValueOnce({ data: full, error: null });
      const { data } = JSON.parse((await handler({ response_format: 'json' })).content[0].text);
      expect(data).toEqual({
        balance: 900,
        monthlyUsed: 1000,
        monthlyLimit: 1500,
        monthlyRemaining: 500,
        dailyUsed: 40,
      });
    });

    it.each([NaN, Infinity, -Infinity, -2, -0.5])(
      'normalizes invalid numeric input %s',
      async value => {
        const full = {
          success: true,
          balance: value,
          monthlyUsed: value,
          monthlyLimit: value,
          monthlyRemaining: value,
          dailyUsed: value,
          plan: 'pro',
        };
        const handler = server.getHandler('get_credit_balance')!;
        mockCallEdge.mockResolvedValueOnce({ data: full, error: null });
        const text = (await handler({})).content[0].text as string;
        expect(text).not.toMatch(/NaN|Infinity|unlimited/);
        expect(text).toContain('Balance: 0');
        mockCallEdge.mockResolvedValueOnce({ data: full, error: null });
        const { data } = JSON.parse((await handler({ response_format: 'json' })).content[0].text);
        expect(data).toEqual({
          balance: 0,
          monthlyUsed: 0,
          monthlyLimit: 0,
          dailyUsed: 0,
        });
      }
    );

    it('preserves only allocation sentinels and renders unlimited remaining', async () => {
      const full = {
        success: true,
        balance: -1,
        monthlyUsed: -1,
        monthlyLimit: -1,
        monthlyRemaining: -1,
        dailyUsed: -1,
        plan: 'business',
      };
      const handler = server.getHandler('get_credit_balance')!;
      mockCallEdge.mockResolvedValueOnce({ data: full, error: null });
      const text = (await handler({})).content[0].text as string;
      expect(text).toContain('Monthly used: 0 / unlimited');
      expect(text).toContain('Monthly allocation remaining: unlimited');
      expect(text).toContain('Today: 0');
      mockCallEdge.mockResolvedValueOnce({ data: full, error: null });
      const { data } = JSON.parse((await handler({ response_format: 'json' })).content[0].text);
      expect(data).toEqual({
        balance: 0,
        monthlyUsed: 0,
        monthlyLimit: -1,
        monthlyRemaining: -1,
        dailyUsed: 0,
      });
    });

    it('derives unlimited remaining from a business response with zero remaining', async () => {
      const full = {
        success: true,
        balance: 5000,
        monthlyUsed: 27757,
        monthlyLimit: -1,
        monthlyRemaining: 0,
        dailyUsed: 40,
        plan: 'business',
      };
      const handler = server.getHandler('get_credit_balance')!;
      mockCallEdge.mockResolvedValueOnce({ data: full, error: null });
      expect((await handler({})).content[0].text).toBe(
        'Credit Balance\nBalance: 5000\nMonthly used: 27757 / unlimited\nMonthly allocation remaining: unlimited\nToday: 40'
      );
      mockCallEdge.mockResolvedValueOnce({ data: full, error: null });
      expect(JSON.parse((await handler({ response_format: 'json' })).content[0].text).data).toEqual(
        {
          balance: 5000,
          monthlyUsed: 27757,
          monthlyLimit: -1,
          monthlyRemaining: -1,
          dailyUsed: 40,
        }
      );
    });

    it('omits unavailable allocation for a free account without a subscription', async () => {
      const full = {
        success: true,
        balance: 25,
        monthlyUsed: 25,
        monthlyLimit: 0,
        monthlyRemaining: 0,
        dailyUsed: 5,
        plan: 'free',
      };
      const handler = server.getHandler('get_credit_balance')!;
      mockCallEdge.mockResolvedValueOnce({ data: full, error: null });
      expect((await handler({})).content[0].text).toBe(
        'Credit Balance\nBalance: 25\nMonthly used: 25\nToday: 5'
      );
      mockCallEdge.mockResolvedValueOnce({ data: full, error: null });
      expect(JSON.parse((await handler({ response_format: 'json' })).content[0].text).data).toEqual(
        {
          balance: 25,
          monthlyUsed: 25,
          monthlyLimit: 0,
          dailyUsed: 5,
        }
      );
    });

    it('keeps optional fields absent for older backends', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          balance: 1,
          monthlyUsed: 0,
          monthlyLimit: 50,
          plan: 'free',
        },
        error: null,
      });
      const handler = server.getHandler('get_credit_balance')!;
      const { data } = JSON.parse((await handler({ response_format: 'json' })).content[0].text);
      expect(data).not.toHaveProperty('dailyUsed');
      expect(data).not.toHaveProperty('monthlyRemaining');
    });

    it('returns balance 0 without a tier when no data found', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, balance: 0, monthlyUsed: 0, monthlyLimit: 0, plan: 'free' },
        error: null,
      });

      const handler = server.getHandler('get_credit_balance')!;
      const result = await handler({});
      expect(result.content[0].text).not.toContain('Plan: free');
      expect(result.content[0].text).toContain('Balance: 0');
      expect(result.isError).toBeUndefined();
    });

    it('returns isError with message on EF error', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'column "credits" does not exist',
      });

      const handler = server.getHandler('get_credit_balance')!;
      const result = await handler({});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Failed to fetch credit balance');
    });

    it('returns JSON envelope when response_format=json', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { success: true, balance: 500, monthlyUsed: 100, monthlyLimit: 800, plan: 'starter' },
        error: null,
      });

      const handler = server.getHandler('get_credit_balance')!;
      const result = await handler({ response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBe(MCP_VERSION);
      expect(parsed._meta.timestamp).toBeDefined();
      expect(parsed.data).not.toHaveProperty('plan');
      expect(parsed.data.balance).toBe(500);
      expect(parsed.data.monthlyUsed).toBe(100);
      expect(parsed.data.monthlyLimit).toBe(800);
    });

    it('returns correct text format with monthly usage', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          balance: 9999,
          monthlyUsed: 200,
          monthlyLimit: 5000,
          plan: 'business',
        },
        error: null,
      });

      const handler = server.getHandler('get_credit_balance')!;
      const result = await handler({});
      const text = result.content[0].text;
      expect(text).toMatch(/^Credit Balance\n/);
      expect(text).not.toContain('Plan: business');
      expect(text).toContain('Balance: 9999');
      expect(text).toContain('Monthly used: 200 / 5000');
      expect(result.isError).toBeUndefined();
    });

    it('renders "unlimited" when monthlyLimit is the -1 sentinel', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          balance: 5000,
          monthlyUsed: 27757,
          monthlyLimit: -1,
          plan: 'business',
        },
        error: null,
      });

      const handler = server.getHandler('get_credit_balance')!;
      const result = await handler({});
      const text = result.content[0].text;
      expect(text).toContain('Monthly used: 27757 / unlimited');
      expect(text).not.toContain('/ -1');
    });
  });

  // =========================================================================
  // get_budget_status
  // =========================================================================
  describe('get_budget_status', () => {
    it('reports independent HTTP request counters without claiming a conversation balance', async () => {
      const handler = server.getHandler('get_budget_status')!;
      const context = () => ({
        userId: 'test-user',
        scopes: ['mcp:read'],
        token: '',
        projectId: null,
        creditsUsed: 0,
        assetsGenerated: 0,
      });
      const first = await requestContext.run(context(), async () => {
        addCreditsUsed(15);
        return JSON.parse((await handler({ response_format: 'json' })).content[0].text).data;
      });
      const second = await requestContext.run(context(), async () => {
        return JSON.parse((await handler({ response_format: 'json' })).content[0].text).data;
      });
      expect(first.creditsUsedThisRun).toBe(15);
      expect(second.creditsUsedThisRun).toBe(0);
      for (const data of [first, second]) {
        expect(data.trackingScope).toBe('request');
        expect(data.cumulativeSessionBudget).toBe(false);
        expect(data.authoritativeBilling).toBe(false);
        expect(data.limitations).toContain(
          'HTTP counters reset on each request; they do not enforce a cumulative conversation budget.'
        );
      }
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('labels non-HTTP counters as process-local estimates', async () => {
      const result = await server.getHandler('get_budget_status')!({ response_format: 'json' });
      const data = JSON.parse(result.content[0].text).data;
      expect(data.trackingScope).toBe('process');
      expect(data.authoritativeBilling).toBe(false);
      const text = (await server.getHandler('get_budget_status')!({})).content[0].text;
      expect(text).toContain('not the billing ledger');
      expect(text).toContain('get_credit_balance');
    });

    it('returns JSON envelope for budget status', async () => {
      const handler = server.getHandler('get_budget_status')!;
      const result = await handler({ response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed._meta.version).toBe(MCP_VERSION);
      expect(parsed.data).toHaveProperty('creditsUsedThisRun');
    });

    it('returns text format with all budget fields', async () => {
      const handler = server.getHandler('get_budget_status')!;
      const result = await handler({});
      const text = result.content[0].text;
      expect(text).toMatch(/^Budget Status\n/);
      expect(text).toContain('Credits used this run:');
      expect(text).toContain('Credits limit:');
      expect(text).toContain('Credits remaining:');
      expect(text).toContain('Assets generated this run:');
      expect(text).toContain('Asset limit:');
      expect(text).toContain('Assets remaining:');
    });

    it('shows unconfigured local limits without promising unlimited spending', async () => {
      const handler = server.getHandler('get_budget_status')!;
      const result = await handler({});
      const text = result.content[0].text;
      expect(text).toContain('Credits limit: not configured');
      expect(text).toContain('Credits remaining: not configured');
      expect(text).toContain('Asset limit: not configured');
      expect(text).toContain('Assets remaining: not configured');
    });

    it('returns correct JSON structure with all budget properties', async () => {
      const handler = server.getHandler('get_budget_status')!;
      const result = await handler({ response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      const data = parsed.data;
      expect(data).toHaveProperty('creditsUsedThisRun');
      expect(data).toHaveProperty('maxCreditsPerRun');
      expect(data).toHaveProperty('remaining');
      expect(data).toHaveProperty('assetsGeneratedThisRun');
      expect(data).toHaveProperty('maxAssetsPerRun');
      expect(data).toHaveProperty('remainingAssets');
      expect(typeof data.creditsUsedThisRun).toBe('number');
      expect(typeof data.maxCreditsPerRun).toBe('number');
    });
  });
});
