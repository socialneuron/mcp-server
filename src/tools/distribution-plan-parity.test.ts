import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createMockServer } from '../test-setup.js';
import {
  applyApprovedEdit,
  checkApprovalSnapshot,
  LINKEDIN_LINK_CARD_UNSUPPORTED_TEXT,
  LINKEDIN_VISIBILITY_INVALID_TEXT,
  normalizeLinkedInMetadata,
  SCHEDULE_POST_METADATA_KEYS,
  LOOK_FIRST_NOTE,
  LOOK_FIRST_SENTENCE,
  lookFirstElsewhereText,
  PLAIN_RERUN_REASONS,
  PLAN_CLAIM_KNOWN_REASONS,
  PLAN_SEND_CODES,
  applyLookFirstRule,
  planClaimFeatureAbsent,
  planClaimLookFirst,
  planClaimReasonText,
  planResendRefusalText,
  planSendFailedText,
  SCHEDULED_POST_DIFFERS_FACT,
  SCHEDULED_WITHOUT_ID_TEXT,
  SETTLE_ACCEPTING_VERDICTS,
  SETTLE_REFUSING_VERDICTS,
  scheduledProof,
  SEND_OUTCOME_UNKNOWN_TEXT,
  SETTLE_UNCONFIRMED_NOTE,
  planClaimSlots,
  planSendFailureCode,
  planTiming,
  registerDistributionTools,
} from './distribution.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { getDefaultProjectId } from '../lib/supabase.js';

vi.mock('../lib/ssrf.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/ssrf.js')>('../lib/ssrf.js');
  return {
    ...actual,
    validateUrlForSSRF: vi.fn(async (url: string) =>
      url.includes('blocked.test')
        ? { isValid: false, error: 'URL resolves to a private address' }
        : { isValid: true, sanitizedUrl: url }
    ),
  };
});

const mockCallEdge = vi.mocked(callEdgeFunction);
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const SIGNED = 'https://media.socialneuron.com/owned.jpg?X-Amz-Signature=abc';
const CAPTION = 'A caption with enough real detail to pass the baseline quality checks today.';
const ACCOUNTS: Record<string, string> = {
  Twitter: '22222222-2222-4222-8222-222222222222',
  TikTok: '33333333-3333-4333-8333-333333333333',
  YouTube: '44444444-4444-4444-8444-444444444444',
  Instagram: '55555555-5555-4555-8555-555555555555',
  LinkedIn: '66666666-6666-4666-8666-666666666666',
};

function scheduleBodies(): Array<Record<string, any>> {
  return mockCallEdge.mock.calls.filter(call => call[0] === 'schedule-post').map(call => call[1]);
}

function edgeCalls(fn: string): number {
  return mockCallEdge.mock.calls.filter(call => call[0] === fn).length;
}

describe('schedule_content_plan parity with schedule_post', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDefaultProjectId).mockResolvedValue(PROJECT_ID);
    mockCallEdge.mockImplementation(async (fn: string, body: any) => {
      if (fn === 'mcp-data' && body.action === 'content-safety-settings') {
        return {
          data: { success: true, custom_banned_terms: [], brand_avoid_patterns: [] },
          error: null,
        };
      }
      if (fn === 'mcp-data' && body.action === 'connected-accounts') {
        return {
          data: {
            success: true,
            accounts: Object.entries(ACCOUNTS).map(([platform, id]) => ({
              id,
              platform,
              project_id: PROJECT_ID,
              status: 'active',
            })),
          },
          error: null,
        };
      }
      if (fn === 'upload-to-r2') {
        return body.url.includes('rehost-fails.test')
          ? { data: null, error: 'download failed' }
          : {
              data: {
                success: true,
                url: body.url.endsWith('.mp4') ? SIGNED.replace('.jpg', '.mp4') : SIGNED,
                key: 'owned',
                size: 1,
              },
              error: null,
            };
      }
      if (fn === 'get-signed-url') {
        return {
          data: { signedUrl: `https://media.socialneuron.com/signed?k=${body.r2Key}` },
          error: null,
        };
      }
      if (fn === 'schedule-post') {
        return {
          data: {
            success: true,
            results: {
              any: {
                success: true,
                postId: '88888888-8888-4888-8888-888888888888',
                jobId: 'job-1',
              },
            },
            scheduledAt: '2027-03-20T10:00:00Z',
          },
          error: null,
        };
      }
      return { data: null, error: `Unknown call ${fn}` };
    });
    server = createMockServer();
    registerDistributionTools(server as any);
  });

  async function schedule(post: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const result = await server.getHandler('schedule_content_plan')!({
      plan: {
        posts: [{ id: 'post-1', caption: CAPTION, schedule_at: '2027-03-20T10:00:00Z', ...post }],
      },
      project_id: PROJECT_ID,
      auto_slot: false,
      dry_run: false,
      enforce_quality: false,
      response_format: 'json',
      ...extra,
    });
    return result;
  }

  it('sends mediaType for an image media_url and stores the media first', async () => {
    await schedule({ platform: 'twitter', media_url: 'https://cdn.example.com/photo.jpg' });
    const [body] = scheduleBodies();
    expect(body.mediaType).toBe('IMAGE');
    expect(body.mediaUrl).toBe(SIGNED);
    expect(edgeCalls('upload-to-r2')).toBe(1);
  });

  it('carries TikTok privacy and defaults AI disclosure', async () => {
    await schedule({
      platform: 'tiktok',
      media_url: 'https://cdn.example.com/clip.mp4',
      platform_metadata: { tiktok: { privacy_status: 'SELF_ONLY' } },
    });
    const [body] = scheduleBodies();
    expect(body.mediaType).toBe('VIDEO');
    expect(body.platformMetadata.tiktok.privacyStatus).toBe('SELF_ONLY');
    expect(body.platformMetadata.tiktok.isAiGenerated).toBe(true);
  });

  it('defaults TikTok to inbox mode before the audit is approved', async () => {
    vi.stubEnv('TIKTOK_AUDIT_APPROVED', 'false');
    vi.resetModules();
    try {
      const { registerDistributionTools: register } = await import('./distribution.js');
      const edge = await import('../lib/edge-function.js');
      vi.mocked(edge.callEdgeFunction).mockImplementation(mockCallEdge.getMockImplementation()!);
      const supabase = await import('../lib/supabase.js');
      vi.mocked(supabase.getDefaultProjectId).mockResolvedValue(PROJECT_ID);
      const preAudit = createMockServer();
      register(preAudit as any);
      await preAudit.getHandler('schedule_content_plan')!({
        plan: {
          posts: [
            {
              id: 'post-1',
              caption: CAPTION,
              platform: 'tiktok',
              media_url: 'https://cdn.example.com/clip.mp4',
              schedule_at: '2027-03-20T10:00:00Z',
            },
          ],
        },
        project_id: PROJECT_ID,
        auto_slot: false,
        dry_run: false,
        enforce_quality: false,
        response_format: 'json',
      });
      const body = vi
        .mocked(edge.callEdgeFunction)
        .mock.calls.find(call => call[0] === 'schedule-post')![1] as Record<string, any>;
      expect(body.platformMetadata.tiktok.useInbox).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('keeps YouTube privacy on a plan post', async () => {
    await schedule({
      platform: 'youtube',
      media_url: 'https://cdn.example.com/clip.mp4',
      platform_metadata: { youtube: { privacy_status: 'private' } },
    });
    const [body] = scheduleBodies();
    expect(body.platformMetadata.youtube.privacyStatus).toBe('private');
    expect(body.platformMetadata.youtube.containsSyntheticMedia).toBe(true);
  });

  it('signs r2_keys and sends a carousel', async () => {
    await schedule({ platform: 'instagram', r2_keys: ['a.jpg', 'b.jpg'] });
    const [body] = scheduleBodies();
    expect(body.mediaType).toBe('CAROUSEL_ALBUM');
    expect(body.mediaUrls).toHaveLength(2);
    expect(edgeCalls('upload-to-r2')).toBe(0);
  });

  function toolSchema(name: string) {
    const call = server.tool.mock.calls.find(args => args[0] === name);
    expect(call, `${name} not registered`).toBeTruthy();
    return z.object(call![2]);
  }

  it('refuses a platform that is not live before any schedule call', async () => {
    // Reachable by real callers: the public schedule_content_plan schema takes
    // any platform string, so this input gets past validation to the handler.
    const args = {
      plan: { posts: [{ id: 'post-1', caption: CAPTION, platform: 'Pinterest' }] },
    };
    expect(toolSchema('schedule_content_plan').safeParse(args).success).toBe(true);
    const result = await schedule({ platform: 'Pinterest' });
    expect(scheduleBodies()).toHaveLength(0);
    expect(result.content[0].text).toContain('not live for posting');
  });

  it('schedule_post rejects Pinterest and Reddit at its public schema, and accepts LinkedIn', () => {
    const schema = toolSchema('schedule_post');
    const parse = (platform: string) =>
      schema.safeParse({ caption: CAPTION, platforms: [platform] }).success;
    expect(parse('pinterest')).toBe(false);
    expect(parse('reddit')).toBe(false);
    expect(parse('linkedin')).toBe(true);
  });

  // LinkedIn personal-profile posting is live (constants/platform/capabilities.ts
  // posting.live true); schedule_content_plan must send it, not refuse it.
  it('schedules a LinkedIn post instead of refusing it as not live', async () => {
    const result = await schedule({ platform: 'linkedin' });
    expect(result.content[0].text).not.toContain('not live for posting');
    const bodies = scheduleBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].platforms).toEqual(['LinkedIn']);
  });

  // LinkedIn metadata: the audience (visibility) is sent for text, image and
  // video posts; link-card (article) fields are refused before any call, never
  // dropped. Each call goes through the registered schema first, because the
  // MCP SDK hands the handler the parsed input.
  describe('LinkedIn metadata', () => {
    const URL_ = 'https://example.com/article';
    const parsedCall = async (name: string, args: Record<string, unknown>) => {
      const parsed = toolSchema(name).safeParse(args);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      return server.getHandler(name)!(parsed.data as Record<string, unknown>);
    };
    const linkedinPost = (platform_metadata: Record<string, unknown>, extra = {}) => ({
      platforms: ['linkedin'],
      caption: CAPTION,
      platform_metadata,
      project_id: PROJECT_ID,
      ...extra,
    });

    it('uses the agreed refusal words', () => {
      expect(LINKEDIN_LINK_CARD_UNSUPPORTED_TEXT).toBe(
        "LinkedIn link-card posts aren't supported yet. Put the link in the post text instead."
      );
    });

    it.each([
      ['article_url', { linkedin: { article_url: URL_ } }],
      ['articleUrl', { linkedin: { articleUrl: URL_ } }],
      ['article_title', { linkedin: { article_title: 'The title' } }],
      ['articleTitle', { linkedin: { articleTitle: 'The title' } }],
      ['a capitalised LinkedIn key', { LinkedIn: { article_url: URL_ } }],
      ['an upper-case key and camelCase field', { LINKEDIN: { articleUrl: URL_ } }],
      ['articleURL', { linkedin: { articleURL: URL_ } }],
      ['ARTICLE_URL under LinkedIn', { LinkedIn: { ARTICLE_URL: URL_ } }],
      ['article-url', { linkedin: { 'article-url': URL_ } }],
      ['article_link', { linkedin: { article_link: URL_ } }],
      [
        'an article link with visibility',
        { linkedin: { article_url: URL_, visibility: 'PUBLIC' } },
      ],
    ])('schedule_post refuses %s before any call', async (_l, meta) => {
      const result = await parsedCall('schedule_post', linkedinPost(meta));
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(`Cannot post — ${LINKEDIN_LINK_CARD_UNSUPPORTED_TEXT}`);
      expect(scheduleBodies()).toHaveLength(0);
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it('schedule_post refuses a link card on a LinkedIn post with media before any media work', async () => {
      const result = await parsedCall(
        'schedule_post',
        linkedinPost(
          { linkedin: { article_url: URL_ } },
          { media_url: 'https://cdn.example.com/photo.jpg' }
        )
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(`Cannot post — ${LINKEDIN_LINK_CARD_UNSUPPORTED_TEXT}`);
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it.each(['', '   '])('treats a blank article_url (%j) as absent', async value => {
      const result = await parsedCall(
        'schedule_post',
        linkedinPost({ linkedin: { article_url: value } })
      );
      expect(result.isError).not.toBe(true);
      expect(scheduleBodies()[0].platformMetadata.linkedin).toEqual({});
    });

    it('still drops platform_metadata keys schedule_post does not know', async () => {
      await parsedCall(
        'schedule_post',
        linkedinPost({ linkedin: { visibility: 'CONNECTIONS' }, pinterest: { board: 'x' } })
      );
      expect(Object.keys(scheduleBodies()[0].platformMetadata)).toEqual(['linkedin']);
    });

    // The LinkedIn audience: PUBLIC or CONNECTIONS. Absent sends nothing and
    // the worker posts PUBLIC; anything else is refused before any call.
    it('keeps linkedin.visibility in the registered schema', () => {
      const parsed = toolSchema('schedule_post').parse(
        linkedinPost({ linkedin: { visibility: 'CONNECTIONS' } })
      ) as { platform_metadata: { linkedin: Record<string, unknown> } };
      expect(parsed.platform_metadata.linkedin.visibility).toBe('CONNECTIONS');
    });

    it.each([
      ['CONNECTIONS on a text post', { linkedin: { visibility: 'CONNECTIONS' } }, {}],
      ['lower-case connections', { linkedin: { visibility: 'connections' } }, {}],
      ['a Visibility key under LinkedIn', { LinkedIn: { Visibility: 'CONNECTIONS' } }, {}],
      [
        'CONNECTIONS on an image post',
        { linkedin: { visibility: 'CONNECTIONS' } },
        { media_url: 'https://cdn.example.com/photo.jpg' },
      ],
    ])('schedule_post sends %s as visibility CONNECTIONS', async (_l, meta, extra) => {
      const result = await parsedCall('schedule_post', linkedinPost(meta, extra));
      expect(result.isError).not.toBe(true);
      expect(scheduleBodies()[0].platformMetadata.linkedin).toEqual({ visibility: 'CONNECTIONS' });
    });

    it('schedule_post sends no visibility when none is given', async () => {
      await parsedCall('schedule_post', linkedinPost({ linkedin: {} }));
      expect(scheduleBodies()[0].platformMetadata.linkedin).not.toHaveProperty('visibility');
    });

    it('refuses two different visibilities before any call', async () => {
      const result = await parsedCall(
        'schedule_post',
        linkedinPost({
          linkedin: { visibility: 'PUBLIC' },
          LinkedIn: { visibility: 'CONNECTIONS' },
        })
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('more than one different visibility');
      expect(mockCallEdge).not.toHaveBeenCalled();
    });

    it.each(['LOGGED_IN', 'private', 'anyone'])(
      'schedule_post refuses visibility %s before any call',
      async visibility => {
        const result = await parsedCall(
          'schedule_post',
          linkedinPost({ linkedin: { visibility } })
        );
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe(`Cannot post — ${LINKEDIN_VISIBILITY_INVALID_TEXT}`);
        expect(mockCallEdge).not.toHaveBeenCalled();
      }
    );

    it('schedule_content_plan sends visibility CONNECTIONS and refuses an unknown one', async () => {
      await schedule({
        platform: 'linkedin',
        platform_metadata: { linkedin: { visibility: 'connections' } },
      });
      expect(scheduleBodies()[0].platformMetadata.linkedin.visibility).toBe('CONNECTIONS');
      mockCallEdge.mockClear();
      const result = await schedule({
        platform: 'linkedin',
        platform_metadata: { linkedin: { visibility: 'LOGGED_IN' } },
      });
      expect(scheduleBodies()).toHaveLength(0);
      expect(result.content[0].text).toContain(LINKEDIN_VISIBILITY_INVALID_TEXT);
    });

    it('does not refuse a Twitter-only post over LinkedIn link-card or unknown fields', async () => {
      // The unused entry is sent in its pre-LinkedIn shape (article_url only).
      for (const [linkedin, sent] of [
        [{ article_url: URL_ }, { articleUrl: URL_ }],
        [{ article_url: URL_, articleURL: `${URL_}/2` }, { articleUrl: URL_ }],
        [{ visibility: 'LOGGED_IN' }, {}],
      ] as const) {
        mockCallEdge.mockClear();
        const result = await parsedCall('schedule_post', {
          platforms: ['twitter'],
          caption: CAPTION,
          media_url: 'https://cdn.example.com/photo.jpg',
          platform_metadata: { linkedin },
          project_id: PROJECT_ID,
        });
        expect(result.isError, JSON.stringify(linkedin)).not.toBe(true);
        expect(scheduleBodies()).toHaveLength(1);
        expect(scheduleBodies()[0].platforms).toEqual(['Twitter']);
        expect(scheduleBodies()[0].platformMetadata?.linkedin).toEqual(sent);
      }
    });

    it('schedule_content_plan refuses a LinkedIn plan post carrying a link card', async () => {
      const result = await schedule({
        platform: 'linkedin',
        platform_metadata: { LinkedIn: { article_url: URL_ } },
      });
      expect(scheduleBodies()).toHaveLength(0);
      expect(result.content[0].text).toContain(LINKEDIN_LINK_CARD_UNSUPPORTED_TEXT);
    });

    it('schedule_content_plan stops only the LinkedIn post that carries a link card', async () => {
      const result = await server.getHandler('schedule_content_plan')!({
        plan: {
          posts: [
            {
              id: 'li',
              caption: CAPTION,
              platform: 'linkedin',
              media_url: 'https://cdn.example.com/photo.jpg',
              platform_metadata: { linkedin: { article_url: URL_ } },
              schedule_at: '2027-03-20T10:00:00Z',
            },
            {
              id: 'tw',
              caption: CAPTION,
              platform: 'twitter',
              media_url: 'https://cdn.example.com/photo.jpg',
              platform_metadata: { linkedin: { article_url: URL_ } },
              schedule_at: '2027-03-20T12:00:00Z',
            },
          ],
        },
        project_id: PROJECT_ID,
        auto_slot: false,
        dry_run: false,
        enforce_quality: false,
        response_format: 'json',
      });
      const bodies = scheduleBodies();
      expect(bodies).toHaveLength(1);
      expect(bodies[0].platforms).toEqual(['Twitter']);
      expect(result.content[0].text).toContain(LINKEDIN_LINK_CARD_UNSUPPORTED_TEXT);
      // Only the Twitter post's media was stored.
      expect(edgeCalls('upload-to-r2')).toBe(1);
    });

    it('normalizeLinkedInMetadata', () => {
      expect(normalizeLinkedInMetadata(undefined)).toEqual({ metadata: undefined });
      expect(normalizeLinkedInMetadata({ LinkedIn: { Visibility: 'public' } })).toEqual({
        metadata: { linkedin: { visibility: 'PUBLIC' } },
      });
      expect(normalizeLinkedInMetadata({ LinkedIn: { articleUrl: URL_ } })).toEqual({
        error: LINKEDIN_LINK_CARD_UNSUPPORTED_TEXT,
      });
      expect(
        normalizeLinkedInMetadata({ LinkedIn: { articleUrl: URL_ } }, { targetsLinkedIn: false })
      ).toEqual({ metadata: {} });
      expect(normalizeLinkedInMetadata({ foo: { a: 1 } }, { knownKeysOnly: true })).toEqual({
        metadata: {},
      });
      expect(normalizeLinkedInMetadata({ foo: { a: 1 } })).toEqual({ metadata: { foo: { a: 1 } } });
    });
  });

  // The default idempotency key of a post that does not target LinkedIn is
  // byte-identical to the key the connector derived before LinkedIn support,
  // so a retry across the upgrade collapses into the first request instead of
  // scheduling twice. The pinned values were produced by running the
  // pre-LinkedIn connector's own handler on these exact requests.
  describe('idempotency key across the LinkedIn upgrade', () => {
    const KEY_REQUESTS: Record<string, Record<string, unknown>> = {
      noMetadata: { platforms: ['twitter'], caption: CAPTION, project_id: PROJECT_ID },
      unusedAudience: {
        platforms: ['twitter'],
        caption: CAPTION,
        project_id: PROJECT_ID,
        platform_metadata: { linkedin: { visibility: 'PUBLIC' } },
      },
      unusedArticle: {
        platforms: ['twitter'],
        caption: CAPTION,
        project_id: PROJECT_ID,
        platform_metadata: {
          linkedin: { article_url: 'https://example.com/a' },
          twitter: { is_ai_generated: true },
        },
      },
    };
    const keyOf = async (args: Record<string, unknown>) => {
      mockCallEdge.mockClear();
      const parsed = toolSchema('schedule_post').safeParse(args);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      await server.getHandler('schedule_post')!(parsed.data as Record<string, unknown>);
      const bodies = scheduleBodies();
      expect(bodies).toHaveLength(1);
      return bodies[0].idempotencyKey as string;
    };
    const planKeyOf = async (platform_metadata: Record<string, unknown>) => {
      mockCallEdge.mockClear();
      await schedule({ platform: 'twitter', platform_metadata });
      return scheduleBodies()[0].idempotencyKey as string;
    };

    // Produced by the pre-LinkedIn connector's handler (merge base) on the
    // requests above; not hand-written.
    // Pinned as 64-bit prefixes (the full hex digests trip the secret scanner's
    // API-key rule); keyPrefix() compares the same prefix of the live key.
    const BASE_KEYS: Record<string, string> = {
      noMetadata: '0488ff990804cb12',
      unusedAudience: '6b916ddc97479be0',
      unusedArticle: '9b227f89238e23f5',
      plan: 'plan-2804b49cbc0d00f7',
    };
    const keyPrefix = (key: string) => key.slice(0, key.startsWith('plan-') ? 21 : 16);

    // The whole request body (bar its key, pinned above) is also the
    // pre-LinkedIn body for these requests, so the server ledger's hash of it
    // matches a request sent before the upgrade.
    const BODY_REQUESTS: Record<string, Record<string, unknown>> = {
      ...KEY_REQUESTS,
      capitalisedKey: {
        platforms: ['twitter'],
        caption: CAPTION,
        project_id: PROJECT_ID,
        platform_metadata: { LinkedIn: { Visibility: 'CONNECTIONS' } },
      },
      numericAudience: {
        platforms: ['twitter'],
        caption: CAPTION,
        project_id: PROJECT_ID,
        platform_metadata: { linkedin: { visibility: 7 } },
      },
    };
    const PLAN_BODY_METADATA: Record<string, Record<string, unknown>> = {
      planAudience: { linkedin: { visibility: 'PUBLIC' } },
      planCapitalised: {
        LinkedIn: { Visibility: 'connections', article_url: 'https://example.com/a' },
      },
    };
    const sortDeep = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(sortDeep)
        : value && typeof value === 'object'
          ? Object.fromEntries(
              Object.entries(value as Record<string, unknown>)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([k, v]) => [k, sortDeep(v)])
            )
          : value;
    const bodyDigest = (body: Record<string, unknown>) => {
      const { idempotencyKey: _key, ...rest } = body;
      return createHash('sha256')
        .update(JSON.stringify(sortDeep(rest)))
        .digest('hex')
        .slice(0, 16);
    };
    const bodyOf = async (args: Record<string, unknown>) => {
      mockCallEdge.mockClear();
      const parsed = toolSchema('schedule_post').safeParse(args);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      await server.getHandler('schedule_post')!(parsed.data as Record<string, unknown>);
      return scheduleBodies()[0] as Record<string, unknown>;
    };
    const planBodyOf = async (platform_metadata: Record<string, unknown>) => {
      mockCallEdge.mockClear();
      await schedule({ platform: 'twitter', platform_metadata });
      return scheduleBodies()[0] as Record<string, unknown>;
    };

    // Produced by the pre-LinkedIn connector's handler (merge base) on the
    // requests above; not hand-written. digest: first 64 bits of the SHA-256
    // of the sorted body without its idempotency key.
    const BASE_BODIES: Record<string, { digest: string; platformMetadata: unknown }> = {
      noMetadata: {
        digest: 'ad73b15b6d563cf4',
        platformMetadata: { twitter: { isAiGenerated: true } },
      },
      unusedAudience: {
        digest: '5d5f35534126e775',
        platformMetadata: { linkedin: {}, twitter: { isAiGenerated: true } },
      },
      unusedArticle: {
        digest: 'af472ec05511608f',
        platformMetadata: {
          linkedin: { articleUrl: 'https://example.com/a' },
          twitter: { isAiGenerated: true },
        },
      },
      capitalisedKey: {
        digest: 'ad73b15b6d563cf4',
        platformMetadata: { twitter: { isAiGenerated: true } },
      },
      numericAudience: {
        digest: '5d5f35534126e775',
        platformMetadata: { linkedin: {}, twitter: { isAiGenerated: true } },
      },
      planAudience: {
        digest: '1dcb5d46e73e8ea9',
        platformMetadata: { linkedin: { visibility: 'PUBLIC' }, twitter: { isAiGenerated: true } },
      },
      planCapitalised: {
        digest: '218f143c78bc7aa5',
        platformMetadata: {
          LinkedIn: { Visibility: 'connections', articleUrl: 'https://example.com/a' },
          twitter: { isAiGenerated: true },
        },
      },
    };

    it.each(Object.keys(BODY_REQUESTS))(
      'schedule_post sends the pre-LinkedIn body for a Twitter-only request (%s)',
      async name => {
        const body = await bodyOf(BODY_REQUESTS[name]);
        expect(body.platformMetadata ?? null).toEqual(BASE_BODIES[name].platformMetadata);
        expect(bodyDigest(body)).toBe(BASE_BODIES[name].digest);
      }
    );

    it.each(Object.keys(PLAN_BODY_METADATA))(
      'schedule_content_plan sends the pre-LinkedIn body for a Twitter plan post (%s)',
      async name => {
        const body = await planBodyOf(PLAN_BODY_METADATA[name]);
        expect(body.platformMetadata ?? null).toEqual(BASE_BODIES[name].platformMetadata);
        expect(bodyDigest(body)).toBe(BASE_BODIES[name].digest);
      }
    );

    it('a Twitter-only body does not change with an unused LinkedIn audience', async () => {
      const args = (visibility: unknown) => ({
        ...KEY_REQUESTS.unusedAudience,
        platform_metadata: { linkedin: { visibility } },
      });
      const first = await bodyOf(args('PUBLIC'));
      const second = await bodyOf(args('CONNECTIONS'));
      expect(second).toEqual(first);
    });

    it('SCHEDULE_POST_METADATA_KEYS is exactly the platform_metadata keys of the schedule_post schema', () => {
      const field = toolSchema('schedule_post').shape.platform_metadata as z.ZodTypeAny;
      const inner = (
        field instanceof z.ZodOptional ? field.unwrap() : field
      ) as z.ZodObject<z.ZodRawShape>;
      expect(new Set(Object.keys(inner.shape))).toEqual(SCHEDULE_POST_METADATA_KEYS);
    });

    // LinkedIn plan posts that differ only in the generated image get
    // different keys: the plan key already hashes the post's media fields.
    it('schedule_content_plan keys two LinkedIn plan posts differing only in job_id apart', async () => {
      const base = mockCallEdge.getMockImplementation()!;
      mockCallEdge.mockImplementation(async (fn: string, body: any) =>
        fn === 'mcp-data' && body.action === 'job-status'
          ? {
              data: {
                success: true,
                job: { result_url: `media/${body.jobId}.png`, status: 'completed' },
              },
              error: null,
            }
          : base(fn as any, body)
      );
      const keyFor = async (job_id: string) => {
        mockCallEdge.mockClear();
        await schedule({ platform: 'linkedin', job_id, media_type: 'IMAGE' });
        const bodies = scheduleBodies();
        expect(bodies).toHaveLength(1);
        return bodies[0].idempotencyKey as string;
      };
      const first = await keyFor('job-a');
      expect(await keyFor('job-b')).not.toBe(first);
      expect(await keyFor('job-a')).toBe(first);
    });

    it('accepts a null article_url, under either spelling, on a LinkedIn text post (treated as absent)', async () => {
      for (const linkedin of [{ article_url: null }, { articleUrl: null }]) {
        mockCallEdge.mockClear();
        const parsed = toolSchema('schedule_post').safeParse({
          platforms: ['linkedin'],
          caption: CAPTION,
          project_id: PROJECT_ID,
          platform_metadata: { linkedin },
        });
        expect(parsed.success, JSON.stringify(linkedin)).toBe(true);
        const result = await server.getHandler('schedule_post')!(
          parsed.data as Record<string, unknown>
        );
        expect(result.isError, JSON.stringify(linkedin)).not.toBe(true);
        expect(scheduleBodies()[0].platformMetadata.linkedin).toEqual({});
      }
    });

    it.each(Object.keys(KEY_REQUESTS))(
      'schedule_post keeps the pre-LinkedIn key for a Twitter-only request (%s)',
      async name => {
        expect(keyPrefix(await keyOf(KEY_REQUESTS[name]))).toBe(BASE_KEYS[name]);
      }
    );

    it('schedule_content_plan keeps the pre-LinkedIn key for a Twitter plan post', async () => {
      expect(keyPrefix(await planKeyOf({ linkedin: { visibility: 'PUBLIC' } }))).toBe(
        BASE_KEYS.plan
      );
    });

    // Before LinkedIn support the schema kept an exact `linkedin` key as `{}`
    // and stripped any other spelling, so those are the keys to match.
    it.each([
      [
        'linkedin.visibility CONNECTIONS',
        { linkedin: { visibility: 'CONNECTIONS' } },
        'unusedAudience',
      ],
      ['linkedin.Visibility', { linkedin: { Visibility: 'connections' } }, 'unusedAudience'],
      ['linkedin.visibility null', { linkedin: { visibility: null } }, 'unusedAudience'],
      ['LinkedIn.visibility', { LinkedIn: { visibility: 'CONNECTIONS' } }, 'noMetadata'],
    ])(
      'an unused LinkedIn audience (%s) keeps the pre-LinkedIn Twitter-only key',
      async (_l, platform_metadata, base) => {
        const args = {
          platforms: ['twitter'],
          caption: CAPTION,
          project_id: PROJECT_ID,
          platform_metadata,
        };
        expect(keyPrefix(await keyOf(args))).toBe(BASE_KEYS[base]);
      }
    );

    it('a LinkedIn post key still changes with its audience', async () => {
      const linkedin = (visibility: string) => ({
        platforms: ['linkedin'],
        caption: CAPTION,
        project_id: PROJECT_ID,
        platform_metadata: { linkedin: { visibility } },
      });
      const publicKey = await keyOf(linkedin('PUBLIC'));
      const connectionsKey = await keyOf(linkedin('CONNECTIONS'));
      expect(publicKey).not.toBe(connectionsKey);
      expect(await keyOf(linkedin('connections'))).toBe(connectionsKey);
    });

    // LinkedIn uses the platform default key, the same one every other target
    // gets: computed here independently from the documented fields.
    it('a LinkedIn post gets the platform default key, and its audience varies it', async () => {
      const mainShapeKey = (visibility: string) =>
        createHash('sha256')
          .update(
            JSON.stringify({
              projectId: PROJECT_ID,
              platforms: ['LinkedIn'],
              caption: CAPTION,
              title: 'A title',
              media: 'https://cdn.example.com/photo.jpg',
              scheduleAt: '2027-03-20T10:00:00Z',
              platformMetadata: { linkedin: { visibility } },
            })
          )
          .digest('hex')
          .slice(0, 64);
      const linkedin = (visibility: string) => ({
        platforms: ['linkedin'],
        caption: CAPTION,
        title: 'A title',
        media_url: 'https://cdn.example.com/photo.jpg',
        schedule_at: '2027-03-20T10:00:00Z',
        project_id: PROJECT_ID,
        platform_metadata: { linkedin: { visibility } },
      });
      const publicKey = await keyOf(linkedin('PUBLIC'));
      expect(publicKey).toBe(mainShapeKey('PUBLIC'));
      const connectionsKey = await keyOf(linkedin('CONNECTIONS'));
      expect(connectionsKey).toBe(mainShapeKey('CONNECTIONS'));
      expect(connectionsKey).not.toBe(publicKey);
    });
  });

  it('refuses media whose type cannot be inferred, without scheduling', async () => {
    const result = await schedule({ platform: 'twitter', r2_key: 'no-extension' });
    expect(scheduleBodies()).toHaveLength(0);
    expect(result.content[0].text).toContain('media_type is required');
  });

  it('refuses a blocked media URL, without scheduling', async () => {
    const result = await schedule({
      platform: 'twitter',
      media_url: 'https://blocked.test/photo.jpg',
      media_type: 'IMAGE',
    });
    expect(scheduleBodies()).toHaveLength(0);
    expect(result.content[0].text).toMatch(/private address|blocked/i);
  });

  it('refuses when the media cannot be stored, without scheduling', async () => {
    const result = await schedule({
      platform: 'twitter',
      media_url: 'https://rehost-fails.test/photo.jpg',
    });
    expect(scheduleBodies()).toHaveLength(0);
    expect(result.content[0].text).toContain('Failed to persist media URL');
  });

  it('leaves a text post with no media fields and stores nothing', async () => {
    await schedule({ platform: 'twitter' });
    const [body] = scheduleBodies();
    expect(body.mediaType).toBeUndefined();
    expect(body.mediaUrl).toBeUndefined();
    expect(edgeCalls('upload-to-r2')).toBe(0);
  });

  it('does not store media on a dry run', async () => {
    await schedule(
      { platform: 'twitter', media_url: 'https://cdn.example.com/photo.jpg' },
      { dry_run: true }
    );
    expect(scheduleBodies()).toHaveLength(0);
    expect(edgeCalls('upload-to-r2')).toBe(0);
  });

  describe('retry key', () => {
    const SCHEDULE_AT = '2027-03-20T10:00:00Z';

    function keyBeforeThisChange(): string {
      const captionHash = createHash('sha256').update(CAPTION).digest('hex').slice(0, 16);
      const raw = [
        'schedule_content_plan',
        'inline',
        'post-1',
        'twitter',
        SCHEDULE_AT,
        captionHash,
        '',
      ].join(':');
      return `plan-${createHash('sha256').update(raw).digest('hex').slice(0, 48)}`;
    }

    it('is unchanged for a post using only the original fields', async () => {
      await schedule({ platform: 'twitter' });
      expect(scheduleBodies()[0].idempotencyKey).toBe(keyBeforeThisChange());
    });

    it('is unchanged for a post with only media_url', async () => {
      await schedule({ platform: 'twitter', media_url: 'https://cdn.example.com/photo.jpg' });
      expect(scheduleBodies()[0].idempotencyKey).toBe(keyBeforeThisChange());
    });

    it('changes when a new publish field changes', async () => {
      await schedule({ platform: 'twitter', r2_key: 'a.jpg' });
      await schedule({ platform: 'twitter', r2_key: 'b.jpg' });
      const [first, second] = scheduleBodies();
      expect(first.idempotencyKey).not.toBe(keyBeforeThisChange());
      expect(first.idempotencyKey).not.toBe(second.idempotencyKey);
    });
  });

  describe('fields on a stored plan, which skip the tool schema', () => {
    it.each([
      ['media_type', { media_type: 'gif', media_url: 'https://cdn.example.com/a.jpg' }],
      ['media_urls', { media_urls: 'https://cdn.example.com/a.jpg' }],
      ['r2_keys', { r2_keys: Array.from({ length: 11 }, (_, i) => `${i}.jpg`) }],
      ['platform_metadata', { platform_metadata: 'public' }],
    ])('refuses a malformed %s without scheduling', async (field, change) => {
      const result = await schedule({ platform: 'twitter', ...change });
      expect(scheduleBodies()).toHaveLength(0);
      const body = result.content[0].text as string;
      expect(body).toContain('Invalid media fields');
      expect(body).toContain(field);
      expect(body).not.toContain('"id": "unknown"');
    });
  });

  describe('posts written by plan_content_week', () => {
    it.each([
      ['image', 'https://cdn.example.com/a.jpg', 'IMAGE'],
      ['video', 'https://cdn.example.com/a.mp4', 'VIDEO'],
    ])('schedules media_type %s as a real media type', async (plannerType, media_url, expected) => {
      await schedule({ platform: 'twitter', media_type: plannerType, media_url });
      expect(scheduleBodies()[0].mediaType).toBe(expected);
    });

    it('trusts the file over a planner label', async () => {
      await schedule({
        platform: 'twitter',
        media_type: 'image',
        media_url: 'https://cdn.example.com/a.mp4',
      });
      expect(scheduleBodies()[0].mediaType).toBe('VIDEO');
    });

    it('uses a planner label when the file gives no type', async () => {
      await schedule({ platform: 'twitter', media_type: 'image', r2_key: 'no-extension' });
      expect(scheduleBodies()[0].mediaType).toBe('IMAGE');
    });

    it('schedules a carousel', async () => {
      await schedule({
        platform: 'instagram',
        media_type: 'carousel',
        r2_keys: ['a.jpg', 'b.jpg'],
      });
      expect(scheduleBodies()[0].mediaType).toBe('CAROUSEL_ALBUM');
    });

    it('schedules a text-only post with no media', async () => {
      await schedule({ platform: 'twitter', media_type: 'text-only' });
      const [body] = scheduleBodies();
      expect(body.mediaType).toBeUndefined();
      expect(edgeCalls('upload-to-r2')).toBe(0);
    });

    it('ignores a planner type on a post with no media', async () => {
      await schedule({ platform: 'twitter', media_type: 'image' });
      const [body] = scheduleBodies();
      expect(body.mediaType).toBeUndefined();
      expect(body.mediaUrl).toBeUndefined();
    });

    it.each([
      'media_url',
      'media_urls',
      'r2_key',
      'r2_keys',
      'job_id',
      'job_ids',
      'media_type',
      'platform_metadata',
    ])('treats a stored null %s as absent', async field => {
      await schedule({ platform: 'twitter', [field]: null });
      const [body] = scheduleBodies();
      expect(body).toBeDefined();
      expect(body.mediaType).toBeUndefined();
    });

    it('keeps the retry key for a planner post with only a planner type', async () => {
      await schedule({ platform: 'twitter' });
      await schedule({ platform: 'twitter', media_type: 'text-only' });
      const [plain, planner] = scheduleBodies();
      expect(planner.idempotencyKey).toBe(plain.idempotencyKey);
    });
  });

  describe('a media key that cannot be signed', () => {
    function signingReturns(response: { data: unknown; error: string | null }) {
      const base = mockCallEdge.getMockImplementation()!;
      mockCallEdge.mockImplementation(async (fn: string, body: any) =>
        fn === 'get-signed-url' ? (response as any) : base(fn as any, body)
      );
    }

    it.each([
      ['refused', { data: null, error: 'Forbidden (HTTP 403): access denied' }],
      ['missing', { data: null, error: 'Not found (HTTP 404)' }],
      ['answered with no URL', { data: {}, error: null }],
    ])('marks a key that was %s as final', async (_label, response) => {
      signingReturns(response);
      const result = await schedule({ platform: 'twitter', r2_key: 'a.jpg' });
      expect(result.content[0].text).toContain('"retryable": false');
    });

    it('lets a timeout be retried', async () => {
      signingReturns({ data: null, error: 'Request timed out' });
      const result = await schedule({ platform: 'twitter', r2_key: 'a.jpg' });
      expect(result.content[0].text).toContain('"retryable": true');
    });

    it('marks a refused key in a set as final', async () => {
      signingReturns({ data: null, error: 'Forbidden (HTTP 403)' });
      const result = await schedule({ platform: 'instagram', r2_keys: ['a.jpg', 'b.jpg'] });
      expect(result.content[0].text).toContain('"retryable": false');
    });
  });

  describe('a job that will never finish', () => {
    it.each(['failed', 'cancelled'])('marks a %s job as final', async status => {
      const base = mockCallEdge.getMockImplementation()!;
      mockCallEdge.mockImplementation(async (fn: string, body: any) =>
        fn === 'mcp-data' && body.action === 'job-status'
          ? { data: { success: true, job: { result_url: null, status } }, error: null }
          : base(fn as any, body)
      );
      const result = await schedule({ platform: 'twitter', job_id: 'job-1', media_type: 'IMAGE' });
      expect(result.content[0].text).toContain('"retryable": false');
    });

    it('lets a job still processing be retried', async () => {
      const base = mockCallEdge.getMockImplementation()!;
      mockCallEdge.mockImplementation(async (fn: string, body: any) =>
        fn === 'mcp-data' && body.action === 'job-status'
          ? {
              data: { success: true, job: { result_url: null, status: 'processing' } },
              error: null,
            }
          : base(fn as any, body)
      );
      const result = await schedule({ platform: 'twitter', job_id: 'job-1', media_type: 'IMAGE' });
      expect(result.content[0].text).toContain('"retryable": true');
    });
  });

  describe('which media failures may be retried', () => {
    it('marks a storage failure as retryable', async () => {
      const result = await schedule({
        platform: 'twitter',
        media_url: 'https://rehost-fails.test/photo.jpg',
      });
      const body = result.content[0].text as string;
      expect(body).toContain('"retryable": true');
      expect(body).toContain('"error_type": "transport"');
    });

    it('marks a blocked URL as final', async () => {
      const result = await schedule({
        platform: 'twitter',
        media_url: 'https://blocked.test/photo.jpg',
        media_type: 'IMAGE',
      });
      const body = result.content[0].text as string;
      expect(body).toContain('"retryable": false');
      expect(body).toContain('"error_type": "platform_policy"');
    });
  });

  describe('a media domain the storage service refuses', () => {
    function rehostRefuses() {
      const base = mockCallEdge.getMockImplementation()!;
      mockCallEdge.mockImplementation(async (fn: string, body: any) =>
        fn === 'upload-to-r2'
          ? ({ data: null, error: 'Domain not allowed: cdn.refused.test' } as any)
          : base(fn as any, body)
      );
    }

    it('is final on a plan post and does not suggest auto_rehost', async () => {
      rehostRefuses();
      const result = await schedule({
        platform: 'twitter',
        media_url: 'https://cdn.refused.test/photo.jpg',
        media_type: 'IMAGE',
      });
      const body = result.content[0].text as string;
      expect(body).toContain('"retryable": false');
      expect(body).toContain('"error_type": "platform_policy"');
      expect(body).toContain('Domain not allowed');
      expect(body).not.toContain('auto_rehost');
    });

    it('keeps the auto_rehost hint on schedule_post', async () => {
      rehostRefuses();
      const result = await server.getHandler('schedule_post')!({
        platforms: ['Twitter'],
        caption: CAPTION,
        media_url: 'https://cdn.refused.test/photo.jpg',
        media_type: 'IMAGE',
        response_format: 'json',
      });
      expect(JSON.stringify(result)).toContain('auto_rehost=false');
    });
  });

  describe('a refusal from the schedule service', () => {
    function scheduleFails(error: string) {
      const base = mockCallEdge.getMockImplementation()!;
      mockCallEdge.mockImplementation(async (fn: string, body: any) =>
        fn === 'schedule-post' ? ({ data: null, error } as any) : base(fn as any, body)
      );
    }

    it.each(['Backend request failed (HTTP 422).', 'Backend request failed (HTTP 400).'])(
      'a %s answer is look-first: the send was made, so its outcome is not known',
      async message => {
        scheduleFails(message);
        const result = await schedule({ platform: 'twitter' });
        const body = result.content[0].text as string;
        expect(body).toContain('"retryable": false');
        expect(body).toContain(JSON.stringify(SEND_OUTCOME_UNKNOWN_TEXT));
        expect(body).not.toContain(message);
      }
    );

    it('a 422 that relays CODE: message is look-first and never shows the message', async () => {
      const base = mockCallEdge.getMockImplementation()!;
      mockCallEdge.mockImplementation(async (fn: string, body: any) =>
        fn === 'schedule-post'
          ? ({
              data: null,
              error: 'TIKTOK_PRIVACY_LEVEL_REQUIRED: TikTok requires a privacy level',
              failure: { kind: 'http', status: 422 },
            } as any)
          : base(fn as any, body)
      );
      const result = await schedule({ platform: 'twitter' });
      const body = result.content[0].text as string;
      expect(body).toContain('"retryable": false');
      expect(body).toContain('"error_type": "platform_policy"');
      expect(body).toContain(
        JSON.stringify(
          `The server answered TIKTOK_PRIVACY_LEVEL_REQUIRED (HTTP 422). ${LOOK_FIRST_SENTENCE}`
        )
      );
      expect(body).not.toContain('TikTok requires a privacy level');
    });

    it('a status 429 answer is look-first and not retryable: the send was made', async () => {
      const base = mockCallEdge.getMockImplementation()!;
      mockCallEdge.mockImplementation(async (fn: string, body: any) =>
        fn === 'schedule-post'
          ? ({
              data: null,
              error: 'Rate limit exceeded (HTTP 429). Wait 60s before retrying.',
              failure: { kind: 'http', status: 429 },
            } as any)
          : base(fn as any, body)
      );
      const result = await schedule({ platform: 'twitter' });
      const body = result.content[0].text as string;
      expect(body).toContain('"retryable": false');
      expect(body).toContain('"error_type": "rate_limit"');
      expect(body).toContain(
        JSON.stringify(`The server answered HTTP 429. ${LOOK_FIRST_SENTENCE}`)
      );
      expect(body).not.toContain('Wait 60s');
    });

    it('a status 503 answer is look-first: its outcome is unknown, so it is not retryable', async () => {
      const base = mockCallEdge.getMockImplementation()!;
      mockCallEdge.mockImplementation(async (fn: string, body: any) =>
        fn === 'schedule-post'
          ? ({
              data: null,
              error: 'UPSTREAM_DOWN: try again shortly',
              failure: { kind: 'http', status: 503 },
            } as any)
          : base(fn as any, body)
      );
      const result = await schedule({ platform: 'twitter' });
      const body = result.content[0].text as string;
      expect(body).toContain(
        JSON.stringify(`The server answered UPSTREAM_DOWN (HTTP 503). ${LOOK_FIRST_SENTENCE}`)
      );
      expect(body).toContain('"retryable": false');
      expect(body).not.toContain('try again shortly');
    });

    it('an unsaved plan: a 409 on one post and a lost answer on the other are both look-first', async () => {
      const base = mockCallEdge.getMockImplementation()!;
      let sends = 0;
      mockCallEdge.mockImplementation(async (fn: string, body: any) => {
        if (fn !== 'schedule-post') return base(fn as any, body);
        sends += 1;
        return sends === 1
          ? ({
              data: null,
              error: 'POSSIBLE_DUPLICATE_OUTCOME_UNKNOWN: an earlier post may already be live',
              failure: { kind: 'http', status: 409, code: 'POSSIBLE_DUPLICATE_OUTCOME_UNKNOWN' },
            } as any)
          : ({
              data: null,
              error: 'UPSTREAM_DOWN: try again shortly',
              failure: { kind: 'http', status: 503 },
            } as any);
      });
      const result = await server.getHandler('schedule_content_plan')!({
        plan: {
          posts: [
            {
              id: 'post-1',
              caption: CAPTION,
              platform: 'twitter',
              schedule_at: '2027-03-20T10:00:00Z',
            },
            {
              id: 'post-2',
              caption: `${CAPTION} Two.`,
              platform: 'twitter',
              schedule_at: '2027-03-20T11:00:00Z',
            },
          ],
        },
        project_id: PROJECT_ID,
        auto_slot: false,
        dry_run: false,
        enforce_quality: false,
        response_format: 'json',
      });
      const text = result.content[0].text as string;
      expect(sends).toBe(2);
      expect(text).toContain(
        JSON.stringify(
          'The server refused this send: an earlier post with the same content has an unknown outcome. ' +
            LOOK_FIRST_SENTENCE
        )
      );
      expect(text).toContain(
        JSON.stringify(`The server answered UPSTREAM_DOWN (HTTP 503). ${LOOK_FIRST_SENTENCE}`)
      );
      expect(text).not.toContain('try again shortly');
      expect(text).not.toContain('"retryable": true');
    });

    it('an unsaved plan: a send that throws is look-first, and a rate-limited send beside it is look-first too', async () => {
      const base = mockCallEdge.getMockImplementation()!;
      let sends = 0;
      mockCallEdge.mockImplementation(async (fn: string, body: any) => {
        if (fn !== 'schedule-post') return base(fn as any, body);
        sends += 1;
        if (sends === 1) throw new Error('socket hang up');
        return {
          data: null,
          error: 'Rate limit exceeded (HTTP 429). Wait 60s before retrying.',
          failure: { kind: 'http', status: 429 },
        } as any;
      });
      const result = await server.getHandler('schedule_content_plan')!({
        plan: {
          posts: [
            {
              id: 'post-1',
              caption: CAPTION,
              platform: 'twitter',
              schedule_at: '2027-03-20T10:00:00Z',
            },
            {
              id: 'post-2',
              caption: `${CAPTION} Two.`,
              platform: 'twitter',
              schedule_at: '2027-03-20T11:00:00Z',
            },
          ],
        },
        project_id: PROJECT_ID,
        auto_slot: false,
        dry_run: false,
        enforce_quality: false,
        response_format: 'json',
      });
      const text = result.content[0].text as string;
      expect(sends).toBe(2);
      expect(text).toContain(JSON.stringify(SEND_OUTCOME_UNKNOWN_TEXT));
      expect(text).toContain(
        JSON.stringify(`The server answered HTTP 429. ${LOOK_FIRST_SENTENCE}`)
      );
      expect(text).not.toContain('Wait 60s');
      expect(text).not.toContain('"retryable": true');
    });

    it('caps a long message and strips control characters', async () => {
      scheduleFails(`Backend request failed (HTTP 422). ${'x'.repeat(2000)}\u0007`);
      const result = await schedule({ platform: 'twitter' });
      const body = result.content[0].text as string;
      expect(body).toContain('"retryable": false');
      expect(body).not.toContain('\\u0007');
      expect(body.length).toBeLessThan(1500);
    });

    it.each([
      'Backend request failed (HTTP 503).',
      'Backend request failed (HTTP 408).',
      'Request timed out',
      'Network request failed. Please retry.',
    ])('a %s answer has an unknown outcome: look-first, not retryable', async message => {
      scheduleFails(message);
      const result = await schedule({ platform: 'twitter' });
      const body = result.content[0].text as string;
      expect(body).toContain(JSON.stringify(SEND_OUTCOME_UNKNOWN_TEXT));
      expect(body).toContain('"retryable": false');
      expect(body).toContain('"error_type": "unknown"');
    });

    // An unsaved plan: every send the tool made that did not come back with a post is look-first.
    const RERUN = /run again|try again|retry|in a few minutes|in a moment/i;
    const unsavedPost = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      caption: `${CAPTION} ${id}.`,
      platform: 'twitter',
      schedule_at: '2027-03-20T10:00:00Z',
      ...extra,
    });
    // Answers each send by the post it carries (the caption names the post).
    function sendsAnswer(byPost: Record<string, () => any>) {
      const base = mockCallEdge.getMockImplementation()!;
      mockCallEdge.mockImplementation(async (fn: string, body: any) => {
        if (fn !== 'schedule-post') return base(fn as any, body);
        const id = Object.keys(byPost).find(key => String(body.caption).endsWith(` ${key}.`));
        return id ? byPost[id]() : base(fn as any, body);
      });
    }
    async function unsavedRun(posts: Array<Record<string, unknown>>) {
      const result = await server.getHandler('schedule_content_plan')!({
        plan: { posts },
        project_id: PROJECT_ID,
        auto_slot: false,
        dry_run: false,
        enforce_quality: false,
        response_format: 'json',
      });
      const envelope = JSON.parse(result.content[0].text as string);
      const row = (id: string) => envelope.data.posts.find((p: any) => p.id === id);
      return { result, envelope, row };
    }

    it.each(['   ', 'post-1', 'not a uuid'])(
      'unsaved: a send that answers OK with the unusable post id %j is failed and look-first, not scheduled',
      async postId => {
        sendsAnswer({
          'post-1': () => ({
            data: { success: true, results: { any: { success: true, postId } } },
            error: null,
          }),
        });
        const { result, envelope, row } = await unsavedRun([unsavedPost('post-1')]);
        expect(row('post-1')).toEqual({
          id: 'post-1',
          platform: 'twitter',
          success: false,
          error: `The send answered without a post id. ${LOOK_FIRST_SENTENCE}`,
          error_type: 'unknown',
          retryable: false,
        });
        expect(envelope.data.summary).toEqual({ total_posts: 1, scheduled: 0, failed: 1 });
        expect(result.isError).toBe(true);
      }
    );

    it('unsaved: a send that answers OK with no post id is failed and look-first, not scheduled', async () => {
      sendsAnswer({
        'post-1': () => ({ data: { success: true, results: {} }, error: null }),
      });
      const { result, envelope, row } = await unsavedRun([unsavedPost('post-1')]);
      expect(row('post-1')).toEqual({
        id: 'post-1',
        platform: 'twitter',
        success: false,
        error: `The send answered without a post id. ${LOOK_FIRST_SENTENCE}`,
        error_type: 'unknown',
        retryable: false,
      });
      expect(envelope.data.summary).toEqual({ total_posts: 1, scheduled: 0, failed: 1 });
      expect(result.isError).toBe(true);
    });

    it('unsaved: a 408 whose words mention media is look-first; the retry words are withheld', async () => {
      sendsAnswer({
        'post-1': () => ({
          data: null,
          error: 'UPLOAD_TIMEOUT: media request timed out. Try again.',
          failure: { kind: 'http', status: 408 },
        }),
      });
      const { row } = await unsavedRun([unsavedPost('post-1')]);
      expect(row('post-1')).toMatchObject({
        success: false,
        error: `The server answered UPLOAD_TIMEOUT (HTTP 408). ${LOOK_FIRST_SENTENCE}`,
        error_type: 'unknown',
        retryable: false,
      });
    });

    it('unsaved: a plain 400 is look-first; a post with no time beside it keeps its fix, not retryable', async () => {
      sendsAnswer({
        'post-1': () => ({
          data: null,
          error: 'Bad input',
          failure: { kind: 'http', status: 400 },
        }),
      });
      const { row } = await unsavedRun([
        unsavedPost('post-1'),
        unsavedPost('post-2', { schedule_at: undefined }),
      ]);
      expect(row('post-1')).toMatchObject({
        error: `The server answered HTTP 400. ${LOOK_FIRST_SENTENCE}`,
        retryable: false,
      });
      expect(row('post-2')).toMatchObject({
        error:
          'No schedule time assigned. Give the post a schedule_at, or a date (or a day with a plan start_date).',
        retryable: false,
      });
    });

    it('unsaved: a time the server refused (PLAN_SLOT_PASSED) states the fact, no retime advice, alone and beside a look-first row', async () => {
      const slotPassed = () => ({
        data: null,
        error:
          'PLAN_SLOT_PASSED: Its planned time has passed. Give the post a new schedule time, then run again.',
        failure: { kind: 'http', status: 400 },
      });
      const words =
        'The server answered PLAN_SLOT_PASSED (HTTP 400). ' +
        `Its planned time is less than five minutes away or has passed. ${LOOK_FIRST_SENTENCE}`;
      sendsAnswer({ 'post-1': slotPassed });
      const alone = await unsavedRun([unsavedPost('post-1')]);
      expect(alone.row('post-1')).toMatchObject({ error: words, retryable: false });
      expect(alone.envelope.data.summary).toMatchObject({ scheduled: 0, failed: 1 });
      sendsAnswer({
        'post-1': slotPassed,
        'post-2': () => {
          throw new Error('socket hang up');
        },
      });
      const beside = await unsavedRun([unsavedPost('post-1'), unsavedPost('post-2')]);
      expect(beside.row('post-1')).toMatchObject({ error: words, retryable: false });
      expect(beside.row('post-2').error).toBe(SEND_OUTCOME_UNKNOWN_TEXT);
      for (const p of beside.envelope.data.posts) {
        expect(String(p.error)).not.toMatch(/new schedule time|run again/i);
      }
    });

    it.each([
      ['a number', 42],
      ['null', null],
      ['an object', {}],
      ['an empty id', ''],
    ])(
      'unsaved: a send that answers OK with %s as its post id is not proven; a plain row beside it is not retryable',
      async (_label, postId) => {
        sendsAnswer({
          'post-1': () => ({
            data: { success: true, results: { any: { success: true, postId } } },
            error: null,
          }),
        });
        const { envelope, row } = await unsavedRun([
          unsavedPost('post-1'),
          unsavedPost('post-2', { media_url: 'https://rehost-fails.test/photo.jpg' }),
        ]);
        expect(row('post-1')).toMatchObject({
          success: false,
          error: `The send answered without a post id. ${LOOK_FIRST_SENTENCE}`,
          retryable: false,
        });
        expect(row('post-2')).toMatchObject({ error_type: 'transport', retryable: false });
        expect(envelope.data.summary).toMatchObject({ scheduled: 0, failed: 2 });
      }
    );

    it('unsaved: a 403 names its code and status, then the one sentence', async () => {
      sendsAnswer({
        'post-1': () => ({
          data: null,
          error: 'permission_denied: this key may not publish. Ask an admin, then retry.',
          failure: { kind: 'http', status: 403, code: 'permission_denied' },
        }),
      });
      const { row } = await unsavedRun([unsavedPost('post-1')]);
      expect(row('post-1').error).toBe(
        `The server answered permission_denied (HTTP 403). ${LOOK_FIRST_SENTENCE}`
      );
      expect(row('post-1').retryable).toBe(false);
    });

    it('unsaved: two sends that throw on one platform name their own posts', async () => {
      sendsAnswer({
        'post-1': () => {
          throw new Error('socket hang up');
        },
        'post-2': () => {
          throw new Error('socket hang up');
        },
      });
      const { envelope } = await unsavedRun([unsavedPost('post-1'), unsavedPost('post-2')]);
      expect(envelope.data.posts.map((p: any) => p.id).sort()).toEqual(['post-1', 'post-2']);
      for (const p of envelope.data.posts) {
        expect(p).toMatchObject({ error: SEND_OUTCOME_UNKNOWN_TEXT, retryable: false });
      }
    });

    it('unsaved: a dropped connection and a 400 beside it are both look-first, with no retry words', async () => {
      sendsAnswer({
        'post-1': () => ({
          data: null,
          error: 'Network request failed. Please retry.',
          failure: { kind: 'network' },
        }),
        'post-2': () => ({
          data: null,
          error: 'Backend request failed (HTTP 400). Fix it and retry.',
          failure: { kind: 'http', status: 400 },
        }),
      });
      const { envelope, row } = await unsavedRun([unsavedPost('post-1'), unsavedPost('post-2')]);
      expect(row('post-1').error).toBe(SEND_OUTCOME_UNKNOWN_TEXT);
      expect(row('post-2').error).toBe(`The server answered HTTP 400. ${LOOK_FIRST_SENTENCE}`);
      for (const p of envelope.data.posts) {
        expect(p.retryable).toBe(false);
        expect(String(p.error).replace(LOOK_FIRST_SENTENCE, '')).not.toMatch(RERUN);
      }
    });

    it('unsaved: a post whose media could not be stored, beside a thrown send, says so and is not retryable', async () => {
      sendsAnswer({
        'post-1': () => {
          throw new Error('socket hang up');
        },
      });
      const { row } = await unsavedRun([
        unsavedPost('post-1'),
        unsavedPost('post-2', { media_url: 'https://rehost-fails.test/photo.jpg' }),
      ]);
      expect(row('post-2')).toMatchObject({
        error: 'The media of this post could not be prepared.',
        error_type: 'transport',
        retryable: false,
      });
    });

    it.each([
      'PLAN_CLAIM_UNVERIFIED',
      'schedule_in_flight',
      'EARLIER_ATTEMPT_FAILED',
      'a_code_added_later',
    ])(
      'unsaved: a 409 with code %s is look-first and shows none of the server words',
      async code => {
        sendsAnswer({
          'post-1': () => ({
            data: null,
            error: `${code}: the media request is still running; retry in a moment.`,
            failure: { kind: 'http', status: 409, code },
          }),
        });
        const { row } = await unsavedRun([unsavedPost('post-1')]);
        expect(row('post-1')).toMatchObject({
          error: `The server answered ${code} (HTTP 409). ${LOOK_FIRST_SENTENCE}`,
          retryable: false,
        });
      }
    );
  });

  it('refuses the whole plan when any platform is not live, as schedule_post does', async () => {
    const result = await server.getHandler('schedule_content_plan')!({
      plan: {
        posts: [
          { id: 'a', caption: CAPTION, platform: 'Pinterest', schedule_at: '2027-03-20T10:00:00Z' },
          { id: 'b', caption: CAPTION, platform: 'twitter', schedule_at: '2027-03-20T12:00:00Z' },
        ],
      },
      project_id: PROJECT_ID,
      auto_slot: false,
      dry_run: false,
      enforce_quality: false,
      response_format: 'json',
    });
    expect(result.isError).toBe(true);
    expect(scheduleBodies()).toHaveLength(0);
    expect(result.content[0].text).toContain('not live for posting');
  });
});

describe('approval covers what publishes', () => {
  const approved = { caption: 'c', title: 't', platform: 'twitter', hashtags: [] };

  it.each([
    ['r2_key', { r2_key: 'swapped.jpg' }],
    ['r2_keys', { r2_keys: ['swapped.jpg'] }],
    ['media_urls', { media_urls: ['https://cdn.example.com/swapped.jpg'] }],
    ['job_id', { job_id: 'swapped' }],
    ['job_ids', { job_ids: ['swapped'] }],
    ['media_type', { media_type: 'VIDEO' }],
    ['platform_metadata', { platform_metadata: { youtube: { privacy_status: 'public' } } }],
  ])('refuses a post whose %s changed after approval', (field, change) => {
    expect(checkApprovalSnapshot({ ...approved, ...change }, approved, null)).toEqual({
      reason: 'approval_snapshot_mismatch',
      fields: [field],
    });
  });

  it.each([
    [
      { a: 1, b: 2 },
      { b: 2, a: 1 },
    ],
    [
      { b: 2, a: 1 },
      { a: 1, b: 2 },
    ],
  ])('accepts the same metadata in a different key order: %j', (first, second) => {
    const before = { ...approved, platform_metadata: { youtube: first } };
    const after = { ...approved, platform_metadata: { youtube: second } };
    expect(checkApprovalSnapshot(after, before, null)).toBeNull();
  });

  it('still accepts an unchanged post using only the original fields', () => {
    expect(checkApprovalSnapshot(approved, approved, null)).toBeNull();
  });
});

describe('a reviewer edit takes effect', () => {
  const post = {
    id: 'p',
    caption: 'c',
    platform: 'twitter',
    r2_key: 'old.jpg',
    platform_metadata: { youtube: { privacy_status: 'public' } },
  };

  it.each([
    ['r2_key', 'new.jpg'],
    ['r2_keys', ['a.jpg', 'b.jpg']],
    ['media_urls', ['https://cdn.example.com/a.jpg']],
    ['job_id', 'job-1'],
    ['job_ids', ['job-1']],
    ['media_type', 'VIDEO'],
    ['platform_metadata', { youtube: { privacy_status: 'private' } }],
  ])('applies an edited %s and still matches the approval', (field, value) => {
    const edited = { [field]: value };
    const result = applyApprovedEdit(post, edited);
    expect((result as Record<string, unknown>)[field]).toEqual(value);
    expect(checkApprovalSnapshot(result, post, edited)).toBeNull();
  });

  it('keeps the original edit fields working', () => {
    const edited = { caption: 'new', title: 't', hashtags: ['#a'] };
    expect(applyApprovedEdit(post, edited)).toMatchObject(edited);
  });
});

describe('schedule_content_plan on a stored plan, claim path', () => {
  const PLAN_ID = '66666666-6666-4666-8666-666666666666';
  const RECORDED_ACCOUNT = '99999999-9999-4999-8999-999999999999';
  const SENT_POST_ID = '77777777-7777-4777-8777-777777777777';
  const KEY = `plan-${'a'.repeat(48)}`;
  const SLOT = '2027-03-20T10:00:00.000Z';
  const STORED_CAPTION = CAPTION;
  const RECORDED_CAPTION = `${CAPTION} As recorded by the server.`;
  let server: ReturnType<typeof createMockServer>;
  type Answer = { data: any; error: string | null; failure?: any };

  const farSendBy = () => new Date(Date.now() + 150_000).toISOString();
  // The settle service answers each submitted result with its verdict.
  const settledAll = (body: any, outstanding: unknown[] = []): Answer => ({
    data: {
      success: true,
      outstanding,
      results: body.results.map((r: any) => ({
        post_id: r.post_id,
        result: r.outcome === 'success' ? 'settled' : 'failure_recorded',
      })),
    },
    error: null,
  });
  const grant = (postId: string, extra: Record<string, unknown> = {}) => ({
    post_id: postId,
    platform: 'twitter',
    result: 'claimed',
    key: KEY,
    slot: SLOT,
    send_by: farSendBy(),
    send: {
      caption: RECORDED_CAPTION,
      platform: 'twitter',
      connected_account_id: RECORDED_ACCOUNT,
    },
    ...extra,
  });
  const claimOk = (results: unknown[], outstanding: unknown[] = []): Answer => ({
    data: { success: true, plan_id: PLAN_ID, results, outstanding },
    error: null,
  });
  const httpFailure = (status: number, code?: string, error?: string): Answer => ({
    data: null,
    error: error ?? `Backend request failed (HTTP ${status}).`,
    failure: { kind: 'http', status, ...(code ? { code } : {}) },
  });

  function setup(opts: {
    posts?: Array<Record<string, unknown>>;
    claim: (body: any) => Answer;
    send?: (body: any) => Answer;
    settle?: (body: any) => Answer;
    payload?: Record<string, unknown>;
    banned?: string[];
    other?: (fn: string, body: any) => Promise<Answer | undefined>;
  }) {
    const posts = opts.posts ?? [
      { id: 'p1', caption: STORED_CAPTION, platform: 'twitter', schedule_at: SLOT },
    ];
    vi.clearAllMocks();
    vi.mocked(getDefaultProjectId).mockResolvedValue(PROJECT_ID);
    mockCallEdge.mockImplementation(async (fn: string, body: any) => {
      if (fn === 'mcp-data' && body.action === 'get-content-plan') {
        return {
          data: {
            success: true,
            plan: {
              id: PLAN_ID,
              project_id: PROJECT_ID,
              status: 'draft',
              plan_payload: { ...(opts.payload ?? {}), posts },
            },
          },
          error: null,
        };
      }
      if (fn === 'mcp-data' && body.action === 'list-plan-approvals') {
        return { data: { success: true, items: [] }, error: null };
      }
      if (fn === 'mcp-data' && body.action === 'content-safety-settings') {
        return {
          data: {
            success: true,
            custom_banned_terms: opts.banned ?? [],
            brand_avoid_patterns: [],
          },
          error: null,
        };
      }
      if (fn === 'mcp-data' && body.action === 'connected-accounts') {
        return {
          data: {
            success: true,
            accounts: Object.entries(ACCOUNTS).map(([platform, id]) => ({
              id,
              platform,
              project_id: PROJECT_ID,
              status: 'active',
            })),
          },
          error: null,
        };
      }
      const extra = await opts.other?.(fn, body);
      if (extra) return extra;
      if (fn === 'mcp-data' && body.action === 'plan-schedule-claim') return opts.claim(body);
      if (fn === 'mcp-data' && body.action === 'plan-schedule-settle') {
        return opts.settle?.(body) ?? settledAll(body);
      }
      if (fn === 'mcp-data' && body.action === 'update-plan-status') {
        return { data: { success: true }, error: null };
      }
      if (fn === 'schedule-post') {
        return (
          opts.send?.(body) ?? {
            data: {
              success: true,
              results: { any: { success: true, postId: SENT_POST_ID, jobId: 'job-1' } },
              scheduledAt: SLOT,
            },
            error: null,
          }
        );
      }
      return { data: null, error: `Unknown call ${fn}` };
    });
    server = createMockServer();
    registerDistributionTools(server as any);
  }

  async function run(extra: Record<string, unknown> = {}) {
    const result = await server.getHandler('schedule_content_plan')!({
      plan_id: PLAN_ID,
      auto_slot: false,
      dry_run: false,
      enforce_quality: false,
      response_format: 'json',
      ...extra,
    });
    return { result, envelope: JSON.parse(result.content[0].text) };
  }

  const dataCalls = (action: string): Array<Record<string, any>> =>
    mockCallEdge.mock.calls
      .filter(call => call[0] === 'mcp-data' && (call[1] as any).action === action)
      .map(call => call[1] as Record<string, any>);

  // The claim's recorded post is what is sent, so its LinkedIn metadata is
  // checked even when the caller's copy of the plan has none.
  const linkedinGrant = (send: Record<string, unknown>) =>
    grant('p1', {
      platform: 'linkedin',
      send: {
        caption: RECORDED_CAPTION,
        platform: 'linkedin',
        connected_account_id: RECORDED_ACCOUNT,
        ...send,
      },
    });
  const linkedinPosts = [
    { id: 'p1', caption: STORED_CAPTION, platform: 'linkedin', schedule_at: SLOT },
  ];

  it("sends the recorded post's LinkedIn audience", async () => {
    setup({
      posts: linkedinPosts,
      claim: () =>
        claimOk([
          linkedinGrant({ platform_metadata: { linkedin: { visibility: 'connections' } } }),
        ]),
    });
    const { result } = await run();
    expect(result.isError).toBe(false);
    const bodies = scheduleBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].platforms).toEqual(['LinkedIn']);
    expect(bodies[0].platformMetadata.linkedin).toEqual({ visibility: 'CONNECTIONS' });
  });

  it('stops a recorded LinkedIn post carrying a link card, before any media work', async () => {
    setup({
      posts: linkedinPosts,
      claim: () =>
        claimOk([
          linkedinGrant({
            media_url: 'https://cdn.example.com/photo.jpg',
            platform_metadata: { LinkedIn: { articleUrl: 'https://example.com/a' } },
          }),
        ]),
    });
    const { result } = await run();
    expect(scheduleBodies()).toHaveLength(0);
    expect(edgeCalls('upload-to-r2')).toBe(0);
    expect(result.content[0].text).toContain(LINKEDIN_LINK_CARD_UNSUPPORTED_TEXT);
    const [settle] = dataCalls('plan-schedule-settle');
    expect(settle.results[0]).toMatchObject({ outcome: 'failure', error_code: 'MEDIA_FINAL' });
  });

  it('sends exactly what the claim returned, on the recorded account', async () => {
    setup({ claim: () => claimOk([grant('p1')]) });
    const { result, envelope } = await run();
    expect(result.isError).toBe(false);
    const [body] = scheduleBodies();
    expect(scheduleBodies()).toHaveLength(1);
    expect(body.idempotencyKey).toBe(KEY);
    expect(body.scheduledAt).toBe(SLOT);
    expect(body.caption).toBe(RECORDED_CAPTION);
    // Local routing would have picked ACCOUNTS.Twitter; it is never consulted.
    expect(body.connectedAccountIds).toEqual({ Twitter: RECORDED_ACCOUNT });
    expect(dataCalls('connected-accounts')).toHaveLength(0);
    expect(body.planId).toBe(PLAN_ID);
    // Labels the recorded post leaves out are still added.
    expect(body.platformMetadata.twitter.isAiGenerated).toBe(true);
    expect(envelope.data.summary).toMatchObject({ scheduled: 1, failed: 0 });
  });

  it('claims with the stored time and one claim id, and settles once with the post id', async () => {
    setup({ claim: () => claimOk([grant('p1')]) });
    await run({ account_ids: { twitter: RECORDED_ACCOUNT } });
    const [claim] = dataCalls('plan-schedule-claim');
    expect(claim.plan_id).toBe(PLAN_ID);
    expect(claim.claim_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(claim.posts).toEqual([
      {
        post_id: 'p1',
        platform: 'twitter',
        slot: SLOT,
        slot_source: 'schedule_at',
        connected_account_id: RECORDED_ACCOUNT,
      },
    ]);
    const settles = dataCalls('plan-schedule-settle');
    expect(settles).toHaveLength(1);
    expect(settles[0].claim_id).toBe(claim.claim_id);
    expect(settles[0].results).toEqual([
      { post_id: 'p1', platform: 'twitter', outcome: 'success', scheduled_post_id: SENT_POST_ID },
    ]);
  });

  it('does not send once the send-by time is within the margin', async () => {
    setup({
      claim: () => claimOk([grant('p1', { send_by: new Date(Date.now() + 4_000).toISOString() })]),
    });
    const { result, envelope } = await run();
    expect(scheduleBodies()).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(envelope.data.posts[0]).toMatchObject({ id: 'p1', success: false, state: 'not_sent' });
    expect(envelope.data.posts[0].error).toBe(
      `The send window of this run's claim closed before the send. ${LOOK_FIRST_SENTENCE}`
    );
    expect(envelope.data.posts[0].retryable).toBe(false);
    expect(dataCalls('plan-schedule-settle')[0].results).toEqual([
      { post_id: 'p1', platform: 'twitter', outcome: 'failure', error_code: 'SEND_WINDOW_MISSED' },
    ]);
  });

  it('sends when the send-by time is comfortably ahead', async () => {
    setup({
      claim: () => claimOk([grant('p1', { send_by: new Date(Date.now() + 60_000).toISOString() })]),
    });
    await run();
    expect(scheduleBodies()).toHaveLength(1);
  });

  it.each([
    [
      { result: 'refused', reason: 'prior_post_failed', confirm_resend_required: true },
      /confirmation/i,
    ],
    [{ result: 'in_flight' }, /^An earlier attempt holds this post's claim\. /],
    [
      { result: 'changed', fields: ['caption'] },
      /differs from the server's record of it \(caption\)/i,
    ],
    [
      { result: 'refused', reason: 'retry_after_failure_wait', retry_at: SLOT },
      /earlier attempt for this post recorded a failure/i,
    ],
    [{ result: 'refused', reason: 'some_new_reason' }, /some_new_reason/],
  ])('does not send a post the server did not grant: %j', async (answer, message) => {
    setup({ claim: () => claimOk([{ post_id: 'p1', platform: 'twitter', ...answer }]) });
    const { result, envelope } = await run();
    expect(scheduleBodies()).toHaveLength(0);
    expect(dataCalls('plan-schedule-settle')).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(envelope.data.posts[0].error).toMatch(message);
    // every one of these is look-first: the one sentence, and never advice to run again
    expect(envelope.data.posts[0].error).toContain(LOOK_FIRST_SENTENCE);
    expect(envelope.data.posts[0].error).not.toMatch(/run again|in a few minutes|in a moment/i);
    expect(envelope.data.posts[0].retryable).toBe(false);
  });

  it('reports a post that is already scheduled without sending it again', async () => {
    setup({
      claim: () =>
        claimOk([
          {
            post_id: 'p1',
            platform: 'twitter',
            result: 'already_settled',
            post_id_scheduled: SENT_POST_ID,
          },
        ]),
    });
    const { result, envelope } = await run();
    expect(scheduleBodies()).toHaveLength(0);
    expect(result.isError).toBe(false);
    expect(envelope.data.posts[0]).toMatchObject({
      state: 'already_scheduled',
      post_id: SENT_POST_ID,
    });
    expect(envelope.data.summary).toMatchObject({ scheduled: 0, already_scheduled: 1, failed: 0 });
  });

  it.each([
    ['a 503 without the switched-off code', () => httpFailure(503)],
    ['a switch the server could not read', () => httpFailure(503, 'plan_schedule_unavailable')],
    [
      'an unknown-action answer on another status',
      () => httpFailure(404, undefined, 'Unknown action'),
    ],
    [
      'an unknown-action answer that carries a code',
      () => httpFailure(400, 'validation_error', 'Unknown action'),
    ],
    [
      'a longer unknown-action text',
      () => httpFailure(400, undefined, 'Unknown action: plan-schedule-claim'),
    ],
    ['the switched-off code on another status', () => httpFailure(500, 'plan_schedule_disabled')],
    ['a 401', () => httpFailure(401)],
    ['a 404', () => httpFailure(404)],
    ['a 429', () => httpFailure(429, 'rate_limited')],
    ['a 500', () => httpFailure(500)],
    ['a busy plan', () => httpFailure(409, 'plan_busy')],
    ['a missing permission', () => httpFailure(403, 'permission_denied')],
    ['a 400 that is not the unknown-action answer', () => httpFailure(400, undefined, 'Bad input')],
    [
      'a network error',
      (): Answer => ({ data: null, error: 'fetch failed', failure: { kind: 'network' } }),
    ],
    ['a timeout', (): Answer => ({ data: null, error: 'timed out', failure: { kind: 'timeout' } })],
    ['a body without results', (): Answer => ({ data: { success: true }, error: null })],
    [
      'a body that is not a success',
      (): Answer => ({ data: { success: false, results: [] }, error: null }),
    ],
    [
      'an incomplete grant',
      () => claimOk([grant('p1', { send: { caption: RECORDED_CAPTION, platform: 'twitter' } })]),
    ],
    ['a grant with no key', () => claimOk([grant('p1', { key: '' })])],
    ['no answer for the post', () => claimOk([])],
  ])('sends nothing and does not fall back on %s', async (_name, claim) => {
    setup({ claim });
    const { result } = await run();
    expect(scheduleBodies()).toHaveLength(0);
    expect(dataCalls('connected-accounts')).toHaveLength(0);
    expect(result.isError).toBe(true);
  });

  it.each([
    ['the switched-off code', () => httpFailure(503, 'plan_schedule_disabled')],
    ['a server without the feature', () => httpFailure(400, undefined, 'Unknown action')],
  ])('behaves as before on %s', async (_name, claim) => {
    setup({ claim });
    const { result, envelope } = await run();
    expect(result.isError).toBe(false);
    const [body] = scheduleBodies();
    expect(scheduleBodies()).toHaveLength(1);
    expect(body.caption).toBe(STORED_CAPTION);
    expect(body.connectedAccountIds).toEqual({ Twitter: ACCOUNTS.Twitter });
    expect(body.idempotencyKey).not.toBe(KEY);
    expect(body.idempotencyKey).toMatch(/^plan-[0-9a-f]{48}$/);
    expect(dataCalls('plan-schedule-settle')).toHaveLength(0);
    expect(dataCalls('update-plan-status')[0].plan_status).toBe('scheduled');
    expect(envelope.data.summary).toEqual({ total_posts: 1, scheduled: 1, failed: 0 });
    expect(envelope.data).not.toHaveProperty('still_to_schedule');
  });

  it.each([
    [
      (): Answer => ({ data: null, error: 'timed out', failure: { kind: 'timeout' } }),
      'SEND_OUTCOME_UNKNOWN',
    ],
    [() => httpFailure(500), 'SEND_OUTCOME_UNKNOWN'],
    [() => httpFailure(422, undefined, 'Caption too long'), 'REFUSED'],
    [() => httpFailure(400, undefined, 'Blocked by content safety'), 'SAFETY_BLOCKED'],
    [() => httpFailure(429), 'RATE_LIMITED'],
    [() => httpFailure(401), 'REFUSED'],
    [() => httpFailure(403, 'permission_denied'), 'REFUSED'],
    [() => httpFailure(404), 'SEND_OUTCOME_UNKNOWN'],
    [
      (): Answer => ({ data: { success: false, results: {} }, error: null }),
      'SEND_OUTCOME_UNKNOWN',
    ],
  ])('records a failed send %# with the right code and sends once', async (send, code) => {
    setup({ claim: () => claimOk([grant('p1')]), send });
    const { result } = await run();
    expect(scheduleBodies()).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(dataCalls('plan-schedule-settle')[0].results).toEqual([
      { post_id: 'p1', platform: 'twitter', outcome: 'failure', error_code: code },
    ]);
  });

  it('records a landed send with an unusable post id as unknown, never as a failure to resend', async () => {
    setup({
      claim: () => claimOk([grant('p1')]),
      send: () => ({
        data: {
          success: true,
          results: { any: { success: true, postId: 'post-1' } },
          scheduledAt: SLOT,
        },
        error: null,
      }),
    });
    const { result, envelope } = await run();
    // its outcome is unknown: it is never reported as scheduled, and it looks first
    expect(result.isError).toBe(true);
    expect(envelope.data.posts[0]).toMatchObject({
      success: false,
      state: 'failed',
      error: `The send answered without a post id. ${LOOK_FIRST_SENTENCE}`,
      retryable: false,
    });
    expect(dataCalls('plan-schedule-settle')[0].results[0]).toMatchObject({
      outcome: 'failure',
      error_code: 'SEND_OUTCOME_UNKNOWN',
    });
  });

  it('does not send again when recording the outcome fails', async () => {
    setup({ claim: () => claimOk([grant('p1')]), settle: () => httpFailure(500) });
    const { envelope } = await run();
    expect(scheduleBodies()).toHaveLength(1);
    expect(dataCalls('plan-schedule-settle')).toHaveLength(1);
    expect(envelope.data.notes).toEqual([LOOK_FIRST_NOTE, SETTLE_UNCONFIRMED_NOTE]);
  });

  it('a settle call that throws after the send still answers, and the answer looks first', async () => {
    setup({
      claim: () => claimOk([grant('p1')]),
      settle: () => {
        throw new Error('settle call threw');
      },
    });
    const { envelope } = await run();
    expect(scheduleBodies()).toHaveLength(1);
    expect(envelope.data.posts[0]).toMatchObject({ success: true, post_id: SENT_POST_ID });
    expect(envelope.data.notes).toEqual([LOOK_FIRST_NOTE, SETTLE_UNCONFIRMED_NOTE]);
  });

  it('claims and settles in batches of ten, and stops sending when a later claim fails', async () => {
    const posts = Array.from({ length: 12 }, (_, i) => ({
      id: `p${i + 1}`,
      caption: STORED_CAPTION,
      platform: 'twitter',
      schedule_at: new Date(Date.parse(SLOT) + i * 3_600_000).toISOString(),
    }));
    let calls = 0;
    setup({
      posts,
      claim: body => {
        calls += 1;
        return calls === 1
          ? claimOk(body.posts.map((p: any) => grant(p.post_id, { slot: p.slot })))
          : httpFailure(500);
      },
    });
    const { result, envelope } = await run({ batch_size: 10 });
    const claims = dataCalls('plan-schedule-claim');
    expect(claims.map(c => c.posts.length)).toEqual([10, 2]);
    expect(new Set(claims.map(c => c.claim_id)).size).toBe(1);
    expect(scheduleBodies()).toHaveLength(10);
    expect(dataCalls('plan-schedule-settle').map(c => c.results.length)).toEqual([10]);
    expect(result.isError).toBe(true);
    expect(envelope.data.summary).toMatchObject({ scheduled: 10, failed: 2 });
  });

  it('a later claim call that throws after a batch was sent still answers, and looks first', async () => {
    const posts = Array.from({ length: 22 }, (_, i) => ({
      id: `p${i + 1}`,
      caption: STORED_CAPTION,
      platform: 'twitter',
      schedule_at: new Date(Date.parse(SLOT) + i * 3_600_000).toISOString(),
    }));
    let calls = 0;
    setup({
      posts,
      claim: body => {
        calls += 1;
        if (calls === 2) throw new Error('claim call threw');
        return claimOk(body.posts.map((p: any) => grant(p.post_id, { slot: p.slot })));
      },
    });
    const { envelope } = await run({ batch_size: 10 });
    expect(dataCalls('plan-schedule-claim').map(c => c.posts.length)).toEqual([10, 10]);
    expect(scheduleBodies()).toHaveLength(10);
    expect(envelope.data.summary).toMatchObject({ scheduled: 10, failed: 12 });
    const row = (id: string) => envelope.data.posts.find((p: any) => p.id === id);
    expect(row('p11')).toMatchObject({
      success: false,
      state: 'not_sent',
      error: `The server could not record this post before sending. ${LOOK_FIRST_SENTENCE}`,
      retryable: false,
    });
    expect(row('p21')).toMatchObject({
      success: false,
      state: 'not_sent',
      error: lookFirstElsewhereText('transport'),
      retryable: false,
    });
  });

  it('a second ask for a retimed post that throws still answers, and looks first', async () => {
    let calls = 0;
    setup({
      claim: () => {
        calls += 1;
        if (calls === 2) throw new Error('claim call threw');
        return claimOk([
          {
            post_id: 'p1',
            platform: 'twitter',
            result: 'refused',
            reason: 'slot_mismatch',
            slot: new Date(Date.parse(SLOT) + 3_600_000).toISOString(),
          },
        ]);
      },
    });
    const { envelope } = await run();
    expect(calls).toBe(2);
    expect(scheduleBodies()).toHaveLength(0);
    expect(envelope.data.posts[0]).toMatchObject({ success: false, retryable: false });
    expect(envelope.data.posts[0].error).toContain(LOOK_FIRST_SENTENCE);
  });

  it('lists what the server says is still to schedule', async () => {
    setup({
      claim: () => claimOk([grant('p1')]),
      settle: body =>
        settledAll(body, [{ post_id: 'p9', state: 'blocked', reason: 'approval_pending' }]),
    });
    const { envelope } = await run();
    expect(envelope.data.still_to_schedule).toEqual([
      { post_id: 'p9', reason: 'approval_pending' },
    ]);
  });

  it('leaves a quality-failed post out of the claim', async () => {
    setup({
      posts: [
        { id: 'p1', caption: STORED_CAPTION, platform: 'twitter', schedule_at: SLOT },
        { id: 'p2', caption: 'x', platform: 'twitter', schedule_at: SLOT },
      ],
      claim: body => claimOk(body.posts.map((p: any) => grant(p.post_id))),
    });
    const { envelope } = await run({ enforce_quality: true, quality_threshold: 35 });
    const claimed = dataCalls('plan-schedule-claim').flatMap(c =>
      c.posts.map((p: any) => p.post_id)
    );
    expect(claimed).not.toContain('p2');
    expect(envelope.data.posts.find((p: any) => p.id === 'p2').error_type).toBe('quality');
  });

  it('works out a time from the plan dates when a post has none, ignoring auto_slot', async () => {
    setup({
      payload: { start_date: '2027-03-20', end_date: '2027-03-26', timezone: 'America/New_York' },
      posts: [
        { id: 'a', caption: STORED_CAPTION, platform: 'twitter', day: 1 },
        { id: 'b', caption: STORED_CAPTION, platform: 'twitter', day: 1 },
        {
          id: 'c',
          caption: STORED_CAPTION,
          platform: 'twitter',
          day: 3,
          draft_brief: { suggested_local_time: '09:30' },
        },
        { id: 'd', caption: STORED_CAPTION, platform: 'twitter' },
      ],
      claim: () => claimOk([]),
    });
    await run({ auto_slot: true });
    const [claim] = dataCalls('plan-schedule-claim');
    expect(claim.posts.slice(0, 3)).toEqual([
      {
        post_id: 'a',
        platform: 'twitter',
        slot: '2027-03-20T10:00:00.000Z',
        slot_source: 'default_10utc',
      },
      {
        post_id: 'b',
        platform: 'twitter',
        slot: '2027-03-20T12:00:00.000Z',
        slot_source: 'default_10utc',
      },
      // 09:30 in New York on 22 March 2027 is 13:30 UTC (daylight time).
      {
        post_id: 'c',
        platform: 'twitter',
        slot: '2027-03-22T13:30:00.000Z',
        slot_source: 'suggested_local_time',
      },
    ]);
    // No planned date: still sent for the server to rule on.
    expect(claim.posts[3]).toMatchObject({ post_id: 'd', slot_source: 'default_10utc' });
  });

  describe('look first: one rule, one sentence, beside any post that may be live', () => {
    // A negation near sent / posted / published, in any form a reader would take as "nothing went out".
    const SAYS_NOT_SENT =
      /\b(not|never|no)\b[^.]{0,20}\b(sent|posted|published)\b|n't[^.]{0,20}\b(sent|posted|published)\b|nothing was (sent|posted|published)/i;
    const RERUN_WORDS =
      /run again|run this plan again in|in a few minutes|in a moment|running again is safe|will not post it twice|new schedule time|then run/i;
    const SAME_CONTENT = 'POSSIBLE_DUPLICATE_OUTCOME_UNKNOWN';
    const sameContent409 = (id?: string): Answer => ({
      data: null,
      error: `${SAME_CONTENT}: an earlier post may already be live`,
      failure: {
        kind: 'http',
        status: 409,
        code: SAME_CONTENT,
        ...(id ? { details: { earlier_post_id: id } } : {}),
      },
    });
    const twoPosts = () => [
      { id: 'p1', caption: STORED_CAPTION, platform: 'twitter', schedule_at: SLOT },
      { id: 'p2', caption: `${STORED_CAPTION} Two.`, platform: 'instagram', schedule_at: SLOT },
    ];
    const lookup = {
      post_id: 'p1',
      platform: 'twitter',
      result: 'refused',
      reason: 'lookup_unavailable',
    };
    const shown = (envelope: any): string[] => [
      ...envelope.data.posts.map((p: any) => p.error ?? ''),
      ...(envelope.data.notes ?? []),
    ];

    it('PLAIN_RERUN_REASONS is batch_limit only, and every known reason is in exactly one list', () => {
      expect(PLAIN_RERUN_REASONS).toEqual(['batch_limit']);
      for (const reason of PLAN_CLAIM_KNOWN_REASONS) {
        const answer = { result: reason === 'batch_limit' ? 'deferred' : 'refused', reason };
        expect([reason, planClaimLookFirst(answer)]).toEqual([
          reason,
          !PLAIN_RERUN_REASONS.includes(reason),
        ]);
      }
      expect(planClaimLookFirst({ result: 'refused', reason: 'a_reason_added_later' })).toBe(true);
      expect(planClaimLookFirst({ result: 'deferred', reason: 'a_reason_added_later' })).toBe(true);
      expect(planClaimLookFirst({ result: 'already_settled' })).toBe(false);
    });

    it('every look-first text ends with the one sentence, gives no rerun advice and never says "not sent"', () => {
      const answers: Array<Record<string, unknown>> = [
        ...PLAN_CLAIM_KNOWN_REASONS.filter(r => r !== 'batch_limit').map(reason => ({
          result: 'refused',
          reason,
        })),
        { result: 'in_flight' },
        { result: 'changed', fields: ['caption'] },
        { result: 'state_reset' },
        { result: 'unknown_post' },
        { result: 'refused' },
        { result: 'refused', reason: 'a_reason_added_later' },
      ];
      const texts = [
        ...answers.map(a => planClaimReasonText(a)),
        SEND_OUTCOME_UNKNOWN_TEXT,
        planResendRefusalText(`${SAME_CONTENT}: x`, sameContent409().failure)!,
        planSendFailedText('EARLIER_ATTEMPT_FAILED: x', { kind: 'http', status: 409 }),
        planSendFailedText(null, { kind: 'http', status: 409 }),
        planSendFailedText('Run again now', { kind: 'http', status: 403, code: 'Run again now!' }),
        planSendFailedText('x', { kind: 'http', status: 400, code: 'validation_error' }),
        planSendFailedText('Please retry.', { kind: 'network' }),
        SETTLE_UNCONFIRMED_NOTE,
        ...(
          [
            'quality',
            'safety',
            'platform_policy',
            'rate_limit',
            'transport',
            'unknown',
            undefined,
          ] as const
        ).map(k => lookFirstElsewhereText(k)),
        LOOK_FIRST_NOTE,
      ];
      for (const text of texts) {
        expect(text).toMatch(
          /Do not run this plan again until the person has looked at what is already scheduled or published for this content\.(?: Earlier post id: [0-9a-f-]{36})?$/
        );
        expect([text, SAYS_NOT_SENT.test(text)]).toEqual([text, false]);
        expect([text, RERUN_WORDS.test(text)]).toEqual([text, false]);
        expect(text).not.toMatch(/Twitter|Instagram|TikTok|YouTube|the platform/);
      }
    });

    it('applyLookFirstRule (pure): one pass over rows and notes; an unregistered failed row is look-first', () => {
      const ok = { success: true, error: undefined as string | undefined };
      const plainRow = () => ({
        success: false,
        error: 'Not processed in this run. Run again to continue.',
        error_type: 'transport',
        retryable: true,
      });
      const notes = () => [
        { text: 'advice and a fact', fact: 'a fact' },
        { text: 'advice only', fact: null },
      ];
      // every failed row registered as plain, no look-first note: nothing changes
      const alone = plainRow();
      const quiet = notes();
      expect(applyLookFirstRule([ok, alone], quiet, new Map([[alone, 'fix it']]))).toBe(false);
      expect(alone).toEqual(plainRow());
      expect(quiet).toEqual(notes());
      // a failed row nobody registered is look-first: fixed words when it lacks the sentence
      const stray = {
        success: false,
        error: 'Try again shortly.',
        error_type: 'unknown',
        retryable: true,
      };
      const beside = plainRow();
      const withStray = notes();
      expect(
        applyLookFirstRule([ok, stray, beside], withStray, new Map([[beside, 'fix it']]))
      ).toBe(true);
      expect(stray).toEqual({
        success: false,
        error: lookFirstElsewhereText('unknown'),
        error_type: 'unknown',
        retryable: false,
      });
      expect(beside).toEqual({ ...plainRow(), error: 'fix it', retryable: false });
      expect(ok.error).toBeUndefined();
      expect(withStray).toEqual([
        { text: LOOK_FIRST_NOTE, fact: LOOK_FIRST_NOTE },
        { text: 'a fact', fact: 'a fact' },
      ]);
      // a look-first row keeps its own words when they include the sentence, and is not retryable
      const marked = { success: false, error: `fact. ${LOOK_FIRST_SENTENCE}`, retryable: true };
      expect(applyLookFirstRule([marked], [], new Map())).toBe(true);
      expect(marked).toEqual({
        success: false,
        error: `fact. ${LOOK_FIRST_SENTENCE}`,
        retryable: false,
      });
      // a look-first NOTE alone makes the whole answer look-first
      const besideNote = plainRow();
      const noteFirst = [{ text: 'x', fact: 'x', lookFirst: true as const }];
      expect(
        applyLookFirstRule([ok, besideNote], noteFirst, new Map([[besideNote, 'fix it']]))
      ).toBe(true);
      expect(besideNote.retryable).toBe(false);
      expect(besideNote.error).toBe('fix it');
      expect(noteFirst).toEqual([
        { text: LOOK_FIRST_NOTE, fact: LOOK_FIRST_NOTE },
        { text: 'x', fact: 'x' },
      ]);
    });

    it("today's words on a lost send answer are gone: the row is look-first and not retryable", async () => {
      setup({
        claim: () => claimOk([grant('p1')]),
        send: () => ({ data: null, error: 'timed out', failure: { kind: 'timeout' } }),
      });
      const { envelope } = await run();
      const [row] = envelope.data.posts;
      expect(row.error).toBe(SEND_OUTCOME_UNKNOWN_TEXT);
      expect(row.retryable).toBe(false);
      expect(JSON.stringify(envelope)).not.toMatch(/running again is safe|will not post it twice/);
    });

    it('a 409 on the send is look-first, whatever its code: the same sentence, no platform named', async () => {
      setup({
        claim: () => claimOk([grant('p1')]),
        send: () => ({
          data: null,
          error: 'EARLIER_ATTEMPT_FAILED: this key already made a post',
          failure: { kind: 'http', status: 409 },
        }),
      });
      const { envelope } = await run();
      const [row] = envelope.data.posts;
      expect(row.error).toBe(
        `The server answered EARLIER_ATTEMPT_FAILED (HTTP 409). ${LOOK_FIRST_SENTENCE}`
      );
      expect(row.retryable).toBe(false);
      expect(row.error).not.toMatch(/already made a post|key/);
    });

    it('a lookup failure beside a same-content refusal: no platform is named and both rows look first', async () => {
      const EARLIER = '0e0e0e0e-0000-4000-8000-0000000000aa';
      setup({
        posts: twoPosts(),
        claim: body =>
          claimOk([lookup, grant('p2', { platform: 'instagram', slot: body.posts[1].slot })]),
        send: () => sameContent409(EARLIER),
      });
      const { envelope } = await run();
      const [p1, p2] = ['p1', 'p2'].map(id => envelope.data.posts.find((p: any) => p.id === id));
      expect(p1.error).toBe(
        `The server could not check existing posts for this post. ${LOOK_FIRST_SENTENCE}`
      );
      expect(p2.error).toBe(
        'The server refused this send: an earlier post with the same content has an unknown outcome. ' +
          `${LOOK_FIRST_SENTENCE} Earlier post id: ${EARLIER}`
      );
      for (const text of shown(envelope)) {
        expect(text).not.toMatch(/Twitter|Instagram|twitter|instagram/);
        expect([text, SAYS_NOT_SENT.test(text)]).toEqual([text, false]);
        expect([text, RERUN_WORDS.test(text)]).toEqual([text, false]);
      }
      expect([p1.retryable, p2.retryable]).toEqual([false, false]);
    });

    it('a plain deferral alone keeps its words and stays retryable', async () => {
      setup({
        posts: twoPosts(),
        claim: () =>
          claimOk([
            grant('p1'),
            { post_id: 'p2', platform: 'instagram', result: 'deferred', reason: 'batch_limit' },
          ]),
      });
      const { envelope } = await run();
      const p2 = envelope.data.posts.find((p: any) => p.id === 'p2');
      expect(p2.error).toBe('Not processed in this run. Run again to continue.');
      expect(p2.retryable).toBe(true);
    });

    it('a plain deferral BESIDE a look-first row gets the fixed words; the outstanding reason text is withheld', async () => {
      setup({
        posts: twoPosts(),
        claim: () =>
          claimOk(
            [
              lookup,
              { post_id: 'p2', platform: 'instagram', result: 'deferred', reason: 'batch_limit' },
            ],
            [{ post_id: 'p3', reason: 'Run again to continue.' }]
          ),
      });
      const { envelope } = await run();
      const p2 = envelope.data.posts.find((p: any) => p.id === 'p2');
      expect(p2.error).toBe(lookFirstElsewhereText(p2.error_type));
      expect(p2.retryable).toBe(false);
      expect(envelope.data.still_to_schedule).toEqual([{ post_id: 'p3' }]);
      for (const text of shown(envelope))
        expect([text, RERUN_WORDS.test(text)]).toEqual([text, false]);
    });

    it('a slot that passed is look-first: no retime advice, also on the run after a released claim', async () => {
      setup({
        claim: () =>
          claimOk([
            { post_id: 'p1', platform: 'twitter', result: 'refused', reason: 'slot_passed' },
          ]),
      });
      const { envelope } = await run();
      const [row] = envelope.data.posts;
      expect(row.error).toBe(
        `Its planned time is less than five minutes away or has passed. ${LOOK_FIRST_SENTENCE}`
      );
      expect(row.error).not.toMatch(/new schedule time|then run again/i);
      expect(row.retryable).toBe(false);
    });

    // Every failed row whose answer is not definitive is look-first; a plain deferral beside it
    // loses its rerun words. One case for each path that leaves a send's outcome unknown.
    const deferredP2 = {
      post_id: 'p2',
      platform: 'instagram',
      result: 'deferred',
      reason: 'batch_limit',
    };
    const expectSiblingWithheld = (envelope: any) => {
      const p2 = envelope.data.posts.find((p: any) => p.id === 'p2');
      expect(p2.error).toBe(lookFirstElsewhereText(p2.error_type));
      expect(p2.retryable).toBe(false);
      for (const text of shown(envelope)) {
        expect([text, RERUN_WORDS.test(text)]).toEqual([text, false]);
        expect([text, SAYS_NOT_SENT.test(text)]).toEqual([text, false]);
      }
    };
    it('a stored-plan send that throws: look-first, not retryable; the deferral beside it is withheld', async () => {
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grant('p1'), deferredP2]),
        send: () => {
          throw new Error('socket hang up');
        },
      });
      const { envelope } = await run();
      const p1 = envelope.data.posts.find((p: any) => p.id === 'p1');
      expect(p1).toMatchObject({
        success: false,
        error: SEND_OUTCOME_UNKNOWN_TEXT,
        retryable: false,
      });
      expectSiblingWithheld(envelope);
    });
    it('a send that answers OK with no post id is not scheduled; with failure_recorded it stays look-first', async () => {
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grant('p1'), deferredP2]),
        send: () => ({
          data: { success: true, results: { any: { success: true } }, scheduledAt: SLOT },
          error: null,
        }),
        settle: () => ({
          data: {
            success: true,
            outstanding: [],
            results: [{ post_id: 'p1', result: 'failure_recorded' }],
          },
          error: null,
        }),
      });
      const { envelope } = await run();
      const p1 = envelope.data.posts.find((p: any) => p.id === 'p1');
      expect(p1).toMatchObject({ success: false, state: 'failed', retryable: false });
      expect(p1.error).toBe(`The send answered without a post id. ${LOOK_FIRST_SENTENCE}`);
      expect(envelope.data.summary.scheduled).toBe(0);
      expectSiblingWithheld(envelope);
    });
    it('a send accepted that the server cannot confirm (rejected_unverified) is look-first; the deferral is withheld', async () => {
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grant('p1'), deferredP2]),
        settle: () => ({
          data: {
            success: true,
            outstanding: [],
            results: [{ post_id: 'p1', result: 'rejected_unverified' }],
          },
          error: null,
        }),
      });
      const { envelope } = await run();
      const p1 = envelope.data.posts.find((p: any) => p.id === 'p1');
      expect(p1.error).toBe(
        `The send was accepted but the server could not confirm a live scheduled post (rejected_unverified). ${LOOK_FIRST_SENTENCE}`
      );
      expect(p1.retryable).toBe(false);
      expectSiblingWithheld(envelope);
    });
    it('a claim answer that omits a post: look-first for it, and the deferral beside it is withheld', async () => {
      setup({ posts: twoPosts(), claim: () => claimOk([deferredP2]) });
      const { envelope } = await run();
      const p1 = envelope.data.posts.find((p: any) => p.id === 'p1');
      expect(p1).toMatchObject({
        success: false,
        error: `The server gave no answer for this post. ${LOOK_FIRST_SENTENCE}`,
        retryable: false,
      });
      expect(scheduleBodies()).toHaveLength(0);
      expectSiblingWithheld(envelope);
    });
    it('a claim call that fails: every post of the batch looks first', async () => {
      setup({ posts: twoPosts(), claim: () => httpFailure(503) });
      const { envelope } = await run();
      for (const p of envelope.data.posts) {
        expect(p.error).toBe(
          `The server could not record this post before sending. ${LOOK_FIRST_SENTENCE}`
        );
        expect(p.retryable).toBe(false);
      }
      expect(scheduleBodies()).toHaveLength(0);
    });
    it('a 422 on the send is look-first too: the send was made, and the server words are withheld', async () => {
      setup({
        claim: () => claimOk([grant('p1')]),
        send: () => httpFailure(422, undefined, 'TIKTOK_PRIVACY_LEVEL_REQUIRED: privacy level'),
      });
      const { envelope } = await run();
      expect(envelope.data.posts[0].error).toBe(
        `The server answered TIKTOK_PRIVACY_LEVEL_REQUIRED (HTTP 422). ${LOOK_FIRST_SENTENCE}`
      );
      expect(envelope.data.posts[0].retryable).toBe(false);
    });

    it('the text form shows the same words', async () => {
      setup({
        claim: () => claimOk([grant('p1')]),
        send: () => ({ data: null, error: 'timed out', failure: { kind: 'timeout' } }),
      });
      const result = await server.getHandler('schedule_content_plan')!({
        plan_id: PLAN_ID,
        auto_slot: false,
        dry_run: false,
        enforce_quality: false,
        response_format: 'text',
      });
      const text = result.content[0].text as string;
      expect(text).toContain(SEND_OUTCOME_UNKNOWN_TEXT);
      expect(text).not.toMatch(/running again is safe/);
    });

    // Two posts on a stored plan: p2's send is told apart by its recorded caption.
    const P2_CAPTION = `${RECORDED_CAPTION} Two.`;
    const grantP2 = (send: Record<string, unknown> = {}) =>
      grant('p2', {
        platform: 'instagram',
        send: {
          caption: P2_CAPTION,
          platform: 'twitter',
          connected_account_id: RECORDED_ACCOUNT,
          ...send,
        },
      });
    const sendBy = (p1: () => Answer, p2: () => Answer) => (body: any) =>
      body.caption === P2_CAPTION ? p2() : p1();
    const sent = (): Answer => ({
      data: {
        success: true,
        results: { any: { success: true, postId: SENT_POST_ID, jobId: 'job-1' } },
        scheduledAt: SLOT,
      },
      error: null,
    });
    const inFlightP1 = { post_id: 'p1', platform: 'twitter', result: 'in_flight' };
    const rowOf = (envelope: any, id: string) => envelope.data.posts.find((p: any) => p.id === id);
    const noRerunWordsShown = (envelope: any) => {
      for (const text of shown(envelope)) {
        expect([text, RERUN_WORDS.test(text)]).toEqual([text, false]);
      }
      for (const p of envelope.data.posts) if (!p.success) expect(p.retryable).toBe(false);
    };

    it('a post with an unusable time keeps its rerun words alone, and only its fix beside a look-first row', async () => {
      const badTime = {
        id: 'p2',
        caption: STORED_CAPTION,
        platform: 'twitter',
        schedule_at: 'next tuesday',
      };
      setup({ posts: [badTime], claim: () => claimOk([]) });
      const alone = await run();
      expect(rowOf(alone.envelope, 'p2').error).toBe(
        'Its schedule time is not a valid date. Fix the time, then run again.'
      );
      setup({
        posts: [
          { id: 'p1', caption: STORED_CAPTION, platform: 'twitter', schedule_at: SLOT },
          badTime,
        ],
        claim: () => claimOk([inFlightP1]),
      });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p2')).toMatchObject({
        error: 'Its schedule time is not a valid date. Fix the time.',
        retryable: false,
      });
      noRerunWordsShown(envelope);
    });

    it('a post whose media could not be prepared is retryable alone, and not beside a look-first row', async () => {
      const media = { media_url: 'https://cdn.example.com/photo.jpg' };
      setup({ posts: [twoPosts()[1]], claim: () => claimOk([grantP2(media)]) });
      const alone = await run();
      expect(rowOf(alone.envelope, 'p2')).toMatchObject({
        error_type: 'transport',
        retryable: true,
      });
      setup({ posts: twoPosts(), claim: () => claimOk([inFlightP1, grantP2(media)]) });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p2')).toMatchObject({
        error: 'The media of this post could not be prepared.',
        error_type: 'transport',
        retryable: false,
      });
      noRerunWordsShown(envelope);
    });

    it('a settlement answer with no verdict for an accepted post: it still counts, and the answer looks first', async () => {
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grant('p1'), deferredP2]),
        settle: () => ({ data: { success: true, outstanding: [], results: [] }, error: null }),
      });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p1')).toMatchObject({ success: true, state: 'scheduled' });
      expect(envelope.data.summary).toMatchObject({ scheduled: 1, failed: 1 });
      expect(envelope.data.notes).toEqual([LOOK_FIRST_NOTE, SETTLE_UNCONFIRMED_NOTE]);
      expectSiblingWithheld(envelope);
    });

    it('a settlement answer that misses one of several posts makes the whole answer look first', async () => {
      const p3 = { id: 'p3', caption: STORED_CAPTION, platform: 'twitter', schedule_at: SLOT };
      setup({
        posts: [...twoPosts(), p3],
        claim: () =>
          claimOk([
            grant('p1'),
            grantP2(),
            { post_id: 'p3', platform: 'twitter', result: 'deferred', reason: 'batch_limit' },
          ]),
        settle: () => ({
          data: { success: true, outstanding: [], results: [{ post_id: 'p1', result: 'settled' }] },
          error: null,
        }),
      });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p1')).toMatchObject({ success: true });
      expect(rowOf(envelope, 'p2')).toMatchObject({ success: true });
      expect(envelope.data.notes).toEqual([LOOK_FIRST_NOTE, SETTLE_UNCONFIRMED_NOTE]);
      expect(rowOf(envelope, 'p3')).toMatchObject({
        error: lookFirstElsewhereText('platform_policy'),
        retryable: false,
      });
      noRerunWordsShown(envelope);
    });

    it('a settlement answer with a verdict for every post leaves a plain deferral its words', async () => {
      setup({ posts: twoPosts(), claim: () => claimOk([grant('p1'), deferredP2]) });
      const { envelope } = await run();
      expect(envelope.data).not.toHaveProperty('notes');
      expect(rowOf(envelope, 'p2')).toMatchObject({
        error: 'Not processed in this run. Run again to continue.',
        retryable: true,
      });
    });

    it('accepted sends whose outcome could not be recorded still count, and the answer looks first', async () => {
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grant('p1'), deferredP2]),
        settle: () => httpFailure(500),
      });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p1')).toMatchObject({ success: true, state: 'scheduled' });
      expect(envelope.data.summary).toMatchObject({ scheduled: 1, failed: 1 });
      expect(envelope.data.notes).toEqual([LOOK_FIRST_NOTE, SETTLE_UNCONFIRMED_NOTE]);
      expectSiblingWithheld(envelope);
    });

    it('a plain 400 on the send is look-first; the deferral beside it loses its rerun words', async () => {
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grant('p1'), deferredP2]),
        send: () => httpFailure(400, undefined, 'Bad input; fix it and run again.'),
      });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p1')).toMatchObject({
        error: `The server answered HTTP 400. ${LOOK_FIRST_SENTENCE}`,
        retryable: false,
      });
      expectSiblingWithheld(envelope);
    });

    it('a time the server refused on a stored-plan send states the fact only; the deferral beside it is withheld', async () => {
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grant('p1'), deferredP2]),
        send: () =>
          httpFailure(
            400,
            'PLAN_SLOT_PASSED',
            'PLAN_SLOT_PASSED: Its planned time has passed. Give the post a new schedule time, then run again.'
          ),
      });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p1')).toMatchObject({
        error:
          'The server answered PLAN_SLOT_PASSED (HTTP 400). ' +
          `Its planned time is less than five minutes away or has passed. ${LOOK_FIRST_SENTENCE}`,
        retryable: false,
      });
      expectSiblingWithheld(envelope);
    });

    it('a 403 on the send names its code and status, then the one sentence', async () => {
      setup({
        claim: () => claimOk([grant('p1')]),
        send: () =>
          httpFailure(403, 'permission_denied', 'permission_denied: ask an admin, then retry'),
      });
      const { envelope } = await run();
      expect(envelope.data.posts[0]).toMatchObject({
        error: `The server answered permission_denied (HTTP 403). ${LOOK_FIRST_SENTENCE}`,
        error_type: 'platform_policy',
        retryable: false,
      });
    });

    it('a send that throws beside a rate-limited send: both are look-first', async () => {
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grant('p1'), grantP2()]),
        send: sendBy(
          () => {
            throw new Error('socket hang up');
          },
          () => httpFailure(429, undefined, 'Rate limit exceeded. Wait 60s before retrying.')
        ),
      });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p1').error).toBe(SEND_OUTCOME_UNKNOWN_TEXT);
      expect(rowOf(envelope, 'p2')).toMatchObject({
        error: `The server answered HTTP 429. ${LOOK_FIRST_SENTENCE}`,
        error_type: 'rate_limit',
        retryable: false,
      });
      noRerunWordsShown(envelope);
    });

    it('a send with no post id beside a 422: both are look-first, no server words', async () => {
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grant('p1'), grantP2()]),
        send: sendBy(
          () => ({ data: { success: true, results: { any: { success: true } } }, error: null }),
          () => httpFailure(422, undefined, 'CAPTION_TOO_LONG: shorten it, then run again')
        ),
      });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p1').error).toBe(
        `The send answered without a post id. ${LOOK_FIRST_SENTENCE}`
      );
      expect(rowOf(envelope, 'p2').error).toBe(
        `The server answered CAPTION_TOO_LONG (HTTP 422). ${LOOK_FIRST_SENTENCE}`
      );
      noRerunWordsShown(envelope);
    });

    it('an accepted send the server cannot confirm, beside a post with refused media: the media row states its fix', async () => {
      setup({
        posts: twoPosts(),
        claim: () =>
          claimOk([
            grant('p1'),
            grantP2({ media_url: 'https://blocked.test/photo.jpg', media_type: 'IMAGE' }),
          ]),
        settle: () => ({
          data: {
            success: true,
            outstanding: [],
            results: [{ post_id: 'p1', result: 'rejected_unverified' }],
          },
          error: null,
        }),
      });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p1').error).toContain('(rejected_unverified)');
      expect(rowOf(envelope, 'p2')).toMatchObject({
        error: 'The media of this post cannot be used. Fix the media.',
        error_type: 'platform_policy',
        retryable: false,
      });
      noRerunWordsShown(envelope);
    });

    it('a claim answer that omits a post, beside a 403 send: both look first', async () => {
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grantP2()]),
        send: () => httpFailure(403, 'permission_denied'),
      });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p1').error).toBe(
        `The server gave no answer for this post. ${LOOK_FIRST_SENTENCE}`
      );
      expect(rowOf(envelope, 'p2').error).toBe(
        `The server answered permission_denied (HTTP 403). ${LOOK_FIRST_SENTENCE}`
      );
      noRerunWordsShown(envelope);
    });

    it('a changed claim with no scheduled post states only the field, beside a 500 send that names its code', async () => {
      setup({
        posts: twoPosts(),
        claim: () =>
          claimOk([
            { post_id: 'p1', platform: 'twitter', result: 'changed', fields: ['schedule_at'] },
            grantP2(),
          ]),
        send: () => httpFailure(500, 'internal_error', 'internal_error: please try again'),
      });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p1').error).toBe(
        `The post differs from the server's record of it (schedule_at). ${LOOK_FIRST_SENTENCE}`
      );
      expect(rowOf(envelope, 'p2').error).toBe(
        `The server answered internal_error (HTTP 500). ${LOOK_FIRST_SENTENCE}`
      );
      noRerunWordsShown(envelope);
    });

    it('a post the quality check stopped is never attempted: it leaves a plain deferral its words, on both paths', async () => {
      const GOOD =
        'Want faster growth? Here is the 3-step workflow we use every week to plan posts. Save this and follow for more.';
      const banned = `${GOOD} forbiddenword`;
      setup({
        posts: [
          { id: 'p1', caption: GOOD, platform: 'twitter', schedule_at: SLOT },
          { id: 'p2', caption: banned, platform: 'twitter', schedule_at: SLOT },
        ],
        banned: ['forbiddenword'],
        claim: () => claimOk([{ ...deferredP2, post_id: 'p1', platform: 'twitter' }]),
      });
      const stored = await run({ enforce_quality: true, quality_threshold: 0 });
      expect(rowOf(stored.envelope, 'p2').error).toMatch(/^Quality gate failed/);
      expect(rowOf(stored.envelope, 'p1')).toMatchObject({
        error: 'Not processed in this run. Run again to continue.',
        retryable: true,
      });
      // the unsaved path: the quality row beside a post whose media could not be stored
      const unsaved = await server.getHandler('schedule_content_plan')!({
        plan: {
          posts: [
            { id: 'u1', caption: banned, platform: 'twitter', schedule_at: SLOT },
            {
              id: 'u2',
              caption: GOOD,
              platform: 'twitter',
              schedule_at: SLOT,
              media_url: 'https://cdn.example.com/photo.jpg',
            },
          ],
        },
        project_id: PROJECT_ID,
        auto_slot: false,
        dry_run: false,
        enforce_quality: true,
        quality_threshold: 0,
        response_format: 'json',
      });
      const envelope = JSON.parse(unsaved.content[0].text as string);
      expect(rowOf(envelope, 'u1').error).toMatch(/^Quality gate failed/);
      expect(rowOf(envelope, 'u2')).toMatchObject({ error_type: 'transport', retryable: true });
    });

    it('a result the server would not accept makes the answer look-first, even for a post never sent', async () => {
      setup({
        claim: () =>
          claimOk([
            grant('p1', {
              send: { ...grant('p1').send, media_url: 'https://cdn.example.com/photo.jpg' },
            }),
          ]),
        settle: () => ({
          data: {
            success: true,
            outstanding: [],
            results: [{ post_id: 'p1', result: 'claim_lost' }],
          },
          error: null,
        }),
      });
      const { envelope } = await run();
      expect(scheduleBodies()).toHaveLength(0);
      expect(envelope.data.posts[0]).toMatchObject({
        error: 'The media of this post could not be prepared.',
        retryable: false,
      });
      expect(envelope.data.notes).toEqual([
        LOOK_FIRST_NOTE,
        "p1: the server did not accept this run's result for the post.",
      ]);
    });

    it('a batch never put to the server, after a claim call failed, is held back in fixed words', async () => {
      const posts = ['p1', 'p2', 'p3'].map((id, i) => ({
        id,
        caption: STORED_CAPTION,
        platform: 'twitter',
        schedule_at: new Date(Date.parse(SLOT) + i * 3_600_000).toISOString(),
      }));
      let claims = 0;
      setup({
        posts,
        claim: body => {
          claims += 1;
          return claims === 1
            ? claimOk([grant('p1', { slot: body.posts[0].slot })])
            : httpFailure(503);
        },
      });
      const { envelope } = await run({ batch_size: 1 });
      expect(claims).toBe(2);
      expect(rowOf(envelope, 'p2').error).toBe(
        `The server could not record this post before sending. ${LOOK_FIRST_SENTENCE}`
      );
      expect(rowOf(envelope, 'p3')).toMatchObject({
        error: lookFirstElsewhereText('transport'),
        retryable: false,
      });
    });

    // One check decides "scheduled" on every path. Odd answers, each beside a plain deferral that
    // must lose its rerun words.
    it.each([
      ['changed, post id ""', { result: 'changed', fields: ['caption'], post_id_scheduled: '' }],
      [
        'changed, post id not a uuid',
        { result: 'changed', fields: ['caption'], post_id_scheduled: 'p-1' },
      ],
      [
        'changed, post id a number',
        { result: 'changed', fields: ['caption'], post_id_scheduled: 42 },
      ],
      [
        'changed, post id null',
        { result: 'changed', fields: ['caption'], post_id_scheduled: null },
      ],
      ['already_settled, post id ""', { result: 'already_settled', post_id_scheduled: '' }],
      ['already_settled, no post id', { result: 'already_settled' }],
      ['already_settled, post id an object', { result: 'already_settled', post_id_scheduled: {} }],
    ])(
      'a claim answer %s is not proven scheduled: look-first, and the deferral loses its words',
      async (_label, answer) => {
        setup({
          posts: twoPosts(),
          claim: () => claimOk([{ post_id: 'p1', platform: 'twitter', ...answer }, deferredP2]),
        });
        const { envelope } = await run();
        expect(scheduleBodies()).toHaveLength(0);
        expect(rowOf(envelope, 'p1')).toMatchObject({
          success: false,
          error: SCHEDULED_WITHOUT_ID_TEXT,
          retryable: false,
        });
        expect(rowOf(envelope, 'p1')).not.toHaveProperty('post_id');
        expect(envelope.data.summary).toMatchObject({ scheduled: 0, already_scheduled: 0 });
        expectSiblingWithheld(envelope);
      }
    );

    it.each([
      ['an empty post id', ''],
      ['a number', 42],
      ['an id that is not a uuid', 'post-1'],
      ['no post id', undefined],
    ])('a stored send that answers OK with %s is not proven scheduled', async (_label, postId) => {
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grant('p1'), deferredP2]),
        send: () => ({
          data: { success: true, results: { any: { success: true, postId } } },
          error: null,
        }),
      });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p1')).toMatchObject({
        success: false,
        error: `The send answered without a post id. ${LOOK_FIRST_SENTENCE}`,
      });
      expect(envelope.data.summary).toMatchObject({ scheduled: 0 });
      expectSiblingWithheld(envelope);
    });

    it.each([
      ['a verdict row with no result', [{ post_id: 'p1' }]],
      ['a result that is not text', [{ post_id: 'p1', result: 42 }]],
      ['a verdict this client does not know', [{ post_id: 'p1', result: 'a_verdict_added_later' }]],
      ['a verdict for another post only', [{ post_id: 'p9', result: 'settled' }]],
      ['results that are not a list', 'settled'],
    ])(
      'an accepted send with a usable id and %s still counts, and the answer looks first',
      async (_label, results) => {
        setup({
          posts: twoPosts(),
          claim: () => claimOk([grant('p1'), deferredP2]),
          settle: () => ({ data: { success: true, outstanding: [], results }, error: null }),
        });
        const { envelope } = await run();
        expect(rowOf(envelope, 'p1')).toMatchObject({
          success: true,
          state: 'scheduled',
          post_id: SENT_POST_ID,
        });
        expect(envelope.data.summary).toMatchObject({ scheduled: 1 });
        expect(envelope.data.notes).toEqual([LOOK_FIRST_NOTE, SETTLE_UNCONFIRMED_NOTE]);
        expectSiblingWithheld(envelope);
      }
    );

    it('each accepted send is matched with its own verdict, in whatever order the verdicts come', async () => {
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grant('p1'), grantP2()]),
        settle: () => ({
          data: {
            success: true,
            outstanding: [],
            results: [
              { post_id: 'p2', result: 'settled' },
              { post_id: 'p1', result: 'settled' },
            ],
          },
          error: null,
        }),
      });
      const { envelope } = await run();
      expect(envelope.data.summary).toMatchObject({ scheduled: 2, failed: 0 });
      expect(envelope.data).not.toHaveProperty('notes');
    });

    it('an accepted send the settle service refuses no longer counts as scheduled, and looks first', async () => {
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grant('p1'), deferredP2]),
        settle: () => ({
          data: {
            success: true,
            outstanding: [],
            results: [{ post_id: 'p1', result: 'claim_lost' }],
          },
          error: null,
        }),
      });
      const { envelope } = await run();
      expect(rowOf(envelope, 'p1')).toMatchObject({ success: false, state: 'failed' });
      expect(rowOf(envelope, 'p1')).not.toHaveProperty('post_id');
      expect(envelope.data.summary).toMatchObject({ scheduled: 0 });
      expectSiblingWithheld(envelope);
    });

    it('a failed send the server says landed counts only with a usable post id', async () => {
      const landed = (post_id_scheduled: unknown) => ({
        data: {
          success: true,
          outstanding: [],
          results: [{ post_id: 'p1', result: 'settled', reason: 'send_landed', post_id_scheduled }],
        },
        error: null,
      });
      setup({
        posts: twoPosts(),
        claim: () => claimOk([grant('p1'), deferredP2]),
        send: () => httpFailure(500),
        settle: () => landed(''),
      });
      const bad = await run();
      expect(rowOf(bad.envelope, 'p1')).toMatchObject({ success: false, state: 'failed' });
      expect(bad.envelope.data.notes).toEqual([LOOK_FIRST_NOTE, SETTLE_UNCONFIRMED_NOTE]);
      expectSiblingWithheld(bad.envelope);
      setup({
        claim: () => claimOk([grant('p1')]),
        send: () => httpFailure(500),
        settle: () => landed(SENT_POST_ID),
      });
      const good = await run();
      expect(good.envelope.data.posts[0]).toMatchObject({
        success: true,
        state: 'already_scheduled',
        post_id: SENT_POST_ID,
      });
      expect(good.envelope.data).not.toHaveProperty('notes');
    });

    it.each([
      ['no verdict for it', []],
      ['a verdict this client does not know', [{ post_id: 'p1', result: 'a_verdict_added_later' }]],
    ])(
      'a failed send with %s from the settle service was not recorded: the answer says so',
      async (_label, results) => {
        setup({
          posts: twoPosts(),
          claim: () => claimOk([grant('p1'), deferredP2]),
          send: () => httpFailure(500),
          settle: () => ({ data: { success: true, outstanding: [], results }, error: null }),
        });
        const { envelope } = await run();
        expect(rowOf(envelope, 'p1')).toMatchObject({ success: false, state: 'failed' });
        expect(envelope.data.notes).toEqual([LOOK_FIRST_NOTE, SETTLE_UNCONFIRMED_NOTE]);
        expectSiblingWithheld(envelope);
      }
    );

    it('a stored send whose job id is not text shows no job id', async () => {
      setup({
        claim: () => claimOk([grant('p1')]),
        send: () => ({
          data: {
            success: true,
            results: { any: { success: true, postId: SENT_POST_ID, jobId: { id: 'job-1' } } },
          },
          error: null,
        }),
      });
      const { envelope } = await run();
      expect(envelope.data.posts[0]).toMatchObject({ success: true, post_id: SENT_POST_ID });
      expect(envelope.data.posts[0]).not.toHaveProperty('job_id');
    });

    it("a 409 about a post under this request's own key is not the same-content refusal, even with the code", () => {
      const failure = { kind: 'http', status: 409, code: SAME_CONTENT };
      expect(
        planResendRefusalText(
          `${SAME_CONTENT}: EARLIER_ATTEMPT_FAILED this key made a post`,
          failure
        )
      ).toBeNull();
      expect(
        planResendRefusalText('EARLIER_ATTEMPT_PENDING: held', {
          ...failure,
          code: 'EARLIER_ATTEMPT_PENDING',
        })
      ).toBeNull();
      expect(planResendRefusalText(`${SAME_CONTENT}: may be live`, failure)).not.toBeNull();
    });

    it.each([
      'PLAN_CLAIM_UNVERIFIED',
      'schedule_in_flight',
      'EARLIER_ATTEMPT_FAILED',
      'a_code_added_later',
    ])(
      'a 409 with code %s on a stored-plan send is look-first; the deferral beside it is withheld',
      async code => {
        setup({
          posts: twoPosts(),
          claim: () => claimOk([grant('p1'), deferredP2]),
          send: () => httpFailure(409, code, `${code}: still running; run again in a moment.`),
        });
        const { envelope } = await run();
        expect(rowOf(envelope, 'p1')).toMatchObject({
          error: `The server answered ${code} (HTTP 409). ${LOOK_FIRST_SENTENCE}`,
          retryable: false,
        });
        expectSiblingWithheld(envelope);
      }
    );
  });
});

describe('schedule_content_plan on a stored plan, claim path: review cases', () => {
  const PLAN_ID = '66666666-6666-4666-8666-666666666666';
  const ACCOUNT = '99999999-9999-4999-8999-999999999999';
  const SENT = '77777777-7777-4777-8777-777777777777';
  const KEY = `plan-${'b'.repeat(48)}`;
  const SLOT = '2027-03-20T10:00:00.000Z';
  let server: ReturnType<typeof createMockServer>;
  let handlers: Record<string, (body: any) => any>;

  const grant = (extra: Record<string, unknown> = {}) => ({
    post_id: 'p1',
    platform: 'twitter',
    result: 'claimed',
    key: KEY,
    slot: SLOT,
    send_by: new Date(Date.now() + 150_000).toISOString(),
    send: { caption: CAPTION, platform: 'twitter', connected_account_id: ACCOUNT },
    ...extra,
  });
  const ok = (results: unknown[]) => ({
    data: { success: true, results, outstanding: [] },
    error: null,
  });

  function setup(
    overrides: Record<string, (body: any) => any>,
    posts: Array<Record<string, unknown>> = [
      { id: 'p1', caption: CAPTION, platform: 'twitter', schedule_at: SLOT },
    ],
    banned: string[] = []
  ) {
    vi.clearAllMocks();
    vi.mocked(getDefaultProjectId).mockResolvedValue(PROJECT_ID);
    handlers = {
      'get-content-plan': () => ({
        data: {
          success: true,
          plan: { id: PLAN_ID, project_id: PROJECT_ID, status: 'draft', plan_payload: { posts } },
        },
        error: null,
      }),
      'list-plan-approvals': () => ({ data: { success: true, items: [] }, error: null }),
      'content-safety-settings': () => ({
        data: { success: true, custom_banned_terms: banned, brand_avoid_patterns: [] },
        error: null,
      }),
      'plan-schedule-settle': (body: any) => ({
        data: {
          success: true,
          outstanding: [],
          results: body.results.map((r: any) => ({
            post_id: r.post_id,
            result: r.outcome === 'success' ? 'settled' : 'failure_recorded',
          })),
        },
        error: null,
      }),
      'update-plan-status': () => ({ data: { success: true }, error: null }),
      'schedule-post': () => ({
        data: {
          success: true,
          results: { any: { success: true, postId: SENT } },
          scheduledAt: SLOT,
        },
        error: null,
      }),
      ...overrides,
    };
    mockCallEdge.mockImplementation(async (fn: string, body: any) => {
      const handler = handlers[fn === 'mcp-data' ? body.action : fn];
      return handler ? await handler(body) : { data: null, error: `Unknown call ${fn}` };
    });
    server = createMockServer();
    registerDistributionTools(server as any);
  }

  async function run(extra: Record<string, unknown> = {}) {
    const result = await server.getHandler('schedule_content_plan')!({
      plan_id: PLAN_ID,
      auto_slot: false,
      dry_run: false,
      enforce_quality: false,
      response_format: 'json',
      ...extra,
    });
    return { result, envelope: JSON.parse(result.content[0].text) };
  }
  const calls = (name: string): Array<Record<string, any>> =>
    mockCallEdge.mock.calls
      .filter(call => (call[0] === 'mcp-data' ? (call[1] as any).action : call[0]) === name)
      .map(call => call[1] as Record<string, any>);

  it('applies the quality rules to the text the server recorded, not to its own copy', async () => {
    const GOOD =
      'Want faster growth? Here is the 3-step workflow we use every week to plan posts. Save this and follow for more.';
    setup(
      {
        'plan-schedule-claim': () =>
          ok([
            grant({
              send: {
                caption: `${GOOD} forbiddenword`,
                platform: 'twitter',
                connected_account_id: ACCOUNT,
              },
            }),
          ]),
      },
      [{ id: 'p1', caption: GOOD, platform: 'twitter', schedule_at: SLOT }],
      ['forbiddenword']
    );
    const { result, envelope } = await run({ enforce_quality: true, quality_threshold: 0 });
    // The stored copy passed and was claimed; the recorded text did not pass.
    expect(calls('plan-schedule-claim')).toHaveLength(1);
    expect(calls('schedule-post')).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(envelope.data.posts[0].error_type).toBe('quality');
    expect(calls('plan-schedule-settle')[0].results).toEqual([
      { post_id: 'p1', platform: 'twitter', outcome: 'failure', error_code: 'QUALITY_GATE' },
    ]);
  });

  it('reports a post as scheduled when the server says a failed-looking send landed', async () => {
    setup({
      'plan-schedule-claim': () => ok([grant()]),
      'schedule-post': () => ({
        data: null,
        error: 'Something went wrong after saving',
        failure: { kind: 'http', status: 400 },
      }),
      'plan-schedule-settle': () => ({
        data: {
          success: true,
          outstanding: [],
          results: [
            {
              post_id: 'p1',
              platform: 'twitter',
              result: 'settled',
              reason: 'send_landed',
              post_id_scheduled: SENT,
            },
          ],
        },
        error: null,
      }),
    });
    const { result, envelope } = await run();
    expect(calls('schedule-post')).toHaveLength(1);
    expect(result.isError).toBe(false);
    expect(envelope.data.posts[0]).toEqual({
      id: 'p1',
      platform: 'twitter',
      success: true,
      state: 'already_scheduled',
      post_id: SENT,
    });
  });

  it.each([
    'rejected_unverified',
    'rejected_reused_failed',
    'claim_lost',
    'not_claimed',
    'unknown_post',
  ])('never reports a send as scheduled when the server answers %s', async verdict => {
    setup({
      'plan-schedule-claim': () => ok([grant()]),
      'plan-schedule-settle': () => ({
        data: { success: true, outstanding: [], results: [{ post_id: 'p1', result: verdict }] },
        error: null,
      }),
    });
    const { result, envelope } = await run();
    expect(calls('schedule-post')).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(envelope.data.posts[0]).toMatchObject({ success: false, state: 'failed' });
    expect(envelope.data.posts[0].error).toContain(verdict);
    expect(envelope.data.summary).toMatchObject({ scheduled: 0, failed: 1 });
  });

  it.each(['claim_lost', 'conflict_already_settled'])(
    'adds a note when a recorded failure is answered with %s',
    async verdict => {
      setup({
        'plan-schedule-claim': () => ok([grant()]),
        'schedule-post': () => ({ data: null, error: 'x', failure: { kind: 'http', status: 500 } }),
        'plan-schedule-settle': () => ({
          data: { success: true, outstanding: [], results: [{ post_id: 'p1', result: verdict }] },
          error: null,
        }),
      });
      const { envelope } = await run();
      // the send's outcome is unknown (HTTP 500), so the notes are the fixed note and the fact
      expect(envelope.data.notes).toEqual([
        LOOK_FIRST_NOTE,
        "p1: the server did not accept this run's result for the post.",
      ]);
    }
  );

  it('stays quiet when the server simply records a failure', async () => {
    setup({
      'plan-schedule-claim': () => ok([grant()]),
      'schedule-post': () => ({ data: null, error: 'x', failure: { kind: 'http', status: 500 } }),
      'plan-schedule-settle': () => ({
        data: {
          success: true,
          outstanding: [],
          results: [{ post_id: 'p1', result: 'failure_recorded' }],
        },
        error: null,
      }),
    });
    const { envelope } = await run();
    expect(envelope.data).not.toHaveProperty('notes');
  });

  it('reports a post that went out and was edited afterwards as scheduled, with its post id', async () => {
    setup({
      'plan-schedule-claim': () =>
        ok([
          {
            post_id: 'p1',
            platform: 'twitter',
            result: 'changed',
            fields: ['caption'],
            post_id_scheduled: SENT,
          },
        ]),
    });
    const { result, envelope } = await run();
    expect(calls('schedule-post')).toHaveLength(0);
    expect(result.isError).toBe(false);
    expect(envelope.data.posts[0]).toEqual({
      id: 'p1',
      platform: 'twitter',
      success: true,
      state: 'already_scheduled',
      post_id: SENT,
      scheduled_post_differs: true,
    });
    // a stored fact only: the claim service also answers `changed` when only the account differs
    expect(envelope.data.notes[0]).toBe(
      `p1: already scheduled; ${SCHEDULED_POST_DIFFERS_FACT}. To change it, edit or cancel the scheduled post.`
    );
    expect(envelope.data.notes[0]).not.toMatch(/edited/);
  });

  it('sends a recorded post whose optional fields are explicit nulls', async () => {
    setup({
      'plan-schedule-claim': () =>
        ok([
          grant({
            send: {
              caption: CAPTION,
              title: null,
              hashtags: null,
              media_url: null,
              platform: 'twitter',
              connected_account_id: ACCOUNT,
              media_urls: null,
              r2_key: null,
              r2_keys: null,
              job_id: null,
              job_ids: null,
              media_type: null,
              platform_metadata: null,
            },
          }),
        ]),
    });
    const { result } = await run();
    expect(result.isError).toBe(false);
    const [body] = calls('schedule-post');
    expect(body.caption).toBe(CAPTION);
    expect(body.title).toBeUndefined();
    expect(body.hashtags).toBeUndefined();
    expect(body.mediaUrl).toBeUndefined();
    expect(body.platformMetadata.twitter.isAiGenerated).toBe(true);
  });

  it('asks under the suggested-time rule when the plan has no time zone for it', async () => {
    setup({ 'plan-schedule-claim': () => ok([]) }, [
      {
        id: 'p1',
        caption: CAPTION,
        platform: 'twitter',
        date: '2027-03-21',
        draft_brief: { suggested_local_time: '09:30' },
      },
    ]);
    await run();
    expect(calls('plan-schedule-claim')[0].posts[0].slot_source).toBe('suggested_local_time');
  });

  it('asks once more at the time the server already recorded for the post', async () => {
    const recorded = '2027-03-20T12:00:00.000Z';
    const asked: string[] = [];
    setup({
      'plan-schedule-claim': body => {
        asked.push(body.posts[0].slot);
        return body.posts[0].slot === recorded
          ? ok([grant({ slot: recorded })])
          : ok([
              {
                post_id: 'p1',
                platform: 'twitter',
                result: 'refused',
                reason: 'slot_mismatch',
                slot: recorded,
              },
            ]);
      },
    });
    const { result } = await run();
    expect(asked).toEqual([SLOT, recorded]);
    expect(result.isError).toBe(false);
    expect(calls('schedule-post')[0].scheduledAt).toBe(recorded);
  });

  it('does not ask a third time when the second ask is refused too', async () => {
    setup({
      'plan-schedule-claim': () =>
        ok([
          {
            post_id: 'p1',
            platform: 'twitter',
            result: 'refused',
            reason: 'slot_mismatch',
            slot: '2027-03-20T12:00:00.000Z',
          },
        ]),
    });
    const { result } = await run();
    expect(calls('plan-schedule-claim')).toHaveLength(2);
    expect(calls('schedule-post')).toHaveLength(0);
    expect(result.isError).toBe(true);
  });

  it('checks the send window again after slow media', async () => {
    setup({
      'plan-schedule-claim': () =>
        ok([
          grant({
            send_by: new Date(Date.now() + 5_300).toISOString(),
            send: {
              caption: CAPTION,
              platform: 'twitter',
              connected_account_id: ACCOUNT,
              media_url: 'https://cdn.example.com/photo.jpg',
            },
          }),
        ]),
      'upload-to-r2': async () => {
        await new Promise(resolve => setTimeout(resolve, 500));
        return { data: { success: true, url: SIGNED, key: 'owned', size: 1 }, error: null };
      },
    });
    const { result } = await run();
    expect(calls('upload-to-r2')).toHaveLength(1);
    expect(calls('schedule-post')).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(calls('plan-schedule-settle')[0].results[0].error_code).toBe('SEND_WINDOW_MISSED');
  });

  it('never reaches a send for a post with an unusable time, and makes no claim for it', async () => {
    setup({ 'plan-schedule-claim': () => ok([]) }, [
      { id: 'p1', caption: CAPTION, platform: 'twitter', schedule_at: 'next tuesday' },
    ]);
    const { result, envelope } = await run();
    expect(calls('plan-schedule-claim')).toHaveLength(0);
    expect(calls('schedule-post')).toHaveLength(0);
    expect(calls('connected-accounts')).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(envelope.data.posts[0].error).toMatch(/not a valid date/i);
  });

  it('claims no more than it sends at once', async () => {
    const posts = Array.from({ length: 9 }, (_, i) => ({
      id: `p${i + 1}`,
      caption: CAPTION,
      platform: 'twitter',
      schedule_at: new Date(Date.parse(SLOT) + i * 3_600_000).toISOString(),
    }));
    setup(
      {
        'plan-schedule-claim': body =>
          ok(body.posts.map((p: any) => grant({ post_id: p.post_id, slot: p.slot }))),
      },
      posts
    );
    await run({ batch_size: 4 });
    expect(calls('plan-schedule-claim').map(c => c.posts.length)).toEqual([4, 4, 1]);
    expect(calls('schedule-post')).toHaveLength(9);
  });

  it('does not use the auto_slot time for a post the plan gives no date', async () => {
    setup({ 'plan-schedule-claim': () => ok([]) }, [
      { id: 'p1', caption: CAPTION, platform: 'twitter' },
    ]);
    await run({ auto_slot: true });
    const [entry] = calls('plan-schedule-claim')[0].posts;
    expect(entry.slot_source).toBe('default_10utc');
    expect(entry.slot).toMatch(/T10:00:00\.000Z$/);
  });

  it('skips the plan status write of the old path only when the claim path ran', async () => {
    setup({ 'plan-schedule-claim': () => ok([grant()]) });
    await run();
    expect(calls('update-plan-status')).toHaveLength(1);
    expect(calls('update-plan-status')[0]).not.toHaveProperty('plan_status');
  });
});

describe('plan claim helpers', () => {
  it('treats only the two exact answers as the feature being absent', () => {
    const http = (status: number, code?: string) => ({
      kind: 'http',
      status,
      ...(code ? { code } : {}),
    });
    expect(planClaimFeatureAbsent('x', http(503, 'plan_schedule_disabled'))).toBe(true);
    expect(planClaimFeatureAbsent('Unknown action', http(400))).toBe(true);
    expect(planClaimFeatureAbsent('x', http(503, 'plan_schedule_unavailable'))).toBe(false);
    expect(planClaimFeatureAbsent('x', http(503))).toBe(false);
    expect(planClaimFeatureAbsent('Bad input', http(400))).toBe(false);
    expect(planClaimFeatureAbsent('Unknown action', http(400, 'validation_error'))).toBe(false);
    expect(planClaimFeatureAbsent('Unknown action', http(500))).toBe(false);
    expect(planClaimFeatureAbsent('x', http(409, 'plan_schedule_disabled'))).toBe(false);
    expect(planClaimFeatureAbsent('Unknown action', { kind: 'network' })).toBe(false);
    expect(planClaimFeatureAbsent('Unknown action', undefined)).toBe(false);
  });

  it('reads a time written without a zone as UTC', () => {
    const slots = planClaimSlots(
      [
        { id: 'a', platform: 'twitter', schedule_at: '2027-03-20T10:00:00' },
        { id: 'b', platform: 'twitter', schedule_at: '2027-03-20T10:00' },
      ],
      {}
    );
    expect(slots.get('a')).toEqual({
      slot: '2027-03-20T10:00:00.000Z',
      slot_source: 'schedule_at',
    });
    expect(slots.get('b')).toEqual({
      slot: '2027-03-20T10:00:00.000Z',
      slot_source: 'schedule_at',
    });
  });

  it('gives a post without a usable time an unresolved marker, never a guess', () => {
    const slots = planClaimSlots(
      [
        { id: 'a', platform: 'twitter', schedule_at: 'not a date' },
        { id: 'b', platform: 'twitter', day: 2 },
        {
          id: 'c',
          platform: 'twitter',
          date: '2027-03-21',
          draft_brief: { suggested_local_time: '6pm' },
        },
        {
          id: 'd',
          platform: 'twitter',
          date: '2027-03-21',
          draft_brief: { suggested_local_time: '18:00' },
        },
        { id: 'e', platform: 'twitter', schedule_at: '2027-03-20T10:00:00+02:00' },
      ],
      planTiming({ data: { timezone: 'Not/AZone' } })
    );
    expect(slots.get('a')).toEqual({ unresolved: 'invalid_schedule_at' });
    expect(slots.get('b')).toEqual({ unresolved: 'no_planned_date' });
    expect(slots.get('c')).toEqual({ unresolved: 'suggested_time_unresolved' });
    expect(slots.get('d')).toEqual({ unresolved: 'suggested_time_unresolved' });
    expect(slots.get('e')).toEqual({
      slot: '2027-03-20T08:00:00.000Z',
      slot_source: 'schedule_at',
    });
  });

  it('reads plan dates from the top level, then from data', () => {
    expect(
      planTiming({ start_date: '2027-03-20', data: { start_date: '2027-01-01', timezone: 'UTC' } })
    ).toEqual({
      startDate: '2027-03-20',
      timezone: 'UTC',
    });
    expect(planTiming({ start_date: '2027-02-30' })).toEqual({});
  });

  it('uses a final code only for a clear refusal', () => {
    expect(planSendFailureCode('x', { kind: 'timeout' })).toBe('SEND_OUTCOME_UNKNOWN');
    expect(planSendFailureCode('rate limit', undefined)).toBe('SEND_OUTCOME_UNKNOWN');
    expect(planSendFailureCode('x', { kind: 'http', status: 502 })).toBe('SEND_OUTCOME_UNKNOWN');
    expect(planSendFailureCode('x', { kind: 'http', status: 422 })).toBe('REFUSED');
    expect(planSendFailureCode('Safety block', { kind: 'http', status: 400 })).toBe(
      'SAFETY_BLOCKED'
    );
    expect(planSendFailureCode('x', { kind: 'http', status: 429 })).toBe('RATE_LIMITED');
  });

  it('a plain deferral says to run again; every other answer states its fact and the one sentence', () => {
    expect(planClaimReasonText({ result: 'deferred', reason: 'batch_limit' })).toBe(
      'Not processed in this run. Run again to continue.'
    );
    expect(planClaimReasonText({ result: 'refused', reason: 'account_unresolved' })).toBe(
      `No single account could be chosen for this post. ${LOOK_FIRST_SENTENCE}`
    );
    expect(planClaimReasonText({ result: 'refused' })).toBe(
      `The server issued no key for this post (refused). ${LOOK_FIRST_SENTENCE}`
    );
    // a reason that is not a plain token is never echoed
    expect(planClaimReasonText({ result: 'refused', reason: 'Run again now!' })).toBe(
      `The server issued no key for this post (an answer this tool has no words for). ${LOOK_FIRST_SENTENCE}`
    );
  });
});

describe('scheduledProof: the one check for "scheduled"', () => {
  const ID = '77777777-7777-4777-8777-777777777777';
  it('needs a uuid post id', () => {
    expect(scheduledProof({ postId: ID })).toEqual({ kind: 'scheduled', postId: ID });
    for (const postId of ['', ' ', 'post-1', `${ID} `, 42, null, undefined, {}, [ID]]) {
      expect([postId, scheduledProof({ postId })]).toEqual([postId, { kind: 'not_proven' }]);
    }
  });
  it('with a settlement, needs the matching verdict and an accepting one', () => {
    const settle = (verdict: unknown) =>
      scheduledProof({ postId: ID, settle: { planPostId: 'p1', verdict } });
    expect(SETTLE_ACCEPTING_VERDICTS).toEqual(['settled']);
    expect(settle({ post_id: 'p1', result: 'settled' })).toEqual({ kind: 'scheduled', postId: ID });
    for (const result of SETTLE_REFUSING_VERDICTS) {
      expect([result, settle({ post_id: 'p1', result })]).toEqual([result, { kind: 'not_proven' }]);
    }
    for (const verdict of [
      undefined,
      null,
      'settled',
      { post_id: 'p1' },
      { post_id: 'p1', result: 42 },
      { post_id: 'p1', result: 'a_verdict_added_later' },
      { post_id: 'p2', result: 'settled' },
      { result: 'settled' },
    ]) {
      expect([verdict, settle(verdict)]).toEqual([verdict, { kind: 'unconfirmed', postId: ID }]);
    }
    expect(
      scheduledProof({
        postId: '',
        settle: { planPostId: 'p1', verdict: { post_id: 'p1', result: 'settled' } },
      })
    ).toEqual({ kind: 'not_proven' });
  });
  it('anything that throws while it reads is not proven', () => {
    const throwing = {
      post_id: 'p1',
      get result(): string {
        throw new Error('unreadable');
      },
    };
    expect(scheduledProof({ postId: ID, settle: { planPostId: 'p1', verdict: throwing } })).toEqual(
      {
        kind: 'not_proven',
      }
    );
  });
});

describe('plan claim send codes', () => {
  it('records only the codes it lists', () => {
    const http = (status: number) => ({ kind: 'http', status });
    const produced = [
      planSendFailureCode('x', undefined),
      planSendFailureCode('x', { kind: 'timeout' }),
      ...[400, 401, 403, 404, 422, 429, 500, 503].map(status =>
        planSendFailureCode('x', http(status))
      ),
      planSendFailureCode('content safety', http(422)),
    ];
    const listed: readonly string[] = [...PLAN_SEND_CODES.final, ...PLAN_SEND_CODES.open];
    for (const code of produced) expect(listed).toContain(code);
  });
});
