/**
 * Tests for skills MCP tools (list_skills, get_skill, run_skill).
 *
 * list_skills + get_skill route through the mcp-data EF (get-skills / get-skill).
 * callEdgeFunction is globally mocked in test-setup; each test sets its own
 * resolved value. run_skill and preview_skill read the in-process manifest.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerSkillsTools } from './skills.js';
import { callEdgeFunction } from '../lib/edge-function.js';

vi.mock('../lib/edge-function.js');
const mockCallEdge = vi.mocked(callEdgeFunction);

const CATALOG_ROW = {
  slug: 'tiktok-content',
  kind: 'platform',
  platform: 'tiktok',
  model_id: null,
  tier_minimum: 'free',
  frontmatter: { description: 'How to win on TikTok' },
  updated_at: '2026-07-13T00:00:00Z',
  body_chars: 4231,
  locked: false,
};

describe('registerSkillsTools', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    // Default: EF returns nothing → list_skills falls back to the vendored manifest.
    mockCallEdge.mockResolvedValue({ data: null, error: null });
    server = createMockServer();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    registerSkillsTools(server as any);
  });

  it('registers list_skills, get_skill, and run_skill', () => {
    expect(server.getHandler('list_skills')).toBeDefined();
    expect(server.getHandler('get_skill')).toBeDefined();
    expect(server.getHandler('run_skill')).toBeDefined();
  });

  describe('list_skills', () => {
    it('maps live catalogue rows from the get-skills EF action', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: { skills: [CATALOG_ROW] }, error: null });
      const result = await server.getHandler('list_skills')!({ response_format: 'text' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('tiktok-content');
      expect(result.content[0].text).toContain('How to win on TikTok');
      expect(result.content[0].text).toContain('4231 chars');
      expect(result.content[0].text).toContain('get_skill(slug: "tiktok-content")');
      // Merged contract (codex P2): manifest WORKFLOW entries ride along so the
      // documented list_skills → run_skill flow survives the DB path.
      expect(result.content[0].text).toContain('skill-brand-locked-viral-hook-reel');
      expect(result.content[0].text).toContain('GUIDES —');
      expect(result.content[0].text).toContain('WORKFLOWS —');
      expect(result.content[0].text).not.toContain('launch it from the Social Neuron dashboard');
      expect(result.content[0].text).toContain('Get a planning preview with run_skill(skill_id).');
      expect(mockCallEdge.mock.calls[0][0]).toBe('mcp-data');
      expect((mockCallEdge.mock.calls[0][1] as Record<string, unknown>).action).toBe('get-skills');
    });

    it('renders neutral capability guidance for locked rows', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { skills: [{ ...CATALOG_ROW, tier_minimum: 'pro', locked: true }] },
        error: null,
      });
      const result = await server.getHandler('list_skills')!({ response_format: 'text' });
      const text = result.content[0].text;
      expect(text).toContain('not enabled for this account');
      expect(text).not.toMatch(/upgrade/i);
    });

    it('returns the EF rows as a JSON envelope when response_format=json', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: { skills: [CATALOG_ROW] }, error: null });
      const result = await server.getHandler('list_skills')!({ response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      // Merged contract: 1 DB guide + 1 manifest workflow.
      expect(parsed.data.count).toBe(2);
      expect(parsed.data.guides[0].slug).toBe('tiktok-content');
      expect(parsed.data.guides[0].use_with).toBe('get_skill');
      // Plugin directories reject output that names subscription plans;
      // `locked` alone says whether this account can use the skill.
      expect(parsed.data.guides[0]).not.toHaveProperty('tier_minimum');
      expect(parsed.data.guides[0]).toHaveProperty('locked');
      expect(parsed.data.workflows[0].id).toBe('skill-brand-locked-viral-hook-reel');
      expect(parsed.data.workflows[0].use_with).toBe('run_skill');
      expect(parsed.data.workflows[0]).not.toHaveProperty('inspiredBy');
      expect(parsed._meta.version).toBeDefined();
    });

    it('omits creator attribution in fallback JSON output', async () => {
      const result = await server.getHandler('list_skills')!({ response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.skills[0]).not.toHaveProperty('inspiredBy');
    });

    it('falls back to the vendored manifest on EF error', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: 'boom' });
      const result = await server.getHandler('list_skills')!({ response_format: 'text' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('skill-brand-locked-viral-hook-reel');
      expect(result.content[0].text).toContain('Brand-locked viral hook reel');
      expect(result.content[0].text).not.toMatch(/Inspired by/i);
    });

    it('falls back to the vendored manifest when the EF returns no rows', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: { skills: [] }, error: null });
      const result = await server.getHandler('list_skills')!({ response_format: 'text' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('skill-brand-locked-viral-hook-reel');
    });

    it('fallback path still honors the studio filter (manifest-era concept)', async () => {
      // EF empty → fallback; carousel has no manifest entry → empty message.
      const result = await server.getHandler('list_skills')!({ studio: 'carousel' });
      expect(result.content[0].text).toMatch(/No skills match/);
    });
  });

  describe('get_skill', () => {
    const DETAIL = {
      slug: 'tiktok-content',
      kind: 'platform',
      platform: 'tiktok',
      tier_minimum: 'free',
      frontmatter: { description: 'How to win on TikTok' },
      body: '# TikTok Content — Platform Base Skill\n\nAct on this document top-to-bottom.',
      compiled_section: null,
      recipe_slug: null,
      version: 1,
      updated_at: '2026-07-13T00:00:00Z',
      locked: false,
    };

    it('returns the skill body and sends the slug to the get-skill action', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: { skill: DETAIL }, error: null });
      const result = await server.getHandler('get_skill')!({ slug: 'tiktok-content' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('TikTok Content — Platform Base Skill');
      expect(result.content[0].text).toContain('Act on this document top-to-bottom');
      expect(mockCallEdge.mock.calls[0][0]).toBe('mcp-data');
      const body = mockCallEdge.mock.calls[0][1] as Record<string, unknown>;
      expect(body.action).toBe('get-skill');
      expect(body.slug).toBe('tiktok-content');
    });

    it('uses neutral capability guidance for locked skill detail', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { skill: { ...DETAIL, locked: true } },
        error: null,
      });
      const result = await server.getHandler('get_skill')!({ slug: 'tiktok-content' });
      expect(result.content[0].text).toContain('not enabled for this account');
      expect(result.content[0].text).not.toMatch(/plan|upgrade/i);
    });

    it('includes the compiled "what\'s working now" section when present', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { skill: { ...DETAIL, compiled_section: 'Short hooks beat long intros.' } },
        error: null,
      });
      const result = await server.getHandler('get_skill')!({ slug: 'tiktok-content' });
      expect(result.content[0].text).toContain("What's working now");
      expect(result.content[0].text).toContain('Short hooks beat long intros.');
    });

    it('returns a JSON envelope when response_format=json', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: { skill: DETAIL }, error: null });
      const result = await server.getHandler('get_skill')!({
        slug: 'tiktok-content',
        response_format: 'json',
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.slug).toBe('tiktok-content');
      expect(parsed.data.body).toContain('Platform Base Skill');
      expect(parsed.data).not.toHaveProperty('tier_minimum');
      expect(parsed.data).toHaveProperty('locked');
      expect(parsed._meta.version).toBeDefined();
    });

    it('isError when the slug resolves to no skill', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: { skill: null }, error: null });
      const result = await server.getHandler('get_skill')!({ slug: 'nope' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/No skill found/);
    });

    it('isError and surfaces the EF error', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: 'boom' });
      const result = await server.getHandler('get_skill')!({ slug: 'tiktok-content' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('boom');
    });

    it('avoids printing undefined when skill version is omitted', async () => {
      const { version: _omitted, ...withoutVersion } = DETAIL;
      mockCallEdge.mockResolvedValueOnce({ data: { skill: withoutVersion }, error: null });
      const result = await server.getHandler('get_skill')!({ slug: 'tiktok-content' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text as string).not.toMatch(/\b(undefined|NaN)\b/);
    });

    it('renders a single separator when locked, version is omitted, and recipe_slug is present', async () => {
      const { version: _omitted, ...withoutVersion } = DETAIL;
      mockCallEdge.mockResolvedValueOnce({
        data: {
          skill: { ...withoutVersion, locked: true, recipe_slug: 'weekly-reel' },
        },
        error: null,
      });
      const result = await server.getHandler('get_skill')!({ slug: 'tiktok-content' });
      const text = result.content[0].text as string;
      expect(result.isError).toBeFalsy();
      expect(text).toContain('not enabled for this account · recipe: weekly-reel');
      expect(text).not.toContain('·  ·');
      expect(text).not.toMatch(/\b(undefined|NaN)\b/);
    });
  });

  describe('run_skill', () => {
    it('returns isError=true for unknown skill_id', async () => {
      const result = await server.getHandler('run_skill')!({
        skill_id: 'skill-does-not-exist',
        topic: 't',
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/Unknown skill_id/);
    });

    it('returns a structured preview for a valid skill_id', async () => {
      const result = await server.getHandler('run_skill')!({
        skill_id: 'skill-brand-locked-viral-hook-reel',
        topic: 'why we built SN',
        audience: 'first-time founders',
      });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Brand-locked viral hook reel');
      expect(result.content[0].text).toContain('why we built SN');
      expect(result.content[0].text).toContain('socialneuron.com/dashboard/creation');
    });

    it('directs users to manual creation without an auto-launch URL or creator names', async () => {
      const result = await server.getHandler('run_skill')!({
        skill_id: 'skill-brand-locked-viral-hook-reel',
        topic: 'why we built SN',
      });
      const text = result.content[0].text;
      expect(text).toContain('Planning preview only: nothing was generated or charged');
      expect(text).not.toContain('?skill=');
      expect(text).toContain('https://socialneuron.com/dashboard/creation');
      expect(text).toContain('generate_content');
      expect(text).toContain('create_carousel');
      expect(text).not.toContain('runs in the Social Neuron app');
      expect(text).not.toContain('Open it there');
      expect(text).not.toMatch(/future release/i);
      expect(text).not.toMatch(/Inspired by/i);

      const jsonResult = await server.getHandler('run_skill')!({
        skill_id: 'skill-brand-locked-viral-hook-reel',
        topic: 'why we built SN',
        response_format: 'json',
      });
      const data = JSON.parse(jsonResult.content[0].text).data;
      expect(data).not.toHaveProperty('runUrl');
      expect(data.creationStudioUrl).toBe('https://socialneuron.com/dashboard/creation');
      expect(data.note).toContain('Planning preview only: nothing was generated or charged');
      expect(data.note).not.toContain('?skill=');
      expect(data.note).toContain('generate_content');
      expect(data.note).not.toContain('runs in the Social Neuron app');
      expect(data.skill).not.toHaveProperty('inspiredBy');
    });

    it('returns a JSON envelope when response_format=json', async () => {
      const result = await server.getHandler('run_skill')!({
        skill_id: 'skill-brand-locked-viral-hook-reel',
        topic: 't',
        response_format: 'json',
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.status).toBe('preview');
      expect(parsed.data.skill.id).toBe('skill-brand-locked-viral-hook-reel');
      expect(parsed._meta.version).toBeDefined();
    });
  });
});

describe('preview_skill', () => {
  it('only echoes inputs and reads the local manifest, without generation or brand lookup', async () => {
    vi.clearAllMocks();
    const server = createMockServer();
    registerSkillsTools(
      server as unknown as Parameters<typeof registerSkillsTools>[0],
      'openai-review'
    );
    const args = {
      skill_id: 'skill-brand-locked-viral-hook-reel',
      topic: 'review topic',
      response_format: 'json',
    };
    const result = await server.getHandler('preview_skill')!(args);
    const data = JSON.parse(result.content[0].text).data;
    expect(data.status).toBe('preview');
    expect(data.inputs).toEqual({ topic: 'review topic' });
    expect(data).not.toHaveProperty('runUrl');
    expect(data.creationStudioUrl).toBe('https://socialneuron.com/dashboard/creation');
    expect(mockCallEdge).not.toHaveBeenCalled();
    const text = await server.getHandler('preview_skill')!({ ...args, response_format: 'text' });
    expect(text.content[0].text).not.toContain('auto-drafted');
    expect(text.content[0].text).toContain('no drafting performed');
  });
  it('directs review clients to the honest alias in live workflow discovery', async () => {
    const server = createMockServer();
    registerSkillsTools(
      server as unknown as Parameters<typeof registerSkillsTools>[0],
      'openai-review'
    );
    mockCallEdge.mockResolvedValueOnce({ data: { skills: [CATALOG_ROW] }, error: null });
    const result = await server.getHandler('list_skills')!({ response_format: 'json' });
    const data = JSON.parse(result.content[0].text).data;
    expect(data.workflows[0].use_with).toBe('preview_skill');
  });
});
