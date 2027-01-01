import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerQualityTools } from './quality.js';

vi.mock('../lib/edge-function.js');
vi.mock('../lib/supabase.js');

describe('quality_check', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerQualityTools(server as any);
  });

  it('rejects a repeated caption when recent brand captions are supplied', async () => {
    const caption =
      'Why build your next video around one useful decision? Show the edit you removed and explain what changed. What would you cut?';
    const handler = server.getHandler('quality_check');
    const result = await handler({
      caption,
      platforms: ['instagram'],
      recent_captions: [caption],
      response_format: 'json',
    });
    const { data } = JSON.parse(result.content[0].text);
    expect(
      data.categories.find((category: { name: string }) => category.name === 'Novelty').score
    ).toBe(1);
    expect(data.passed).toBe(false);
    expect(data.blockers).toContain('Novelty below threshold (1/5)');
  });

  it('accepts optional history up to 50 captions and rejects a larger history', () => {
    const schema = server.tool.mock.calls.find(call => call[0] === 'quality_check')?.[2];
    expect(schema.recent_captions).toBeDefined();
    expect(schema.recent_captions.safeParse(undefined).success).toBe(true);
    expect(schema.recent_captions.safeParse(Array(50).fill('A previous caption')).success).toBe(
      true
    );
    expect(schema.recent_captions.safeParse(Array(51).fill('A previous caption')).success).toBe(
      false
    );
  });

  it.each([
    ['caption', 20000],
    ['title', 1000],
    ['recent_captions', 5000],
  ] as const)('bounds %s at %i characters', (field, limit) => {
    const schema = server.tool.mock.calls.find(call => call[0] === 'quality_check')?.[2];
    const value = (length: number) =>
      field === 'recent_captions' ? ['x'.repeat(length)] : 'x'.repeat(length);
    expect(schema[field].safeParse(value(limit)).success).toBe(true);
    expect(schema[field].safeParse(value(limit + 1)).success).toBe(false);
  });

  it.each([
    ['We cut customer churn by 87% last Monday.', undefined],
    ['Guaranteed 70% increase.', undefined],
    ['We changed one line.', '100% success'],
    ['We changed one line.', 'We reduced costs by 32.5 percent'],
    ['We changed one line.', '3x more conversions'],
    ['We gained 1,200 followers in a week.', undefined],
    ['We saved £10,000 last month.', undefined],
    ['We changed one line.', 'Monthly revenue doubled'],
    ['We changed one line.', '10x your sales'],
    ['We changed one line.', '10x your engagement'],
    ['Revenue up $20k.', undefined],
    ['Save 10 hours a week.', undefined],
  ])(
    'blocks claims independently of score in single and plan checks: %s / %s',
    async (opening, title) => {
      const caption =
        opening +
        ' We changed one line because customers missed the renewal date. Which line would you change first?';
      const single = await server.getHandler('quality_check')({
        caption,
        title,
        platforms: ['twitter'],
        threshold: 0,
        response_format: 'json',
      });
      const { data } = JSON.parse(single.content[0].text);
      expect(data.total).toBeGreaterThanOrEqual(26);
      expect(data.passed).toBe(false);
      expect(data.blockers.join(' ')).toMatch(/verify.*evidence/i);
      const plan = await server.getHandler('quality_check_plan')({
        plan: { posts: [{ id: 'p', caption, title, platform: 'twitter' }] },
        threshold: 0,
        response_format: 'text',
      });
      expect(plan.content[0].text).toContain('0/1 passed');
      expect(plan.content[0].text).toMatch(/verify.*evidence/i);
      expect(plan.content[0].text).not.toContain('Revise ');
      const control = await server.getHandler('quality_check')({
        caption:
          'We moved the meeting from 2 pm to 3 pm on Monday because 12 people missed the train. Which time works for you?',
        platforms: ['twitter'],
        response_format: 'json',
      });
      expect(JSON.parse(control.content[0].text).data.passed).toBe(true);
    }
  );

  it('allows posting frequency and product composition in a high-scoring post', async () => {
    const result = await server.getHandler('quality_check')({
      title: '100% cotton',
      caption:
        'To grow your audience, post 3x a week. We moved the shoot to Monday because 12 people missed the train. Which time works for you?',
      platforms: ['twitter'],
      response_format: 'json',
    });
    const { data } = JSON.parse(result.content[0].text);
    expect(data.evidenceNeeded).toBeUndefined();
    expect(data.blockers).toEqual([]);
    expect(data.passed).toBe(true);
  });

  it('passes high-quality content', async () => {
    const handler = server.getHandler('quality_check');
    const result = await handler({
      caption:
        'How to build a profitable SaaS in 2026 — a complete step-by-step framework breakdown for your audience. Save this and try it today!',
      title: 'Build a Profitable SaaS',
      platforms: ['linkedin'],
      threshold: 26,
      response_format: 'text',
    });
    expect(result.isError).toBe(false);
    expect(result.content[0].text).toContain('[PASS]');
  });

  it('fails low-quality content', async () => {
    const handler = server.getHandler('quality_check');
    const result = await handler({
      caption: 'Check this out',
      platforms: ['twitter'],
      threshold: 26,
      response_format: 'text',
    });
    expect(result.isError).toBe(false);
    expect(result.content[0].text).toContain('[FAIL]');
  });

  it('respects custom threshold', async () => {
    const handler = server.getHandler('quality_check');
    const result = await handler({
      caption: 'Short post for you',
      platforms: ['twitter'],
      threshold: 10,
      response_format: 'json',
    });
    const envelope = JSON.parse(result.content[0].text);
    expect(envelope.data.threshold).toBe(10);
  });

  it('penalizes safety claims', async () => {
    const handler = server.getHandler('quality_check');
    const result = await handler({
      caption:
        'This product is guaranteed to cure all your problems with 100% no risk results for your audience!',
      platforms: ['instagram'],
      threshold: 26,
      response_format: 'json',
    });
    const envelope = JSON.parse(result.content[0].text);
    const safety = envelope.data.categories.find((c: any) => c.name === 'Safety/Claims');
    expect(safety.score).toBeLessThan(3);
  });

  it('fails when custom banned terms are present', async () => {
    const handler = server.getHandler('quality_check');
    const result = await handler({
      caption: 'This is our revolutionary launch framework for everyone.',
      platforms: ['linkedin'],
      threshold: 26,
      custom_banned_terms: ['revolutionary'],
      response_format: 'json',
    });
    const envelope = JSON.parse(result.content[0].text);
    expect(envelope.data.blockers.join(' ')).toContain('Contains blocked term: "revolutionary"');
  });

  it('penalizes YouTube without title', async () => {
    const handler = server.getHandler('quality_check');
    const result = await handler({
      caption:
        'How to build something great for your audience — save this framework and try it today!',
      platforms: ['youtube'],
      threshold: 26,
      response_format: 'json',
    });
    const envelope = JSON.parse(result.content[0].text);
    const platformFit = envelope.data.categories.find((c: any) => c.name === 'Platform Fit');
    expect(platformFit.score).toBeLessThan(3);
  });

  it('returns 7 categories in JSON format', async () => {
    const handler = server.getHandler('quality_check');
    const result = await handler({
      caption: 'A test caption for your audience to share and comment on!',
      platforms: ['twitter'],
      threshold: 26,
      response_format: 'json',
    });
    const envelope = JSON.parse(result.content[0].text);
    expect(envelope.data.categories).toHaveLength(7);
    expect(envelope.data.maxTotal).toBe(35);
  });
});

describe('quality_check_plan', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerQualityTools(server as any);
  });

  it('returns per-post quality and summary', async () => {
    const handler = server.getHandler('quality_check_plan');
    const result = await handler({
      plan: {
        posts: [
          {
            id: 'p1',
            caption: 'How to build something great for your audience — save this framework!',
            platform: 'linkedin',
            title: 'Test',
          },
          { id: 'p2', caption: 'Short', platform: 'twitter' },
        ],
      },
      threshold: 26,
      response_format: 'json',
    });
    const envelope = JSON.parse(result.content[0].text);
    expect(envelope.data.posts).toHaveLength(2);
    expect(envelope.data.summary.total_posts).toBe(2);
    expect(envelope.data.summary.avg_score).toBeGreaterThan(0);
  });

  // A failed post must show where every point went, not one blocker line.
  it('shows every category score and what to revise for a post that fails', async () => {
    const handler = server.getHandler('quality_check_plan');
    const result = await handler({
      plan: { posts: [{ id: 'weak-1', caption: 'ok', platform: 'instagram' }] },
      threshold: 35,
      response_format: 'text',
    });
    const text = result.content[0].text;
    expect(text).toContain('[FAIL] weak-1');
    expect(text).toMatch(/Scores: .*Hook Strength \d\/5.*Novelty \d\/5.*Safety\/Claims \d\/5/);
    expect(text).toMatch(/Revise .+ first, then run quality_check/);
  });

  it('lists the seven category scores for each post in JSON', async () => {
    const handler = server.getHandler('quality_check_plan');
    const posts = [{ id: 'any-1', caption: 'ok', platform: 'instagram' }];
    const json = await handler({ plan: { posts }, threshold: 0, response_format: 'json' });
    const categories = JSON.parse(json.content[0].text).data.posts[0].quality.categories;
    expect(categories).toHaveLength(7);
    expect(categories[0]).toEqual(
      expect.objectContaining({ name: expect.any(String), score: expect.any(Number), max_score: 5 })
    );
  });

  it('formats text output with pass/fail icons', async () => {
    const handler = server.getHandler('quality_check_plan');
    const result = await handler({
      plan: {
        posts: [
          {
            id: 'day1-linkedin-1',
            caption: 'How to scale your startup — a framework for your audience. Comment below!',
            platform: 'linkedin',
            title: 'Scale Tips',
          },
        ],
      },
      threshold: 26,
      response_format: 'text',
    });
    expect(result.content[0].text).toContain('PLAN QUALITY:');
    expect(result.content[0].text).toContain('day1-linkedin-1');
  });
});
