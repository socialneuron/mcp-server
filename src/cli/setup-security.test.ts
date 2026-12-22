import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { configureMcpClient, isValidSetupApiKey } from './setup.js';

describe('CLI setup callback credential validation', () => {
  it('accepts only bounded Social Neuron live API keys', () => {
    expect(isValidSetupApiKey(`snk_live_${'a'.repeat(32)}`)).toBe(true);
    expect(isValidSetupApiKey('npm_not_a_social_neuron_key')).toBe(false);
    expect(isValidSetupApiKey(`snk_live_${'a'.repeat(600)}`)).toBe(false);
    expect(isValidSetupApiKey('snk_live_bad key')).toBe(false);
    expect(isValidSetupApiKey(undefined)).toBe(false);
  });
});

describe('setup credential boundaries', () => {
  const source = readFileSync(fileURLToPath(new URL('./setup.ts', import.meta.url)), 'utf8');
  it('stops before storage on failed PKCE', () => {
    const failed = source.indexOf('if (!exchangeSuccess)');
    const save = source.indexOf('await saveApiKey(');
    expect(failed).toBeGreaterThan(0);
    expect(save).toBeGreaterThan(failed);
    expect(source.slice(failed, save)).toContain('throw new Error(');
  });
  it('does not edit an arbitrary project file', () => {
    expect(configureMcpClient('/untrusted-project/.mcp.json')).toBe(false);
    expect(source).not.toContain('process.cwd()');
  });
  it('keeps the pasted key out of terminal redraws', () => {
    const commands = readFileSync(fileURLToPath(new URL('./commands.ts', import.meta.url)), 'utf8');
    expect(commands).toContain('terminal: Boolean(process.stdin.isTTY)');
    expect(commands).toContain('historySize: 0');
    expect(commands).not.toContain('output: process.stderr');
  });
});
