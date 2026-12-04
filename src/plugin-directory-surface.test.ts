/**
 * Plugin-directory ratchet for the hosted connector surface.
 *
 * OpenAI's plugin guidelines reject plugins that display subscription plans or
 * promote upgrades inside the model-visible surface, and reviewers reject tool
 * descriptions that point at tools the server does not expose. This suite reads
 * what a hosted connector actually receives over a real MCP connection —
 * tools/list (descriptions and parameter schemas), the initialize instructions,
 * resource descriptions and resource bodies — so a new string anywhere on that
 * surface trips it.
 */
import { describe, it, expect, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerAllTools, applyScopeEnforcement } from './lib/register-tools.js';
import { registerResources } from './resources.js';
import { buildServerInstructions } from './lib/server-instructions.js';

vi.mock('./lib/edge-function.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./lib/edge-function.js')>()),
  callEdgeFunction: vi.fn(async () => ({
    data: { success: true, balance: 850, monthlyUsed: 650, monthlyLimit: 1500, plan: 'pro' },
    error: null,
  })),
}));

const PROMOTION = /pricing|upgrade|\btrials?\b|\$\d+(?:\.\d+)?\s*\/\s*mo\b|buy credits|top[ -]?up/i;

// Snake_case tokens that read as tool names (verb_object). Parameter-style
// tokens (…_id, …_url, …_at) are excluded below.
const TOOL_LIKE =
  /\b(?:get|list|create|generate|request|fetch|schedule|run|start|check|save|update|delete|upload|render|plan|extract|find|suggest|post|reply|moderate|cancel|reschedule|refresh|open|search|wait|explain|export|audit|adapt|submit|respond|execute|detect|record|write|read|capture)_[a-z0-9]+(?:_[a-z0-9]+)*\b/g;
const PARAM_SUFFIX = /_(?:id|ids|url|urls|at|date|type|format|count|name|time|limit|status)$/;

/** Every property name declared anywhere in a JSON schema. */
function schemaPropertyNames(schema: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(schema)) {
    for (const item of schema) schemaPropertyNames(item, out);
  } else if (schema && typeof schema === 'object') {
    for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
      if (key === 'properties' && value && typeof value === 'object') {
        for (const prop of Object.keys(value as Record<string, unknown>)) out.add(prop);
      }
      schemaPropertyNames(value, out);
    }
  }
  return out;
}

async function connectHostedClient() {
  const server = new McpServer(
    { name: 'socialneuron', version: '0.0.0-test' },
    { instructions: buildServerInstructions({ appsAvailable: true }) }
  );
  applyScopeEnforcement(server, () => ['mcp:full']);
  // Mirrors http.ts for a connector token: apps on, screenshots off.
  registerAllTools(server, { skipScreenshots: true });
  registerResources(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: 'directory-surface-test', version: '1.0.0' },
    { capabilities: {} }
  );
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

describe('plugin-directory surface (hosted connector)', () => {
  it('no tool or parameter description promotes plans, trials, pricing or upgrades', async () => {
    const client = await connectHostedClient();
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(50);
    const offenders = tools
      .map(t => ({ name: t.name, text: JSON.stringify([t.description, t.inputSchema]) }))
      .filter(t => PROMOTION.test(t.text))
      .map(t => `${t.name}: "${t.text.match(PROMOTION)?.[0]}"`);
    expect(offenders).toEqual([]);
  });

  it('initialize instructions do not promote plans or upgrades', async () => {
    const client = await connectHostedClient();
    const instructions = client.getInstructions() ?? '';
    expect(instructions.length).toBeGreaterThan(0);
    expect(instructions).not.toMatch(PROMOTION);
    expect(instructions).not.toMatch(/higher plan|plan tier unlocks/i);
  });

  it('resources carry no plan catalogue, prices or pricing link', async () => {
    const client = await connectHostedClient();
    const { resources } = await client.listResources();
    expect(resources.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const resource of resources) {
      if (PROMOTION.test(resource.description ?? '')) {
        offenders.push(`${resource.uri} (description)`);
      }
      const { contents } = await client.readResource({ uri: resource.uri });
      const rawBody = contents.map(c => ('text' in c ? String(c.text) : '')).join('\n');
      const body = resource.uri.startsWith('ui://')
        ? rawBody.replace(/Upgrade to (?:zod >=[\d.]+|a version that does)/g, '')
        : rawBody;
      const hit = body.match(PROMOTION);
      if (hit) offenders.push(`${resource.uri}: "${hit[0]}"`);
    }
    expect(offenders).toEqual([]);
  });

  it('account overview preserves credit limits without exposing a tier', async () => {
    const client = await connectHostedClient();
    const { contents } = await client.readResource({ uri: 'socialneuron://account/overview' });
    const overview = JSON.parse(String(contents[0].text));
    expect(overview).not.toHaveProperty('plan');
    expect(overview.credits).toMatchObject({ balance: 850, monthlyUsed: 650, monthlyLimit: 1500 });
    expect(overview.docs).toBe('https://socialneuron.com/for-developers');
  });

  it('every tool a description points at exists on this surface', async () => {
    const client = await connectHostedClient();
    const { tools } = await client.listTools();
    const names = new Set(tools.map(t => t.name));
    const dangling = new Set<string>();
    for (const tool of tools) {
      const params = schemaPropertyNames(tool.inputSchema);
      const text = JSON.stringify([tool.description, tool.inputSchema]);
      for (const token of text.match(TOOL_LIKE) ?? []) {
        if (names.has(token) || params.has(token) || PARAM_SUFFIX.test(token)) continue;
        dangling.add(`${tool.name} → ${token}`);
      }
    }
    expect([...dangling].sort()).toEqual([]);
  });
});
