import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerBrandRuntimeTools } from './brandRuntime.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { OUTPUT_SCHEMAS } from '../lib/tool-output-schemas.js';

const mockCallEdge = vi.mocked(callEdgeFunction);

/** Helper to build a brand profile response from mcp-data */
function brandProfileResponse(
  profile: Record<string, any> | null,
  rowFields: Record<string, unknown> = {}
) {
  return {
    data: {
      success: true,
      profile: profile
        ? {
            profile_data: profile,
            extraction_metadata: profile._meta ?? {},
            default_style_ref_url: profile._styleRefUrl ?? null,
            ...rowFields,
          }
        : null,
    },
    error: null,
  };
}

describe('brandRuntime tools', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerBrandRuntimeTools(server as any);
  });

  it.each([
    'explain_brand_system',
    'check_brand_consistency',
    'audit_brand_colors',
    'export_design_tokens',
  ])('%s preserves upstream failures', async name => {
    mockCallEdge.mockResolvedValueOnce({ data: null, error: 'Service unavailable' });
    const result = await server.getHandler(name)!({
      content: 'test',
      content_colors: [],
      format: 'css',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.error_type).toBe('upstream_error');
    expect(result.content[0].text).toContain('Service unavailable');
  });

  it.each(
    [null, 'invalid', {}, [null, {}, { name: 'Valid', weight: 0.5 }]].map(contentPillars => ({
      contentPillars,
    }))
  )('normalizes malformed runtime arrays (%j)', async ({ contentPillars }) => {
    mockCallEdge.mockResolvedValueOnce(
      brandProfileResponse({
        contentPillars,
        valuePropositions: 'invalid',
        messagingPillars: {},
        voiceProfile: { tone: 'invalid' },
      })
    );
    const result = await server.getHandler('get_brand_runtime')!({});
    const runtime = result.structuredContent.data;
    expect(runtime.messaging.contentPillars).toEqual(
      Array.isArray(contentPillars) ? ['Valid (50%)'] : []
    );
    expect(runtime.messaging.valuePropositions).toEqual([]);
    expect(runtime.messaging.messagingPillars).toEqual([]);
    expect(runtime.voice.tone).toEqual([]);
  });

  describe.each([
    {
      name: 'app manual save with field provenance',
      row: {
        extraction_method: 'manual',
        extraction_metadata: { fieldProvenance: { name: { source: 'manual' } } },
      },
    },
    {
      name: 'app manual save with social links',
      row: {
        extraction_method: 'manual',
        extraction_metadata: { socialLinks: ['https://www.instagram.com/example/'] },
      },
    },
    {
      name: 'onboarding wizard without a URL',
      row: {
        extraction_method: 'manual',
        extraction_metadata: {
          method: 'onboarding_wizard',
          source: 'manual',
          overallConfidence: 0.6,
        },
      },
    },
    {
      name: 'onboarding skip',
      row: {
        extraction_method: 'manual',
        extraction_metadata: {
          method: 'onboarding_skip',
          source: 'onboarding_skip',
          overallConfidence: 0,
        },
      },
    },
    {
      name: 'MCP save with null metadata',
      row: { extraction_method: 'manual', extraction_metadata: null },
    },
    {
      name: 'legacy manual metadata carrying old extraction markers',
      row: {
        extraction_metadata: {
          source: 'manual',
          scrapingProvider: 'firecrawl',
          overallConfidence: 0.6,
        },
      },
    },
    {
      name: 'legacy metadata with a confidence score and no extraction markers',
      row: {
        extraction_metadata: {
          overallConfidence: 0.6,
          scrapingProvider: 'unknown',
          pagesScraped: 0,
        },
      },
    },
  ])('$name', ({ row }) => {
    it('reports entered directly in explain_brand_system', async () => {
      mockCallEdge.mockResolvedValueOnce(brandProfileResponse({ name: 'HandTyped' }, row));
      const text = (await server.getHandler('explain_brand_system')!({})).content[0].text;
      expect(text).toContain('Source: entered directly');
      expect(text).not.toMatch(/Extraction confidence|Extraction: ran|Scraping:|Re-extract/);
    });

    it('returns null confidence in get_brand_runtime', async () => {
      mockCallEdge.mockResolvedValueOnce(brandProfileResponse({ name: 'HandTyped' }, row));
      const result = await server.getHandler('get_brand_runtime')!({});
      expect(result.structuredContent.data.confidence).toBeNull();
      expect(JSON.parse(result.content[0].text).data.confidence).toBeNull();
      expect(
        OUTPUT_SCHEMAS.get_brand_runtime.data.safeParse(result.structuredContent.data).success
      ).toBe(true);
    });
  });

  describe('website extraction edited manually in the app', () => {
    const editedAfterExtractionRow = {
      extraction_method: 'manual',
      extraction_metadata: {
        extractedFromUrl: 'https://example.com',
        pagesScraped: 5,
        scrapingProvider: 'firecrawl',
        overallConfidence: 0.82,
        fieldProvenance: { tagline: { source: 'manual' } },
      },
    };

    it('keeps extraction metrics and notes manual edit in explain_brand_system', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse(
          { name: 'EditedBrand', tagline: 'Updated tagline' },
          editedAfterExtractionRow
        )
      );
      const text = (await server.getHandler('explain_brand_system')!({})).content[0].text;
      expect(text).toContain('Extraction confidence: 82%');
      expect(text).toContain('Scraping: 5 pages via firecrawl');
      expect(text).toContain('Source note: manually edited since website extraction');
      expect(text).not.toContain('entered directly');
    });

    it('keeps confidence metrics in get_brand_runtime', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse(
          { name: 'EditedBrand', tagline: 'Updated tagline' },
          editedAfterExtractionRow
        )
      );
      const result = await server.getHandler('get_brand_runtime')!({});
      expect(result.structuredContent.data.confidence).toEqual({
        overall: 0.82,
        provider: 'firecrawl',
        pagesScraped: 5,
      });
      expect(
        OUTPUT_SCHEMAS.get_brand_runtime.data.safeParse(result.structuredContent.data).success
      ).toBe(true);
    });

    it('keeps low-confidence Re-extract advice and edit note in explain_brand_system', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse(
          { name: 'LowConfEdited', tagline: 'Updated tagline' },
          {
            extraction_method: 'manual',
            extraction_metadata: {
              extractedFromUrl: 'https://example.com',
              pagesScraped: 3,
              scrapingProvider: 'firecrawl',
              overallConfidence: 0.4,
              fieldProvenance: { tagline: { source: 'manual' } },
            },
          }
        )
      );
      const text = (await server.getHandler('explain_brand_system')!({})).content[0].text;
      expect(text).toContain('Extraction confidence: 40%');
      expect(text).toContain('Scraping: 3 pages via firecrawl');
      expect(text).toContain('Source note: manually edited since website extraction');
      expect(text).toContain('Re-extract with visual brand extraction');
      expect(text).not.toContain('entered directly');
    });

    it('does not add manual-edit note for an untouched url_extract row', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse(
          { name: 'UntouchedBrand' },
          {
            extraction_method: 'url_extract',
            extraction_metadata: {
              extractedFromUrl: 'https://example.com',
              pagesScraped: 5,
              scrapingProvider: 'firecrawl',
              overallConfidence: 0.82,
            },
          }
        )
      );
      const text = (await server.getHandler('explain_brand_system')!({})).content[0].text;
      expect(text).toContain('Extraction confidence: 82%');
      expect(text).toContain('Scraping: 5 pages via firecrawl');
      expect(text).not.toContain('manually edited since website extraction');
    });
  });

  // =========================================================================
  // get_brand_runtime
  // =========================================================================
  describe('get_brand_runtime', () => {
    it('returns brand runtime from mcp-data EF', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse({
          name: 'TestBrand',
          industryClassification: 'SaaS',
          competitivePositioning: 'Best in class',
          valuePropositions: ['Fast', 'Reliable'],
          messagingPillars: ['Innovation'],
          contentPillars: [{ name: 'Tech', weight: 0.6 }],
          voiceProfile: { tone: ['professional'], style: ['concise'], avoidPatterns: ['slang'] },
          vocabularyRules: { preferredTerms: ['platform'], bannedTerms: ['tool'] },
          colorPalette: { primary: '#0066FF' },
          targetAudience: { demographics: { ageRange: '25-45' } },
          _meta: {
            extractedFromUrl: 'https://example.com',
            overallConfidence: 0.85,
            scrapingProvider: 'firecrawl',
            pagesScraped: 5,
          },
          _styleRefUrl: 'https://example.com/ref.png',
        })
      );

      const handler = server.getHandler('get_brand_runtime')!;
      const result = await handler({});

      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({ action: 'brand-profile' })
      );

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.name).toBe('TestBrand');
      expect(parsed.data.messaging.valuePropositions).toContain('Fast');
      expect(parsed.data.voice.bannedTerms).toContain('tool');
      expect(parsed.data.confidence).toEqual({
        overall: 0.85,
        provider: 'firecrawl',
        pagesScraped: 5,
      });
    });

    it('returns error when EF fails', async () => {
      mockCallEdge.mockResolvedValueOnce({ data: null, error: 'Network error' });

      const handler = server.getHandler('get_brand_runtime')!;
      const result = await handler({});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Network error');
    });

    it('returns message when no brand profile exists', async () => {
      mockCallEdge.mockResolvedValueOnce(brandProfileResponse(null));

      const handler = server.getHandler('get_brand_runtime')!;
      const result = await handler({});

      expect(result.content[0].text).toContain('No brand profile found');
      expect(result.content[0].text).toContain('extract_brand');
    });

    it('distinguishes "row exists but profile_data empty" from "no row"', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          profile: {
            profile_data: null,
            version: 22,
            extraction_method: 'manual',
          },
        },
        error: null,
      });

      const handler = server.getHandler('get_brand_runtime')!;
      const result = await handler({});

      expect(result.content[0].text).toContain('profile_data is empty');
      expect(result.content[0].text).toContain('version 22');
      expect(result.content[0].text).toContain('extraction_method: manual');
    });
  });

  // =========================================================================
  // explain_brand_system
  // =========================================================================
  describe('explain_brand_system', () => {
    it('returns completeness report from mcp-data EF', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse({
          name: 'TestBrand',
          tagline: 'Build better',
          industryClassification: 'SaaS',
          competitivePositioning: 'Leader',
          voiceProfile: { tone: ['bold'], style: ['direct'], avoidPatterns: [] },
          targetAudience: {
            demographics: { ageRange: '25-45' },
            psychographics: { painPoints: ['time'] },
          },
          valuePropositions: ['Speed'],
          messagingPillars: ['Innovation'],
          contentPillars: [{ name: 'Tech', weight: 0.5 }],
          _meta: {
            extractedFromUrl: 'https://example.com',
            overallConfidence: 0.85,
            pagesScraped: 5,
            scrapingProvider: 'firecrawl',
          },
        })
      );

      const handler = server.getHandler('explain_brand_system')!;
      const result = await handler({});

      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({ action: 'brand-profile' })
      );

      const text = result.content[0].text;
      expect(text).toContain('Brand System Report: TestBrand');
      expect(text).toContain('Identity');
      expect(text).toContain('Extraction confidence: 85%');
      expect(text).toContain('Scraping: 5 pages via firecrawl');
      expect(text).not.toContain('entered directly');
    });

    // A brand typed in by hand has no extraction to report: no 0% confidence,
    // no "0 pages via unknown", no advice to re-extract.
    it('does not report extraction figures for a brand that was never extracted', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse({
          name: 'HandTyped',
          tagline: 'Entered in the app',
          voiceProfile: { tone: ['warm'], style: ['plain'], avoidPatterns: [] },
        })
      );

      const handler = server.getHandler('explain_brand_system')!;
      const text = (await handler({})).content[0].text;
      expect(text).toContain('Brand System Report: HandTyped');
      expect(text).toContain('Source: entered directly');
      expect(text).not.toContain('Extraction confidence');
      expect(text).not.toContain('via unknown');
      expect(text).not.toMatch(/premium/i);
      expect(text).not.toContain('Re-extract');
    });

    it('suggests a second extraction only when an extraction ran with low confidence', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse({
          name: 'LowConfidence',
          _meta: { overallConfidence: 0.4, pagesScraped: 3 },
        })
      );

      const handler = server.getHandler('explain_brand_system')!;
      const text = (await handler({})).content[0].text;
      expect(text).toContain('Extraction confidence: 40%');
      expect(text).toContain('Scraping: 3 pages');
      expect(text).not.toContain('via unknown');
      expect(text).toContain('Re-extract with visual brand extraction');
      expect(text).not.toMatch(/premium/i);
    });

    it('reports 0 pages and no metrics rather than entered directly when extraction metadata exists with zero values', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse({
          name: 'EmptyExtraction',
          _meta: { overallConfidence: 0, pagesScraped: 0, scrapingProvider: 'firecrawl' },
        })
      );

      const handler = server.getHandler('explain_brand_system')!;
      const text = (await handler({})).content[0].text;
      expect(text).not.toContain('entered directly');
      expect(text).toContain('0 pages');
      expect(text).toContain('no confidence metrics');
    });

    it('returns not-found when no profile exists', async () => {
      mockCallEdge.mockResolvedValueOnce(brandProfileResponse(null));

      const handler = server.getHandler('explain_brand_system')!;
      const result = await handler({});

      expect(result.content[0].text).toContain('No brand profile found');
    });
  });

  // =========================================================================
  // check_brand_consistency
  // =========================================================================
  describe('check_brand_consistency', () => {
    it('checks content against brand vocabulary rules', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse({
          vocabularyRules: {
            preferredTerms: ['platform', 'solution'],
            bannedTerms: ['cheap', 'simple'],
          },
          voiceProfile: { avoidPatterns: ['click here'] },
        })
      );

      const handler = server.getHandler('check_brand_consistency')!;
      const result = await handler({
        content: 'Our cheap platform solution is simple. Click here!',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.bannedTermsFound).toContain('cheap');
      expect(parsed.data.bannedTermsFound).toContain('simple');
      expect(parsed.data.preferredTermsUsed).toContain('platform');
      expect(parsed.data.preferredTermsUsed).toContain('solution');
    });

    it('returns error when no profile exists', async () => {
      mockCallEdge.mockResolvedValueOnce(brandProfileResponse(null));

      const handler = server.getHandler('check_brand_consistency')!;
      const result = await handler({ content: 'test content' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('No brand profile found');
    });

    it('detects fabrication patterns', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse({
          vocabularyRules: { preferredTerms: [], bannedTerms: [] },
          voiceProfile: { avoidPatterns: [] },
        })
      );

      const handler = server.getHandler('check_brand_consistency')!;
      const result = await handler({
        content: 'Our award-winning product is guaranteed to improve results by 50%.',
      });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.fabricationWarnings.length).toBeGreaterThan(0);
      expect(parsed.data.fabricationWarnings.some((w: string) => w.includes('unverified'))).toBe(
        true
      );
      expect(parsed.data.overall).toBeDefined();
      expect(parsed.data.dimensions).toBeDefined();
      expect(parsed.data.dimensions.toneAlignment).toBeDefined();
      expect(parsed.data.dimensions.avoidCompliance).toBeDefined();
    });
  });

  // =========================================================================
  // audit_brand_colors
  // =========================================================================
  describe('audit_brand_colors', () => {
    it('audits content colors against brand palette', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse({
          colorPalette: { primary: '#0053A0', secondary: '#ffffff', accent: '#FF6600' },
        })
      );

      const handler = server.getHandler('audit_brand_colors')!;
      const result = await handler({ content_colors: ['#0053A0', '#ff00ff'] });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.entries).toHaveLength(2);
      expect(parsed.data.entries[0].passed).toBe(true); // exact match
      expect(parsed.data.entries[1].passed).toBe(false); // magenta is off-brand
      expect(parsed.data.overallScore).toBeDefined();
    });

    it('returns error when no palette exists', async () => {
      mockCallEdge.mockResolvedValueOnce(brandProfileResponse({ name: 'Test' }));

      const handler = server.getHandler('audit_brand_colors')!;
      const result = await handler({ content_colors: ['#000'] });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('No brand color palette');
    });
  });

  // =========================================================================
  // export_design_tokens
  // =========================================================================
  describe('export_design_tokens', () => {
    it('exports CSS variables', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse({
          colorPalette: { primary: '#0053A0', secondary: '#ffffff', accent: '#FF6600' },
          typography: { headingFont: 'Inter', bodyFont: 'Open Sans' },
        })
      );

      const handler = server.getHandler('export_design_tokens')!;
      const result = await handler({ format: 'css' });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.format).toBe('css');
      expect(parsed.data.tokens).toContain('--brand-primary');
      expect(parsed.data.tokens).toContain('#0053A0');
      expect(parsed.data.tokens).toContain('Inter');
    });

    it('exports Tailwind config', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse({
          colorPalette: { primary: '#000', secondary: '#fff', accent: '#f00' },
        })
      );

      const handler = server.getHandler('export_design_tokens')!;
      const result = await handler({ format: 'tailwind' });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.format).toBe('tailwind');
      const tokens = JSON.parse(parsed.data.tokens);
      expect(tokens['brand-primary']).toBe('#000');
    });

    it('exports Figma tokens', async () => {
      mockCallEdge.mockResolvedValueOnce(
        brandProfileResponse({
          colorPalette: { primary: '#123', secondary: '#456', accent: '#789' },
          typography: { headingFont: 'Roboto' },
        })
      );

      const handler = server.getHandler('export_design_tokens')!;
      const result = await handler({ format: 'figma' });

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data.format).toBe('figma');
      const tokens = JSON.parse(parsed.data.tokens);
      expect(tokens.color.primary.type).toBe('color');
      expect(tokens.fontFamily.heading.value).toBe('Roboto');
    });

    it('returns error when no palette exists', async () => {
      mockCallEdge.mockResolvedValueOnce(brandProfileResponse({ name: 'Test' }));

      const handler = server.getHandler('export_design_tokens')!;
      const result = await handler({ format: 'css' });

      expect(result.isError).toBe(true);
    });
  });
});
