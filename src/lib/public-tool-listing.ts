import { getAllScopes, hasScope } from '../auth/scopes.js';
import type { ToolEntry } from './tool-catalog.js';

const PUBLIC_SCOPES = getAllScopes().filter(scope => scope !== 'mcp:internal');

export function buildPublicToolListing(
  tools: readonly Pick<ToolEntry, 'name' | 'description' | 'module' | 'scope'>[],
  authenticatedScopes?: readonly string[]
): Record<string, unknown> {
  const authenticated = authenticatedScopes !== undefined;
  const listedTools = tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    module: tool.module,
    scope: tool.scope,
    required_scope: tool.scope,
    ...(authenticated ? { available: hasScope([...authenticatedScopes], tool.scope) } : {}),
  }));

  return {
    tools: listedTools,
    count: listedTools.length,
    ...(authenticated
      ? {}
      : {
          authentication: {
            required_for_execution: true,
            authorization_url: 'https://mcp.socialneuron.com/authorize',
            documentation: 'https://socialneuron.com/for-developers',
          },
          scopes_supported: PUBLIC_SCOPES,
        }),
  };
}
