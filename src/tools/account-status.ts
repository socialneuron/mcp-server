import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callEdgeFunction } from '../lib/edge-function.js';
import { toolError } from '../lib/tool-error.js';
import { MCP_VERSION } from '../lib/version.js';
import { hasScope } from '../auth/scopes.js';
import type { ToolProfile } from '../lib/tool-profile.js';
import {
  getRequestScopes,
  getRequestProjectId,
  getRequestAuthMode,
} from '../lib/request-context.js';
import {
  getAuthenticatedScopes,
  getAuthenticatedEmail,
  getAuthenticatedProjectId,
  getAuthMode,
  getCredentialProjectIds,
  getDefaultUserId,
  listAccessibleProjectsWithAccountStatus,
  resolveProjectForConnectedAccountTool,
} from '../lib/supabase.js';
import type { ConnectedAccount, ResponseEnvelope } from '../types/index.js';

function asEnvelope<T>(data: T): ResponseEnvelope<T> {
  return {
    _meta: {
      version: MCP_VERSION,
      timestamp: new Date().toISOString(),
    },
    data,
  };
}

const ATOMIC_SCOPES = [
  'mcp:read',
  'mcp:write',
  'mcp:distribute',
  'mcp:analytics',
  'mcp:comments',
  'mcp:autopilot',
] as const;

interface AccountPlatformStatus {
  platform: string;
  username: string | null;
  status: string;
  connection_rail?: 'bridge' | 'native';
}

/** Cap for the best-effort brand-profile read in get_account_status. */
const BRAND_CHECK_TIMEOUT_MS = 5_000;

export function registerAccountStatusTools(server: McpServer, profile: ToolProfile = 'full'): void {
  server.tool(
    'get_account_status',
    'One-call readiness check for this Social Neuron connection. Returns granted MCP scopes (and which are missing), connected social platforms with status, credit balance, and concrete next steps. Useful at the start of a session: it reports what is ready and what needs fixing before other tools will succeed.',
    {
      project_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          'Project ID to scope the connected-platforms check. Optional — auto-resolves when the account or API key has exactly one project; multi-project accounts get a note instead of platform status until a project_id is passed.'
        ),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Optional response format. Defaults to text.'),
    },
    async ({ project_id, response_format }) => {
      // 1. Scopes from the current session (no network). HTTP mode carries
      // per-request scopes; stdio falls back to the authenticated key's set —
      // same pattern as the content-calendar app.
      const requestScopes = getRequestScopes();
      const scopes = requestScopes ?? getAuthenticatedScopes() ?? [];
      const granted = ATOMIC_SCOPES.filter(scope => hasScope(scopes, scope));
      // Plan names are deliberately omitted: plugin directories (ChatGPT)
      // forbid promoting plans or upgrades inside tool output.
      const missing = ATOMIC_SCOPES.filter(scope => !hasScope(scopes, scope)).map(scope => ({
        scope,
      }));

      // HTTP provenance comes from the validated credential, not granted scopes.
      // Only stdio (no request context) uses process-level authentication state.
      const authMode = getRequestAuthMode() ?? getAuthMode();
      const defaultProjectId = getRequestProjectId() ?? getAuthenticatedProjectId();

      const scopelessGuidance =
        "This key has no MCP scopes, so MCP access isn't enabled for this account. The account owner can check access on the Developers page in Social Neuron, then reconnect.";
      const noReadScopeGuidance =
        "This key was granted scopes but not 'mcp:read', which every account lookup requires. Regenerate the key with read access included, or remove and re-add the connector and select Read on the consent screen.";

      // Answer locally whenever the upstream call cannot succeed. Two cases:
      // a scopeless key (owner on a plan without MCP), and a key granted only
      // non-read scopes — the gateway gates `mcp-data` itself at `mcp:read`
      // (mcp-gateway FUNCTION_REQUIRED_SCOPE), so a write-only key would get an
      // upstream_error instead of the recovery guidance this tool exists to
      // give. This tool is scope-exempt (SCOPE_EXEMPT_TOOLS) precisely so that
      // guidance stays followable.
      const canReachUpstream = hasScope(scopes, 'mcp:read');
      if (!canReachUpstream) {
        const scopelessPayload = {
          auth_mode: authMode,
          email: getAuthenticatedEmail(),
          default_project_id: defaultProjectId,
          scopes: { granted, missing },
          credits: null,
          connected_platforms: null,
          next_steps: [granted.length === 0 ? scopelessGuidance : noReadScopeGuidance],
        };
        if ((response_format || 'text') === 'json') {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(asEnvelope(scopelessPayload), null, 2),
              },
            ],
          };
        }
        return {
          content: [
            {
              type: 'text' as const,
              text: [
                'Account Status',
                granted.length === 0
                  ? 'Access: no MCP scopes granted'
                  : 'Access: this key has no mcp:read scope',
                `Scopes: ${granted.length > 0 ? granted.join(', ') : 'none'}`,
                `Locked scopes: ${missing.map(m => m.scope).join(', ')}`,
                '',
                'Next steps:',
                `- ${granted.length === 0 ? scopelessGuidance : noReadScopeGuidance}`,
              ].join('\n'),
            },
          ],
        };
      }

      // Resolve the credential boundary once before starting any project reads.
      const resolution = await resolveProjectForConnectedAccountTool(project_id).catch(() => ({
        projectId: undefined,
        error: 'Connected-platform check unavailable: project lookup failed.',
      }));
      const resolvedProjectId = resolution.projectId;
      const allowedProjectIds = getCredentialProjectIds();
      const [balanceResult, accountResult, brandResult, namesResult] = await Promise.allSettled([
        callEdgeFunction<{
          success: boolean;
          balance: number;
          monthlyUsed: number;
          monthlyLimit: number;
          plan: string;
          error?: string;
        }>('mcp-data', { action: 'credit-balance' }),
        resolvedProjectId
          ? callEdgeFunction<{ success: boolean; accounts: ConnectedAccount[]; error?: string }>(
              'mcp-data',
              {
                action: 'connected-accounts',
                includeAll: true,
                projectId: resolvedProjectId,
                project_id: resolvedProjectId,
              }
            )
          : null,
        resolvedProjectId
          ? callEdgeFunction<{
              success: boolean;
              profile: Record<string, unknown> | null;
              untouched?: boolean;
            }>(
              'mcp-data',
              { action: 'brand-profile', projectId: resolvedProjectId },
              { timeoutMs: BRAND_CHECK_TIMEOUT_MS }
            )
          : null,
        allowedProjectIds
          ? getDefaultUserId().then(id => (id ? listAccessibleProjectsWithAccountStatus(id) : []))
          : null,
      ]);

      // Only balance is required. Missing optional reads are unknown, never evidence of absence.
      const { data: balance, error: balanceError } =
        balanceResult.status === 'fulfilled'
          ? balanceResult.value
          : { data: null, error: 'balance unavailable' };
      if (balanceError || !balance?.success) {
        return toolError(
          'upstream_error',
          `Could not load account status: ${balanceError || balance?.error || 'unknown error'}`,
          {
            recover_with: [
              'Retry in a few seconds.',
              'If this persists, re-authenticate: the API key may be revoked or expired.',
            ],
          }
        );
      }

      let platforms: AccountPlatformStatus[] | null = null;
      let platformsNote: string | null = null;
      const accounts = accountResult.status === 'fulfilled' ? accountResult.value : null;
      if (!resolvedProjectId) {
        platformsNote =
          resolution.error ??
          'Pass project_id to include connected-platform status (this account has multiple projects).';
      } else if (
        accounts?.error ||
        !accounts?.data?.success ||
        !Array.isArray(accounts.data.accounts)
      ) {
        platformsNote = `Connected-platform check unavailable: ${accounts?.error || accounts?.data?.error || 'unknown error'}`;
      } else {
        const canonicalPlatform = (value: string) => {
          const normalized = value.trim().toLowerCase();
          return normalized === 'x' ? 'twitter' : normalized;
        };
        const rawPlatforms = accounts.data.accounts.map(account => ({
          platform: account.platform,
          username: account.username ?? null,
          status: account.effective_status || account.status,
          ...(account.connection_rail ? { connection_rail: account.connection_rail } : {}),
        }));
        const activePlatforms = new Set(
          rawPlatforms
            .filter(p => String(p.status).trim().toLowerCase() === 'active')
            .map(p => canonicalPlatform(p.platform))
        );
        // Deliberately disconnected rows and superseded non-active rows must not
        // tell a ready user to reconnect an already-active platform.
        platforms = rawPlatforms.filter(p => {
          const status = String(p.status).trim().toLowerCase();
          if (status === 'revoked') return false;
          if (status !== 'active' && activePlatforms.has(canonicalPlatform(p.platform))) {
            return false;
          }
          return true;
        });
      }
      const brand = brandResult.status === 'fulfilled' ? brandResult.value : null;
      const brandProfile =
        brand?.data?.success && !brand.error
          ? brand.data.profile && !brand.data.untouched
            ? 'saved'
            : 'none'
          : null;
      const projects = namesResult.status === 'fulfilled' ? namesResult.value : null;
      const names = new Map(projects?.map(p => [p.id, p.name]));
      const brands = allowedProjectIds?.map(id => ({ id, name: names.get(id) ?? null })) ?? null;

      // 4. Concrete next steps, most blocking first. Every recommendation is
      // gated on the scopes this connection actually holds, so the readiness
      // tool never directs a user straight into a permission denial.
      const canWrite = hasScope(scopes, 'mcp:write');
      const canDistribute = hasScope(scopes, 'mcp:distribute');
      // Unlimited plans use a negative monthly-allocation sentinel and bypass
      // credit deductions — a low displayed balance is not a blocker there.
      const unlimitedCredits = typeof balance.monthlyLimit === 'number' && balance.monthlyLimit < 0;
      const nextSteps: string[] = [];
      if (brands && brands.length > 1) {
        nextSteps.push('This connection holds several brands: pass project_id on every write.');
      }
      // The brand comes before a social account: content can be made and reviewed without a
      // connected platform, but not well without knowing the brand.
      if (brandProfile === 'none') {
        nextSteps.push(
          canWrite
            ? 'No brand profile saved yet. Ask for their website, call extract_brand with it, show them what was found, and call save_brand_profile once they agree. Do this before generating content.'
            : 'No brand profile saved yet. Saving one needs the mcp:write scope — or set it up from Brand in the Social Neuron app.'
        );
      }
      if (platforms && platforms.length === 0) {
        nextSteps.push(
          canDistribute
            ? 'No social platforms connected: call start_platform_connection to get a one-time browser link, then wait_for_connection.'
            : 'No social platforms connected. Connecting one needs the mcp:distribute scope — or connect from Integrations in the Social Neuron app.'
        );
      }
      const expired = (platforms ?? []).filter(p => p.status !== 'active');
      if (expired.length > 0) {
        nextSteps.push(
          `Reconnect ${expired.map(p => p.platform).join(', ')} (status: ${expired
            .map(p => p.status)
            .join(
              ', '
            )})${canDistribute ? ' via start_platform_connection' : ' from Integrations in the Social Neuron app'}.`
        );
      }
      if (balance.balance <= 10 && !unlimitedCredits) {
        nextSteps.push(
          `Credits are low (${balance.balance}). Generation will fail once they run out; credits refresh monthly.`
        );
      }
      if (nextSteps.length === 0 || (brands && brands.length > 1 && nextSteps.length === 1)) {
        if (profile === 'anthropic-directory') {
          nextSteps.push('Everything is ready.');
        } else {
          const ideas: string[] = [];
          if (canWrite) {
            ideas.push('generate_content for a post', 'plan_content_week for a weekly plan');
          }
          // fetch_analytics reaches the fetch-analytics EF, which the gateway
          // gates at mcp:analytics — recommending it on mcp:read alone walks the
          // user straight into a scope denial.
          if (hasScope(scopes, 'mcp:analytics')) {
            ideas.push('fetch_analytics for performance');
          }
          if (ideas.length === 0 && hasScope(scopes, 'mcp:read')) {
            ideas.push('list_recent_posts to see what has been published');
          }
          if (ideas.length === 0) {
            ideas.push('search_tools with available_only=true to see what this connection can call');
          }
          nextSteps.push(`Ready. Try ${ideas.join(', ')}.`);
        }
      }

      const payload = {
        auth_mode: authMode,
        email: getAuthenticatedEmail(),
        default_project_id: defaultProjectId,
        ...(brands ? { brands } : {}),
        scopes: {
          granted,
          missing,
        },
        credits: {
          balance: balance.balance,
          monthly_used: balance.monthlyUsed,
          monthly_limit: balance.monthlyLimit,
        },
        connected_platforms: platforms,
        ...(platformsNote ? { connected_platforms_note: platformsNote } : {}),
        brand_profile: brandProfile,
        next_steps: nextSteps,
      };

      if ((response_format || 'text') === 'json') {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(asEnvelope(payload), null, 2) }],
        };
      }

      const lines: string[] = [
        `Account Status`,
        ...(payload.email ? [`Account: ${payload.email}`] : []),
        `Scopes: ${granted.length > 0 ? granted.join(', ') : 'none'}`,
      ];
      if (missing.length > 0) {
        lines.push(`Locked scopes: ${missing.map(m => m.scope).join(', ')}`);
      }
      if (brands) {
        lines.push(
          `Brands: ${brands.map(b => (b.name ? `${b.name} (${b.id})` : b.id)).join(', ')}`
        );
      }
      const creditBalanceText =
        typeof balance.balance === 'number' && Number.isFinite(balance.balance)
          ? String(balance.balance)
          : 'unavailable';
      const monthlyUsedText =
        typeof balance.monthlyUsed === 'number' && Number.isFinite(balance.monthlyUsed)
          ? String(balance.monthlyUsed)
          : 'unavailable';
      lines.push(
        `Credits: ${creditBalanceText}` +
          (typeof balance.monthlyLimit === 'number' && balance.monthlyLimit < 0
            ? ` (used ${monthlyUsedText} / unlimited)`
            : typeof balance.monthlyLimit === 'number' && balance.monthlyLimit > 0
              ? ` (used ${monthlyUsedText} / ${balance.monthlyLimit})`
              : '')
      );
      if (platforms) {
        lines.push(
          platforms.length > 0
            ? `Platforms: ${platforms
                .map(p => `${p.platform}${p.username ? ` (@${p.username})` : ''} — ${p.status}`)
                .join(', ')}`
            : 'Platforms: none connected'
        );
      } else if (platformsNote) {
        lines.push(`Platforms: ${platformsNote}`);
      }
      if (brandProfile) {
        lines.push(`Brand profile: ${brandProfile === 'saved' ? 'saved' : 'none saved'}`);
      }
      lines.push('', 'Next steps:');
      for (const step of nextSteps) lines.push(`- ${step}`);

      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    }
  );
}
