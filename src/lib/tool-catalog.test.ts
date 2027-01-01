import { describe, it, expect } from 'vitest';
import {
  TOOL_CATALOG,
  getToolsByModule,
  getToolsByScope,
  searchTools,
  getModules,
  getToolSummaries,
} from './tool-catalog.js';
import { TOOL_SCOPES } from '../auth/scopes.js';
import { HIDDEN_FAILING_TOOLS } from './tool-profile.js';

describe('tool-catalog', () => {
  it('has entries for all tools in TOOL_SCOPES', () => {
    const catalogNames = new Set(TOOL_CATALOG.map(t => t.name));
    for (const name of Object.keys(TOOL_SCOPES)) {
      expect(catalogNames.has(name), `Missing catalog entry for ${name}`).toBe(true);
    }
  });

  it('every catalog entry has a matching TOOL_SCOPES entry', () => {
    for (const tool of TOOL_CATALOG) {
      expect(TOOL_SCOPES[tool.name], `${tool.name} not in TOOL_SCOPES`).toBeDefined();
    }
  });

  it('every catalog entry scope matches TOOL_SCOPES', () => {
    for (const tool of TOOL_CATALOG) {
      expect(tool.scope).toBe(TOOL_SCOPES[tool.name]);
    }
  });

  it('getToolsByModule returns correct tools', () => {
    const ideation = getToolsByModule('ideation');
    expect(ideation.length).toBeGreaterThanOrEqual(2);
    expect(ideation.every(t => t.module === 'ideation')).toBe(true);
  });

  it('getToolsByModule returns empty for unknown module', () => {
    expect(getToolsByModule('nonexistent')).toEqual([]);
  });

  it('getToolsByScope returns tools for mcp:read', () => {
    const readTools = getToolsByScope('mcp:read');
    expect(readTools.length).toBeGreaterThan(0);
    expect(readTools.every(t => t.scope === 'mcp:read')).toBe(true);
  });

  it('searchTools finds by name', () => {
    const results = searchTools('brand');
    expect(results.length).toBeGreaterThanOrEqual(2);
    expect(results.some(t => t.name.includes('brand'))).toBe(true);
  });

  it('searchTools finds by description', () => {
    const results = searchTools('schedule');
    expect(results.length).toBeGreaterThanOrEqual(1);
  });

  it('searchTools is case-insensitive', () => {
    const lower = searchTools('brand');
    const upper = searchTools('BRAND');
    expect(lower).toEqual(upper);
  });

  it('searchTools returns ranked results for a natural-language query (#2608)', () => {
    // Previously a literal whole-string substring match → 0 results.
    const results = searchTools('make a week of instagram content and schedule it');
    expect(results.length).toBeGreaterThan(0);
    // Assert RANK, not mere presence. The old assertion ("some result mentions
    // schedul") stayed green with the relevant tool at position 34, so a
    // ranking regression could not fail this test.
    const top5 = results.slice(0, 5).map(t => t.name);
    expect(top5).toContain('schedule_content_plan');
  });

  it('searchTools caps the tokenized path so discovery stays cheap (#2608)', () => {
    const results = searchTools('make a week of instagram content and schedule it');
    expect(results.length).toBeLessThanOrEqual(25);
  });

  it('searchTools does not return one arbitrary tool for a bare question (#2608)', () => {
    // 'what' used to survive tokenization and matched exactly one description,
    // so the opening question an agent asks returned a single misleading tool.
    const results = searchTools('what can you do');
    expect(results.length).not.toBe(1);
  });

  it('searchTools ranks week/day vocabulary, not treated as stopwords (#2608)', () => {
    const results = searchTools('plan my content for the week');
    expect(results.slice(0, 5).map(t => t.name)).toContain('plan_content_week');
  });

  it('searchTools single-word query still matches (schedule)', () => {
    const results = searchTools('schedule');
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some(t => t.name.includes('schedule'))).toBe(true);
  });

  it('searchTools returns [] for an empty or whitespace query', () => {
    expect(searchTools('')).toEqual([]);
    expect(searchTools('   ')).toEqual([]);
  });

  it('searchTools ranks a name match above a description-only match', () => {
    const results = searchTools('brand');
    // every returned tool must match the term somewhere
    expect(
      results.every(t => t.name.includes('brand') || t.description.toLowerCase().includes('brand'))
    ).toBe(true);
    // a tool with "brand" in its name should sort ahead of any description-only match
    const firstNameMatch = results.findIndex(t => t.name.includes('brand'));
    expect(firstNameMatch).toBe(0);
  });

  it('searchTools ranks an exact tool name above substring matches', () => {
    const results = searchTools('schedule_post');
    expect(results[0]?.name).toBe('schedule_post');
    const exactIdx = results.findIndex(t => t.name === 'schedule_post');
    const subIdx = results.findIndex(t => t.name === 'reschedule_post');
    expect(exactIdx).toBeGreaterThanOrEqual(0);
    if (subIdx >= 0) expect(exactIdx).toBeLessThan(subIdx);
  });

  it('searchTools routes bare capability questions to account status and search_tools within candidates', () => {
    const full = searchTools('What can you do?').map(t => t.name);
    expect(full).toEqual(['get_account_status', 'search_tools']);
    const subset = TOOL_CATALOG.filter(t => t.name === 'get_account_status');
    expect(searchTools('what can i do', subset).map(t => t.name)).toEqual(['get_account_status']);
  });

  it('searchTools filters candidates before capping', () => {
    const writeOnly = TOOL_CATALOG.filter(t => t.scope === 'mcp:write');
    const results = searchTools('post content schedule create generate', writeOnly);
    expect(results.length).toBeGreaterThan(0);
    expect(results.every(t => t.scope === 'mcp:write')).toBe(true);
  });

  it('getModules returns unique module names', () => {
    const modules = getModules();
    expect(modules.length).toBeGreaterThanOrEqual(15);
    expect(new Set(modules).size).toBe(modules.length);
  });

  it('getToolSummaries returns name + description only', () => {
    const summaries = getToolSummaries();
    expect(summaries.length).toBe(TOOL_CATALOG.length);
    for (const s of summaries) {
      expect(Object.keys(s).sort()).toEqual(['description', 'name']);
    }
  });
});

describe('searchTools hardening regressions', () => {
  it.each(['constructor', 'constructors', '__proto__', 'toString', 'post constructor'])(
    'does not throw on prototype-key query %j',
    query => {
      const results = searchTools(query);
      expect(Array.isArray(results)).toBe(true);
    }
  );

  it.each([
    'cancel_async_job',
    'cancel_scheduled_post',
    'delete_carousel',
    'delete_comment',
    'delete_content_plan',
    'delete_autopilot_config',
    'reschedule_post',
  ])('ranks punctuated destructive tool name %s? first', name => {
    const results = searchTools(`${name}?`);
    expect(results[0]?.name).toBe(name);
  });

  it('ranks cancel_async_job ahead of generate_video for "cancel video"', () => {
    const names = searchTools('cancel video').map(t => t.name);
    expect(names[0]).toBe('cancel_async_job');
  });

  it('returns both schedule_post and reschedule_post for multi-tool lookup', () => {
    const names = searchTools('schedule_post reschedule_post').map(t => t.name);
    expect(names).toContain('schedule_post');
    expect(names).toContain('reschedule_post');
  });

  it('does not let soft destructive verbs hijack generation queries', () => {
    const publicCandidates = TOOL_CATALOG.filter(
      t => !t.internal && !t.hiddenFromPublicCount && !t.localOnly
    );
    expect(searchTools('Remove image background', publicCandidates)[0]?.name).toBe(
      'generate_image'
    );
    expect(searchTools('Remove photo background', publicCandidates)[0]?.name).toBe(
      'generate_image'
    );
    expect(searchTools('Make a stop motion video', publicCandidates)[0]?.name).toBe(
      'generate_video'
    );
    expect(searchTools('Make a stop motion video')[0]?.name).not.toBe('cancel_async_job');
    expect(
      searchTools('Stop motion animation', publicCandidates).map(t => t.name)
    ).not.toContain('cancel_async_job');
  });

  it('keeps genuine soft-verb destructive queries ranking their target first', () => {
    const publicCandidates = TOOL_CATALOG.filter(
      t => !t.internal && !t.hiddenFromPublicCount && !t.localOnly
    );
    expect(searchTools('remove an unwanted carousel', publicCandidates)[0]?.name).toBe(
      'delete_carousel'
    );
    expect(searchTools('stop a queued render', publicCandidates)[0]?.name).toBe(
      'cancel_async_job'
    );
    expect(searchTools('change the time of my Tuesday post', publicCandidates)[0]?.name).toBe(
      'reschedule_post'
    );
  });

  it('returns empty results for a single identifier query when only description mentions exist', () => {
    const readOnly = TOOL_CATALOG.filter(t => t.scope === 'mcp:read');
    expect(readOnly.some(t => t.name === 'open_content_calendar')).toBe(true);
    expect(searchTools('reschedule_post?', readOnly)).toEqual([]);
    expect(searchTools('what is reschedule_post?', readOnly)).toEqual([]);
  });

  it('finds every public non-hidden HTTP tool for "what is <tool_name>?" queries', () => {
    const candidates = TOOL_CATALOG.filter(
      t =>
        !t.internal &&
        !t.hiddenFromPublicCount &&
        !t.localOnly &&
        !HIDDEN_FAILING_TOOLS.has(t.name)
    );
    expect(candidates).toHaveLength(91);
    const misses = candidates
      .filter(tool => searchTools(`what is ${tool.name}?`, candidates)[0]?.name !== tool.name)
      .map(tool => tool.name);
    expect(misses).toEqual([]);
  });

  it('keeps reschedule_post out of top 3 for "change my brand voice"', () => {
    const top3 = searchTools('change my brand voice')
      .slice(0, 3)
      .map(t => t.name);
    expect(top3[0]).toBe('update_platform_voice');
    expect(top3).not.toContain('reschedule_post');
  });

  it('invalidates the index cache when a custom candidate entry is mutated in place', () => {
    const candidate = {
      name: 'custom_widget',
      description: 'alpha token description',
      module: 'custom',
      scope: 'mcp:read',
    };
    expect(searchTools('alpha', [candidate]).map(t => t.name)).toEqual(['custom_widget']);
    candidate.description = 'omega token description';
    expect(searchTools('alpha', [candidate])).toEqual([]);
    expect(searchTools('omega', [candidate]).map(t => t.name)).toEqual(['custom_widget']);
  });

  it('trims leading and trailing punctuation linearly without quadratic regex backtracking', () => {
    expect(searchTools('???cancel_async_job!!!')[0]?.name).toBe('cancel_async_job');
    const adversarial = `a${'!'.repeat(50_000)}a`;
    const start = performance.now();
    const result = searchTools(adversarial);
    const elapsedMs = performance.now() - start;
    expect(result).toEqual([]);
    expect(elapsedMs).toBeLessThan(250);
  });
});
