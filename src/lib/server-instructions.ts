/**
 * Server-level `instructions` for the MCP initialize handshake.
 *
 * This is the one string Apps-capable hosts (ChatGPT and Codex consume it
 * verbatim; others may surface it) inject at connect time, so it is the
 * closest thing MCP has to a first-run experience. Keep it decision-oriented:
 * what to call first, the core workflows, and where the interactive surfaces
 * are. No internal codenames (see mcp-best-practices §7).
 *
 * Shared by both transports; the HTTP entry point passes `appsAvailable: true`
 * because MCP Apps (interactive iframes) only register on hosted HTTP —
 * stdio must not advertise tools it does not register.
 */

import {
  formatCreditRange,
  IMAGE_CREDIT_ESTIMATES,
  VIDEO_CREDIT_ESTIMATES,
} from './creditEstimates.js';

export interface ServerInstructionsOptions {
  /** True on the hosted HTTP transport where the MCP Apps are registered. */
  appsAvailable: boolean;
}

const FIRST_LOOK =
  'Chat-only, no files, no tools or declined sign-in: only when the person asks for that, and then it overrides every step below: use no tools, files, scripts, cards, delegates or writes, even with OAuth. Use supplied facts for one confirmed brand or ask. Otherwise use the tools. Never open offloaded results. When they ask for a First-Look, only with allowed reads, use fetch_analytics once with explicit project_id, response_format="sample", limit=3, days=30. Never retry. Report gaps and three drafts in chat. No refresh, saving or spending in a First-Look.';

export function buildServerInstructions({ appsAvailable }: ServerInstructionsOptions): string {
  const lines: string[] = [
    'Social Neuron is an AI social-media content platform: ideate → create (posts, images, carousels, video, voiceover) → schedule/publish → analytics → learn.',
    '',
    FIRST_LOOK,
    '',
    'Start here:',
    '- For permitted reads, call get_account_status first. It reports connection capabilities, granted scopes, connected platforms, and credit balance, and lists what to fix before other tools will succeed.',
    '- Discover tools with search_tools (natural-language). Read socialneuron://docs/getting-started for the common workflows.',
    '',
    'Core workflows:',
    '- Create & publish: generate_content → quality_check (scored out of 35; passing is 26+) → list_connected_accounts → schedule_post.',
    '- Media generation is async: generate_image / generate_video / generate_carousel return a job id — poll check_status until it completes.',
    '- Weekly planning: plan_content_week → save_content_plan → schedule_content_plan (or use the create_weekly_content_plan prompt).',
    '- Performance: fetch_analytics → get_performance_insights → get_best_posting_times.',
  ];

  if (appsAvailable) {
    lines.push(
      '',
      'Interactive views (MCP Apps):',
      '- When the user wants to SEE the schedule or performance rather than read a list, call open_content_calendar (view and reschedule upcoming posts) or open_analytics_pulse (performance overview). Hosts that support MCP Apps render these as interactive panels; other hosts get a text summary from the same tools.'
    );
  }

  lines.push(
    '',
    'Notes:',
    '- Connecting a social platform is a one-time browser step: start_platform_connection returns a link the user opens on socialneuron.com, then wait_for_connection confirms it. It is not another OAuth inside this client.',
    `- Generation costs credits (text 1-3, images ${formatCreditRange(IMAGE_CREDIT_ESTIMATES)}, video ${formatCreditRange(VIDEO_CREDIT_ESTIMATES)} — dynamic models can run higher based on duration/audio/resolution). Check get_credit_balance before expensive runs.`,
    '- Some tools need scopes this connection may not have; permission errors name the missing scope.'
  );

  return lines.join('\n');
}
