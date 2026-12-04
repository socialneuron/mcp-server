/**
 * PostHog analytics for MCP server tool invocations.
 *
 * Uses posthog-node (server-side SDK) to track tool usage patterns.
 * Respects DO_NOT_TRACK and SOCIALNEURON_NO_TELEMETRY env vars.
 */

import { PostHog } from 'posthog-node';
import { isTelemetryDisabled } from './supabase.js';
import { resolveSurface } from './request-context.js';

// Usage events are counted as totals: one fixed id shared by every user and no
// person profile, never a per-user id. MCP agent calls carry no consent signal,
// so a per-user identifier is not used here.
export const MCP_EVENT_SENTINEL = 'server:mcp-counter';

let client: PostHog | null = null;

export function initPostHog(): void {
  if (isTelemetryDisabled()) return;

  const key = process.env.POSTHOG_KEY || process.env.VITE_POSTHOG_KEY;
  const host =
    process.env.POSTHOG_HOST || process.env.VITE_POSTHOG_HOST || 'https://eu.i.posthog.com';

  if (!key) return;

  client = new PostHog(key, { host, flushAt: 5, flushInterval: 10000 });
}

const ALLOWED_DETAIL_KEYS = new Set(['source', 'error_type']);

function sanitizeDetails(details?: Record<string, unknown>): Record<string, string> {
  if (!details) return {};
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(details)) {
    if (!ALLOWED_DETAIL_KEYS.has(key)) continue;
    if (typeof value === 'string' && value.length > 0 && value.length <= 128) {
      clean[key] = value;
    }
  }
  return clean;
}

export async function captureToolEvent(args: {
  toolName: string;
  status: 'success' | 'error' | 'rate_limited';
  durationMs: number;
  details?: Record<string, unknown>;
}): Promise<void> {
  if (!client) return;

  // Which surface invoked the tool: mcp-stdio | mcp-http | rest | cli.
  // Authoritative over any details.surface (there are no such callers today).
  const surface = resolveSurface();
  const safeDetails = sanitizeDetails(args.details);

  client.capture({
    distinctId: MCP_EVENT_SENTINEL,
    event: `mcp_tool_${args.status}`,
    properties: {
      tool_name: args.toolName,
      duration_ms: args.durationMs,
      ...safeDetails,
      surface,
      // Totals only: never build a person profile from these events.
      $process_person_profile: false,
    },
  });

  // The same call as PostHog's standard MCP event, which its MCP Analytics view
  // reads. Name, timing and error class only: no parameters, no response content.
  // MCP transports only: REST and CLI calls reach this wrapper too, and PostHog's
  // MCP totals don't filter on `surface`, so they would be counted as MCP usage.
  if (surface !== 'mcp-http' && surface !== 'mcp-stdio') return;
  const isError = args.status !== 'success';
  const errorType = args.status === 'rate_limited' ? 'rate_limited' : safeDetails.error_type;
  client.capture({
    distinctId: MCP_EVENT_SENTINEL,
    event: '$mcp_tool_call',
    properties: {
      $mcp_tool_name: args.toolName,
      $mcp_duration_ms: args.durationMs,
      $mcp_is_error: isError,
      ...(isError && errorType ? { $mcp_error_type: errorType } : {}),
      // PostHog's per-tool MCP queries only count events stamped with this marker
      // (the value its own MCP analytics SDK sends).
      $mcp_source: 'posthog_mcp_analytics',
      surface,
      $process_person_profile: false,
    },
  });
}

export async function shutdownPostHog(): Promise<void> {
  if (client) {
    await client.shutdown();
    client = null;
  }
}
