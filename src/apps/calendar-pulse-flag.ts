/**
 * Single opt-in feature flag gating the v2 Content Calendar and Analytics Pulse
 * MCP Apps together. Absent, empty, 'false', '1', 'TRUE', or any value other than
 * the exact string 'true' keeps the v1 baseline contracts, URIs, and assets active.
 */
export const CALENDAR_PULSE_V2_FLAG = 'MCP_CALENDAR_PULSE_V2_ENABLED';

export function isCalendarPulseV2Enabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env[CALENDAR_PULSE_V2_FLAG] === 'true';
}
