/**
 * SSOT invariant: the set of REGISTERED tools must equal TOOL_SCOPES keys must
 * equal TOOL_CATALOG names — in BOTH directions.
 *
 * This is the durable guard that asserts membership, not just cardinality, and
 * prints any drift between registration, scopes, and catalog on failure.
 *
 * The registered set is built from the REAL registerAllTools (no options = the
 * full ships-on-HTTP superset) so the test can never drift from production the
 * way a hand-maintained registration list does.
 */
import { describe, it, expect } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerAllTools } from './register-tools.js';
import { TOOL_SCOPES } from '../auth/scopes.js';
import { TOOL_CATALOG } from './tool-catalog.js';
import { HIDDEN_FAILING_TOOLS } from './tool-profile.js';

const registered = (() => {
  const server = createMockServer();
  registerAllTools(server as unknown as Parameters<typeof registerAllTools>[0]);
  return new Set<string>(server._handlers.keys());
})();
// Tools hidden from every profile stay scoped and cataloged but are not registered.
const scoped = new Set(Object.keys(TOOL_SCOPES).filter(n => !HIDDEN_FAILING_TOOLS.has(n)));
const cataloged = new Set(TOOL_CATALOG.map(t => t.name).filter(n => !HIDDEN_FAILING_TOOLS.has(n)));

const diff = (a: Set<string>, b: Set<string>) => [...a].filter(n => !b.has(n));

describe('tool registration SSOT invariant (registered == scoped == cataloged)', () => {
  it('every REGISTERED tool is scoped + cataloged', () => {
    expect(
      diff(registered, scoped),
      `registered but UNSCOPED (default-denied at runtime — add to TOOL_SCOPES)`
    ).toEqual([]);
    expect(
      diff(registered, cataloged),
      `registered but UNCATALOGUED (undiscoverable via search_tools/tools/list — add to TOOL_CATALOG)`
    ).toEqual([]);
  });

  it('every SCOPED tool is registered + cataloged', () => {
    expect(diff(scoped, registered), `in TOOL_SCOPES but NOT registered`).toEqual([]);
    expect(diff(scoped, cataloged), `in TOOL_SCOPES but NOT in TOOL_CATALOG`).toEqual([]);
  });

  it('every CATALOGUED tool is registered + scoped', () => {
    expect(diff(cataloged, registered), `in TOOL_CATALOG but NOT registered`).toEqual([]);
    expect(diff(cataloged, scoped), `in TOOL_CATALOG but NOT in TOOL_SCOPES`).toEqual([]);
  });

  it('all three sets are the same size', () => {
    expect(registered.size).toBe(scoped.size);
    expect(scoped.size).toBe(cataloged.size);
  });
});
