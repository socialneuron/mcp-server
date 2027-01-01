import { describe, it, expect, vi, afterEach } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildAnnotationsMap, buildToolSecuritySchemes, toTitle } from './tool-annotations.js';
import { logStartupInfo } from './startup-log.js';
import { TOOL_SCOPES } from '../auth/scopes.js';
import { registerAllTools } from './register-tools.js';
import { HIDDEN_FAILING_TOOLS } from './tool-profile.js';

describe('toTitle', () => {
  it('converts snake_case to Title Case', () => {
    expect(toTitle('generate_content')).toBe('Generate Content');
  });

  it('handles YouTube acronym', () => {
    expect(toTitle('fetch_youtube_analytics')).toBe('Fetch YouTube Analytics');
  });

  it('handles TikTok acronym', () => {
    expect(toTitle('tiktok_upload')).toBe('TikTok Upload');
  });

  it('handles MCP acronym', () => {
    expect(toTitle('get_mcp_usage')).toBe('Get MCP Usage');
  });

  it('handles URL acronym', () => {
    expect(toTitle('extract_url_content')).toBe('Extract URL Content');
  });

  it('handles API acronym', () => {
    expect(toTitle('api_status')).toBe('API Status');
  });

  it('handles single word', () => {
    expect(toTitle('search')).toBe('Search');
  });
});

describe('buildAnnotationsMap', () => {
  const annotations = buildAnnotationsMap();

  it('has annotations for every tool in TOOL_SCOPES', () => {
    const toolNames = Object.keys(TOOL_SCOPES);
    expect(toolNames.length).toBeGreaterThan(0);

    for (const toolName of toolNames) {
      expect(annotations.has(toolName)).toBe(true);
    }
  });

  it('does not have annotations for non-existent tools', () => {
    expect(annotations.has('nonexistent_tool')).toBe(false);
  });

  it('generates titles for all tools', () => {
    for (const [, ann] of annotations) {
      expect(ann.title).toBeTruthy();
      expect(typeof ann.title).toBe('string');
      // Title should not contain underscores
      expect(ann.title).not.toContain('_');
    }
  });

  // ── Scope-based defaults ────────────────────────────────────────

  it('marks mcp:read tools as readOnlyHint=true', () => {
    const readTools = Object.entries(TOOL_SCOPES)
      .filter(([, scope]) => scope === 'mcp:read')
      .map(([name]) => name);

    // extract_brand sits in mcp:read for access, but it also starts a job that
    // overwrites the stored rendered brand, so its override declares a write.
    const WRITES_DESPITE_READ_SCOPE = new Set(['extract_brand']);
    for (const toolName of readTools.filter(name => !WRITES_DESPITE_READ_SCOPE.has(name))) {
      const ann = annotations.get(toolName)!;
      expect(ann.readOnlyHint).toBe(true);
    }
  });

  it('marks mcp:analytics tools as readOnlyHint=true by default', () => {
    // fetch_youtube_analytics is mcp:analytics and should be read-only
    const ann = annotations.get('fetch_youtube_analytics')!;
    expect(ann.readOnlyHint).toBe(true);
    expect(ann.destructiveHint).toBe(false);
  });

  it('marks additive mcp:write tools as writable but not destructive by default', () => {
    const ann = annotations.get('generate_content')!;
    expect(ann.readOnlyHint).toBe(false);
    expect(ann.destructiveHint).toBe(false);
  });

  it('marks mcp:distribute tools as openWorldHint=true and destructiveHint=true', () => {
    const ann = annotations.get('schedule_post')!;
    expect(ann.openWorldHint).toBe(true);
    expect(ann.destructiveHint).toBe(true);
  });

  // Public comments/replies are irreversible sends on a third-party platform;
  // OpenAI plugin review requires destructiveHint=true for those.
  it('marks public comment sends as destructive', () => {
    expect(annotations.get('post_comment')!.destructiveHint).toBe(true);
    expect(annotations.get('reply_to_comment')!.destructiveHint).toBe(true);
  });

  it('marks upload_media as open-world (it fetches caller-supplied URLs)', () => {
    expect(annotations.get('upload_media')!.openWorldHint).toBe(true);
  });

  // OpenAI plugin guidelines: openWorldHint=true for "public or open-ended
  // entities, including read-only web search and arbitrary destinations";
  // readOnlyHint=false when a tool starts stateful jobs; destructiveHint=true
  // for overwriting. Tools bounded to the user's own workspace stay closed-world.
  it('labels external, persistent and preview-only tools the way directory review expects', () => {
    const hints = (name: string) => {
      const a = annotations.get(name)!;
      return [a.readOnlyHint, a.destructiveHint, a.openWorldHint];
    };
    expect(hints('fetch_trends')).toEqual([true, false, true]);
    expect(hints('plan_content_week')[2]).toBe(true);
    expect(buildAnnotationsMap('openai-review').get('plan_content_week')!.openWorldHint).toBe(
      false
    );
    expect(hints('render_hyperframes')[2]).toBe(true);
    expect(hints('render_template_video')[2]).toBe(true);
    expect(hints('render_demo_video')[2]).toBe(true);
    expect(hints('create_autopilot_config')).toEqual([false, true, true]);
    expect(hints('update_autopilot_config')).toEqual([false, true, true]);
    expect(hints('extract_brand')).toEqual([false, true, true]);
    expect(hints('run_skill')).toEqual([true, false, false]);
    // Generation submits jobs to an independently controlled media provider.
    expect(hints('generate_image')).toEqual([false, false, true]);
    expect(hints('generate_video')).toEqual([false, false, true]);
    expect(hints('fetch_youtube_analytics')[2]).toBe(false);
  });

  it('marks autopilot updates as destructive overrides', () => {
    const ann = annotations.get('update_autopilot_config')!;
    expect(ann.destructiveHint).toBe(true);
  });

  // ── Per-tool overrides ──────────────────────────────────────────

  it('marks delete_comment as destructiveHint=true', () => {
    const ann = annotations.get('delete_comment')!;
    expect(ann.destructiveHint).toBe(true);
  });

  it('marks moderate_comment as destructiveHint=true', () => {
    const ann = annotations.get('moderate_comment')!;
    expect(ann.destructiveHint).toBe(true);
  });

  it('marks list_comments as readOnlyHint=true (overrides mcp:comments default)', () => {
    const ann = annotations.get('list_comments')!;
    expect(ann.readOnlyHint).toBe(true);
    expect(ann.destructiveHint).toBe(false);
  });

  it('marks list_autopilot_configs as readOnlyHint=true', () => {
    const ann = annotations.get('list_autopilot_configs')!;
    expect(ann.readOnlyHint).toBe(true);
  });

  it('marks get_autopilot_status as readOnlyHint=true', () => {
    const ann = annotations.get('get_autopilot_status')!;
    expect(ann.readOnlyHint).toBe(true);
  });

  it('marks refresh_platform_analytics as NOT readOnly (triggers data refresh)', () => {
    const ann = annotations.get('refresh_platform_analytics')!;
    expect(ann.readOnlyHint).toBe(false);
    expect(ann.idempotentHint).toBe(true);
  });

  it('marks save_brand_profile as idempotent', () => {
    const ann = annotations.get('save_brand_profile')!;
    expect(ann.idempotentHint).toBe(true);
    expect(ann.destructiveHint).toBe(true);
  });

  it('marks a connection link as non-destructive even though it uses distribute scope', () => {
    const ann = annotations.get('start_platform_connection')!;
    expect(ann.destructiveHint).toBe(false);
    expect(ann.openWorldHint).toBe(true);
  });

  it('marks extract_url_content as openWorld', () => {
    const ann = annotations.get('extract_url_content')!;
    expect(ann.openWorldHint).toBe(true);
  });

  // ── No tool has invalid values ──────────────────────────────────

  it('all annotations have boolean hint values', () => {
    for (const [, ann] of annotations) {
      expect(typeof ann.readOnlyHint).toBe('boolean');
      expect(typeof ann.destructiveHint).toBe('boolean');
      expect(typeof ann.idempotentHint).toBe('boolean');
      expect(typeof ann.openWorldHint).toBe('boolean');
    }
  });

  it('no read-only tool is also marked destructive', () => {
    for (const [toolName, ann] of annotations) {
      if (ann.readOnlyHint) {
        expect(ann.destructiveHint).toBe(false);
      }
    }
  });
});

describe('buildToolSecuritySchemes', () => {
  it('builds an OAuth security scheme from TOOL_SCOPES', () => {
    expect(buildToolSecuritySchemes('schedule_post')).toEqual([
      { type: 'oauth2', scopes: ['mcp:distribute'] },
    ]);
  });

  it('uses an empty scope list for SCOPE_EXEMPT_TOOLS', () => {
    expect(buildToolSecuritySchemes('get_account_status')).toEqual([
      { type: 'oauth2', scopes: [] },
    ]);
  });

  it('returns no schemes for unknown tools', () => {
    expect(buildToolSecuritySchemes('not_a_real_tool')).toEqual([]);
  });
});

// ── End-to-end: every REGISTERED tool actually carries annotations ──
//
// buildAnnotationsMap()/buildToolSecuritySchemes() are pure and only prove
// the derivation logic is sound. This block proves the wiring: a real
// McpServer, run through the production registerAllTools() (which calls
// applyAnnotations() internally — see register-tools.ts), ends up with a
// `annotations` object carrying all four MCP hints on every tool the server
// exposes.
describe('applyAnnotations wiring (real McpServer, real registerAllTools)', () => {
  it('closes planning only on openai-review while trends remain open-world', () => {
    for (const profile of ['full', 'anthropic-directory', 'openai-review'] as const) {
      const profileServer = new McpServer({ name: 'profile-annotations-test', version: '0.0.0' });
      registerAllTools(profileServer, { skipApps: true, toolProfile: profile });
      const tools = (
        profileServer as unknown as {
          _registeredTools: Record<string, { annotations: { openWorldHint: boolean } }>;
        }
      )._registeredTools;
      expect(tools.plan_content_week.annotations.openWorldHint).toBe(profile !== 'openai-review');
      expect(tools.fetch_trends.annotations.openWorldHint).toBe(true);
    }
  });

  const server = new McpServer({ name: 'annotations-e2e-test', version: '0.0.0' });
  registerAllTools(server);

  const registeredTools = (
    server as unknown as {
      _registeredTools: Record<string, { annotations?: Record<string, unknown> }>;
    }
  )._registeredTools;
  const toolNames = Object.keys(registeredTools);

  it('registered at least as many tools as TOOL_SCOPES (sanity: wiring actually ran)', () => {
    expect(toolNames.length).toBeGreaterThanOrEqual(
      Object.keys(TOOL_SCOPES).filter(n => !HIDDEN_FAILING_TOOLS.has(n)).length
    );
  });

  it('every registered tool has an annotations object with all four MCP hints', () => {
    const missing: string[] = [];
    const incomplete: string[] = [];
    for (const name of toolNames) {
      const ann = registeredTools[name]?.annotations;
      if (!ann) {
        missing.push(name);
        continue;
      }
      const hasAllHints =
        typeof ann.readOnlyHint === 'boolean' &&
        typeof ann.destructiveHint === 'boolean' &&
        typeof ann.idempotentHint === 'boolean' &&
        typeof ann.openWorldHint === 'boolean';
      if (!hasAllHints) incomplete.push(name);
    }
    expect(missing, `tools with NO annotations object: ${missing.join(', ')}`).toEqual([]);
    expect(
      incomplete,
      `tools with an incomplete annotations object (missing a hint): ${incomplete.join(', ')}`
    ).toEqual([]);
  });

  // Snapshot-style list: any addition/removal here is a deliberate,
  // reviewable diff — it is the ratchet against destructiveHint drift
  // (a tool silently flipping from safe to destructive, or vice versa,
  // with no PR-visible signal).
  it('destructive tool set matches the reviewed snapshot', () => {
    const destructive = toolNames
      .filter(name => registeredTools[name]?.annotations?.destructiveHint === true)
      .sort();
    expect(destructive).toMatchInlineSnapshot(`
      [
        "auto_approve_plan",
        "cancel_async_job",
        "cancel_scheduled_post",
        "create_autopilot_config",
        "delete_autopilot_config",
        "delete_carousel",
        "delete_comment",
        "delete_content_plan",
        "execute_recipe",
        "extract_brand",
        "moderate_comment",
        "post_comment",
        "reply_to_comment",
        "reschedule_post",
        "respond_plan_approval",
        "save_brand_profile",
        "schedule_content_plan",
        "schedule_post",
        "update_autopilot_config",
        "update_content_plan",
        "update_platform_voice",
      ]
    `);
  });
});

describe('logStartupInfo', () => {
  const originalTransport = process.env.MCP_TRANSPORT;
  const originalQuiet = process.env.SN_CLI_QUIET;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalTransport === undefined) delete process.env.MCP_TRANSPORT;
    else process.env.MCP_TRANSPORT = originalTransport;
    if (originalQuiet === undefined) delete process.env.SN_CLI_QUIET;
    else process.env.SN_CLI_QUIET = originalQuiet;
  });

  it('writes to stderr when MCP_TRANSPORT is unset so stdout JSON stays clean', () => {
    delete process.env.MCP_TRANSPORT;
    delete process.env.SN_CLI_QUIET;
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    logStartupInfo('[test] startup');

    expect(infoSpy).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith('[test] startup');
  });

  it('suppresses output when SN_CLI_QUIET=1 even if MCP_TRANSPORT=http', () => {
    process.env.MCP_TRANSPORT = 'http';
    process.env.SN_CLI_QUIET = '1';
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    logStartupInfo('[test] startup');

    expect(infoSpy).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('writes to stdout info only in explicit HTTP mode when not quiet', () => {
    process.env.MCP_TRANSPORT = 'http';
    delete process.env.SN_CLI_QUIET;
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    logStartupInfo('[test] startup');

    expect(infoSpy).toHaveBeenCalledWith('[test] startup');
    expect(errSpy).not.toHaveBeenCalled();
  });
});
