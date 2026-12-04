import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pkg = JSON.parse(
  readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')
) as { name: string; bin: Record<string, string> };

describe('package bin (npx front door, #4216)', () => {
  it('exposes a bin named after the unscoped package so `npx -y @scope/pkg` runs the server', () => {
    const unscoped = pkg.name.split('/').pop() as string;
    expect(pkg.bin[unscoped]).toBe(pkg.bin['socialneuron-mcp']);
  });

  it('keeps the existing bins', () => {
    expect(pkg.bin['socialneuron-mcp']).toBe('dist/index.js');
    expect(pkg.bin['sn']).toBe('dist/sn.js');
  });
});
