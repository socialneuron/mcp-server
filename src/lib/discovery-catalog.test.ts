/**
 * Regression guard for the Cowork transport fix — the UNAUTHENTICATED /mcp
 * tools/list discovery catalog must advertise REAL per-tool input schemas, not
 * `inputSchema.properties = {}`. Connectors (claude.ai/Cowork) cache the
 * discovery catalog and never re-fetch it authenticated, so a schemaless catalog
 * makes every array/object/number arg untransportable and silently disables the
 * tools that take them (schedule_post, run_content_pipeline, …).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildDiscoveryCatalog, __resetDiscoveryCatalogCache } from './discovery-catalog.js';
import { registerAllTools } from './register-tools.js';
import { TOOL_CATALOG } from './tool-catalog.js';
import { HIDDEN_FAILING_TOOLS } from './tool-profile.js';

async function listRegisteredTools() {
  const server = new McpServer({ name: 'parity-probe', version: '0.0.0' });
  registerAllTools(server, { skipScreenshots: true, toolProfile: 'full' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'parity-test', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    const { tools } = await client.listTools();
    return new Map(tools.map(tool => [tool.name, tool]));
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

describe('discovery catalog (unauthenticated tools/list carries real input schemas)', () => {
  beforeEach(() => __resetDiscoveryCatalogCache());

  it('advertises real params for tools the schemaless bug disabled', async () => {
    const tools = await buildDiscoveryCatalog();
    for (const name of ['schedule_post', 'plan_content_week', 'fetch_analytics']) {
      const tool = tools.find(t => t.name === name);
      expect(tool, `${name} present in discovery catalog`).toBeDefined();
      const props = tool!.inputSchema.properties;
      expect(
        Object.keys(props).length,
        `${name} should advertise >0 params (not a schemaless {})`
      ).toBeGreaterThan(0);
    }
  });

  it('advertises TOOL_CATALOG minus localOnly and internal tools (only adds schemas)', async () => {
    const tools = await buildDiscoveryCatalog();
    const expected = TOOL_CATALOG.filter(
      t =>
        !t.localOnly && !t.internal && !t.hiddenFromPublicCount && !HIDDEN_FAILING_TOOLS.has(t.name)
    )
      .map(t => t.name)
      .sort();
    expect(tools.map(t => t.name).sort()).toEqual(expected);
    // localOnly tools (screenshots — no Playwright on HTTP) are not registered on
    // the HTTP transport, so discovery must not advertise them.
    expect(tools.map(t => t.name)).not.toContain('capture_screenshot');
    for (const t of tools) {
      expect(t.inputSchema.type, `${t.name} inputSchema.type`).toBe('object');
      expect(t.inputSchema.properties, `${t.name} inputSchema.properties`).toBeTypeOf('object');
    }
  });

  it('does not expose caller-controlled provenance attestations', async () => {
    const tools = await buildDiscoveryCatalog();
    const schedulePost = tools.find(t => t.name === 'schedule_post');
    expect(schedulePost).toBeDefined();
    expect(schedulePost!.inputSchema.properties).not.toHaveProperty('origin');
    expect(schedulePost!.inputSchema.properties).not.toHaveProperty('visual_gate_result');
    expect(schedulePost!.inputSchema.properties).toHaveProperty('idempotency_key');
  });

  // Live 2026-10-12: the hosted tools/list (served from this catalog for every
  // client) carried only name/description/inputSchema. claude.ai discovers MCP
  // Apps from tool _meta and auto-permissions from annotations, so no card ever
  // rendered and every tool needed per-call approval.
  it('carries MCP Apps _meta and safety annotations onto the wire catalog', async () => {
    const tools = await buildDiscoveryCatalog();
    const byName = new Map(tools.map(t => [t.name, t]));
    expect(byName.get('open_content_calendar')?._meta?.ui).toMatchObject({
      resourceUri: 'ui://content-calendar/v1/mcp-app.html',
    });
    expect(byName.has('request_upload_session')).toBe(false);
    expect(byName.get('open_analytics_pulse')?._meta?.ui).toMatchObject({
      resourceUri: 'ui://analytics-pulse/v1/mcp-app.html',
    });
    expect(byName.get('schedule_post')?.annotations).toMatchObject({ destructiveHint: true });
    expect(byName.get('get_account_status')?.annotations).toMatchObject({ readOnlyHint: true });
    for (const t of tools) {
      expect(t.annotations, `${t.name} annotations`).toBeDefined();
      expect(typeof t.annotations?.title, `${t.name} annotations.title`).toBe('string');
    }
  });

  // This catalog used to take its text from the short TOOL_CATALOG line and
  // never copied outputSchema. Hosts choose tools and read results from what is
  // listed here, so it must carry what the registration declares.
  it('serves the registered description for every listed tool, not the short catalog line', async () => {
    const [tools, registeredByName] = await Promise.all([
      buildDiscoveryCatalog(),
      listRegisteredTools(),
    ]);
    const byName = new Map(tools.map(t => [t.name, t]));
    const shortLine = new Map(TOOL_CATALOG.map(t => [t.name, t.description]));
    const planWeek = byName.get('plan_content_week');
    expect(planWeek?.description).not.toBe(shortLine.get('plan_content_week'));
    expect(planWeek?.description.length).toBeGreaterThan(150);
    const carousel = byName.get('create_carousel');
    expect(carousel?.description.length).toBeGreaterThan(shortLine.get('create_carousel')!.length);
    for (const t of tools) {
      expect(t.description.trim().length, `${t.name} description`).toBeGreaterThan(0);
      expect(t.description, `${t.name} registered description parity`).toBe(
        registeredByName.get(t.name)?.description
      );
    }
  });

  it('serves the exact registered output schema of every listed tool that registers one', async () => {
    const [tools, registeredByName] = await Promise.all([
      buildDiscoveryCatalog(),
      listRegisteredTools(),
    ]);
    const byName = new Map(tools.map(t => [t.name, t]));
    for (const name of ['list_recent_posts', 'get_brand_profile', 'find_next_slots']) {
      const schema = byName.get(name)?.outputSchema;
      expect(schema, `${name} outputSchema`).toBeDefined();
      expect(schema!.type, `${name} outputSchema.type`).toBe('object');
    }
    expect(tools.filter(t => t.outputSchema).length).toBeGreaterThanOrEqual(19);
    // A tool that registers no output schema must not gain an empty one: a
    // host that sees outputSchema expects structuredContent on every result.
    expect(byName.get('search_tools')).toBeDefined();
    expect(byName.get('search_tools')?.outputSchema).toBeUndefined();
    for (const t of tools) {
      if (t.outputSchema) {
        expect(Object.keys(t.outputSchema).length, `${t.name} outputSchema`).toBeGreaterThan(1);
      }
      expect(t.outputSchema, `${t.name} registered outputSchema parity`).toEqual(
        registeredByName.get(t.name)?.outputSchema
      );
    }
  });

  it('memoizes the catalog (same instance until reset)', async () => {
    const a = await buildDiscoveryCatalog();
    const b = await buildDiscoveryCatalog();
    expect(a).toBe(b);
    __resetDiscoveryCatalogCache();
    const c = await buildDiscoveryCatalog();
    expect(c).not.toBe(a);
    expect(c.map(t => t.name).sort()).toEqual(a.map(t => t.name).sort());
  });
});
