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
