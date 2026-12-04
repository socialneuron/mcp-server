import { describe, it, expect } from 'vitest';
import { buildServerInstructions } from './server-instructions.js';

describe('buildServerInstructions', () => {
  it('always names the readiness entry point and core workflow tools', () => {
    for (const appsAvailable of [true, false]) {
      const text = buildServerInstructions({ appsAvailable });
      expect(text).toContain('get_account_status');
      expect(text).toContain('search_tools');
      expect(text).toContain('generate_content');
      expect(text).toContain('schedule_post');
      expect(text).toContain('check_status');
      expect(text).toContain('start_platform_connection');
      expect(text).toContain('socialneuron://docs/getting-started');
    }
  });

  it('advertises the MCP Apps only when apps are registered (HTTP transport)', () => {
    const http = buildServerInstructions({ appsAvailable: true });
    expect(http).toContain('open_content_calendar');
    expect(http).toContain('open_analytics_pulse');

    const stdio = buildServerInstructions({ appsAvailable: false });
    expect(stdio).not.toContain('open_content_calendar');
    expect(stdio).not.toContain('open_analytics_pulse');
  });

  it('stays concise enough for a system-prompt injection (< 2500 chars)', () => {
    expect(buildServerInstructions({ appsAvailable: true }).length).toBeLessThan(2500);
  });

  it('contains no internal codenames', () => {
    const text = buildServerInstructions({ appsAvailable: true }).toLowerCase();
    for (const banned of [
      ['her', 'mes'].join(''),
      ['ban', 'dit'].join(''),
      ['thom', 'pson'].join(''),
      'niche_winners',
      'harness',
    ]) {
      expect(text).not.toContain(banned);
    }
  });
});
