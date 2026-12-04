/**
 * Brand Runtime MCP Tools
 *
 * Agent-facing tools for inspecting, compiling, and evaluating brand data.
 * These tools give AI agents "brand awareness" when generating content.
 *
 * Tools:
 * - get_brand_runtime: Returns the full brand runtime for a project
 * - explain_brand_system: Explains what is known vs missing, confidence levels
 * - check_brand_consistency: Runs consistency checker on provided content
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callEdgeFunction } from '../lib/edge-function.js';
import { toolError } from '../lib/tool-error.js';
import { resolveProjectStrict } from '../lib/supabase.js';

/**
 * 1g (2026-07-17 sweep): on a multi-brand account with no resolvable default,
 * these tools used to answer "No brand profile found" as if that were fact.
 * They now fail with the standardized missing-project error (which lists the
 * user's projects) so the agent retries with an explicit project_id.
 */
function missingProjectError(res: { error?: string }) {
  return {
    content: [
      {
        type: 'text' as const,
        text:
          res.error ??
          'project_id is required. Configure an explicit project or use an API key scoped to exactly one project.',
      },
    ],
    isError: true,
  };
}
import { MCP_VERSION } from '../lib/version.js';
import { computeBrandConsistency } from '../lib/brandScoring.js';
import { auditBrandColors, exportDesignTokens } from '../lib/colorAudit.js';
import type { ResponseEnvelope } from '../types/index.js';

function asEnvelope<T>(data: T): ResponseEnvelope<T> {
  return {
    _meta: { version: MCP_VERSION, timestamp: new Date().toISOString() },
    data,
  };
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isContentPillar(value: unknown): value is { name: string; weight: number } {
  if (!value || typeof value !== 'object') return false;
  const pillar = value as Record<string, unknown>;
  return (
    typeof pillar.name === 'string' &&
    typeof pillar.weight === 'number' &&
    Number.isFinite(pillar.weight)
  );
}

type ExtractionMetadata = {
  source?: string;
  extractedFromUrl?: string;
  pagesScraped?: number;
  scrapingProvider?: string;
  model?: string;
  overallConfidence?: number;
};

function websiteExtractionMetadata(row: Record<string, unknown>): ExtractionMetadata | null {
  const meta = row.extraction_metadata as ExtractionMetadata | null | undefined;
  if (!meta || meta.source === 'manual' || meta.source === 'onboarding_skip') return null;

  const hasUrl =
    typeof meta.extractedFromUrl === 'string' && meta.extractedFromUrl.trim().length > 0;
  const hasPages =
    typeof meta.pagesScraped === 'number' &&
    Number.isFinite(meta.pagesScraped) &&
    meta.pagesScraped > 0;
  const hasProvider =
    typeof meta.scrapingProvider === 'string' &&
    meta.scrapingProvider.trim().length > 0 &&
    meta.scrapingProvider.trim() !== 'unknown';
  const hasModel = typeof meta.model === 'string' && meta.model.trim().length > 0;

  return hasUrl || hasPages || hasProvider || hasModel ? meta : null;
}

export function registerBrandRuntimeTools(server: McpServer): void {
  // ---------------------------------------------------------------------------
  // get_brand_runtime
  // ---------------------------------------------------------------------------
  server.tool(
    'get_brand_runtime',
    "Fetches a project's 4-layer brand runtime: messaging (value props, pillars, proof points), " +
      'voice (tone, vocabulary, blocked terms), visual identity (palette, typography, composition), ' +
      'and audience details (archetype, target). Includes extraction confidence scores.',
    {
      project_id: z.string().optional().describe('Project ID. Defaults to current project.'),
    },
    async ({ project_id }) => {
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) return missingProjectError(projectResolution);
      const projectId = projectResolution.projectId;

      const { data: result, error: efError } = await callEdgeFunction<{
        success: boolean;
        profile: Record<string, unknown> | null;
        error?: string;
      }>('mcp-data', { action: 'brand-profile', projectId });

      if (efError) return toolError('upstream_error', efError);
      if (!result?.success) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${result?.error || 'Failed to fetch brand profile'}`,
            },
          ],
          isError: true,
        };
      }

      const data = result.profile as Record<string, any> | null;

      if (!data) {
        // structuredContent.data is nullable in the outputSchema — these are
        // real "not found yet" outcomes, not errors, so the tool still needs
        // a valid structured payload to satisfy the schema.
        return {
          structuredContent: asEnvelope(null),
          content: [
            {
              type: 'text' as const,
              text: 'No brand profile found for this project. Use extract_brand to create one.',
            },
          ],
        };
      }

      if (!data.profile_data) {
        return {
          structuredContent: asEnvelope(null),
          content: [
            {
              type: 'text' as const,
              text:
                `Brand profile row exists for this project (version ${data.version ?? '?'}, ` +
                `extraction_method: ${data.extraction_method ?? 'unknown'}) but profile_data is empty. ` +
                `Run extract_brand with a URL to populate the 4-layer runtime, or save_brand_profile ` +
                `with explicit profile_data if you're hand-authoring.`,
            },
          ],
        };
      }

      const profile = data.profile_data;
      const meta = websiteExtractionMetadata(data);

      // Build a simplified runtime summary for the agent
      const runtime = {
        name: profile.name || '',
        industry: profile.industryClassification || '',
        positioning: profile.competitivePositioning || '',
        messaging: {
          valuePropositions: asArray(profile.valuePropositions),
          messagingPillars: asArray(profile.messagingPillars),
          contentPillars: asArray(profile.contentPillars)
            .filter(isContentPillar)
            .map(p => `${p.name} (${Math.round(p.weight * 100)}%)`),
          socialProof: profile.socialProof || { testimonials: [], awards: [], pressMentions: [] },
        },
        voice: {
          tone: asArray(profile.voiceProfile?.tone),
          style: asArray(profile.voiceProfile?.style),
          avoidPatterns: asArray(profile.voiceProfile?.avoidPatterns),
          preferredTerms: asArray(profile.vocabularyRules?.preferredTerms),
          bannedTerms: asArray(profile.vocabularyRules?.bannedTerms),
        },
        visual: {
          colorPalette: profile.colorPalette || {},
          logoUrl: profile.logoUrl || null,
          referenceFrameUrl: data.default_style_ref_url || null,
        },
        audience: profile.targetAudience || {},
        confidence: meta
          ? {
              overall: meta.overallConfidence || 0,
              provider: meta.scrapingProvider || 'unknown',
              pagesScraped: meta.pagesScraped || 0,
            }
          : null,
      };

      const envelope = asEnvelope(runtime);
      return {
        structuredContent: envelope,
        content: [{ type: 'text' as const, text: JSON.stringify(envelope, null, 2) }],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // explain_brand_system
  // ---------------------------------------------------------------------------
  server.tool(
    'explain_brand_system',
    'Explains what brand data is available vs missing for a project. ' +
      'Returns a human-readable summary of completeness, confidence levels, ' +
      'and recommendations for improving the brand profile.',
    {
      project_id: z.string().optional().describe('Project ID. Defaults to current project.'),
    },
    async ({ project_id }) => {
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) return missingProjectError(projectResolution);
      const projectId = projectResolution.projectId;

      const { data: result, error: efError } = await callEdgeFunction<{
        success: boolean;
        profile: Record<string, unknown> | null;
        error?: string;
      }>('mcp-data', { action: 'brand-profile', projectId });

      if (efError) return toolError('upstream_error', efError);
      if (!result?.success) {
        return {
          content: [
            { type: 'text' as const, text: 'No brand profile found. Run extract_brand first.' },
          ],
        };
      }

      const row = result.profile as Record<string, any> | null;

      if (!row?.profile_data) {
        return {
          content: [
            { type: 'text' as const, text: 'No brand profile found. Run extract_brand first.' },
          ],
        };
      }

      const p = row.profile_data;
      const meta = websiteExtractionMetadata(row);

      // Build completeness report
      const sections = [
        {
          name: 'Identity',
          fields: [p.name, p.tagline, p.industryClassification, p.competitivePositioning],
          total: 4,
        },
        {
          name: 'Voice',
          fields: [
            p.voiceProfile?.tone?.length,
            p.voiceProfile?.style?.length,
            p.voiceProfile?.avoidPatterns?.length,
          ],
          total: 3,
        },
        {
          name: 'Audience',
          fields: [
            p.targetAudience?.demographics?.ageRange,
            p.targetAudience?.psychographics?.painPoints?.length,
          ],
          total: 2,
        },
        {
          name: 'Messaging',
          fields: [
            p.valuePropositions?.length,
            p.messagingPillars?.length,
            p.contentPillars?.length,
          ],
          total: 3,
        },
        {
          name: 'Visual',
          fields: [
            p.logoUrl,
            p.colorPalette?.primary !== '#000000' ? p.colorPalette?.primary : null,
            p.typography,
          ],
          total: 3,
        },
        {
          name: 'Vocabulary',
          fields: [
            p.vocabularyRules?.preferredTerms?.length,
            p.vocabularyRules?.bannedTerms?.length,
          ],
          total: 2,
        },
        {
          name: 'Video Rules',
          fields: [p.videoBrandRules?.pacing, p.videoBrandRules?.colorGrading],
          total: 2,
        },
      ];

      const lines: string[] = [`Brand System Report: ${p.name || 'Unknown'}`, ''];

      for (const section of sections) {
        const filled = section.fields.filter(f => f != null && f !== '' && f !== 0).length;
        const pct = Math.round((filled / section.total) * 100);
        const icon = pct >= 80 ? 'OK' : pct >= 50 ? 'PARTIAL' : 'MISSING';
        lines.push(`[${icon}] ${section.name}: ${filled}/${section.total} (${pct}%)`);
      }

      // Extraction figures describe a website extraction. A brand that was typed
      // in has none, and "0% confidence" beside six complete sections reads as a
      // fault in the brand, so those lines are shown only when an extraction ran.
      const confidence = meta?.overallConfidence || 0;
      const pagesScraped = meta?.pagesScraped || 0;
      const provider = meta?.scrapingProvider === 'unknown' ? undefined : meta?.scrapingProvider;
      const editedSinceExtraction = Boolean(meta) && row.extraction_method === 'manual';
      lines.push('');
      if (meta && (pagesScraped > 0 || confidence > 0)) {
        lines.push(`Extraction confidence: ${Math.round(confidence * 100)}%`);
        lines.push(`Scraping: ${pagesScraped} pages${provider ? ` via ${provider}` : ''}`);
        if (editedSinceExtraction) {
          lines.push('Source note: manually edited since website extraction');
        }
      } else if (meta) {
        lines.push(
          `Extraction: ran${provider ? ` via ${provider}` : ''} with 0 pages and no confidence metrics`
        );
        if (editedSinceExtraction) {
          lines.push('Source note: manually edited since website extraction');
        }
      } else {
        lines.push('Source: entered directly (no website extraction on record)');
      }

      // Recommendations
      const recs: string[] = [];
      if (!p.contentPillars?.length) recs.push('Add content pillars for focused ideation');
      if (!p.vocabularyRules?.preferredTerms?.length)
        recs.push('Add preferred terms for vocabulary consistency');
      if (!p.videoBrandRules?.pacing)
        recs.push('Add video brand rules (pacing, color grading) for storyboard consistency');
      if (!p.logoUrl) recs.push('Upload a logo for deterministic brand overlay');
      if (meta && confidence < 0.6)
        recs.push('Re-extract with visual brand extraction for higher confidence');

      if (recs.length > 0) {
        lines.push('');
        lines.push('Recommendations:');
        recs.forEach(r => lines.push(`  - ${r}`));
      }

      return {
        content: [{ type: 'text' as const, text: lines.join('\n') }],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // check_brand_consistency
  // ---------------------------------------------------------------------------
  server.tool(
    'check_brand_consistency',
    'Check if content text is consistent with the brand voice, vocabulary, ' +
      'messaging, and factual claims. Returns per-dimension scores (0-100) ' +
      'and specific issues found. Use this to validate scripts, captions, ' +
      'or post copy before publishing.',
    {
      content: z.string().describe('The content text to check for brand consistency.'),
      project_id: z.string().optional().describe('Project ID. Defaults to current project.'),
    },
    async ({ content, project_id }) => {
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) return missingProjectError(projectResolution);
      const projectId = projectResolution.projectId;

      const { data: result, error: efError } = await callEdgeFunction<{
        success: boolean;
        profile: Record<string, unknown> | null;
        error?: string;
      }>('mcp-data', { action: 'brand-profile', projectId });

      if (efError) return toolError('upstream_error', efError);

      const row = result?.success ? (result.profile as Record<string, any> | null) : null;

      if (!row?.profile_data) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'No brand profile found. Cannot check consistency without brand data.',
            },
          ],
          isError: true,
        };
      }

      // Run multi-dimensional brand consistency scoring
      const profile = row.profile_data;
      const checkResult = computeBrandConsistency(content, profile);

      const envelope = asEnvelope(checkResult);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(envelope, null, 2) }],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // audit_brand_colors
  // ---------------------------------------------------------------------------
  server.tool(
    'audit_brand_colors',
    'Audit content colors against the brand palette using perceptual color distance (Delta E 2000). ' +
      'Returns per-color compliance scores and identifies the closest brand color for each input.',
    {
      content_colors: z
        .array(z.string())
        .describe('Hex color strings used in the content (e.g., ["#FF0000", "#00FF00"])'),
      project_id: z.string().optional().describe('Project ID. Defaults to current project.'),
      threshold: z
        .number()
        .optional()
        .describe('Max Delta E for on-brand (default 10). Lower = stricter.'),
    },
    async ({ content_colors, project_id, threshold }) => {
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) return missingProjectError(projectResolution);
      const projectId = projectResolution.projectId;

      const { data: result, error: efError } = await callEdgeFunction<{
        success: boolean;
        profile: Record<string, unknown> | null;
        error?: string;
      }>('mcp-data', { action: 'brand-profile', projectId });

      if (efError) return toolError('upstream_error', efError);

      const row = result?.success ? (result.profile as Record<string, any> | null) : null;

      if (!row?.profile_data?.colorPalette) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'No brand color palette found. Extract a brand profile first.',
            },
          ],
          isError: true,
        };
      }

      const auditResult = auditBrandColors(
        row.profile_data.colorPalette,
        content_colors,
        threshold ?? 10
      );

      const envelope = asEnvelope(auditResult);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(envelope, null, 2) }],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // export_design_tokens
  // ---------------------------------------------------------------------------
  server.tool(
    'export_design_tokens',
    'Export brand palette and typography as design tokens. ' +
      'Supports CSS custom properties, Tailwind config, and Figma Tokens JSON formats.',
    {
      format: z
        .enum(['css', 'tailwind', 'figma'])
        .describe(
          'Output format: css (CSS variables), tailwind (theme.extend.colors), figma (Figma Tokens JSON)'
        ),
      project_id: z.string().optional().describe('Project ID. Defaults to current project.'),
    },
    async ({ format, project_id }) => {
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) return missingProjectError(projectResolution);
      const projectId = projectResolution.projectId;

      const { data: result, error: efError } = await callEdgeFunction<{
        success: boolean;
        profile: Record<string, unknown> | null;
        error?: string;
      }>('mcp-data', { action: 'brand-profile', projectId });

      if (efError) return toolError('upstream_error', efError);

      const row = result?.success ? (result.profile as Record<string, any> | null) : null;

      if (!row?.profile_data?.colorPalette) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'No brand color palette found. Extract a brand profile first.',
            },
          ],
          isError: true,
        };
      }

      const output = exportDesignTokens(
        row.profile_data.colorPalette,
        row.profile_data.typography,
        format
      );

      const envelope = asEnvelope({ format, tokens: output });
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(envelope, null, 2) }],
      };
    }
  );
}
