import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callEdgeFunction } from '../lib/edge-function.js';
import { requestContext } from '../lib/request-context.js';
import { getCurrentBudgetStatus } from '../lib/budget.js';
import { MCP_VERSION } from '../lib/version.js';
import type { ResponseEnvelope } from '../types/index.js';
import {
  VIDEO_CREDIT_ESTIMATES,
  IMAGE_CREDIT_ESTIMATES,
  formatCreditRange,
} from '../lib/creditEstimates.js';

function asEnvelope<T>(data: T): ResponseEnvelope<T> {
  return {
    _meta: {
      version: MCP_VERSION,
      timestamp: new Date().toISOString(),
    },
    data,
  };
}

// Composed once at module load from the same estimate tables generate_image and
// generate_video budget-check against, so this description can never hand-drift
// from the real charge the way it did in #3839 (previously hard-coded
// legacy price bounds — stale by up to 5x on images and 10x+ on video).
// See ../lib/creditEstimates.ts.
const IMAGE_CREDIT_RANGE = formatCreditRange(IMAGE_CREDIT_ESTIMATES);
const VIDEO_CREDIT_RANGE = formatCreditRange(VIDEO_CREDIT_ESTIMATES);

export function registerCreditsTools(server: McpServer): void {
  server.tool(
    'get_credit_balance',
    `Check remaining credits, monthly allocation and usage. Useful before expensive operations: generate_video costs ${VIDEO_CREDIT_RANGE} credits (dynamic models can run higher based on duration/audio/resolution), generate_image costs ${IMAGE_CREDIT_RANGE}. Returns current balance, monthly allocation and remaining (-1 means unlimited), and today's usage. Enforced daily limits and spending caps are not currently reported.`,
    {
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async ({ response_format }) => {
      // Route through mcp-data EF (works with API key via gateway)
      const { data: result, error: efError } = await callEdgeFunction<{
        success: boolean;
        balance: number;
        monthlyUsed: number;
        monthlyLimit: number;
        monthlyRemaining?: number;
        dailyUsed?: number;
        plan: string;
        error?: string;
      }>('mcp-data', { action: 'credit-balance' });

      if (efError || !result?.success) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Failed to fetch credit balance: ${efError || result?.error || 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }

      // Do not forward unbound caps even when an older EF still returns them.
      const creditValue = (value: number, allocation = false): number => {
        if (allocation && value === -1) return -1;
        return Number.isFinite(value) && value >= 0 ? value : 0;
      };
      const monthlyLimit = creditValue(result.monthlyLimit, true);
      const payload = {
        balance: creditValue(result.balance),
        monthlyUsed: creditValue(result.monthlyUsed),
        monthlyLimit,
        ...(monthlyLimit === -1
          ? { monthlyRemaining: -1 }
          : monthlyLimit !== 0 && typeof result.monthlyRemaining === 'number'
            ? { monthlyRemaining: creditValue(result.monthlyRemaining, true) }
            : {}),
        ...(typeof result.dailyUsed === 'number'
          ? { dailyUsed: creditValue(result.dailyUsed) }
          : {}),
      };
      const limitText = (limit: number) => (limit === -1 ? 'unlimited' : String(limit));

      if ((response_format || 'text') === 'json') {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(asEnvelope(payload), null, 2) }],
        };
      }

      return {
        content: [
          {
            type: 'text' as const,
            text:
              `Credit Balance\n` +
              `Balance: ${payload.balance}\n` +
              `Monthly used: ${payload.monthlyUsed}` +
              (payload.monthlyLimit !== 0 ? ` / ${limitText(payload.monthlyLimit)}` : '') +
              (payload.monthlyRemaining !== undefined
                ? `\nMonthly allocation remaining: ${limitText(payload.monthlyRemaining)}`
                : '') +
              (payload.dailyUsed !== undefined ? `\nToday: ${payload.dailyUsed}` : ''),
          },
        ],
      };
    }
  );

  server.tool(
    'get_budget_status',
    'Inspect locally tracked estimates and configured local limits for this HTTP request or stdio process. HTTP counters reset every request: this is not a cumulative conversation budget or authoritative billing ledger. Use get_credit_balance for account credits.',
    {
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async ({ response_format }) => {
      const budget = getCurrentBudgetStatus();
      const payload = {
        trackingScope: requestContext.getStore() ? 'request' : 'process',
        cumulativeSessionBudget: false,
        authoritativeBilling: false,
        limitations: [
          'HTTP counters reset on each request; they do not enforce a cumulative conversation budget.',
          'Without HTTP context, counters last only for this process lifetime.',
          'These are locally tracked estimates, not the billing ledger; use get_credit_balance for account credits.',
          'Configured local limits are not an authoritative whole-workflow spending ceiling.',
        ],
        creditsUsedThisRun: budget.creditsUsedThisRun,
        maxCreditsPerRun: budget.maxCreditsPerRun,
        remaining: budget.remaining,
        assetsGeneratedThisRun: budget.assetsGeneratedThisRun,
        maxAssetsPerRun: budget.maxAssetsPerRun,
        remainingAssets: budget.remainingAssets,
      };

      if ((response_format || 'text') === 'json') {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(asEnvelope(payload), null, 2) }],
        };
      }

      return {
        content: [
          {
            type: 'text' as const,
            text:
              `Budget Status\n` +
              `Credits used this run: ${payload.creditsUsedThisRun}\n` +
              `Credits limit: ${payload.maxCreditsPerRun || 'not configured'}\n` +
              `Credits remaining: ${payload.remaining ?? 'not configured'}\n` +
              `Assets generated this run: ${payload.assetsGeneratedThisRun}\n` +
              `Asset limit: ${payload.maxAssetsPerRun || 'not configured'}\n` +
              `Assets remaining: ${payload.remainingAssets ?? 'not configured'}\n` +
              `Tracking scope: ${payload.trackingScope}\n` +
              payload.limitations.join('\n'),
          },
        ],
      };
    }
  );
}
