/**
 * Drift guard: the publicly advertised MCP tool count MUST match the
 * runtime-computed count everywhere it is hand-typed.
 *
 * The single source of truth is computed at request time by the
 * `/.well-known/mcp/server-card.json` route in http.ts:
 *
 *   TOOL_CATALOG.filter(t => !t.localOnly && !t.internal && !t.hiddenFromPublicCount).length
 *
 * (localOnly tools — e.g. screenshot capture — only register on the stdio
 * transport; hiddenFromPublicCount tools ARE not part of the advertised
 * public surface.)
 *
 * README.md and server.json hand-type this number in prose/JSON instead of
 * importing it, so they silently drift whenever TOOL_CATALOG changes (this
 * happened: both said 96 while the live server-card reported 85 after
 * #1806 added `internal: true` to 9 agent back-office tools without
 * updating either file). This test fails the build the next time that
 * happens instead of relying on someone noticing in production.
 *
 * `tools.lock.json` independently seals schemas; this focused test keeps the
 * hand-written marketing metadata aligned with the public count formula.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { TOOL_CATALOG } from './tool-catalog.js';
import { HIDDEN_FAILING_TOOLS, publicToolsForProfile } from './tool-profile.js';

const mcpServerRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// The exact function the server-card route calls, so a tool hidden through
// HIDDEN_FAILING_TOOLS (offered to nobody) is not advertised in the count.
const PUBLIC_TOOL_COUNT = publicToolsForProfile('full').length;

describe('public MCP tool count (no drift)', () => {
  it('sanity: the computed public count is positive and less than the full catalog', () => {
    expect(PUBLIC_TOOL_COUNT).toBeGreaterThan(0);
    expect(PUBLIC_TOOL_COUNT).toBeLessThan(TOOL_CATALOG.length);
  });

  it('excludes tools hidden from every profile', () => {
    const names = new Set(publicToolsForProfile('full').map(t => t.name));
    for (const name of HIDDEN_FAILING_TOOLS) expect(names.has(name), name).toBe(false);
  });

  it('server.json tools_count (generated machine field) matches', () => {
    const serverJson = JSON.parse(readFileSync(join(mcpServerRoot, 'server.json'), 'utf8')) as {
      tools_count: number;
    };
    expect(serverJson.tools_count).toBe(PUBLIC_TOOL_COUNT);
  });

  // Hand-written prose never states a total; it links the live server card.
  // (tools-reference.md is generated; CHANGELOG.md records counts per release.)
  // Same claim shape as the monorepo's shared lint pattern (kept identical by
  // a monorepo test): **91** / `91`, up to three qualifiers, "91-tool",
  // spelled-out totals; skips totals under 40, ranges and "60 tool calls".
  const TOTAL_CLAIM = new RegExp(
    '(?<![\\w.\\-–*`])(?<!\\d,)(?<!\\d[ \\t]*(?:[-–]|to)[ \\t]*)(?:\\*\\*|__|\\*|_|`)?(\\d{1,3}(?:,\\d{3})+|[4-9]\\d|\\d{3}|(?:forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?|(?:one |a )?hundred)(?:\\*\\*|__|\\*|_|`)?\\+?(?:\\s+|-|–)(?:(?:available|public|hosted|MCP|server|native|purpose-built|AI|agent|built-in)(?:\\s+|-)){0,3}(?:tools|(?<=-)tool)\\b',
    'i'
  );
  it.each([
    'README.md',
    'docs/rest-api.md',
    'docs/integration-methods.md',
    'docs/troubleshooting.md',
  ])('%s states no hand-typed tool total', file => {
    const text = readFileSync(join(mcpServerRoot, file), 'utf8');
    expect(text.match(TOTAL_CLAIM)?.[0] ?? null).toBeNull();
  });

  it('server.json description states no hand-typed tool total', () => {
    const serverJson = JSON.parse(readFileSync(join(mcpServerRoot, 'server.json'), 'utf8')) as {
      description: string;
    };
    expect(serverJson.description.match(TOTAL_CLAIM)?.[0] ?? null).toBeNull();
  });
});
