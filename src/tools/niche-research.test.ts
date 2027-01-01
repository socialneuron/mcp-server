import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockServer } from '../test-setup.js';
import {
  registerNicheResearchTools,
  withheldNotice,
  withholdRefusedRecords,
} from './niche-research.js';
import { callEdgeFunction } from '../lib/edge-function.js';
vi.mock('../lib/edge-function.js');
vi.mock('../lib/supabase.js');
import { resolveProjectStrict } from '../lib/supabase.js';
beforeEach(() => {
  vi.mocked(resolveProjectStrict).mockResolvedValue({ projectId: 'test-project-id' });
});
const legacy = {
  id: 'source-1',
  source_platform: 'instagram',
  source_url: 'https://example.com/source',
  creator_name: 'Fixture',
  hook_text: 'Invented opening',
  hook_type: 'curiosity-gap',
  story_type: 'tutorial',
  visual_pattern: 'talking_head',
  emotional_triggers: ['curiosity'],
  content_structure: { pattern: 'hook_problem_solution' },
  metrics: { views: 12 },
  velocity_vph: 0,
  qa_score: 0.7,
  is_viral: false,
  ai_analysis: { pacing_logic: [{ time_sec: 3, event: 'invented scene' }] },
  replication_prompt:
    'Retain everything else. Reveal at the same pacing timestamps as the original.',
  scanned_at: '2026-10-13T00:00:00Z',
};
describe.each(['find_winning_content', 'get_niche_inspiration'])('%s evidence', toolName => {
  let server: ReturnType<typeof createMockServer>;
  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerNicheResearchTools(server as any);
    vi.mocked(callEdgeFunction).mockResolvedValue({
      data: { winners: [legacy], filters: { days: 30 } },
      error: null,
    } as never);
  });
  it.each(['text', 'json'])(
    'qualifies historic caption-derived analysis in %s',
    async response_format => {
      const result = await server.getHandler(toolName)({
        days: 30,
        limit: 10,
        min_qa_score: 0.5,
        response_format,
      });
      const text = result.content[0].text;
      expect(text).toContain('not verified video observations');
      expect(text).toContain('QA score does not establish high performance');
      expect(text).not.toContain('same pacing timestamps');
      expect(text).toContain('[NEW_TOPIC]');
      expect(legacy.replication_prompt).toContain('same pacing timestamps');
      if (response_format === 'json') {
        const data = JSON.parse(text).data;
        expect(data.winners[0].metrics.views).toBe(12);
        expect(data.winners[0].evidence_limitations).toBeTruthy();
      }
    }
  );
  it('empty results retain evidence limits without inventing winners', async () => {
    vi.mocked(callEdgeFunction).mockResolvedValue({
      data: { winners: [], filters: {} },
      error: null,
    } as never);
    const result = await server.getHandler(toolName)({
      days: 30,
      limit: 10,
      min_qa_score: 0.5,
    });
    const data = JSON.parse(result.content[0].text).data;
    expect(data.winners).toEqual([]);
    expect(data.count).toBe(0);
    expect(data.evidence_limitations).toBeTruthy();
  });
});

describe('withholdRefusedRecords', () => {
  // A link the output scan refuses: an email address inside the URL.
  const REFUSED_LINK = 'https://news.example.invalid/story?contact=owner@example.invalid';
  const good = (id: string) => ({
    id,
    source_url: `https://www.youtube.com/watch?v=${id}`,
    title: `Title ${id}`,
    hook_text: 'A plain hook',
  });

  it('keeps safe records and counts the refused ones', () => {
    const bad = { id: 'bad-1', source_url: REFUSED_LINK, title: 'Secret title', hook_text: 'x' };
    const { kept, withheld } = withholdRefusedRecords([good('a'), bad, good('b')]);
    expect(kept.map(r => r.id)).toEqual(['a', 'b']);
    expect(withheld).toBe(1);
  });

  it('finds a refused value nested in an object or an array', () => {
    const nested = { ...good('n'), ai_analysis: { notes: ['fine', `see ${REFUSED_LINK}`] } };
    expect(withholdRefusedRecords([nested])).toEqual({ kept: [], withheld: 1 });
  });

  it('keeps everything when nothing is refused', () => {
    const records = [good('a'), good('b')];
    expect(withholdRefusedRecords(records)).toEqual({ kept: records, withheld: 0 });
  });

  it('withholds a record whose number reads as personal data, as the output scan would', () => {
    // The output scan cannot redact a number, so it refuses the whole result.
    const phoneLike = { ...good('p'), metrics: { views: 4155550199 } };
    const ordinary = { ...good('o'), metrics: { views: 750093, likes: 12 } };
    const { kept, withheld } = withholdRefusedRecords([phoneLike, ordinary]);
    expect(kept).toEqual([ordinary]);
    expect(withheld).toBe(1);
  });

  it('checks the normalized text, as the output scan does', () => {
    // Fullwidth digits and dashes only read as a match after normalization.
    const fullwidth = '１２３－４５－６７８９';
    const disguised = { ...good('d'), source_url: `https://news.example.invalid/id/${fullwidth}` };
    expect(withholdRefusedRecords([disguised])).toEqual({ kept: [], withheld: 1 });
  });
});

describe('withheldNotice', () => {
  it('is empty when nothing was withheld and otherwise states only the count', () => {
    expect(withheldNotice(0)).toBe('');
    expect(withheldNotice(1)).toBe(
      '1 stored record was withheld by the safety check on returned data. Any records shown are unaffected.'
    );
    expect(withheldNotice(3)).toContain('3 stored records were withheld');
  });
});

describe('get_niche_inspiration: one refused record does not blank the call', () => {
  const REFUSED_LINK = 'https://news.example.invalid/story?contact=owner@example.invalid';
  const winner = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    source_platform: 'youtube',
    source_url: `https://www.youtube.com/watch?v=${id}`,
    creator_name: 'Creator',
    title: `Title ${id}`,
    hook_text: 'A plain hook',
    hook_type: 'question',
    story_type: 'list',
    visual_pattern: null,
    emotional_triggers: null,
    content_structure: null,
    metrics: null,
    velocity_vph: null,
    qa_score: 0.9,
    is_viral: false,
    ai_analysis: null,
    replication_prompt: null,
    scanned_at: '2026-11-13T00:00:00Z',
    ...overrides,
  });

  it.each(['text', 'json'] as const)(
    'returns the safe records and only a count for the withheld one (%s)',
    async format => {
      const server = createMockServer();
      registerNicheResearchTools(server as never);
      vi.mocked(callEdgeFunction).mockResolvedValue({
        data: {
          success: true,
          winners: [
            winner('keep1'),
            winner('WITHHELD_ID', {
              source_url: REFUSED_LINK,
              title: 'WITHHELD_TITLE',
              creator_name: 'WITHHELD_CREATOR',
              hook_text: 'WITHHELD_HOOK',
            }),
            winner('keep2'),
          ],
          filters: {},
          count: 3,
        },
        error: null,
      });
      const handler = server.getHandler('get_niche_inspiration')!;
      const result = await handler({ response_format: format });
      expect(result.isError).toBeFalsy();
      const text = result.content[0].text as string;
      expect(text).toContain('keep1');
      expect(text).toContain('keep2');
      expect(text).toContain('1 stored record was withheld');
      for (const leak of [
        'WITHHELD_ID',
        'WITHHELD_TITLE',
        'WITHHELD_CREATOR',
        'WITHHELD_HOOK',
        'news.example.invalid',
        'owner@',
      ]) {
        expect(text).not.toContain(leak);
      }
    }
  );

  it('avoids printing undefined when sparse winner rows omit source_platform or qa_score', async () => {
    const server = createMockServer();
    registerNicheResearchTools(server as never);
    vi.mocked(callEdgeFunction).mockResolvedValueOnce({
      data: {
        success: true,
        winners: [
          {
            id: 'sparse-1',
            title: 'Winning short',
            is_viral: false,
            scanned_at: '2026-11-13T00:00:00Z',
          },
        ],
        filters: {},
        count: 1,
      },
      error: null,
    });
    const result = await server.getHandler('get_niche_inspiration')!({ response_format: 'text' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text as string).not.toMatch(/\b(undefined|NaN)\b/);
  });
});
