import { noStoreIf, withToolIdempotency } from '../lib/idempotency.js';
import { carouselPlatformRefusal } from '../lib/carousel-platform.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callEdgeFunction } from '../lib/edge-function.js';
import { checkRateLimit } from '../lib/rate-limit.js';
import { getDefaultUserId, resolveProjectStrict } from '../lib/supabase.js';
import { isPollableJobId } from './content.js';
import { resolveMediaSettings } from '../lib/media-quote-options.js';
import { toolError } from '../lib/tool-error.js';
import { sanitizeError } from '../lib/sanitize-error.js';
import type { GenerateImageResponse } from '../types/index.js';
import { MCP_VERSION } from '../lib/version.js';
import {
  addAssetsGenerated,
  addCreditsUsed,
  checkAssetBudget,
  checkCreditBudget,
} from '../lib/budget.js';
import { describePalette } from '../lib/hexColorWords.js';
import { IMAGE_CREDIT_ESTIMATES } from '../lib/creditEstimates.js';

/**
 * What to tell the assistant when the generated carousel text broke a rule.
 * `violations` is already reduced to rule name and offending text by the
 * allowlist in edge-function.ts. No credits are charged for this failure.
 */
export function carouselViolationGuidance(
  violations: ReadonlyArray<{ rule: string; text: string }> | undefined
): string {
  if (!violations || violations.length === 0) return '';
  const lines = violations.map(v => `- ${v.rule}: "${v.text}"`);
  return (
    `\nRules the generated text broke (${violations.length}):\n${lines.join('\n')}\n` +
    'No credits were charged. Next step: change the request so the listed rules can be met, ' +
    'then call create_carousel again. Calling it unchanged is likely to fail the same way. ' +
    'A number or factual claim is allowed only when the same number or claim is stated in ' +
    'topic, hook, cta_text or constraints. A link belongs in cta_url, never in the slide text. ' +
    'An offer such as a guide or download must be stated in hook, cta_text or constraints. ' +
    'If constraints forbid something the topic needs, change the constraints. ' +
    'If a rule is about slide count or text length, change slide_count or shorten the brief.'
  );
}

// Defense-in-depth word ceiling for text this tool bakes directly into a
// text-to-image generation prompt (no template/composite pass in between).
// Text-to-image models render long headlines/body copy as garbled pixels far
// more often than short ones, so this clamps the prompt input regardless of
// what the upstream text-generation call returned. Kept as its own constant
// (not shared with any server-only module) since this package ships publicly.
const MAX_BAKED_TEXT_WORDS = 8;

/** Word-based clamp (not a mid-word character slice) — keeps the first N words. */
function truncateToWordLimit(text: string | undefined, maxWords: number): string | undefined {
  if (typeof text !== 'string') return text;
  const trimmed = text.trim();
  if (!trimmed) return trimmed;
  const words = trimmed.split(/\s+/);
  if (words.length <= maxWords) return trimmed;
  return words.slice(0, maxWords).join(' ');
}

// Canonical carousel-capable template packs.
// `sn_artifact_reel_v1` is deliberately excluded — it's a vertical_video pack, not
// carousel. Keep this list in sync with the hosted template contract.
const CAROUSEL_TEMPLATE_PACK_IDS = [
  'sn_signal_carousel_v1',
  'sn_performance_recap_v1',
  'sn_showcase_ad_v1',
] as const;

interface CarouselSlide {
  slideNumber: number;
  headline?: string;
  subheadline?: string;
  body?: string;
  emphasisWords?: string[];
  ctaText?: string;
}

interface ImageJobResult {
  slideNumber: number;
  jobId: string | null;
  model: string;
  error: string | null;
  creditsReserved: number | null;
  creditsCharged: number | null;
  creditsRefunded: number | null;
  billingStatus: string;
  failureReason: string | null;
  status: string | null;
  refusedBeforeDispatch: boolean;
}

interface BrandVisualContext {
  stylePrefix: string;
  brandName: string | null;
}

// Appended to EVERY slide image prompt (branded or not). Dogfood 2026-07-23:
// models bake invented logos/monograms even from clean prompts; a drawn "logo"
// is wrong 100% of the time, so forbid the whole class at the prompt level.
export const NO_BRAND_MARKS_GUARD =
  'Do not render any logos, wordmarks, watermarks, or brand marks in the image';

// ─────────────────────────────────────────────────────────────────────────
// Optional hosted composite rendering. Keep the capability scoped to a
// template family that supports it, and read the flag at call time so runtime
// configuration changes are respected.
const isCompositeRailEnabled = () => process.env.CREATE_CAROUSEL_COMPOSITE_RAIL === 'true';
const COMPOSITE_RAIL_SUPPORTED_PACK_ID = 'sn_signal_carousel_v1';

// Art-only image requests must not introduce typography.
export const ART_ONLY_NO_TEXT_GUARD =
  'Absolutely NO text, letters, words, numbers, captions, labels, logos, watermarks, or signage ' +
  'anywhere in the frame — leave clean negative space for typography added later';

// Positional slide-kind mapping for the Signal Carousel template. Keep it in
// sync with the hosted template contract.
const SIGNAL_SLIDE_KEYS = [
  'cover_hook',
  'problem',
  'insight',
  'framework',
  'example',
  'recap',
  'cta',
] as const;

export function deriveSignalSlideKind(slideNumber: number, totalSlides: number): string {
  const idx = slideNumber - 1;
  if (idx <= 0) return 'cover_hook';
  if (slideNumber === totalSlides) return 'cta';
  return SIGNAL_SLIDE_KEYS[idx] === 'cta' ? 'insight' : (SIGNAL_SLIDE_KEYS[idx] ?? 'insight');
}

export function deriveCompositeIntendedText(slide: CarouselSlide, totalSlides: number): string {
  const kind = deriveSignalSlideKind(slide.slideNumber, totalSlides);
  return [slide.headline, slide.body, kind === 'cta' ? slide.ctaText || 'Comment' : null]
    .filter(Boolean)
    .join(' ');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchBrandVisualContext(projectId: string): Promise<BrandVisualContext | null> {
  const { data, error } = await callEdgeFunction<{
    success: boolean;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    profile: Record<string, any> | null;
  }>('mcp-data', { action: 'brand-profile', projectId });

  if (error || !data?.success || !data.profile?.profile_data) return null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const profile = data.profile.profile_data as Record<string, any>;
  const parts: string[] = [];

  // Brand colors → image style direction. #2567: image models with strong
  // text rendering print raw hex from the prompt straight onto the image
  // (live repro: "#0% #0F172A" baked onto a slide). Translate to color WORDS
  // via color words — never put raw hex codes in a generation prompt.
  const palette = profile.colorPalette as Record<string, string> | undefined;
  if (palette) {
    const hexes = Object.values(palette).filter(
      (v): v is string => typeof v === 'string' && v.startsWith('#')
    );
    const paletteWords = describePalette(hexes.slice(0, 5));
    if (paletteWords) {
      parts.push(`Brand color mood: ${paletteWords} tones`);
    }
  }

  // Logos: NEVER instruct the model to draw a logo/wordmark. Image models
  // invent a different mark every time (2026-07-23 dogfood run: 7 slides, 7
  // different invented "Social Neuron" logos). Real logos belong in a
  // post-generation overlay/composite step, so brand context carries no
  // logo-drawing instruction; the per-slide prompt adds an explicit
  // no-brand-marks guard instead (see NO_BRAND_MARKS_GUARD). Do not re-add a
  // logo field here — profile.logoUrl is deliberately ignored by this path.

  // Visual style from brand voice
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const voice = profile.voiceProfile as Record<string, any> | undefined;
  if (voice?.tone && Array.isArray(voice.tone) && voice.tone.length > 0) {
    parts.push(`Visual mood: ${voice.tone.slice(0, 3).join(', ')}`);
  }

  if (parts.length === 0) return null;

  return {
    stylePrefix: parts.join('. '),
    brandName: (profile.name as string) || null,
  };
}

/** Retries allowed for one slide's image request after a rate-limit refusal. */
export const SLIDE_RATE_LIMIT_MAX_RETRIES = 2;
/** Longest single wait before a retry, whatever the server states. */
export const SLIDE_RATE_LIMIT_MAX_WAIT_MS = 20_000;
/** No wait starts if it would end later than this after the tool call began. */
export const CAROUSEL_RETRY_DEADLINE_MS = 45_000;
const SLIDE_RATE_LIMIT_DEFAULT_WAIT_MS = 15_000;
const SLIDE_RATE_LIMIT_MARGIN_MS = 250;

interface EdgeResult<T> {
  data: T | null;
  error: string | null;
  failure?: { kind: string; status?: number; code?: string; retryAfterMs?: number };
}

/** The code the gateway puts on its own per-tool rate-limit refusal. */
export const GATEWAY_TOOL_RATE_LIMIT_CODE = 'tool_rate_limit';

/**
 * Only the gateway's own per-tool limit is safe to repeat: it refuses before the key's daily
 * allowance is reserved. A 429 from the image function arrives after that reservation and the
 * gateway does not release it, so repeating it would hold more allowance with no image made.
 * The two share a status, so the decision is the gateway's code, never the status alone.
 */
function isGatewayToolRateLimit(failure: EdgeResult<unknown>['failure']): boolean {
  return (
    failure?.kind === 'http' &&
    failure.status === 429 &&
    failure.code === GATEWAY_TOOL_RATE_LIMIT_CODE
  );
}

/**
 * One slide's image request, with a bounded wait-and-retry when the per-tool rate limit refuses
 * it (HTTP 429). A carousel sends its slides together, so a busy account can refuse one or two;
 * waiting the stated time is cheaper for everyone than returning a carousel with a hole in it.
 * Nothing else is retried, and no wait starts that would run past the tool deadline.
 */
export async function submitWithRateLimitRetry<T>(
  call: () => Promise<EdgeResult<T>>,
  opts: { startedAt: number; now: () => number; sleep: (ms: number) => Promise<unknown> }
): Promise<EdgeResult<T>> {
  let result = await call();
  for (let retry = 0; retry < SLIDE_RATE_LIMIT_MAX_RETRIES; retry++) {
    if (!isGatewayToolRateLimit(result.failure)) return result;
    const stated = result.failure?.retryAfterMs ?? SLIDE_RATE_LIMIT_DEFAULT_WAIT_MS;
    const wait = Math.min(stated + SLIDE_RATE_LIMIT_MARGIN_MS, SLIDE_RATE_LIMIT_MAX_WAIT_MS);
    if (opts.now() - opts.startedAt + wait > CAROUSEL_RETRY_DEADLINE_MS) return result;
    await opts.sleep(wait);
    result = await call();
  }
  return result;
}

export function registerCarouselTools(server: McpServer): void {
  server.tool(
    'create_carousel',
    'End-to-end carousel creation: generates slide text + kicks off image generation for each slide in parallel. project_id may be omitted only when exactly one project is accessible; multi-project and zero-project accounts fail closed before generation. When brand_id is provided, auto-injects brand color mood and visual tone into every image prompt; logos/wordmarks are never drawn by the model (apply real logos in a post-generation overlay step). Returns carousel data + image job_ids. Poll each job_id with check_status until complete, then call schedule_post with job_ids to publish as Instagram carousel (media_type=CAROUSEL_ALBUM).',
    {
      request_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          'Optional retry key. Reuse only for the identical request; retries are not currently deduplicated.'
        ),
      topic: z
        .string()
        .max(200)
        .describe(
          'Carousel topic/hook — be specific. Example: "5 onboarding mistakes that kill SaaS startups" beats "SaaS tips".'
        ),
      image_model: z
        .enum([
          'nano-banana',
          'nano-banana-pro',
          'flux-pro',
          'flux-max',
          'gpt4o-image',
          'imagen4',
          'imagen4-fast',
          'seedream',
          'muse-image-2',
          'seedream-5.5',
          'nano-banana-3',
        ])
        .describe(
          'Image model for slide visuals. muse-image-2 (drafts/bulk), nano-banana-3 (everyday photoreal), seedream-5.5 (stylized/brand), flux-pro (general use), imagen4 (photorealistic), or gpt4o-image (illustrations).'
        ),
      template_id: z
        .enum([
          'educational-series',
          'product-showcase',
          'story-arc',
          'before-after',
          'step-by-step',
          'quote-collection',
          'data-stats',
          'myth-vs-reality',
          'hormozi-authority',
        ])
        .optional()
        .describe('Carousel template. Default: hormozi-authority.'),
      template_pack_id: z
        .enum(CAROUSEL_TEMPLATE_PACK_IDS)
        .optional()
        .describe(
          'Canonical template pack id (drives slide structure + count server-side, overrides template_id when both are given). ' +
            'sn_signal_carousel_v1 = 7-slide hook/insight/framework deck (same as hormozi-authority/educational-series). ' +
            'sn_performance_recap_v1 = 5-slide before/after metric recap. ' +
            'sn_showcase_ad_v1 = 6-slide product showcase ad.'
        ),
      slide_count: z
        .number()
        .min(3)
        .max(10)
        .optional()
        .describe('Number of slides (3-10). Default: 7.'),
      aspect_ratio: z
        .enum(['1:1', '4:5', '9:16'])
        .optional()
        .describe(
          'Requested aspect ratio for generated slide artwork. Default: 4:5 — ' +
            'every carousel template pack ships on a fixed 1080x1350 canvas. ' +
            'For Flux 2, Seedream, and Imagen 4, a 4:5 artwork request is normalized ' +
            'to their supported 3:4 ratio. The composite rail centre-crops that art ' +
            'to the pack canvas; legacy paths return the provider-safe 3:4 image directly.'
        ),
      style: z
        .enum(['minimal', 'bold', 'professional', 'playful', 'hormozi'])
        .optional()
        .describe('Visual style. Default: hormozi for hormozi-authority template.'),
      image_style_suffix: z
        .string()
        .max(500)
        .optional()
        .describe(
          'Style suffix appended to every image prompt for visual consistency across slides. Example: "dark moody lighting, cinematic, 35mm film grain".'
        ),
      hook: z
        .string()
        .max(300)
        .optional()
        .describe(
          'Explicit hook/opener for slide 1. Overrides any hook derived from topic. Keep under 15 words for strongest scroll-stop.'
        ),
      hook_family: z
        .enum(['curiosity', 'authority', 'pain_point', 'contrarian', 'data_driven'])
        .optional()
        .describe(
          'Hook family tag. Recorded on the carousel so downstream analytics can attribute engagement to hook pattern.'
        ),
      cta_text: z
        .string()
        .max(200)
        .optional()
        .describe('Explicit CTA copy for the final slide. If omitted, derived from topic.'),
      cta_url: z
        .string()
        .url()
        .optional()
        .describe('URL promoted on the CTA slide. Defaults to the project landing page.'),
      tone: z
        .string()
        .max(200)
        .optional()
        .describe(
          'Voice/tone override. Composes with the brand profile voice when present. Example: "educational, confident, not arrogant".'
        ),
      constraints: z
        .string()
        .max(500)
        .optional()
        .describe(
          'Content constraints applied at generation time. Example: "No fabricated statistics. Sentence case only. No ALL CAPS."'
        ),
      // Every other tool calls this platform 'twitter'; accept it here too.
      platform: z
        .preprocess(
          value => (value === 'twitter' ? 'x' : value),
          z.enum(['linkedin', 'instagram', 'tiktok', 'x']).optional()
        )
        .describe('Target platform. Affects tone conventions and slide-count guardrails.'),
      brand_id: z
        .string()
        .optional()
        .describe(
          'Brand/project ID to pull visual context from (colors, logo, mood). Falls back to the resolved project_id.'
        ),
      project_id: z
        .string()
        .optional()
        .describe(
          'Project ID to associate the carousel with. Required when more than one project is accessible; omitted values auto-resolve only for a sole project.'
        ),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Response format. Default: text.'),
    },
    async args =>
      (!args.topic.trim()
        ? toolError('validation_error', 'Provide a non-empty carousel topic.')
        : null) ??
      carouselPlatformRefusal(args.platform) ??
      withToolIdempotency('create_carousel', args, async () => {
        const {
          topic,
          image_model,
          template_id,
          template_pack_id,
          slide_count,
          aspect_ratio,
          style,
          image_style_suffix,
          hook,
          hook_family,
          cta_text,
          cta_url,
          tone,
          constraints,
          platform,
          brand_id,
          project_id,
          response_format,
        } = args;
        // The slide-retry deadline counts from here, the start of the tool call: project
        // resolution and the brand lookup below are part of what the client is waiting for.
        const startedAt = Date.now();
        if (!topic.trim()) {
          return toolError('validation_error', 'topic must not be blank.');
        }
        const format = response_format ?? 'text';
        const templateId = template_id ?? 'hormozi-authority';
        const resolvedStyle =
          style ?? (templateId === 'hormozi-authority' ? 'hormozi' : 'professional');
        const slideCount = slide_count ?? 7;
        // 2026-08-20: the default is 4:5, not 1:1. All three packs this tool
        // exposes (sn_signal_carousel_v1 / sn_performance_recap_v1 /
        // sn_showcase_ad_v1) declare dimensions 1080x1350 in
        // constants/templates/templatePacks.ts, and the renderer takes the
        // slide canvas from the PACK, never from this field — so a 1:1 default
        // documented "for both carousel and images" was never true for the
        // carousel half, and it made the hero art square only for the renderer
        // to centre-crop ~20% of it away into the 4:5 frame. Defaulting to the
        // canvas ratio makes the tool description true and stops the crop.
        const deckRatio = aspect_ratio ?? '4:5';
        const settings = resolveMediaSettings('carousel', image_model, { aspect_ratio });
        if ('error' in settings) return toolError('validation_error', settings.error);
        const imageRatio = settings.aspect_ratio;
        // Computed from the INPUT template_pack_id, not the (not-yet-fetched)
        // carousel response — see COMPOSITE_RAIL_SUPPORTED_PACK_ID comment above.
        //
        // Assume Signal for an omitted pack only when the caller also omits
        // template_id. Explicit legacy templates use their own slide layouts.
        const useCompositeRail =
          isCompositeRailEnabled() &&
          !template_id &&
          (template_pack_id ?? COMPOSITE_RAIL_SUPPORTED_PACK_ID) ===
            COMPOSITE_RAIL_SUPPORTED_PACK_ID;

        const projectResolution = await resolveProjectStrict(project_id);
        if (!projectResolution.projectId) {
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  projectResolution.error ??
                  'A project_id is required for carousel generation. Configure an explicit project or use an API key scoped to exactly one project.',
              },
            ],
            isError: true,
          };
        }
        const resolvedProjectId = projectResolution.projectId;

        if (brand_id !== undefined && brand_id !== resolvedProjectId) {
          return toolError('validation_error', 'brand_id must match the resolved project_id.');
        }
        const brandContext = await fetchBrandVisualContext(resolvedProjectId);

        // ── Budget check: carousel text + all images ──
        const carouselTextCost = 10 + slideCount * 2;
        const perImageCost = IMAGE_CREDIT_ESTIMATES[image_model] ?? 30;
        const totalEstimatedCost = carouselTextCost + slideCount * perImageCost;

        const budgetCheck = checkCreditBudget(totalEstimatedCost);
        if (!budgetCheck.ok) {
          return {
            content: [{ type: 'text' as const, text: budgetCheck.message }],
            isError: true,
          };
        }

        const assetBudget = checkAssetBudget(slideCount);
        if (!assetBudget.ok) {
          return {
            content: [{ type: 'text' as const, text: assetBudget.message }],
            isError: true,
          };
        }

        const userId = await getDefaultUserId();
        const rateLimit = checkRateLimit('generation', `create_carousel:${userId}`);
        if (!rateLimit.allowed) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Rate limit exceeded. Retry in ~${rateLimit.retryAfter}s.`,
              },
            ],
            isError: true,
          };
        }

        // ── Phase 1: Generate carousel text ──
        const {
          data: carouselData,
          error: carouselError,
          failure: carouselFailure,
        } = await callEdgeFunction<{
          carousel: {
            id: string;
            slides: CarouselSlide[];
            credits: { estimated: number; used: number };
            /** The server's text check for this deck (constraints-enforced path only). */
            rule_check?: Record<string, unknown>;
          };
        }>(
          'generate-carousel',
          {
            topic,
            templateId,
            // Additive: only sent when the caller passed a canonical pack id.
            // template_pack_id wins over template_id in the hosted contract.
            ...(template_pack_id && { templatePackId: template_pack_id }),
            slideCount,
            aspectRatio: deckRatio,
            style: resolvedStyle,
            projectId: resolvedProjectId,
            hook,
            hookFamily: hook_family,
            ctaText: cta_text,
            ctaUrl: cta_url,
            tone,
            constraints,
            platform,
            // This tool bakes headline/body straight into a raw AI-image prompt
            // (no template/composite pass), so ask the API to additionally clamp
            // them to its baked-text word ceiling. Template-composited callers
            // (including the #3134 Phase 2 HTML-composite rail below) never set
            // this flag — their per-layout budgets stay untouched.
            ...(useCompositeRail ? {} : { rawImageMode: true }),
          },
          { timeoutMs: 60_000 }
        );

        if (carouselError || !carouselData?.carousel) {
          const errMsg = carouselError ?? 'No carousel data returned';
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  `Carousel text generation failed: ${errMsg}` +
                  carouselViolationGuidance(
                    carouselFailure?.kind === 'http'
                      ? carouselFailure.details?.violations
                      : undefined
                  ),
              },
            ],
            isError: true,
          };
        }

        const carousel = carouselData.carousel;
        const actualSlideCount = carousel.slides.length;
        const imageAssetBudget = checkAssetBudget(actualSlideCount);
        if (!imageAssetBudget.ok) {
          return {
            content: [{ type: 'text' as const, text: imageAssetBudget.message }],
            isError: true,
          };
        }

        const textCredits = carousel.credits?.used ?? carouselTextCost;
        const actualEstimatedCost = textCredits + actualSlideCount * perImageCost;
        const actualBudgetCheck = checkCreditBudget(actualEstimatedCost);
        if (!actualBudgetCheck.ok) {
          return {
            content: [{ type: 'text' as const, text: actualBudgetCheck.message }],
            isError: true,
          };
        }

        addCreditsUsed(textCredits);

        // ── Phase 2: Kick off image generation for each slide in parallel ──
        const imageJobs: ImageJobResult[] = await Promise.all(
          carousel.slides.map(async (slide): Promise<ImageJobResult> => {
            // Build image prompt: the user's requested topic ALWAYS leads (#2567 —
            // topic hijack repro had brand context crowding out/burying the
            // topic). Brand context is appended after as explicitly-scoped
            // styling guidance, never as the subject.
            // headline/body are the text this prompt asks the model to BAKE
            // into the image — clamp them here too (defense in depth on top of
            // the server-side rawImageMode ceiling, in case a caller ever
            // bypasses that clamp).
            const cappedHeadline = truncateToWordLimit(slide.headline, MAX_BAKED_TEXT_WORDS);
            const cappedBody = truncateToWordLimit(slide.body, MAX_BAKED_TEXT_WORDS);
            const promptParts: string[] = [topic];
            if (useCompositeRail) {
              // Art-only requests leave typography to the hosted renderer.
            } else {
              if (cappedHeadline) promptParts.push(cappedHeadline);
              if (cappedBody) promptParts.push(cappedBody);
            }
            if (brandContext) {
              promptParts.push(
                `Style guidance only — do not change the subject: ${brandContext.stylePrefix}`
              );
            }
            if (image_style_suffix) promptParts.push(image_style_suffix);
            promptParts.push(NO_BRAND_MARKS_GUARD);
            if (useCompositeRail) {
              promptParts.push(ART_ONLY_NO_TEXT_GUARD);
            }

            const imagePrompt = promptParts.join('. ');
            // The exact text we asked the model to draw — read back server-side
            // after render and compared against what actually rendered. On the
            // composite rail this is the FULL, uncapped slide text (no
            // MAX_BAKED_TEXT_WORDS clamp — HTML compositing cannot garble, so
            // there is no AI-bake risk to defend against); on the legacy raw-
            // bake path it stays the capped text actually sent to the model.
            const intendedText = useCompositeRail
              ? deriveCompositeIntendedText(slide, carousel.slides.length)
              : [cappedHeadline, cappedBody].filter(Boolean).join(' ');

            try {
              const { data, error, failure } =
                await submitWithRateLimitRetry<GenerateImageResponse>(
                  () =>
                    callEdgeFunction<GenerateImageResponse>(
                      'kie-image-generate',
                      {
                        prompt: imagePrompt,
                        model: image_model,
                        aspectRatio: imageRatio,
                        ...(resolvedProjectId && { projectId: resolvedProjectId }),
                        // Tags this generation for a server-side post-render OCR
                        // read-back of the (baked or composited) text. Advisory: the
                        // server computes and records a verdict; it never blocks this
                        // call. On the composite rail the gate demotes to a backstop
                        // — composited text cannot garble, so it should reliably pass.
                        source: 'mcp_carousel_slide',
                        ...(intendedText && { intendedText }),
                        carouselId: carousel.id,
                        // #3134 Phase 2 — the composite request: exact slide text +
                        // enough context (kind/pack/position) for the worker's HTML
                        // render rail to lay it onto the just-generated art-only hero
                        // photo. Absent entirely on the legacy path.
                        ...(useCompositeRail && {
                          compositeSlide: {
                            headline: slide.headline ?? null,
                            body: slide.body ?? null,
                            ctaText: slide.ctaText ?? null,
                            emphasisWords: slide.emphasisWords ?? [],
                            kind: deriveSignalSlideKind(slide.slideNumber, carousel.slides.length),
                            packId: COMPOSITE_RAIL_SUPPORTED_PACK_ID,
                            slideNumber: slide.slideNumber,
                            totalSlides: carousel.slides.length,
                          },
                        }),
                      },
                      { timeoutMs: 30_000 }
                    ),
                  {
                    startedAt,
                    now: Date.now,
                    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
                  }
                );

              const id = data?.asyncJobId ?? data?.taskId;
              const jobId = isPollableJobId(id) ? id : null;
              const status = typeof data?.status === 'string' ? data.status.toLowerCase() : null;
              const accepted =
                !error &&
                !failure &&
                jobId &&
                status &&
                ['pending', 'processing', 'queued', 'completed'].includes(status) &&
                !['failed_no_charge', 'refunded'].includes(data?.billing_status ?? '');
              // A receipt may include an ID even for a rejected or refunded job.
              // Keep that evidence separate from the list of jobs to poll.
              const charged =
                data?.credits_charged ??
                (accepted && !data?.billing_status ? data?.creditsDeducted : undefined) ??
                null;
              if (accepted) {
                addCreditsUsed(Math.max(charged ?? 0, data?.credits_reserved ?? 0) || perImageCost);
                addAssetsGenerated(1);
              }

              return {
                slideNumber: slide.slideNumber,
                jobId,
                status,
                model: image_model,
                error: accepted
                  ? null
                  : error ||
                    data?.failure_reason ||
                    (jobId ? 'Image job not accepted' : 'No pollable job ID returned'),
                creditsReserved: data?.credits_reserved ?? null,
                creditsCharged: charged,
                creditsRefunded: data?.credits_refunded ?? null,
                billingStatus:
                  data?.billing_status ?? (charged && charged > 0 ? 'charged' : 'unknown'),
                failureReason: data?.failure_reason ?? null,
                refusedBeforeDispatch: !data && isGatewayToolRateLimit(failure),
              };
            } catch (err: unknown) {
              return {
                slideNumber: slide.slideNumber,
                jobId: null,
                model: image_model,
                error: sanitizeError(err),
                status: null,
                refusedBeforeDispatch: false,
                creditsReserved: null,
                creditsCharged: null,
                creditsRefunded: null,
                billingStatus: 'unknown',
                failureReason: null,
              };
            }
          })
        );

        // One job cannot prove that two distinct slides were accepted.
        const seen = new Set<string>();
        for (const job of imageJobs) {
          if (job.error || !job.jobId) continue;
          if (seen.has(job.jobId)) job.error = 'Duplicate job ID returned for another slide';
          seen.add(job.jobId);
        }
        const successfulJobs = imageJobs.filter(j => !j.error);
        const failedJobs = imageJobs.filter(j => j.error);
        const started = successfulJobs.length;
        const allStarted = started > 0 && started === imageJobs.length;
        const status = allStarted ? 'started' : started ? 'partial' : 'failed';
        // Never evict a paid or uncertain outcome. The gateway's labelled tool
        // refusal is the one case known to precede reservation and dispatch.
        const safeToRetry =
          textCredits === 0 &&
          imageJobs.length > 0 &&
          imageJobs.every(job => job.refusedBeforeDispatch);
        const billing = (job: ImageJobResult) => ({
          credits_reserved: job.creditsReserved,
          credits_charged: job.creditsCharged,
          credits_refunded: job.creditsRefunded,
          billing_status: job.billingStatus,
          failure_reason: job.failureReason,
        });

        // ── Build response ──
        if (format === 'json') {
          return noStoreIf(safeToRetry, {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  {
                    _meta: { version: MCP_VERSION, timestamp: new Date().toISOString() },
                    data: {
                      carouselId: carousel.id,
                      status,
                      imagesStarted: started,
                      templateId,
                      templatePackId: template_pack_id ?? null,
                      style: resolvedStyle,
                      slideCount: carousel.slides.length,
                      // What the server's text check did, e.g. how many lines it rewrote to fit
                      // the baked-text word limit. Null when the server sent none.
                      ruleCheck: carousel.rule_check ?? null,
                      slides: carousel.slides.map((s, index) => {
                        const job = imageJobs[index];
                        return {
                          ...s,
                          imageJobId: job.error ? null : job.jobId,
                          imageStatus: job.status,
                          ...billing(job),
                          imageError: job?.error ?? null,
                          imageBillingStatus: job?.billingStatus ?? 'unknown',
                        };
                      }),
                      imageModel: image_model,
                      deckAspectRatio: deckRatio,
                      imageAspectRatio: imageRatio,
                      brandApplied: brandContext
                        ? {
                            brandName: brandContext.brandName,
                            // Always false: logos are overlay-only, never model-drawn
                            hasLogo: false,
                            stylePrefix: brandContext.stylePrefix,
                          }
                        : null,
                      jobIds: successfulJobs.map(j => j.jobId),
                      failedSlides: failedJobs.map(j => ({
                        slideNumber: j.slideNumber,
                        error: j.error,
                        jobId: j.jobId,
                        status: j.status,
                        ...billing(j),
                      })),
                      credits: {
                        textGeneration: textCredits,
                        imagesEstimated: successfulJobs.length * perImageCost,
                        imagesCharged: imageJobs.reduce(
                          (sum, job) => sum + (job.creditsCharged ?? 0),
                          0
                        ),
                        imagesRefunded: imageJobs.reduce(
                          (sum, job) => sum + (job.creditsRefunded ?? 0),
                          0
                        ),
                        billingUnknownSlides: imageJobs.filter(
                          job => job.billingStatus === 'unknown'
                        ).length,
                        totalEstimated: textCredits + successfulJobs.length * perImageCost,
                      },
                    },
                  },
                  null,
                  2
                ),
              },
            ],
          });
        }

        // Text format
        const lines: string[] = [
          `Carousel ${status}: ${actualSlideCount} slides. ${started}/${actualSlideCount} image jobs started.`,
          `  Carousel ID: ${carousel.id}`,
          `  Template: ${templateId}${template_pack_id ? ` | Pack: ${template_pack_id}` : ''} | Style: ${resolvedStyle}`,
          `  Image model: ${image_model} (artwork ${imageRatio}, deck ${deckRatio})`,
          `  Credits: ~${textCredits + successfulJobs.length * perImageCost} (${textCredits} text + ${successfulJobs.length * perImageCost} images)`,
        ];
        if (brandContext) {
          lines.push(`  Brand: ${brandContext.brandName || 'unnamed'}`);
        }
        lines.push('', 'Slides:');

        for (const [index, slide] of carousel.slides.entries()) {
          const job = imageJobs[index];
          const outcome = job.error
            ? `image FAILED: ${job.error}${job.jobId ? ' (ID ' + job.jobId + ')' : ''}`
            : `image: ${job.jobId}`;
          lines.push(`  ${slide.slideNumber}. ${slide.headline || '(no headline)'} [${outcome}]`);
          lines.push(
            `     Billing: ${job.billingStatus}, reserved ${job.creditsReserved ?? 'unknown'}, charged ${job.creditsCharged ?? 'unknown'}, refunded ${job.creditsRefunded ?? 'unknown'}`
          );
        }

        if (!allStarted) {
          lines.push(
            '',
            `WARNING: ${failedJobs.length}/${imageJobs.length} image generations failed or could not be confirmed. Verify missing slides and billing before retrying.`
          );
        }
        if (started) {
          lines.push(
            `Poll each confirmed job with check_status: ${successfulJobs.map(j => j.jobId).join(', ')}`
          );
        }
        if (allStarted) {
          lines.push(
            'Only after all jobs complete successfully, use schedule_post with job_ids=[...] and media_type=CAROUSEL_ALBUM.'
          );
        }

        return noStoreIf(safeToRetry, {
          content: [{ type: 'text' as const, text: lines.join('\n') }],
        });
      })
  );
}
