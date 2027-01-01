import { describe, it, expect } from 'vitest';
import { buildServerInstructions } from './server-instructions.js';

describe('buildServerInstructions', () => {
  it('puts the chat-only boundary before discovery and offers a limited sample on both transports', () => {
    for (const appsAvailable of [false, true]) {
      const instructions = buildServerInstructions({ appsAvailable });
      const guard = instructions.indexOf('Chat-only');
      expect(guard).toBeGreaterThanOrEqual(0);
      expect(guard).toBeLessThan(instructions.indexOf('get_account_status'));
      expect(instructions).toContain('no tools');
      expect(instructions.slice(guard, instructions.indexOf('get_account_status'))).toContain(
        'even with OAuth'
      );
      expect(instructions).toContain('Never retry');
      expect(instructions).toContain('response_format="sample"');
      expect(instructions).toContain('limit=3');
    }
  });

  it('limits the no-tools rule to people who ask for it, so an ordinary chat still uses tools', () => {
    for (const appsAvailable of [false, true]) {
      const instructions = buildServerInstructions({ appsAvailable });
      expect(instructions).toContain('only when the person asks for that');
      expect(instructions).toContain('When they ask for a First-Look');
      expect(instructions).toContain('it overrides every step below');
      // "Otherwise" must follow the no-tools rule, not the First-Look limits.
      expect(instructions.indexOf('Otherwise use the tools')).toBeGreaterThan(-1);
      expect(instructions.indexOf('Otherwise use the tools')).toBeLessThan(
        instructions.indexOf('First-Look')
      );
    }
  });

  it('always names the readiness entry point and core workflow tools', () => {
    for (const appsAvailable of [true, false]) {
      const text = buildServerInstructions({ appsAvailable });
      expect(text).toContain('get_account_status');
      expect(text).toContain('search_tools');
      expect(text).toContain('generate_content');
      expect(text).toContain('schedule_post');
      expect(text).toContain('check_status');
      expect(text).toContain('only for a returned job id');
      expect(text).not.toMatch(/generate_carousel.*check_status/);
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
