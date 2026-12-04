import { describe, expect, it } from 'vitest';
import { buildPublicToolListing } from './public-tool-listing.js';

const tools = [
  { name: 'read_tool', description: 'Reads data', module: 'read', scope: 'mcp:read' },
  { name: 'write_tool', description: 'Writes data', module: 'write', scope: 'mcp:write' },
] as const;

describe('buildPublicToolListing', () => {
  it('publishes discovery metadata without implying anonymous execution', () => {
    const listing = buildPublicToolListing(tools) as any;
    expect(listing.count).toBe(2);
    expect(listing.tools[0]).toMatchObject({
      name: 'read_tool',
      scope: 'mcp:read',
      required_scope: 'mcp:read',
    });
    expect(listing.tools[0]).not.toHaveProperty('available');
    expect(listing.authentication.required_for_execution).toBe(true);
    expect(listing.scopes_supported).toContain('mcp:read');
    expect(listing.scopes_supported).not.toContain('mcp:internal');
  });

  it('adds least-privilege availability only for authenticated callers', () => {
    const listing = buildPublicToolListing(tools, ['mcp:read']) as any;
    expect(listing.tools.map((tool: any) => tool.available)).toEqual([true, false]);
    expect(listing).not.toHaveProperty('authentication');
  });

  it('expands the full scope according to the production hierarchy', () => {
    const listing = buildPublicToolListing(tools, ['mcp:full']) as any;
    expect(listing.tools.map((tool: any) => tool.available)).toEqual([true, true]);
  });
});
