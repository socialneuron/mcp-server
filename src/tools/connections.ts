import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  acquireWait,
  createWaitWindow,
  isTransientFailure,
  MAX_CONCURRENT_WAITS_PER_USER,
  pausePoll,
} from '../lib/long-poll.js';
import { toolError } from '../lib/tool-error.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { checkRateLimit } from '../lib/rate-limit.js';
import { getDefaultUserId, resolveProjectStrict } from '../lib/supabase.js';

const PLATFORM_ENUM = [
  'youtube',
  'tiktok',
  'instagram',
  'twitter',
  'linkedin',
  'facebook',
  'threads',
] as const;

type Platform = (typeof PLATFORM_ENUM)[number];

/**
 * Host tool-call limits are short: claude.ai and Desktop stop at 240 s, and some
 * hosts stop near 60 s. Return before that, with a message that says to call
 * again, so the caller sees a useful result and not a host timeout.
 */
const DEFAULT_WAIT_SECONDS = 50;

/** Link lifetime from the server's own expiry, so the text can't outlive a TTL change. */
function linkLifetimeLabel(expiresAt: string, now = Date.now()): string | null {
  const remainingMs = Date.parse(expiresAt) - now;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  return `~${Math.max(1, Math.round(remainingMs / 60_000))} minutes`;
}

interface ConnectedAccountRow {
  id: string;
  platform: string;
  status: string;
  effective_status?: string;
  username: string | null;
  created_at: string;
  project_id?: string | null;
  expires_at: string | null;
  has_refresh_token: boolean;
}

function findActiveAccounts(
  accounts: ConnectedAccountRow[],
  platform: Platform,
  projectId: string
): ConnectedAccountRow[] {
  const target = platform.toLowerCase();
  return accounts.filter(a => {
    const effectiveStatus = a.effective_status || a.status;
    return (
      a.platform.toLowerCase() === target &&
      a.project_id === projectId &&
      (effectiveStatus === 'active' || effectiveStatus === 'expires_soon')
    );
  });
}

export function registerConnectionTools(server: McpServer): void {
  // ---------------------------------------------------------------------------
  // start_platform_connection — mint a single-use deep link the user clicks
  // to complete platform OAuth in their browser.
  // ---------------------------------------------------------------------------
  server.tool(
    'start_platform_connection',
    'Begin connecting a social platform (Instagram, TikTok, YouTube, etc.). Returns a single-use ' +
      'deep link the user opens in a browser to complete the one-time OAuth handshake on ' +
      'socialneuron.com. This is NOT another OAuth in Claude — platform connections require a ' +
      'browser session because the social platforms (Meta, Google, TikTok) only accept callbacks ' +
      'on socialneuron.com. `wait_for_connection` detects when the user has approved on the ' +
      'platform. The result states when the link expires; mint a new one only after that. ' +
      '`list_connected_accounts` shows whether the platform is already connected.',
    {
      platform: z
        .enum(PLATFORM_ENUM)
        .describe('Platform to connect. Lower-case: instagram, tiktok, youtube, etc.'),
      project_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          'Brand/project ID to bind the new social account to. Required when the account has multiple brands.'
        ),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Response format. Default: text.'),
    },
    async ({ platform, project_id, response_format }) => {
      const format = response_format ?? 'text';

      const userId = await getDefaultUserId();
      const rl = checkRateLimit('posting', `start_platform_connection:${userId}`);
      if (!rl.allowed) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Rate limit exceeded. Retry in ~${rl.retryAfter}s.`,
            },
          ],
          isError: true,
        };
      }
      // Strict: starting a NEW connection must never auto-bind to whichever
      // project happens to already own an unrelated account (F1-followup,
      // 2026-07-15). Explicit project_id or a single-project key only.
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return {
          content: [
            {
              type: 'text' as const,
              text:
                projectResolution.error ??
                'A project_id is required to connect a platform. Configure an explicit project or use an API key scoped to exactly one project.',
            },
          ],
          isError: true,
        };
      }
      const resolvedProjectId = projectResolution.projectId;
      const projectAutoResolvedNote = projectResolution.autoResolvedNote;

      const { data, error } = await callEdgeFunction<{
        success: boolean;
        nonce: string;
        platform: string;
        expires_at: string;
        deep_link: string;
        project_id?: string;
        error?: string;
      }>(
        'mcp-data',
        {
          action: 'mint-connection-nonce',
          platform,
          projectId: resolvedProjectId,
          project_id: resolvedProjectId,
        },
        { timeoutMs: 10_000 }
      );

      if (error || !data?.success || !data.deep_link) {
        const errMsg = error ?? data?.error ?? 'Unknown error';
        return {
          content: [
            {
              type: 'text' as const,
              text: `Failed to start ${platform} connection: ${errMsg}`,
            },
          ],
          isError: true,
        };
      }
      if (data.project_id !== resolvedProjectId) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Connection link project attestation failed. No OAuth link was returned.',
            },
          ],
          isError: true,
        };
      }

      if (format === 'json') {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  platform: data.platform,
                  project_id: resolvedProjectId,
                  deep_link: data.deep_link,
                  expires_at: data.expires_at,
                  next_step:
                    'Open deep_link in a browser, approve on the platform, then call wait_for_connection.',
                  ...(projectAutoResolvedNote
                    ? { project_auto_resolved: projectAutoResolvedNote }
                    : {}),
                },
                null,
                2
              ),
            },
          ],
          isError: false,
        };
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: [
              `${data.platform} connection ready.`,
              `Brand/project: ${resolvedProjectId}`,
              '',
              'Ask the user to open this link in a browser and click "Connect" on the platform:',
              `  ${data.deep_link}`,
              '',
              `Link expires at: ${data.expires_at}${
                linkLifetimeLabel(data.expires_at) ? ` (${linkLifetimeLabel(data.expires_at)})` : ''
              }.`,
              '',
              'After they approve, call `wait_for_connection` with the same platform to confirm.',
              'This is a one-time browser setup — not another OAuth flow inside Claude.',
              ...(projectAutoResolvedNote ? ['', `Note: ${projectAutoResolvedNote}`] : []),
            ].join('\n'),
          },
        ],
        isError: false,
      };
    }
  );

  // ---------------------------------------------------------------------------
  // wait_for_connection — poll connected_accounts until the platform shows up
  // active or timeout.
  // ---------------------------------------------------------------------------
  server.tool(
    'wait_for_connection',
    'Poll until a platform connection becomes active, while the user completes the browser ' +
      'OAuth flow started by `start_platform_connection`. Returns when the account row appears ' +
      'with status=active, or when the timeout elapses. Default timeout 50s, max 600s; ' +
      'if it times out while the user is still connecting, call it again.',
    {
      platform: z.enum(PLATFORM_ENUM).describe('Platform to wait for.'),
      project_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          'Brand/project ID to scope the connection poll. Use the same project_id passed to start_platform_connection.'
        ),
      timeout_s: z
        .number()
        .min(5)
        .max(600)
        .optional()
        .describe(`How long to wait, in seconds. Default ${DEFAULT_WAIT_SECONDS}.`),
      poll_interval_s: z
        .number()
        .min(2)
        .max(30)
        .optional()
        .describe('Poll interval in seconds. Default 5.'),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Response format. Default: text.'),
    },
    async ({ platform, project_id, timeout_s, poll_interval_s, response_format }, extra) => {
      const format = response_format ?? 'text';
      const startedAt = Date.now();
      const timeoutMs = (timeout_s ?? DEFAULT_WAIT_SECONDS) * 1000;
      const intervalMs = (poll_interval_s ?? 5) * 1000;
      const deadline = startedAt + timeoutMs;

      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return toolError(
          'validation_error',
          projectResolution.error ?? 'An explicit project_id is required.'
        );
      }
      const resolvedProjectId = projectResolution.projectId;
      const userId = await getDefaultUserId();
      const rl = checkRateLimit('read', `wait_for_connection:${userId}`);
      if (!rl.allowed) {
        return toolError('rate_limited', `Rate limit exceeded. Retry in ~${rl.retryAfter}s.`);
      }

      // Bound how many long-polls a single user can hold open at once. Each wait
      // keeps a request open for up to timeout_s and calls the backend on every
      // poll, so without this cap one authenticated user could open many
      // concurrent waits and amplify one accepted call into a flood of backend
      // connected-accounts calls.
      const releaseWait = acquireWait(userId);
      if (!releaseWait) {
        return toolError(
          'rate_limited',
          `Too many concurrent wait_for_connection calls (max ${MAX_CONCURRENT_WAITS_PER_USER}). Let an existing wait finish, or poll list_connected_accounts instead.`
        );
      }
      const window = createWaitWindow(deadline, extra?.signal);

      try {
        let attempts = 0;
        while (window.remaining() > 0 && !window.signal.aborted) {
          attempts++;
          const { data, error, failure } = await callEdgeFunction<{
            success: boolean;
            accounts: ConnectedAccountRow[];
            error?: string;
          }>(
            'mcp-data',
            {
              action: 'connected-accounts',
              projectId: resolvedProjectId,
              project_id: resolvedProjectId,
            },
            { timeoutMs: Math.min(10_000, window.remaining()), signal: window.signal }
          );
          if (window.remaining() <= 0 || window.signal.aborted) break;
          if (error && failure && !isTransientFailure(failure)) {
            return toolError(
              failure.kind === 'http' && (failure.status === 401 || failure.status === 403)
                ? 'permission_denied'
                : failure.kind === 'http' && failure.status === 400
                  ? 'validation_error'
                  : failure.kind === 'http' && failure.status === 404
                    ? 'not_found'
                    : 'upstream_error',
              'The connection status request was refused. Check the account and project before retrying.'
            );
          }

          if (!error && data?.success) {
            const foundAccounts = findActiveAccounts(
              data.accounts ?? [],
              platform,
              resolvedProjectId
            );
            if (foundAccounts.length > 1) {
              // The OAuth flow succeeded — the platform IS connected, just to
              // more than one account on this project. That is success with a
              // choice to make, not a failure: the connection isn't broken,
              // the caller just needs to pick which account before publishing.
              // (F8, 2026-07-15 — this used to return isError:true, which
              // masked a successful connect behind an "error".)
              if (format === 'json') {
                return {
                  content: [
                    {
                      type: 'text' as const,
                      text: JSON.stringify(
                        {
                          connected: true,
                          platform,
                          project_id: resolvedProjectId,
                          accounts: foundAccounts.map(a => ({
                            id: a.id,
                            username: a.username,
                            connected_at: a.created_at,
                          })),
                          attempts,
                          message: `${platform} has ${foundAccounts.length} active accounts for this project. Pass the exact account_id to schedule_post.`,
                        },
                        null,
                        2
                      ),
                    },
                  ],
                  isError: false,
                };
              }
              return {
                content: [
                  {
                    type: 'text' as const,
                    text: [
                      `${platform} is connected — ${foundAccounts.length} active accounts found for project ${resolvedProjectId}:`,
                      ...foundAccounts.map(a => `  ${a.username || '(unnamed)'} (id=${a.id})`),
                      '',
                      'Call schedule_post with the exact account_id (or account_ids) for the one you mean.',
                    ].join('\n'),
                  },
                ],
                isError: false,
              };
            }
            const found = foundAccounts[0];
            if (found) {
              if (format === 'json') {
                return {
                  content: [
                    {
                      type: 'text' as const,
                      text: JSON.stringify(
                        {
                          connected: true,
                          platform: found.platform,
                          project_id: resolvedProjectId,
                          account_id: found.id,
                          username: found.username,
                          connected_at: found.created_at,
                          attempts,
                        },
                        null,
                        2
                      ),
                    },
                  ],
                  isError: false,
                };
              }

              return {
                content: [
                  {
                    type: 'text' as const,
                    text: [
                      `${found.platform} is connected.`,
                      `Brand/project: ${resolvedProjectId}`,
                      `Account: ${found.username || '(unnamed)'} (id=${found.id})`,
                      `Detected after ${attempts} poll(s) in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`,
                      'Ready to call `schedule_post`.',
                    ].join('\n'),
                  },
                ],
                isError: false,
              };
            }
          }

          // Wait before next poll, but never sleep past the deadline.
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await pausePoll(
            Math.min(
              Math.max(intervalMs, failure?.kind === 'http' ? (failure.retryAfterMs ?? 0) : 0),
              remaining
            ),
            window.signal
          );
        }

        if (extra?.signal?.aborted)
          return toolError('upstream_error', 'Connection wait cancelled.');
        const message =
          `${platform} did not connect within ${timeout_s ?? DEFAULT_WAIT_SECONDS}s (${attempts} polls). ` +
          'The user may still be connecting: call `wait_for_connection` again. ' +
          'Mint a new link with `start_platform_connection` only if the link has expired, or have ' +
          'the user go directly to socialneuron.com/settings/connections.';

        return toolError('not_found', message, {
          details: {
            connected: false,
            platform,
            project_id: resolvedProjectId,
            attempts,
            timed_out: true,
          },
        });
      } finally {
        releaseWait();
        window.dispose();
      }
    }
  );
}
