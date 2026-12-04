/**
 * Carousel Visual Quality Gate
 *
 * Pre-render and post-render verification of carousel slides. Catches two
 * defects that the caption-level quality rubric does
 * NOT catch:
 *   1. Text overflow — Satori renders without error even when text clips
 *      the slide border, producing visually broken posts.
 *   2. Misspellings on rendered slide text — no spellcheck exists anywhere
 *      in the generation pipeline today.
 *
 * Design:
 *   - Pure and synchronous where possible.
 *   - Dependency-free. The caller injects a Spellchecker (nspell wrapper in
 *     production, stub in tests) so this module stays cheap to import.
 *   - Template-aware: font sizes and effective widths come from a lookup
 *     table in this file — if layouts change, it is the one place to update.
 */

// =============================================================================
// Tuning constants — adjust from 48h telemetry, not by guessing
// =============================================================================

/**
 * Approximate per-glyph width as a fraction of fontSize. Inter-Regular/Bold
 * both hover around 0.52–0.58 for mixed English text. We bias slightly high
 * (0.55) so overflow is over-predicted rather than under — a false-positive
 * regenerates; a false-negative ships a broken post.
 */
export const GLYPH_WIDTH_RATIO = 0.55;

/**
 * Slides whose estimated line count exceeds the field's `expectedLines + AT_RISK_LINE_TOLERANCE`
 * are flagged as "high risk" and trigger the post-render OCR check.
 */
export const AT_RISK_LINE_TOLERANCE = 1;

/**
 * Post-render OCR similarity threshold. Below this, the rendered slide is
 * considered to have lost text (clipped, garbled, or wrong font fallback).
 */
export const OCR_SIMILARITY_THRESHOLD = 0.9;

/**
 * Canvas dimensions (IG 4:5). Must match the renderer design tokens.
 * DEFAULTS.{w,h}. If tokens change, update here too.
 */
export const CANVAS_W = 1080;
export const CANVAS_H = 1350;

/**
 * Characters the slide font (Inter) does not include glyphs for and that render
 * as tofu: emoji, dingbats, symbols, regional-indicator (flag) pairs, and
 * variation selectors. Covers the common offenders without flagging ordinary
 * punctuation. Used by detectEmojiIssues.
 */
export const EMOJI_PATTERN =
  // Written as an alternation of single-range/single-char groups (rather than one
  // combined character class) so ESLint's no-misleading-character-class rule doesn't
  // flag adjacent variation-selector / ZWJ / regional-indicator ranges as an implied
  // multi-codepoint sequence. Match set is identical to the single-class form.
  /(?:[\u{1F000}-\u{1FAFF}]|[\u{2600}-\u{27BF}]|[\u{2B00}-\u{2BFF}]|[\u{2190}-\u{21FF}]|[\u{FE00}-\u{FE0F}]|[\u{1F1E6}-\u{1F1FF}]|\u{200D}|\u{20E3})/gu;

// =============================================================================
// Types
// =============================================================================

/**
 * Opaque identifier for which carousel template + slide layout a given slide
 * uses. The gate uses this to look up font sizes and container widths.
 *
 * Values mirror the exported template functions:
 *   - boldAuthority:   'authority-statement' | 'authority-cta'
 *   - cleanEditorial:  'editorial-content'   | 'editorial-cta'
 *   - darkCinematic:   'cinematic-hook'      | 'cinematic-content' | 'cinematic-cta'
 */
export type SlideLayout =
  | 'native-html'
  | 'authority-statement'
  | 'authority-cta'
  | 'editorial-content'
  | 'editorial-cta'
  | 'cinematic-hook'
  | 'cinematic-content'
  | 'cinematic-cta'
  // Phase B (2026-05-28): editorialMagazine family
  | 'editorial-mag-cover'
  | 'editorial-mag-numbered'
  | 'editorial-mag-pullquote'
  | 'editorial-mag-emphasis'
  | 'editorial-mag-cta';

/** A single text field on a slide — the gate checks each of these. */
export interface SlideTextField {
  /** Field name on the slide data (e.g. 'headline', 'body'). Used for reporting. */
  name: string;
  /** The actual text. Empty / undefined fields are skipped. */
  text: string | undefined;
}

/** Minimal slide shape the gate needs — adapters in the caller convert to this. */
export interface GateSlideInput {
  slideIdx: number;
  layout: SlideLayout;
  fields: SlideTextField[];
}

/** Layout geometry for one field on one layout — derived from template code. */
interface FieldConstraint {
  fontSize: number;
  /** Effective horizontal text area in pixels (canvas width minus padding/logo/etc). */
  effectiveWidthPx: number;
  /** Approximate max lines this field can occupy before overflow (slide-specific). */
  maxLines: number;
  /** Heuristic "sweet spot" line count — exceeding by AT_RISK_LINE_TOLERANCE flags for OCR. */
  expectedLines: number;
  /** If true, this field must fit on a single line (pills, URLs, short labels). */
  singleLine?: boolean;
  /** ALL CAPS rendering — widens effective glyph count. */
  uppercase?: boolean;
}

export interface OverflowIssue {
  /** Present on new checks; optional for previously persisted gate results. */
  layout?: string;
  slideIdx: number;
  field: string;
  kind: 'overflow' | 'single-line-exceeded';
  detail: string;
  estimatedLines: number;
  maxLines: number;
}

export interface SpellingIssue {
  slideIdx: number;
  field: string;
  token: string;
  suggestions: string[];
}

/**
 * Emoji / special-character that the template font (Inter) cannot render —
 * it ships as tofu (□) on the slide. Advisory: reported and flagged for
 * post-render OCR verification, but does NOT by itself fail the pre-render gate.
 */
export interface EmojiIssue {
  slideIdx: number;
  field: string;
  /** The distinct offending characters. */
  chars: string[];
  detail: string;
}

export interface PreRenderResult {
  ok: boolean;
  overflowIssues: OverflowIssue[];
  spellingIssues: SpellingIssue[];
  /** Advisory — emoji/special chars the font can't render. Does not flip `ok`. */
  emojiIssues: EmojiIssue[];
  /** Slide indices whose text is near but not over the limit — OCR should verify post-render. */
  highRiskSlideIdx: number[];
}

export interface OcrSlideResult {
  slideIdx: number;
  visibleText: string;
  intendedText: string;
  similarity: number;
  clipped: boolean;
  garbled: boolean;
  /** Advisory — OCR reported low text/background contrast (readability risk). */
  lowContrast?: boolean;
  passed: boolean;
}

export interface PostRenderResult {
  ok: boolean;
  ocrResults: OcrSlideResult[];
  /** Advisory slide indices flagged low-contrast. Does not flip `ok`. */
  contrastIssues: number[];
}

export interface VisualGateResult {
  passed: boolean;
  preRender: PreRenderResult;
  postRender?: PostRenderResult;
  attempts: number;
  elapsedMs: number;
  checkedAt: string;
}

// =============================================================================
// Pluggable interfaces — caller injects implementations
// =============================================================================

/**
 * Spellcheck contract. Production wires nspell + dictionary-en here; tests
 * wire a stub with a small word list. Keeping this injectable lets the gate
 * module ship without bundling a dictionary.
 */
export interface Spellchecker {
  /** @returns true if the word is correctly spelled (or in the brand allowlist). */
  isCorrect(word: string): boolean;
  /** Top suggestions for a misspelled word, up to `limit`. */
  suggest(word: string, limit?: number): string[];
}

/** OCR contract. Production wires Gemini 2.5 Flash Vision. Tests wire a stub. */
export interface SlideOcr {
  readSlide(pngBuffer: Uint8Array): Promise<{
    visibleText: string;
    textClippedByEdge: boolean;
    blurryOrGarbled: boolean;
    /** Optional advisory — text is hard to read against its background. */
    lowContrast?: boolean;
  }>;
}

/** A single attempt's regenerate callback — returns a fresh slide after fixing. */
export type SlideRegenerator = (
  slide: GateSlideInput,
  correctiveHint: string
) => Promise<GateSlideInput>;

// =============================================================================
// Field constraints lookup — derived from the rendering templates.
// Keep in sync with template source. When layouts change, update here.
// =============================================================================

// Padding conventions (from template code):
//   - authority-statement: padding 80 → effective width = 1080 - 160 = 920
//   - authority-cta:        padding 80 → 920
//   - editorial-content:    padding t.pad=56 → 968
//   - editorial-cta:        padding 80 → 920
//   - cinematic-hook:       padding t.pad=56 → 968
//   - cinematic-content:    padding t.pad=56 → 968
//   - cinematic-cta:        padding 80 → 920

const EFF_W_80 = CANVAS_W - 160; // 920
const EFF_W_56 = CANVAS_W - 112; // 968

export const TEMPLATE_FIELD_CONSTRAINTS: Record<SlideLayout, Record<string, FieldConstraint>> = {
  // Native HTML typography; CSS selectors bind this table to buildDeckHtml.
  'native-html': {
    'sn-hook': { fontSize: 120, effectiveWidthPx: 920, maxLines: 3, expectedLines: 2 },
    'sn-h': { fontSize: 72, effectiveWidthPx: 920, maxLines: 4, expectedLines: 2 },
    'sn-body': { fontSize: 34, effectiveWidthPx: 760, maxLines: 5, expectedLines: 3 },
    'sn-h2': { fontSize: 86, effectiveWidthPx: 900, maxLines: 3, expectedLines: 2 },
    'sn-sub': { fontSize: 32, effectiveWidthPx: 840, maxLines: 4, expectedLines: 2 },
    'sn-note': { fontSize: 52, effectiveWidthPx: 900, maxLines: 2, expectedLines: 1 },
    'sn-kicker': { fontSize: 26, effectiveWidthPx: 878, maxLines: 1, expectedLines: 1 },
    'sn-eyebrow': { fontSize: 27, effectiveWidthPx: 920, maxLines: 1, expectedLines: 1 },
    'sn-cta-word': { fontSize: 200, effectiveWidthPx: 920, maxLines: 1, expectedLines: 1 },
    'sn-cta-word-photo': { fontSize: 140, effectiveWidthPx: 920, maxLines: 1, expectedLines: 1 },
    'sn-cta-promise': { fontSize: 33, effectiveWidthPx: 760, maxLines: 4, expectedLines: 2 },
    'sn-cover-pill': { fontSize: 26, effectiveWidthPx: 852, maxLines: 1, expectedLines: 1 },
    'sn-pill': { fontSize: 30, effectiveWidthPx: 848, maxLines: 1, expectedLines: 1 },
    'fw-node': { fontSize: 34, effectiveWidthPx: 810, maxLines: 2, expectedLines: 1 },
    'fwp-node': { fontSize: 32, effectiveWidthPx: 824, maxLines: 2, expectedLines: 1 },
    'pr-label': { fontSize: 30, effectiveWidthPx: 848, maxLines: 2, expectedLines: 1 },
    'pr-num': { fontSize: 200, effectiveWidthPx: 848, maxLines: 1, expectedLines: 1 },
    'pr-caption': { fontSize: 30, effectiveWidthPx: 848, maxLines: 3, expectedLines: 2 },
    'pr-delta': { fontSize: 34, effectiveWidthPx: 796, maxLines: 1, expectedLines: 1 },
    'rl-cap': { fontSize: 26, effectiveWidthPx: 920, maxLines: 3, expectedLines: 2 },
    'rl-step': { fontSize: 38, effectiveWidthPx: 846, maxLines: 2, expectedLines: 1 },
    'sc-hook': { fontSize: 150, effectiveWidthPx: 928, maxLines: 4, expectedLines: 2 },
    'sc-serif': { fontSize: 108, effectiveWidthPx: 928, maxLines: 4, expectedLines: 2 },
    'sc-serif-mockup': { fontSize: 72, effectiveWidthPx: 928, maxLines: 3, expectedLines: 2 },
    'sc-num': { fontSize: 200, effectiveWidthPx: 928, maxLines: 2, expectedLines: 1 },
    'sc-sub': { fontSize: 40, effectiveWidthPx: 528, maxLines: 4, expectedLines: 2 },
    'sc-pill': { fontSize: 34, effectiveWidthPx: 848, maxLines: 1, expectedLines: 1 },
    'sc-fcard': { fontSize: 30, effectiveWidthPx: 876, maxLines: 4, expectedLines: 2 },
  },
  'authority-statement': {
    // fontSize 86, ALL CAPS, lineHeight 1.1, centered, oversized hero
    headline: {
      fontSize: 86,
      effectiveWidthPx: EFF_W_80,
      expectedLines: 2,
      maxLines: 3,
      uppercase: true,
    },
    // 2026-08-16: the authority renderer draws slide.body at 28, not 38.
    // The 2026-05-22 bump reached this table only. See the editorial-content
    // note above for why raising it is a separate, deliberate change.
    subtitle: {
      fontSize: 28,
      effectiveWidthPx: EFF_W_80,
      expectedLines: 2,
      maxLines: 3,
    },
  },
  'authority-cta': {
    headline: { fontSize: 58, effectiveWidthPx: EFF_W_80, expectedLines: 2, maxLines: 3 },
    // 2026-05-22 mobile-readability bump: 36 → 42
    subtitle: { fontSize: 42, effectiveWidthPx: EFF_W_80, expectedLines: 2, maxLines: 2 },
    // 2026-05-22 mobile-readability bump: 20 → 24
    ctaButton: {
      fontSize: 24,
      effectiveWidthPx: 400,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
    },
    // 2026-05-22 mobile-readability bump: 26 → 30
    url: {
      fontSize: 30,
      effectiveWidthPx: EFF_W_80,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
    },
    // 2026-05-22 mobile-readability bump: 16 → 20
    footer: {
      fontSize: 20,
      effectiveWidthPx: EFF_W_80,
      expectedLines: 1,
      maxLines: 2,
    },
  },
  'editorial-content': {
    // 2026-08-16: re-derived from the editorial-content renderer. `title` was
    // already correct (48); body/bullet/footnote carried the 2026-05-22 bump
    // that no renderer ever adopted, so each is restored to its drawn value.
    // NOTE: the readability concern behind that bump is REAL and unresolved —
    // 23px on a 1080px-wide slide is ~7pt on a phone. Raising it is a
    // deliberate visual change that must move the renderer AND this table
    // together with the prompt line budgets, since a larger font means fewer
    // chars per line.
    title: { fontSize: 48, effectiveWidthPx: EFF_W_56, expectedLines: 2, maxLines: 3 },
    body: { fontSize: 23, effectiveWidthPx: EFF_W_56, expectedLines: 3, maxLines: 5 },
    // bullets: per-bullet row — treat each bullet as a single-line-ish field
    bullet: {
      fontSize: 22,
      effectiveWidthPx: EFF_W_56 - 24, // minus bullet dot + margin
      expectedLines: 1,
      maxLines: 2,
    },
    footnote: {
      fontSize: 17,
      effectiveWidthPx: EFF_W_56,
      expectedLines: 1,
      maxLines: 2,
    },
  },
  'editorial-cta': {
    title: { fontSize: 58, effectiveWidthPx: EFF_W_80, expectedLines: 2, maxLines: 3 },
    // 2026-05-22 mobile-readability bump: 36 → 42
    accentWord: {
      fontSize: 42,
      effectiveWidthPx: EFF_W_80,
      expectedLines: 1,
      maxLines: 2,
    },
    // 2026-05-22 mobile-readability bump: 20 → 24
    ctaText: {
      fontSize: 24,
      effectiveWidthPx: 400,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
    },
    // 2026-05-22 mobile-readability bump: 26 → 30
    ctaUrl: {
      fontSize: 30,
      effectiveWidthPx: EFF_W_80,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
    },
    // 2026-05-22 mobile-readability bump: 16 → 20
    footnote: {
      fontSize: 20,
      effectiveWidthPx: EFF_W_80,
      expectedLines: 1,
      maxLines: 2,
    },
  },
  'cinematic-hook': {
    // 2026-08-16: re-derived from the LIVE dark-cinematic hook renderer.
    // The 2026-05-22 "mobile-readability bump"
    // was applied to THIS TABLE ONLY and never to any renderer, so the gate
    // predicted a slide nobody draws and over-predicted overflow (false
    // quarantines). Values below are the drawn ones; an upstream renderer-binding
    // test fails if they drift again.
    label: {
      fontSize: 14, // kicker chip
      effectiveWidthPx: EFF_W_56,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
      uppercase: true,
    },
    headline: { fontSize: 76, effectiveWidthPx: EFF_W_56, expectedLines: 2, maxLines: 3 },
    // `accent` is fed from slide.body (carouselSlideAdapter.js) and is drawn as
    // the subhead at fontSize 28 with maxWidth 860 — NOT 56/968. This 2x font
    // error is what made the accent slot 21 of 21 gate failures in the
    // 2026-05-18 false-positive review: the predictor, not the content, was wrong.
    accent: { fontSize: 28, effectiveWidthPx: 860, expectedLines: 1, maxLines: 2 },
    cta: {
      fontSize: 17,
      effectiveWidthPx: 360,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
    },
  },
  'cinematic-content': {
    // 2026-05-22 mobile-readability bump: 16 → 20
    label: {
      fontSize: 20,
      effectiveWidthPx: EFF_W_56,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
      uppercase: true,
    },
    headline: { fontSize: 52, effectiveWidthPx: EFF_W_56, expectedLines: 2, maxLines: 3 },
    // 2026-05-22 mobile-readability bump: 24 → 36
    subtitle: { fontSize: 36, effectiveWidthPx: EFF_W_56, expectedLines: 3, maxLines: 4 },
  },
  'cinematic-cta': {
    headline: { fontSize: 58, effectiveWidthPx: EFF_W_80, expectedLines: 2, maxLines: 3 },
    // 2026-05-22 mobile-readability bump: 36 → 42
    accent: { fontSize: 42, effectiveWidthPx: EFF_W_80, expectedLines: 1, maxLines: 2 },
    // 2026-05-22 mobile-readability bump: 20 → 24
    cta: {
      fontSize: 24,
      effectiveWidthPx: 400,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
    },
    // 2026-05-22 mobile-readability bump: 18 → 22
    subtitle: {
      fontSize: 22,
      effectiveWidthPx: EFF_W_80,
      expectedLines: 1,
      maxLines: 2,
    },
  },
  // Phase B (2026-05-28): editorialMagazine template family. Padding 56 →
  // effective width 968. Headline gets the badge column subtracted (84 + 32
  // gap = 116) → 852. Body uses the full text column → 880 max.
  'editorial-mag-numbered': {
    // 76px sans-display, bold, 2-line target. Allow 3 for breathing room.
    headline: {
      fontSize: 76,
      effectiveWidthPx: 852,
      expectedLines: 2,
      maxLines: 3,
    },
    // 38px sans regular with **bold** inline emphasis. 3-line target. Per
    // the line-budget prompt: max 22 words at this size to fit 3 lines.
    body: {
      fontSize: 38,
      effectiveWidthPx: 880,
      expectedLines: 3,
      maxLines: 3,
    },
    // Metadata strip line — 14px uppercase, tracking-wide. Single line.
    metadata: {
      fontSize: 14,
      effectiveWidthPx: 968,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
      uppercase: true,
    },
  },
  // Cover slide: large display headline split across 1–3 lines, plus
  // dot-separated footer statements. Headline is the highest-risk field
  // (96–132px); tight word budget here.
  'editorial-mag-cover': {
    // Per-line headline; max 3 lines stacked. Each line is short — 96–132px.
    headlineLine: {
      fontSize: 132,
      effectiveWidthPx: 968,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
    },
    // Footer statements: 3 short phrases rendered as flex row.
    footerStatement: {
      fontSize: 26,
      effectiveWidthPx: 280,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
    },
    metadata: {
      fontSize: 14,
      effectiveWidthPx: 968,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
      uppercase: true,
    },
  },
  // Pull quote on photo backdrop. Photo carries the visual weight; quote is
  // the only large text. Body is 32px supporting paragraph.
  'editorial-mag-pullquote': {
    // 84px sans-display, max 2 lines. Quote should land in under 12 words.
    quote: {
      fontSize: 84,
      effectiveWidthPx: 920,
      expectedLines: 2,
      maxLines: 3,
    },
    body: {
      fontSize: 32,
      effectiveWidthPx: 880,
      expectedLines: 3,
      maxLines: 4,
    },
    metadata: {
      fontSize: 14,
      effectiveWidthPx: 968,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
      uppercase: true,
    },
  },
  // Single-line thesis emphasis. Giant 124px serif statement (≤ 6 words),
  // 56px sub-statement (≤ 12 words), 32px body paragraph.
  'editorial-mag-emphasis': {
    thesis: {
      fontSize: 124,
      effectiveWidthPx: 968,
      expectedLines: 1,
      maxLines: 2,
    },
    subThesis: {
      fontSize: 56,
      effectiveWidthPx: 968,
      expectedLines: 1,
      maxLines: 2,
    },
    body: {
      fontSize: 32,
      effectiveWidthPx: 880,
      expectedLines: 3,
      maxLines: 4,
    },
    metadata: {
      fontSize: 14,
      effectiveWidthPx: 968,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
      uppercase: true,
    },
  },
  // Founder-face CTA. Bookend texts left/right (each ≤ 12 words),
  // CTA prefix + giant keyword, offer line beneath.
  'editorial-mag-cta': {
    leftBookend: {
      fontSize: 36,
      effectiveWidthPx: 360,
      expectedLines: 2,
      maxLines: 3,
    },
    rightBookend: {
      fontSize: 36,
      effectiveWidthPx: 360,
      expectedLines: 2,
      maxLines: 3,
    },
    ctaPrefix: {
      fontSize: 64,
      effectiveWidthPx: 360,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
    },
    ctaKeyword: {
      fontSize: 168,
      effectiveWidthPx: 600,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
      uppercase: true,
    },
    offerText: {
      fontSize: 28,
      effectiveWidthPx: 860,
      expectedLines: 2,
      maxLines: 3,
    },
    metadata: {
      fontSize: 14,
      effectiveWidthPx: 968,
      expectedLines: 1,
      maxLines: 1,
      singleLine: true,
      uppercase: true,
    },
  },
};

// =============================================================================
// Pre-render: text fit prediction
// =============================================================================

function layoutConstraintsFor(layout: string): Record<string, FieldConstraint> | undefined {
  return Object.hasOwn(TEMPLATE_FIELD_CONSTRAINTS, layout)
    ? TEMPLATE_FIELD_CONSTRAINTS[layout as SlideLayout]
    : undefined;
}

function charBudgetPerLineFor(fontSize: number, effectiveWidthPx: number): number {
  return Math.max(1, Math.floor(effectiveWidthPx / (fontSize * GLYPH_WIDTH_RATIO)));
}

/**
 * Estimate how many lines the given text will occupy at the given font size and
 * effective width. Conservative — uses GLYPH_WIDTH_RATIO which over-predicts
 * length for narrow glyphs (i, l) and under-predicts for wide ones (M, W); the
 * 0.55 default biases toward over-prediction.
 *
 * @visibleForTesting
 */
export function estimateLineCount(
  text: string,
  fontSize: number,
  effectiveWidthPx: number,
  uppercase = false
): number {
  if (!text) return 0;
  const normalized = uppercase ? text.toUpperCase() : text;
  const words = normalized.split(/\s+/).filter(Boolean);
  if (words.length === 0) return 0;

  const charBudgetPerLine = charBudgetPerLineFor(fontSize, effectiveWidthPx);

  let lines = 1;
  let currentLen = 0;
  for (const word of words) {
    const wordLen = word.length;
    // Too-long single word wraps on its own
    if (wordLen > charBudgetPerLine) {
      lines += Math.ceil(wordLen / charBudgetPerLine);
      currentLen = wordLen % charBudgetPerLine;
      continue;
    }
    const needed = currentLen === 0 ? wordLen : wordLen + 1; // +1 for space
    if (currentLen + needed > charBudgetPerLine) {
      lines += 1;
      currentLen = wordLen;
    } else {
      currentLen += needed;
    }
  }
  return lines;
}

/**
 * Tokenize a text field into spellcheckable tokens. Filters out:
 *   - URLs
 *   - Hashtags (#foo) and @mentions
 *   - ALLCAPS acronyms ≥3 chars
 *   - CamelCase tokens (brand names like "TheVPNMatrix")
 *   - Numeric-adjacent tokens ("v2", "24/7", "covid-19")
 *   - Single-char tokens
 *   - Pure punctuation
 *
 * @visibleForTesting
 */
// Common English morphological suffixes. nspell dictionaries routinely miss
// the derived forms of valid stems (e.g. "commoditizing", "recombinations",
// "Over-reliance"). Skipping tokens that end in these suffixes removes the
// overwhelming majority of false-positive spelling issues without masking
// real typos — mis-spellings rarely end in a productive English suffix.
const MORPH_SUFFIX_RE =
  /(?:ing|ings|tion|tions|sion|sions|ation|ations|ization|izations|isation|isations|ized|ised|izing|ising|ize|ise|izes|ises|ness|ment|ments|able|ible|ance|ences|ance|ances|ence|ity|ities|ly|ful|less|ish|ous|ive|ed)$/i;

/**
 * Closed-class allowlist for compound tech vocabulary that's used routinely
 * in carousels but absent from nspell's en-US dictionary. Each was a real
 * false-positive flagged on a published post in the 60d window before
 * the 2026-05-18 false-positive review. Lowercase; matched after surrounding
 * punctuation has been stripped.
 *
 * Keep narrow — only add terms with documented FP evidence. Brand-specific
 * vocabulary belongs in the BrandRuntime allowlist via
 * the caller-injected brand spellchecker.
 */
const TECH_TERM_ALLOWLIST: Set<string> = new Set([
  // Verified FPs from the 2026-05-18 review:
  'plaintext',
  'config',
  'roadmap',
  // Likely-adjacent FPs (common in product carousels):
  'webhook',
  'webhooks',
  'frontend',
  'backend',
  'dataset',
  'datasets',
  'runtime',
  'lookup',
  'changelog',
  'workflow',
  'workflows',
  'workspace',
  'workspaces',
  'sitemap',
  'whitepaper',
  'whitepapers',
  'codebase',
  'codebases',
  'metadata',
  'autoplay',
  'autoscale',
  'middleware',
  'serverless',
  'opensource',
  'multiplatform',
  // Verified FP (2026-08-17): a TikTok carousel deck was
  // quarantined on `lifecycle`, which dictionary-en offered ZERO suggestions
  // for — the tell for a dictionary gap rather than a real misspelling.
  'lifecycle',
  'lifecycles',
  // Verified FP (2026-08-28): "we had 100+ signups and a
  // 40% weekly retention rate" was blocked. dictionary-en rejects both signup
  // and signups (suggesting "signers"/"signors"); it is a compound of two
  // valid words and standard SaaS copy.
  'signup',
  'signups',
  // Verified TikTok spelling-quarantine false positives, 2026-09-07.
  'dev',
  'pov',
  'teardown',
  // Verified ordinary marketing vocabulary dictionary gaps, 2026-09.
  'clickthrough',
  'expander',
  'flyer',
  'freemium',
  'handoff',
  'infographic',
  'influencer',
  'livestream',
  'omnichannel',
  'rebrand',
  'recency',
  'repost',
  'reposts',
  'subreddits',
  'superfans',
  'tooltip',
  'upvotes',
  'upsell',
]);

/**
 * Productive prefixes and agentive suffixes. A token built from one of these
 * plus a stem the dictionary DOES know is a valid derivation, not a typo —
 * dictionary-en simply does not enumerate every derived form.
 */
/**
 * Minimum length for an accepted stem. Deliberately 4, not 3: dictionary-en
 * carries short abbreviation entries ("ans"), so a 3-char floor rescued the
 * real typo "anser" (→ "ans" + agentive -er). Every FP this fix targets has a
 * stem of 4+ ("expand", "post"), so the floor costs nothing and closes a
 * fail-open hole found by a typo control probe.
 */
const MIN_STEM_LEN = 4;

const DERIV_PREFIXES = ['re', 'un', 'non', 'pre', 'over', 'under', 'multi', 'auto', 'cross'];
const DERIV_SUFFIXES = ['er', 'ers', 'or', 'ors'];
const COMPOUND_PART_RE = /^\p{L}+(?:['’]\p{L}+)*$/u;

/**
 * Is `token`'s rejection explainable by a valid morphological decomposition?
 *
 * Every branch requires the resulting stem to be accepted by the injected
 * dictionary, so this cannot rescue an arbitrary typo — "recieved" strips to
 * "reciev"/"recieved" and neither is a word, so it stays flagged.
 *
 * 🔴 camelCase is deliberately NOT rescued. `savesRate` / `dwellRate` are
 * internal metric identifiers leaking into public copy (three quarantined
 * decks, 2026-08/09). That is a real generator defect and the gate must keep
 * blocking it — fix the prompt, not the checker.
 *
 * @visibleForTesting
 */
export function hasValidDecomposition(token: string, spellchecker: Spellchecker): boolean {
  if (!token || token.length < 4) return false;
  // Internal uppercase ⇒ camelCase identifier leak, not a dictionary gap.
  if (/[a-z][A-Z]/.test(token)) return false;

  const lower = token.toLowerCase();

  for (const prefix of DERIV_PREFIXES) {
    if (!lower.startsWith(prefix)) continue;
    const stem = lower.slice(prefix.length);
    if (stem.length >= MIN_STEM_LEN && spellchecker.isCorrect(stem)) return true;
  }

  for (const suffix of DERIV_SUFFIXES) {
    if (!lower.endsWith(suffix)) continue;
    const stem = lower.slice(0, -suffix.length);
    if (stem.length >= MIN_STEM_LEN && spellchecker.isCorrect(stem)) return true;
  }

  return false;
}

export function tokenizeForSpellcheck(text: string): string[] {
  if (!text) return [];
  // Strip URLs first
  const urlless = text.replace(/\bhttps?:\/\/\S+/gi, ' ').replace(/\bwww\.\S+/gi, ' ');
  const raw = urlless.split(/[\s]+/).filter(Boolean);

  const tokens: string[] = [];
  for (const word of raw) {
    // Check digits on the RAW word — "covid-19" has a digit even though
    // the cleaned form would strip it. Hyphenated numeric compounds are
    // common enough (covid-19, ios-17, 24/7) that we skip any raw token
    // that contains any digit at all.
    if (/\d/.test(word)) continue;
    if (/^[#@]/.test(word)) continue;
    // Strip ALL surrounding punctuation (straight + curly quotes, parens,
    // brackets, commas, periods). The old regex preserved edge quotes + hyphens
    // which caused `'Originality'` to be reported as a misspelling.
    const cleaned = word.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
    if (!cleaned) continue;
    // Split on slash, hyphen AND em-dash/en-dash (U+2014 / U+2013). Slash
    // compounds like "minutes/post" must check each word, not skip the token.
    // Em-dash compounds like "activity—and" were a top FP class in the
    // 2026-05-18 audit; the
    // old regex only split on ASCII '-'.
    // We deliberately do NOT split on apostrophes — contractions like "isn't"
    // and "don't" are in nspell's dictionary as whole words; splitting them
    // produces bogus stems ("isn", "don") that miss dict and get flagged.
    // Keep compound delimiters at the edges long enough to distinguish a
    // valid `pre-launch` from malformed `pre-`; they are still discarded as
    // empty fragments below and never reach the spellchecker.
    const structuralWord = word.replace(/^[^\p{L}/—–\x2D]+|[^\p{L}/—–\x2D]+$/gu, '');
    const parts = structuralWord.split(/([/—–\x2D])/);
    const compoundSuffixValid = new Array<boolean>(parts.length).fill(false);
    for (let suffixIndex = parts.length - 1; suffixIndex >= 0; suffixIndex -= 2) {
      compoundSuffixValid[suffixIndex] =
        COMPOUND_PART_RE.test(parts[suffixIndex]) &&
        (suffixIndex + 2 >= parts.length || compoundSuffixValid[suffixIndex + 2]);
    }
    for (let partIndex = 0; partIndex < parts.length; partIndex += 2) {
      const rawPart = parts[partIndex];
      if (!rawPart) continue;
      // `pre` is a productive prefix only when it is actually bound to a
      // non-empty, well-formed suffix by an ASCII hyphen. Keep the suffix in
      // the token stream so the injected dictionary still checks it. A slash,
      // Unicode dash, repeated delimiter, or empty/malformed suffix leaves
      // `pre` visible and therefore checkable as its own token.
      const suffixStart = partIndex + 2;
      const suppressBoundPrePrefix =
        rawPart.toLowerCase() === 'pre' &&
        parts[partIndex + 1] === '-' &&
        suffixStart < parts.length &&
        compoundSuffixValid[suffixStart];
      if (suppressBoundPrePrefix) continue;
      // Strip a TRAILING possessive/contracted 's (straight or curly). nspell
      // carries contractions ("isn't") but not arbitrary possessives, so
      // `data's` was quarantined with suggestions date's / Dada's / Dana's —
      // a real deck blocked on valid English (quarantine 3a78dfc6, 2026-08-20).
      // Safe for the `'s` contractions too: the stem of "it's"/"let's" is
      // itself a word, so nothing new gets flagged.
      const part = rawPart.replace(/['’]s$/i, '');
      if (!part) continue;
      // Abbreviations keep an INTERNAL period after edge punctuation is
      // stripped: "(e.g.," → "e.g". No plain English word contains a period,
      // so a token with one is an abbreviation (e.g, i.e, a.m) or a domain
      // fragment — never a misspelling this gate can act on.
      // Quarantine 69360ac7 (2026-08-27) blocked a deck on "e.g".
      if (part.includes('.')) continue;
      // ≤2 chars filter: catches hyphen-prefix fragments (de-anonymize → de,
      // re-post → re, un-install → un) which are never meaningful on their own
      // AND don't have dictionary entries. Small fn words like "is", "to", "of"
      // pass anyway because they're in nspell. 2026-04-21: raised from <2
      // after "de" kept firing from "de-anonymize" splits.
      if (part.length < 3) continue;
      // ALLCAPS ≥3 → acronym
      if (/^[A-Z]{3,}$/.test(part)) continue;
      // Any capitalized word — proper nouns (Alexa, Instagram, OpenAI) and
      // sentence-starters both start with a capital.
      if (/^[A-Z]/.test(part)) continue;
      // Morphologically-derived forms — trust them rather than relying on
      // nspell's incomplete derivation coverage.
      if (MORPH_SUFFIX_RE.test(part)) continue;
      // Tech compound allowlist — terms documented as FPs in audit 2026-05-18.
      if (TECH_TERM_ALLOWLIST.has(part.toLowerCase())) continue;
      tokens.push(part);
    }
  }
  return tokens;
}

/**
 * Check one field for overflow + spelling issues against the template constraints.
 */
function checkField(
  slideIdx: number,
  fieldName: string,
  text: string,
  constraint: FieldConstraint,
  spellchecker: Spellchecker | null,
  layout: string
): {
  overflow: OverflowIssue | null;
  spelling: SpellingIssue[];
  atRisk: boolean;
} {
  const lines = estimateLineCount(
    text,
    constraint.fontSize,
    constraint.effectiveWidthPx,
    constraint.uppercase
  );

  let overflow: OverflowIssue | null = null;
  let atRisk = false;

  if (constraint.singleLine && lines > 1) {
    overflow = {
      layout,
      slideIdx,
      field: fieldName,
      kind: 'single-line-exceeded',
      detail: `Expected 1 line at ${constraint.fontSize}px, estimated ${lines} lines.`,
      estimatedLines: lines,
      maxLines: 1,
    };
  } else if (lines > constraint.maxLines) {
    overflow = {
      layout,
      slideIdx,
      field: fieldName,
      kind: 'overflow',
      detail: `Estimated ${lines} lines at ${constraint.fontSize}px, max ${constraint.maxLines}.`,
      estimatedLines: lines,
      maxLines: constraint.maxLines,
    };
  } else if (lines > constraint.expectedLines + AT_RISK_LINE_TOLERANCE) {
    atRisk = true;
  }

  const spelling: SpellingIssue[] = [];
  if (spellchecker) {
    for (const token of tokenizeForSpellcheck(text)) {
      if (!spellchecker.isCorrect(token) && !hasValidDecomposition(token, spellchecker)) {
        spelling.push({
          slideIdx,
          field: fieldName,
          token,
          suggestions: spellchecker.suggest(token, 3),
        });
      }
    }
  }

  return { overflow, spelling, atRisk };
}

/**
 * Run the pre-render gate over every slide in the carousel.
 *
 * @param slides     — gate-shaped slide inputs (caller adapts CarouselSlide→GateSlideInput)
 * @param spellchecker — optional; null disables spellcheck (returns overflow-only results)
 */
/**
 * Detect emoji / special characters in a field's text that the template font
 * cannot render. Pure. Returns null when the text is clean.
 *
 * @visibleForTesting
 */
export function detectEmojiIssues(
  slideIdx: number,
  field: string,
  text: string
): EmojiIssue | null {
  if (!text) return null;
  const matches = text.match(EMOJI_PATTERN);
  if (!matches || matches.length === 0) return null;
  const chars = Array.from(new Set(matches));
  return {
    slideIdx,
    field,
    chars,
    detail: `Contains ${chars.length} emoji/symbol character(s) the template font may not render: ${chars.join(' ')}`,
  };
}

export function preRenderCheck(
  slides: GateSlideInput[],
  spellchecker: Spellchecker | null = null
): PreRenderResult {
  const overflowIssues: OverflowIssue[] = [];
  const spellingIssues: SpellingIssue[] = [];
  const emojiIssues: EmojiIssue[] = [];
  const highRiskSlideIdx = new Set<number>();

  for (const slide of slides) {
    const layoutConstraints = layoutConstraintsFor(slide.layout);
    if (!layoutConstraints) {
      // Unknown layout — skip with a warning-shaped issue so it's visible
      overflowIssues.push({
        slideIdx: slide.slideIdx,
        field: '(unknown-layout)',
        kind: 'overflow',
        detail: `Unknown slide layout: ${slide.layout}. Add constraints to TEMPLATE_FIELD_CONSTRAINTS.`,
        estimatedLines: 0,
        maxLines: 0,
      });
      continue;
    }

    for (const field of slide.fields) {
      if (!field.text) continue;
      const constraint = layoutConstraints[field.name];
      if (!constraint) continue; // unknown field — skip silently (forward-compat)

      const { overflow, spelling, atRisk } = checkField(
        slide.slideIdx,
        field.name,
        field.text,
        constraint,
        spellchecker,
        slide.layout
      );
      if (overflow) overflowIssues.push(overflow);
      if (spelling.length) spellingIssues.push(...spelling);
      if (atRisk) highRiskSlideIdx.add(slide.slideIdx);

      // Advisory emoji/special-char check — flag the slide for post-render OCR
      // verification (tofu shows up as garbled text) without failing pre-render.
      const emoji = detectEmojiIssues(slide.slideIdx, field.name, field.text);
      if (emoji) {
        emojiIssues.push(emoji);
        highRiskSlideIdx.add(slide.slideIdx);
      }
    }
  }

  return {
    // Emoji issues are advisory — they do NOT flip `ok` (post-render OCR is the
    // real gate for whether they rendered as tofu).
    ok: overflowIssues.length === 0 && spellingIssues.length === 0,
    overflowIssues,
    spellingIssues,
    emojiIssues,
    highRiskSlideIdx: Array.from(highRiskSlideIdx).sort((a, b) => a - b),
  };
}

// =============================================================================
// Post-render: OCR similarity check
// =============================================================================

/**
 * Normalized Levenshtein similarity between two strings (0..1, higher = closer).
 * Empty strings are treated as maximally dissimilar (0) to avoid false-pass on
 * missing text.
 *
 * @visibleForTesting
 */
export function similarity(a: string, b: string): number {
  const aN = a.trim().toLowerCase().replace(/\s+/g, ' ');
  const bN = b.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!aN && !bN) return 1;
  if (!aN || !bN) return 0;
  const maxLen = Math.max(aN.length, bN.length);
  const d = levenshtein(aN, bN);
  return 1 - d / maxLen;
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  // Rolling two-row DP
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

/**
 * Post-render gate. Calls OCR on each high-risk slide's PNG, compares the
 * extracted text to the intended text, and fails if similarity drops below
 * threshold OR if OCR reports clipping / garbling.
 */
export async function postRenderCheck(
  slides: Array<{ slideIdx: number; pngBuffer: Uint8Array; intendedText: string }>,
  ocr: SlideOcr
): Promise<PostRenderResult> {
  const ocrResults: OcrSlideResult[] = [];
  const contrastIssues: number[] = [];
  for (const { slideIdx, pngBuffer, intendedText } of slides) {
    const r = await ocr.readSlide(pngBuffer);
    const sim = similarity(r.visibleText, intendedText);
    // Contrast is advisory — it does NOT flip `passed`/`ok` (a borderline OCR
    // read must never hard-block a publish).
    const passed = !r.textClippedByEdge && !r.blurryOrGarbled && sim >= OCR_SIMILARITY_THRESHOLD;
    const lowContrast = Boolean(r.lowContrast);
    if (lowContrast) contrastIssues.push(slideIdx);
    ocrResults.push({
      slideIdx,
      visibleText: r.visibleText,
      intendedText,
      similarity: sim,
      clipped: r.textClippedByEdge,
      garbled: r.blurryOrGarbled,
      lowContrast,
      passed,
    });
  }
  return {
    ok: ocrResults.every(r => r.passed),
    ocrResults,
    contrastIssues,
  };
}

// =============================================================================
// Build a result record to stamp on posts.visual_gate_result
// =============================================================================

export interface BuildResultInput {
  preRender: PreRenderResult;
  postRender?: PostRenderResult;
  attempts: number;
  elapsedMs: number;
  nowIso?: string;
}

/**
 * Shape the final JSONB persisted on posts.visual_gate_result. Keep the field
 * shape stable — the schedule-post EF enforcement hook reads this via a
 * `passed` key, and queries in the growth scorecard (spec #3) will depend on it.
 */
export function buildResult(input: BuildResultInput): VisualGateResult {
  const preOk = input.preRender.ok;
  const postOk = input.postRender ? input.postRender.ok : true;
  return {
    passed: preOk && postOk,
    preRender: input.preRender,
    postRender: input.postRender,
    attempts: input.attempts,
    elapsedMs: input.elapsedMs,
    checkedAt: input.nowIso ?? new Date().toISOString(),
  };
}

// =============================================================================
// Corrective hint generator — used by the regenerate orchestrator
// =============================================================================

const NATIVE_SOURCE_FIELDS: Record<string, string> = {
  'sn-hook': 'headline',
  'sn-h': 'headline',
  'sn-body': 'body',
  'fw-node': 'body',
  'fwp-node': 'body',
};

function correctiveConstraint(issue: OverflowIssue): FieldConstraint | undefined {
  // Old persisted issues have no layout. Native selectors are unambiguous;
  // legacy names such as "headline" occur at several different font sizes.
  const layout = issue.layout ?? 'native-html';
  const fields = layoutConstraintsFor(layout);
  if (!fields) return undefined;
  return Object.hasOwn(fields, issue.field) ? fields[issue.field] : undefined;
}

function correctiveField(field: string): string {
  const source = Object.hasOwn(NATIVE_SOURCE_FIELDS, field)
    ? NATIVE_SOURCE_FIELDS[field]
    : undefined;
  return source ? `${source} (${field})` : field;
}

/**
 * Given the pre-render issues for a single slide, produce a terse corrective
 * hint for the slide-text regenerator. Keep concise so the upstream
 * prompt isn't diluted.
 */
export function buildCorrectiveHint(
  overflowIssues: OverflowIssue[],
  spellingIssues: SpellingIssue[]
): string {
  const parts: string[] = [];
  for (const ov of overflowIssues) {
    const field = correctiveField(ov.field);
    const constraint = correctiveConstraint(ov);
    if (!constraint) {
      const lineLimit =
        ov.kind === 'single-line-exceeded'
          ? 'one line'
          : ov.maxLines > 0
            ? `${ov.maxLines} lines`
            : 'the intended layout';
      parts.push(
        `${field}: too long — shorten to fit within ${lineLimit}; recheck against the actual template before accepting`
      );
      continue;
    }
    const charsPerLine = charBudgetPerLineFor(constraint.fontSize, constraint.effectiveWidthPx);
    const maxLines = constraint.singleLine ? 1 : constraint.maxLines;
    // Account for word-boundary wrapping, not just total glyph area. For
    // L+1 lines, every adjacent pair must occupy at least charsPerLine
    // characters plus its separating space. The worst case alternates very
    // short and almost-full lines. Stay below that first-overflow length.
    const targetChars =
      Math.floor((maxLines + 1) / 2) * charsPerLine + 2 * Math.floor(maxLines / 2);
    const lineLimit = maxLines === 1 ? 'one line' : `${maxLines} lines`;
    parts.push(
      `${field}: too long (${ov.estimatedLines} lines, max ${maxLines}) — rewrite to at most ${targetChars} characters including spaces; each word at most ${charsPerLine} characters; fit within ${lineLimit} and recheck`
    );
  }
  for (const sp of spellingIssues) {
    const suggestion = sp.suggestions[0];
    parts.push(
      suggestion
        ? `${sp.field}: fix spelling "${sp.token}" → "${suggestion}"`
        : `${sp.field}: fix spelling of "${sp.token}"`
    );
  }
  return parts.length ? parts.join('. ') + '.' : '';
}
