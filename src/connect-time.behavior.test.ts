/**
 * BEHAVIORAL connect-time contract (#3793).
 *
 * Every assertion here travels over a real MCP protocol connection: a real
 * `Client` talks to a real `McpServer` across an in-memory transport pair, so
 * the initialize handshake, resource handlers and tool dispatch all execute.
 *
 * This exists because source-string tests cannot see the connect-time surface.
 * The sibling suites read files and assert substrings
 * (`index.registration.test.ts` greps `register-tools.ts`; `http.test.ts` says
 * outright that it avoids importing the server) — a file can contain the right
 * string while the wire carries something else. PR #3784 shipped exactly that
 * failure in an adjacent surface: handler-level tests passed against a
 * hand-built request body while the real transport rewrote a field the handler
 * branched on, so every hosted call would have thrown. These tests assert what
 * a connector actually receives.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerAllTools, applyScopeEnforcement } from './lib/register-tools.js';
import { registerResources } from './resources.js';
import { buildServerInstructions } from './lib/server-instructions.js';
import { callEdgeFunction } from './lib/edge-function.js';
import { getRequestScopes } from './lib/request-context.js';
import {
  formatCreditRange,
  IMAGE_CREDIT_ESTIMATES,
  VIDEO_CREDIT_ESTIMATES,
} from './lib/creditEstimates.js';

// The hosted HTTP layer resolves scopes per request into AsyncLocalStorage and
// hands the SAME set to both the enforcement wrapper and the tools
// (`applyScopeEnforcement(server, () => getRequestScopes() ?? auth.scopes)` in
// http.ts). Mirror that here so the test has one source of truth, exactly like
// production — a harness that fed the wrapper and the tool different scope sets
// would prove nothing about either.
vi.mock('./lib/request-context.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./lib/request-context.js')>()),
  getRequestScopes: vi.fn(() => null),
}));

const mockCallEdge = vi.mocked(callEdgeFunction);
const mockRequestScopes = vi.mocked(getRequestScopes);

const BALANCE_OK = {
  data: { success: true, balance: 850, monthlyUsed: 650, monthlyLimit: 1500, plan: 'pro' },
  error: null,
};

/**
 * Build a server the way a real entry point does, then connect a real client.
 * `appsAvailable` mirrors the transport split: http.ts registers the MCP Apps
 * and passes true; index.ts (stdio) skips them and passes false.
 */
async function connectRealClient(options: { appsAvailable: boolean; scopes: string[] }) {
  const server = new McpServer(
    { name: 'socialneuron', version: '0.0.0-test' },
    { instructions: buildServerInstructions({ appsAvailable: options.appsAvailable }) }
  );
  mockRequestScopes.mockReturnValue(options.scopes);
  applyScopeEnforcement(server, () => getRequestScopes() ?? options.scopes);
  registerAllTools(server, {
    skipScreenshots: options.appsAvailable,
    skipApps: !options.appsAvailable,
  });
  registerResources(server);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'connect-time-test', version: '1.0.0' }, { capabilities: {} });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, server };
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content ?? [];
  return content.map(c => c.text ?? '').join('\n');
}

describe('connect-time behavior over a real MCP connection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('initialize handshake', () => {
    it('delivers server instructions naming the readiness tool (hosted transport)', async () => {
      const { client } = await connectRealClient({ appsAvailable: true, scopes: ['mcp:read'] });
      const instructions = client.getInstructions();

      // The handshake is the ONLY place this string reaches a connector, and
      // no file-level assertion can prove it arrived.
      expect(instructions).toBeTruthy();
      expect(instructions).toContain('get_account_status');
      expect(instructions).toContain('quality_check');
    });

    it('advertises the MCP Apps to hosted clients but never to stdio clients', async () => {
      const hosted = await connectRealClient({ appsAvailable: true, scopes: ['mcp:read'] });
      const stdio = await connectRealClient({ appsAvailable: false, scopes: ['mcp:read'] });

      expect(hosted.client.getInstructions()).toContain('open_content_calendar');
      // stdio does not register the apps, so advertising them would send every
      // stdio user at a tool that does not exist on their transport.
      expect(stdio.client.getInstructions()).not.toContain('open_content_calendar');
    });

    it('states the quality gate on its real 35-point scale, not a percentage', async () => {
      const { client } = await connectRealClient({ appsAvailable: true, scopes: ['mcp:read'] });
      const instructions = client.getInstructions() ?? '';

      expect(instructions).toContain('26+');
      // "aim for 70+" was unreachable on a 0-35 scale and made agents rewrite
      // passing content forever.
      expect(instructions).not.toContain('70+');
    });
  });

  describe('resources as actually served', () => {
    it('serves a getting-started guide with the corrected quality threshold', async () => {
      const { client } = await connectRealClient({ appsAvailable: true, scopes: ['mcp:read'] });

      const result = await client.readResource({ uri: 'socialneuron://docs/getting-started' });
      const text = result.contents.map(c => String(c.text ?? '')).join('\n');

      expect(text).toContain('get_account_status');
      expect(text).toContain('26+');
      expect(text).not.toContain('70+');
    });

    it('quotes the same credit ranges the handshake does, on the real numbers', async () => {
      // B2: the guide and the handshake instructions are delivered at the same
      // moment, so a client that reads both must not get two different prices.
      // Ground truth is constants/pricing.ts AI_GENERATION_COSTS: image
      // fluxKontext 10 .. fluxMax 50; cheapest MCP-exposed video grokImagine 30,
      // with seedance2 328 and veo3Quality 1000. The stale table said image
      // 2-10 and video 15-80 — understating an autonomous spender's cost by up
      // to 5x on images and 10x+ on video. Nothing asserted the ranges, which
      // is exactly why the two surfaces drifted while this PR corrected one.
      const { client } = await connectRealClient({ appsAvailable: true, scopes: ['mcp:read'] });

      const result = await client.readResource({ uri: 'socialneuron://docs/getting-started' });
      const guide = result.contents.map(c => String(c.text ?? '')).join('\n');
      const instructions = client.getInstructions() ?? '';

      for (const surface of [guide, instructions]) {
        expect(surface).toContain(formatCreditRange(IMAGE_CREDIT_ESTIMATES));
        expect(surface).toContain('30');
        expect(surface).not.toContain('2-10 credits');
        expect(surface).not.toContain('15-80');
      }
    });

    it('quotes get_credit_balance and docs/capabilities on the real admitted-model ranges (#3839)', async () => {
      // #3839: get_credit_balance's tool description and the docs/capabilities
      // resource both previously hand-wrote stale legacy credit estimates instead
      // of deriving from the real IMAGE_CREDIT_ESTIMATES/VIDEO_CREDIT_ESTIMATES tables
      // that generate_image and generate_video budget-check against. Neither the earlier B2 fix nor
      // this connect-time suite asserted these two surfaces, which is exactly
      // why they kept quoting stale numbers after the handshake/guide were
      // corrected. Assert the REAL numbers (not just cross-surface agreement —
      // two surfaces can agree and both be wrong) so a future hand-written
      // string can never silently reintroduce the drift.
      const expectedImageRange = formatCreditRange(IMAGE_CREDIT_ESTIMATES);
      const expectedVideoRange = formatCreditRange(VIDEO_CREDIT_ESTIMATES);
      expect(expectedImageRange).toBe('15-50');
      expect(expectedVideoRange).toBe('30-1000');

      const { client } = await connectRealClient({ appsAvailable: true, scopes: ['mcp:read'] });

      const tools = (await client.listTools()).tools;
      const creditBalance = tools.find(t => t.name === 'get_credit_balance');
      const generateImage = tools.find(t => t.name === 'generate_image');
      expect(creditBalance).toBeDefined();
      expect(generateImage).toBeDefined();

      const capabilities = await client.readResource({ uri: 'socialneuron://docs/capabilities' });
      const capabilitiesText = capabilities.contents.map(c => String(c.text ?? '')).join('\n');

      for (const surface of [creditBalance?.description ?? '', capabilitiesText]) {
        expect(surface).toContain(expectedImageRange);
        expect(surface).toContain(expectedVideoRange);
        expect(surface).not.toContain('2-10 credits');
        expect(surface).not.toContain('15-80');
      }
      expect(generateImage?.description ?? '').toContain(expectedImageRange);

      // Admission-derived contract (the 2026-09-01 terminal review's residual
      // ask): a quoted range is only trustworthy if the estimate table it is
      // derived from covers exactly the models the tool's REAL emitted schema
      // admits — no more, no less. A model added to the enum but not the
      // table would silently fall to a fallback estimate (content.ts's
      // `?? 30`) and every string-level assertion above would stay green
      // while the quoted range went wrong again.
      const generateVideo = tools.find(t => t.name === 'generate_video');
      expect(generateVideo).toBeDefined();
      const imageModelEnum = (
        generateImage?.inputSchema as { properties?: { model?: { enum?: string[] } } } | undefined
      )?.properties?.model?.enum;
      const videoModelEnum = (
        generateVideo?.inputSchema as { properties?: { model?: { enum?: string[] } } } | undefined
      )?.properties?.model?.enum;
      expect([...(imageModelEnum ?? [])].sort()).toEqual(
        Object.keys(IMAGE_CREDIT_ESTIMATES).sort()
      );
      expect([...(videoModelEnum ?? [])].sort()).toEqual(
        Object.keys(VIDEO_CREDIT_ESTIMATES).sort()
      );
    });

    it('never offers the retired Runway or Luma video models', async () => {
      // Runway Aleph's upstream model was sunset and the Luma endpoint is dead, so neither
      // the generate_video schema nor the capabilities resource may offer them.
      const { client } = await connectRealClient({ appsAvailable: true, scopes: ['mcp:read'] });

      const generateVideo = (await client.listTools()).tools.find(t => t.name === 'generate_video');
      const videoModelEnum =
        (generateVideo?.inputSchema as { properties?: { model?: { enum?: string[] } } } | undefined)
          ?.properties?.model?.enum ?? [];
      expect(videoModelEnum.length).toBeGreaterThan(0);
      expect(videoModelEnum).not.toContain('runway-aleph');
      expect(videoModelEnum).not.toContain('luma');

      const capabilities = await client.readResource({ uri: 'socialneuron://docs/capabilities' });
      const capabilitiesText = capabilities.contents.map(c => String(c.text ?? '')).join('\n');
      expect(capabilitiesText).toContain('ai_models');
      expect(capabilitiesText).not.toMatch(/\bRunway\b|\bLuma\b/i);
    });

    it('only points agents at tools that exist on this transport', async () => {
      const { client } = await connectRealClient({ appsAvailable: true, scopes: ['mcp:read'] });

      const result = await client.readResource({ uri: 'socialneuron://docs/getting-started' });
      const text = result.contents.map(c => String(c.text ?? '')).join('\n');
      const listed = (await client.listTools()).tools.map(t => t.name);

      // The guide previously told agents to CREATE an autopilot config with the
      // update tool. Anything it names must be callable here.
      expect(text).toContain('create_autopilot_config');
      for (const referenced of [
        'create_autopilot_config',
        'schedule_content_plan',
        'get_account_status',
      ]) {
        expect(listed, `guide references ${referenced}`).toContain(referenced);
      }
    });
  });

  describe('tools/list as a connector sees it', () => {
    it('exposes get_account_status with a usable description and input schema', async () => {
      const { client } = await connectRealClient({ appsAvailable: true, scopes: ['mcp:read'] });

      const listed = await client.listTools();
      const tool = listed.tools.filter(t => t.name === 'get_account_status');

      expect(tool).toHaveLength(1);
      expect(tool[0].description ?? '').not.toHaveLength(0);
      expect(tool[0].inputSchema).toBeTruthy();
    });

    it('does not expose approval-response tooling on this surface', async () => {
      const { client } = await connectRealClient({ appsAvailable: true, scopes: ['mcp:read'] });

      const names = (await client.listTools()).tools.map(t => t.name);
      // The approval backend is deliberately out of scope for this change
      // (#3792 owns it, and ships dark). If these appear here, the split has
      // been violated.
      expect(names).not.toContain('respond_approval');
      expect(names).not.toContain('open_approve_board');
    });
  });

  describe('readiness tool executed through the real dispatch path', () => {
    it('answers a scoped connection with capabilities, scopes and next steps without plan tier text', async () => {
      mockCallEdge
        .mockResolvedValueOnce(BALANCE_OK)
        .mockResolvedValueOnce({ data: { success: true, accounts: [] }, error: null });

      const { client } = await connectRealClient({
        appsAvailable: true,
        scopes: ['mcp:read', 'mcp:write', 'mcp:distribute', 'mcp:analytics'],
      });

      const result = await client.callTool({ name: 'get_account_status', arguments: {} });

      expect(result.isError).toBeFalsy();
      expect(textOf(result)).not.toContain('Plan:');
      expect(textOf(result)).toContain('Scopes:');
      expect(textOf(result)).toContain('Next steps:');
    });

    it('still answers a scopeless connection, so the denial guidance is followable', async () => {
      // A key whose owner downgraded to Free/Starter resolves to zero scopes.
      // Scope denials tell the user to call get_account_status; if that call
      // were itself denied the advice would be a dead end.
      const { client } = await connectRealClient({ appsAvailable: true, scopes: [] });

      const result = await client.callTool({ name: 'get_account_status', arguments: {} });

      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toContain('Scopes: none');
      expect(textOf(result)).toContain('Developers page');
      expect(textOf(result)).not.toMatch(/pricing|upgrade|trial/i);
      // Answered locally — a scopeless key is rejected at the gateway, so the
      // tool must not have attempted an upstream call.
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('answers a write-only key locally instead of eating a gateway denial', async () => {
      // The gateway gates mcp-data itself at mcp:read, so a key granted only
      // write scopes cannot reach the upstream account lookup. The readiness
      // tool must say so rather than returning upstream_error.
      const { client } = await connectRealClient({
        appsAvailable: true,
        scopes: ['mcp:write', 'mcp:distribute'],
      });

      const result = await client.callTool({ name: 'get_account_status', arguments: {} });

      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toContain('mcp:read');
      expect(textOf(result)).toContain('mcp:write');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('only recommends analytics when the key can actually call analytics', async () => {
      // fetch_analytics reaches an EF gated at mcp:analytics.
      mockCallEdge.mockResolvedValueOnce(BALANCE_OK).mockResolvedValueOnce({
        data: {
          success: true,
          accounts: [{ id: 'a1', platform: 'instagram', status: 'active', username: 'sn' }],
        },
        error: null,
      });

      const { client } = await connectRealClient({
        appsAvailable: true,
        scopes: ['mcp:read', 'mcp:write'],
      });

      const result = await client.callTool({ name: 'get_account_status', arguments: {} });

      expect(textOf(result)).toContain('Ready.');
      expect(textOf(result)).not.toContain('fetch_analytics');
    });

    it('keeps the exemption narrow: other tools stay denied without scopes', async () => {
      const { client } = await connectRealClient({ appsAvailable: true, scopes: [] });

      // Arguments must satisfy the tool's input schema: the SDK validates
      // against it BEFORE the scope wrapper runs, so invalid args would return
      // a validation error and never exercise the permission path.
      const result = await client.callTool({
        name: 'generate_content',
        arguments: { prompt: 'a post about launching', content_type: 'caption' },
      });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('permission_denied');
      // The denial says access isn't enabled (not a broken connection) without
      // promoting plans or pricing.
      expect(textOf(result)).toContain('no MCP scopes');
      expect(textOf(result)).not.toMatch(/pricing|upgrade|trial/i);
    });
  });
});
