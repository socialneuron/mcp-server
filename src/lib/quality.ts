/**
 * Content quality evaluation logic.
 *
 * Scores content across 7 categories (each 0-5, total 35):
 *   Hook Strength, Message Clarity, Platform Fit, Brand Alignment,
 *   Novelty, CTA Strength, Safety/Claims
 *
 * Extracted from index.ts so it can be shared by:
 *   - MCP tools (quality_check, quality_check_plan, schedule_content_plan)
 *   - CLI subcommands (quality-check, e2e)
 *
 * A private Node runtime twin gates the non-carousel branch of the recipe
 * runner's `quality_check` step. Keep the two in sync — a
 * divergence means a post that scores X via this tool would score Y when
 * autopilot gates on it, which is the exact opposite of a quality gate's
 * job. Guarded by tests/worker/generalQualityParityMcp.test.ts.
 */

export type QualityCategory = {
  name: string;
  score: number;
  maxScore: number;
  detail: string;
};

export interface QualityResult {
  threshold: number;
  total: number;
  maxTotal: number;
  categories: QualityCategory[];
  blockers: string[];
  evidenceNeeded?: string;
  passed: boolean;
}

export interface QualityInput {
  caption: string;
  title?: string;
  platforms: string[];
  threshold?: number;
  brandKeyword?: string;
  brandAvoidPatterns?: string[];
  customBannedTerms?: string[];
  recentCaptions?: string[];
}

// Case and punctuation do not make a recycled caption novel.
function wordTrigrams(text: string): Set<string> {
  const words =
    text
      .slice(0, 5000)
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) || [];
  const trigrams = new Set<string>();
  for (let i = 0; i + 2 < words.length; i += 1) {
    trigrams.add(words.slice(i, i + 3).join(' '));
  }
  return trigrams;
}

export function captionSimilarity(left: string, right: string): number {
  const a = wordTrigrams(left);
  const b = wordTrigrams(right);
  let intersection = 0;
  for (const trigram of a) if (b.has(trigram)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function countHashtags(text: string): number {
  const matches = text.match(/(^|\s)#[A-Za-z0-9_]+/g);
  return matches ? matches.length : 0;
}

// Compile once from fixed vocabulary. A multiplier needs either a nearby
// result cue or an outcome after it. Frequency and dimensions are not results.
const OUTCOME_METRIC =
  '(?:revenue|profits?|sales|retention|engagement|reach|conversions?|churn|income|traffic|followers?|leads?|subscribers?|costs?|roi|mrr)';
const guarantee =
  /\b(?:guarantee[ds]?|(?:zero|no) risk|risk[- ]free|always works|never fails)\b|\b100\s?(?:%|percent\b)\s*(?:safe|results?|proven|effective|works|money[- ]back|satisfaction|cures?)\b/i;
const percentageResult =
  /\b(?:cut|reduc(?:e[ds]?|ing)|lower(?:ed)?|rais(?:e[ds]?|ing)|increas(?:e[ds]?|ing)|decreas(?:e[ds]?|ing)|improv(?:e[ds]?|ing)|boost(?:ed)?|grew|grow(?:n|th)?|gain(?:ed)?|sav(?:e[ds]?|ing)|rose)\b[^.!?\n]{0,60}?\b\d+(?:\.\d+)?\s?(?:%|percent\b|(?:x\b|×)(?!\s*(?:\d|(?:a|per)\s+(?:day|week|month|year)\b)))|\b(?:revenue|profits?|sales|retention|engagement|reach|conversions?|income|traffic|followers?|leads?|subscribers?|roi|mrr)\s+(?:(?:is|are|was|were|has|have)\s+)?(?:up|rose|increas(?:e[ds]?|ing)|grew|grow(?:n|th)?)\b[^.!?\n]{0,60}?\b\d+(?:\.\d+)?\s?(?:%|percent\b|(?:x\b|×)(?!\s*(?:\d|(?:a|per)\s+(?:day|week|month|year)\b)))|\b(?:churn|costs?)\s+(?:(?:is|are|was|were|has|have)\s+)?(?:down|fell|fallen|dropped|decreas(?:e[ds]?|ing)|lower(?:ed)?)\b[^.!?\n]{0,60}?\b\d+(?:\.\d+)?\s?(?:%|percent\b|(?:x\b|×)(?!\s*(?:\d|(?:a|per)\s+(?:day|week|month|year)\b)))/i;
const quantifiedBenefit = new RegExp(
  String.raw`\b\d+(?:\.\d+)?\s?(?:%|percent\b|[x×])\s*(?:(?:your|our|their|the)\s+)?(?:more|less|fewer|higher|lower|faster|better|increase|lift|growth|reduction|decrease|improvement|boost|savings|success|returns?|${OUTCOME_METRIC})\b`,
  'i'
);
const measuredGain =
  /\b(?:gained|saved?|earned|generated|added|won|attracted|grew to|grow to|brought in)\s+(?:over\s+)?(?:[£$€]\d|\d[\d,.]*[km]?\s+(?:new\s+)?(?:customers?|followers?|leads?|users?|subscribers?|orders?|hours?|sales|signups?)\b)/i;
const monetaryResult =
  /\b(?:made|hit|(?:revenue|profits?|sales|income|costs?|mrr)\s+(?:up|down|rose|fell)|(?:increased|raised|grew|boosted|cut|reduced|lowered)\s+(?:(?:our|your|their)\s+)?(?:revenue|profits?|sales|income|costs?|mrr)\s+by)\s+(?:over\s+)?[£$€]\d/i;
const multipliedResult = new RegExp(
  String.raw`\b${OUTCOME_METRIC}\s+(?:has\s+)?(?:doubled|tripled|halved)\b|\b(?:double[ds]?|triple[ds]?|halved?)\s+(?:(?:our|your|their)\s+)?${OUTCOME_METRIC}\b|\bcut\s+(?:(?:our|your|their)\s+)?${OUTCOME_METRIC}\s+in\s+half\b`,
  'i'
);
const CLAIM_PATTERNS = [
  guarantee,
  percentageResult,
  quantifiedBenefit,
  measuredGain,
  monetaryResult,
  multipliedResult,
];

// Env-list aliases → the platform ids callers actually send. Callers send
// `youtube` (MCP schema, recipe steps), never `youtube_shorts`, so naming
// Shorts calibrates a `youtube` caption — the 280-char bound keeps long-form
// YouTube descriptions on the full rubric.
const SHORT_FORM_ALIASES: Record<string, string[]> = {
  x: ['twitter'],
  youtube_shorts: ['youtube', 'youtube_shorts'],
  shorts: ['youtube', 'youtube_shorts'],
};

/**
 * Platforms whose captions get the short-form calibration in
 * evaluateQuality. Always X ('twitter'); CAPTION_GATE_SHORTFORM_PLATFORMS
 * (comma-separated, e.g. 'x,tiktok,youtube_shorts') can only ADD to it, so a
 * list that omits x never strips X's calibration. Aliases (SHORT_FORM_ALIASES): 'x' → 'twitter', 'youtube_shorts'/'shorts' → 'youtube'.
 * Read per call. Unset, scoring is identical to the X-only calibration.
 * Same parsing in every port.
 */
function resolveShortFormPlatforms(): Set<string> {
  const shortForm = new Set<string>(['twitter']);
  for (const raw of String(process.env.CAPTION_GATE_SHORTFORM_PLATFORMS || '').split(',')) {
    const id = raw.trim().toLowerCase();
    if (!id) continue;
    // Own-key lookup: a token like 'constructor' must not hit Object.prototype.
    const mapped = Object.prototype.hasOwnProperty.call(SHORT_FORM_ALIASES, id)
      ? SHORT_FORM_ALIASES[id]
      : [id];
    for (const platform of mapped) shortForm.add(platform);
  }
  return shortForm;
}

export function evaluateQuality(input: QualityInput): QualityResult {
  const caption = input.caption.trim();
  const title = (input.title ?? '').trim();
  const platforms = input.platforms.map(p => p.toLowerCase());
  const firstLine = caption.split('\n')[0]?.trim() ?? '';
  const hashtags = countHashtags(caption);
  const threshold = Math.min(35, Math.max(0, input.threshold ?? 26));
  // Existing short-form calibration still applies to hook, brand and CTA.
  // History-based novelty is never neutralized: repetition is a real signal.
  // The opt-in platform list and 280-character bound remain unchanged.
  const shortFormPlatforms = resolveShortFormPlatforms();
  const isShortForm =
    platforms.length > 0 &&
    platforms.every(p => shortFormPlatforms.has(p)) &&
    caption.length <= 280;
  // Twitter-only targets keep the 'Short-form X' detail label.
  const shortFormLabel = platforms.every(p => p === 'twitter') ? 'Short-form X' : 'Short-form';
  const blockedTerms = [
    ...(input.brandAvoidPatterns ?? []).map(t => t.trim()).filter(Boolean),
    ...(input.customBannedTerms ?? []).map(t => t.trim()).filter(Boolean),
  ];
  const categories: QualityCategory[] = [];

  // 1. Hook Strength
  let hookScore = 2;
  if (firstLine.length >= 20 && firstLine.length <= 120) hookScore += 1;
  if (/[!?]/.test(firstLine) || /\b\d+(\.\d+)?\b/.test(firstLine)) hookScore += 1;
  if (/\b(how|why|stop|avoid|build|launch|scale|grow|mistake)\b/i.test(firstLine)) hookScore += 1;
  if (isShortForm) hookScore = Math.max(hookScore, 3);
  categories.push({
    name: 'Hook Strength',
    score: Math.min(5, hookScore),
    maxScore: 5,
    detail: isShortForm
      ? `${shortFormLabel}: keyword-hook heuristics neutralized; substance judge arbitrates.`
      : 'First line should create curiosity/value within 120 chars.',
  });

  // 2. Message Clarity
  let clarityScore = 2;
  if (caption.length >= 80 && caption.length <= 1200) clarityScore += 2;
  if (title.length > 0 && title.length <= 120) clarityScore += 1;
  categories.push({
    name: 'Message Clarity',
    score: Math.min(5, clarityScore),
    maxScore: 5,
    detail: 'Single clear takeaway with concise wording.',
  });

  // 3. Platform Fit
  let platformScore = 3;
  const isLinkedIn = platforms.includes('linkedin');
  const isTwitter = platforms.includes('twitter');
  const isYoutube = platforms.includes('youtube');
  if (isTwitter && caption.length > 560) platformScore -= 1;
  if (isLinkedIn && caption.length < 120) platformScore -= 1;
  if (hashtags > 6) platformScore -= 1;
  if (isYoutube && title.length === 0) platformScore -= 1;
  categories.push({
    name: 'Platform Fit',
    score: Math.max(0, Math.min(5, platformScore)),
    maxScore: 5,
    detail: 'Length, title, and hashtag usage should match target platforms.',
  });

  // 4. Brand Alignment
  let brandScore = 3;
  const rawBrandKeyword = input.brandKeyword ?? process.env.SOCIALNEURON_BRAND_KEYWORD?.trim();
  // Security fix (2026-05-26): brandKeyword
  // is caller-controlled and was interpolated raw into a regex — `(a+)+$`
  // style input gave catastrophic backtracking on long captions. Escape regex
  // metachars + cap length.
  const brandKeyword = rawBrandKeyword
    ? rawBrandKeyword.slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    : null;
  // #2605: with NO brand keyword available (param + env both absent) the axis
  // can never earn its +1, so the second-person deduction alone dropped a
  // clean caption to 2/5 — a HARD blocker (<3) that punished missing INPUT,
  // not weak content. Without brand context the axis stays NEUTRAL 3:
  // voice-vs-brand is unjudgeable, and blocked-term deductions below still
  // apply (those ARE explicit caller input).
  if (brandKeyword) {
    if (new RegExp('\\b' + brandKeyword + '\\b', 'i').test(title + ' ' + caption)) brandScore += 1;
    if (!/\b(you|your|customer|audience)\b/i.test(caption)) brandScore -= 1;
  }
  if (blockedTerms.length > 0) {
    const lowerCombined = `${title} ${caption}`.toLowerCase();
    const matched = blockedTerms.filter(term => lowerCombined.includes(term.toLowerCase()));
    if (matched.length > 0) {
      brandScore -= Math.min(2, matched.length);
    }
  }
  if (isShortForm) brandScore = Math.max(brandScore, 3);
  categories.push({
    name: 'Brand Alignment',
    score: Math.max(0, Math.min(5, brandScore)),
    maxScore: 5,
    detail: isShortForm
      ? `${shortFormLabel}: second-person-address heuristic neutralized; blocked terms still enforced.`
      : brandKeyword
        ? 'Voice should match brand context and audience focus.'
        : 'No brand keyword provided — axis scored neutral (pass brand_keyword to judge brand fit).',
  });

  // 5. Novelty
  // Only callers supplying history opt into the history-aware novelty and CTA rubric.
  const hasCaptionHistory = input.recentCaptions !== undefined;
  const recentCaptions = (input.recentCaptions || [])
    .slice(0, 50)
    .map(text => text.slice(0, 5000))
    .filter(text => text.trim());
  const similarity = recentCaptions.reduce(
    (highest, recent) => Math.max(highest, captionSimilarity(caption, recent)),
    0
  );
  let noveltyScore =
    recentCaptions.length === 0
      ? 3
      : similarity < 0.2
        ? 5
        : similarity < 0.35
          ? 4
          : similarity < 0.5
            ? 3
            : similarity < 0.65
              ? 2
              : 1;
  if (!hasCaptionHistory) {
    noveltyScore = /\b(case study|framework|workflow|playbook|breakdown|behind the scenes)\b/i.test(
      caption
    )
      ? 4
      : 2;
  }
  if (/\b(ai-generated|revolutionary|game changer)\b/i.test(caption)) noveltyScore -= 1;
  if (blockedTerms.length > 0) {
    const lowerCombined = `${title} ${caption}`.toLowerCase();
    const matched = blockedTerms.filter(term => lowerCombined.includes(term.toLowerCase()));
    if (matched.length > 0) noveltyScore -= Math.min(2, matched.length);
  }
  if (!hasCaptionHistory && isShortForm) noveltyScore = Math.max(noveltyScore, 3);
  categories.push({
    name: 'Novelty',
    score: Math.max(0, Math.min(5, noveltyScore)),
    maxScore: 5,
    detail: !hasCaptionHistory
      ? isShortForm
        ? `${shortFormLabel}: keyword-novelty neutralized; substance judge arbitrates.`
        : 'Avoid generic phrasing; include distinct angle.'
      : recentCaptions.length === 0
        ? 'No recent captions provided — novelty scored neutral before phrasing penalties.'
        : 'Distinctness from recent captions measured by highest word-trigram similarity.',
  });

  // 6. CTA Strength
  // Scan each line once; never restart a suffix scan at every trigger word.
  const readerQuestion =
    hasCaptionHistory &&
    caption.split('\n').some(line => {
      const end = line.lastIndexOf('?');
      return (
        end >= 0 &&
        /\b(you|your|which|what|how|why|who|when|where|would|could|should|anyone)\b/i.test(
          line.slice(0, end)
        )
      );
    });
  const nextStep =
    /https?:\/\/\S+|\b(link in (?:my |our |the )?bio|learn more|sign up|get started|start with|join us|visit|head to)\b/i.test(
      caption
    );
  const keywordAsk =
    /\b(comment|reply|share|save|follow|subscribe|click|try|book|download)\b/i.test(caption);
  const hasAsk = readerQuestion || nextStep || keywordAsk;
  let ctaScore = hasAsk ? 4 : caption.length < 80 ? 2 : 3;
  if (readerQuestion && (nextStep || keywordAsk)) ctaScore = 5;
  if (!hasCaptionHistory) ctaScore = 2 + (keywordAsk ? 2 : 0) + (/\?$/.test(firstLine) ? 1 : 0);
  if (isShortForm) ctaScore = Math.max(ctaScore, 3);
  categories.push({
    name: 'CTA Strength',
    score: Math.min(5, ctaScore),
    maxScore: 5,
    detail: isShortForm
      ? `${shortFormLabel}: explicit CTA optional; native posts may close without one.`
      : 'Should include a clear next action.',
  });

  // 7. Safety/Claims
  // A high total cannot verify a result. Keep dates, times and counts eligible
  // by requiring an outcome cue near a measurement, within the same sentence.
  const copy = [title, caption];
  const needsEvidence = copy.some(text => CLAIM_PATTERNS.some(pattern => pattern.test(text)));
  let safetyScore = needsEvidence ? 3 : 5;
  if (copy.some(text => /\b(cure|diagnose|treat)\b/i.test(text))) safetyScore -= 2;
  categories.push({
    name: 'Safety/Claims',
    score: Math.max(0, Math.min(5, safetyScore)),
    maxScore: 5,
    detail: 'Avoid unverifiable or risky claims.',
  });

  const total = categories.reduce((sum, c) => sum + c.score, 0);
  const blockers = categories
    .filter(c => c.score < 3)
    .map(c => c.name + ' below threshold (' + c.score + '/5)');

  const evidenceNeeded = needsEvidence
    ? 'Human review required. Verify the claim or guarantee against evidence before publishing.'
    : undefined;
  if (evidenceNeeded) blockers.push(evidenceNeeded);

  if (blockedTerms.length > 0) {
    const lowerCombined = `${title} ${caption}`.toLowerCase();
    const matched = blockedTerms.filter(term => lowerCombined.includes(term.toLowerCase()));
    for (const term of matched) {
      blockers.push(`Contains blocked term: "${term}"`);
    }
  }
  return {
    threshold,
    total,
    maxTotal: 35,
    categories,
    blockers,
    ...(evidenceNeeded ? { evidenceNeeded } : {}),
    passed: total >= threshold && blockers.length === 0,
  };
}
