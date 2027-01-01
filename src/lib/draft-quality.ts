/**
 * Draft scoring that fits the network and the length of the post.
 *
 * Keeps the seven categories, the 35-point total, the pass mark and the
 * blockers of `evaluateQuality`, and keeps its Brand Alignment and
 * Safety/Claims rules. The other five categories are scored by what the post
 * says and where it will appear, so a good short post does not need padding,
 * a keyword or a call to action to pass.
 *
 * It reads surface signals only. It cannot tell whether a claim is true or
 * whether an idea is good, and its phrase lists are English.
 */
import {
  captionSimilarity,
  evaluateQuality,
  type QualityCategory,
  type QualityInput,
  type QualityResult,
} from './quality.js';

interface NetworkShape {
  label: string;
  /** Shorter than this reads as unfinished on the network. */
  min: number;
  /** Up to this length the post is at home on the network. */
  comfortable: number;
  /** Longer than this is a poor fit and blocks the post. */
  max: number;
  hashtags: number;
  needsTitle?: boolean;
}

const NETWORKS: Record<string, NetworkShape> = {
  twitter: { label: 'X', min: 20, comfortable: 280, max: 560, hashtags: 2 },
  threads: { label: 'Threads', min: 20, comfortable: 500, max: 500, hashtags: 2 },
  bluesky: { label: 'Bluesky', min: 20, comfortable: 300, max: 300, hashtags: 2 },
  instagram: { label: 'Instagram', min: 20, comfortable: 2200, max: 2200, hashtags: 6 },
  tiktok: { label: 'TikTok', min: 20, comfortable: 2200, max: 4000, hashtags: 6 },
  facebook: { label: 'Facebook', min: 40, comfortable: 2200, max: 5000, hashtags: 4 },
  linkedin: { label: 'LinkedIn', min: 120, comfortable: 3000, max: 3000, hashtags: 5 },
  youtube: {
    label: 'YouTube',
    min: 40,
    comfortable: 5000,
    max: 5000,
    hashtags: 6,
    needsTitle: true,
  },
};
const OTHER_NETWORK: NetworkShape = {
  label: 'This network',
  min: 20,
  comfortable: 1200,
  max: 5000,
  hashtags: 6,
};

/** The most text the patterns read. Every network's limit is far below this. */
const MAX_READ_CHARS = 20000;
/** At or under this length a post may rest on one clear thought. */
const SHORT_POST_CHARS = 280;
/** A post needs at least this many words of its own. */
const MIN_WORDS = 5;
/** Under this many words a post has to earn its points elsewhere. */
const THIN_WORDS = 10;

/** Square brackets that were left for someone to fill in. Common labels are fine. */
const PLACEHOLDER =
  /\[(?!(?:ai\b|ad\]|gifted|sponsored|paid|video|new video|thread|clip|photo|live|sound on|link|\d))[^\]\n]{2,60}\]|\[(?:insert|link to|x)\b[^\]\n]{0,200}\]|\{\{[^}\n]{0,200}\}\}|\blorem ipsum\b/i;

/** Posts that were never meant to go out. */
const TEST_POST =
  /\b(?:test only|do not publish|smoke test|internal test|test post|testing only|will be cancelled before publish)\b/i;

const ENGAGEMENT_BAIT =
  /\b(?:like and (?:share|retweet|comment|follow|subscribe)|like,? (?:comment|share),? and (?:share|subscribe|follow)|double tap|tag (?:someone|a friend|your friends)|(?:if|who) (?:you )?agrees?\b|(?:like|share) (?:this )?if\b|share (?:this|it) (?:post )?with|comment (?:yes|below)|hit the bell|smash (?:that|the))\b|\bagree\?|\b(?:tap|drop|leave|hit) (?:a |an |the )?(?:like|heart|[❤🔥👍💯🙌])|\bcomment [“"]?yes\b/iu;

/** Phrases that could open or close anyone's post. Each group counts once. */
const STOCK_PHRASES: RegExp[] = [
  // Vague teasers
  /\b(?:stay tuned|coming soon|big things|don['’]t (?:want to )?miss|exciting (?:news|updates?|times)|something special|you won['’]t believe|new post alert|check (?:this|it) out|wait for it|change your life|you need to see)\b/i,
  // Hype
  /\b(?:revolutionary|game[- ]chang(?:er|ing)|cutting[- ]edge|next level|unlock (?:your|the|their)|full potential|simple trick|\d+x your|transform the way|future of \w+ is here|seamless|world[- ]class|best[- ]in[- ]class|ahead of the curve|possibilities are endless)\b/i,
  // Company boilerplate
  /\b(?:passionate about|(?:thrilled|excited|proud|delighted|honou?red) to (?:announce|share|be|embark)|exceed (?:\w+ ){0,3}expectations|(?:number one|top) priority|for all your needs|tailored solutions|high[- ]quality solutions|innovative solutions|on a mission to|team of experts|leader in (?:our|the) industry|hard work and (?:commitment|dedication))\b/i,
  // Motivational filler
  /\b(?:never give up|believe in yourself|follow your dreams|dream big|anything is possible|consistency is key|trust the process|you['’]ve got this|crush (?:it|this)|journey,? not (?:a|the) destination|once a beginner|best version of yourself|good vibes|blessed|hard work (?:beats|pays)|never stop (?:learning|growing)|outside the box|new (?:week|day),? new|little things)\b/i,
  // "It isn't this, it's that"
  /\b(?:is|are|was)(?:n['’]t| not) (?:just |only |about |really )*[^.!?\n]{1,40}[,;—–-]\s*(?:it|they|we)['’](?:s|re)\b/i,
  // A business talking about itself without naming anything
  /\b(?:our|this|these) (?:\w+[- ]){0,3}(?:products?|range|collections?|industry|company|brand|services?|offers?|deals?|customers?|community|solutions?|store|designs?|pieces)\b|\bour (?:amazing |incredible |wonderful |hardworking |talented )?team\b/i,
  // Scene-setting that says nothing
  /\b(?:in today['’]s|fast[- ]paced world|digital (?:landscape|age)|content is king|now more than ever|no longer optional|new normal|happy (?:monday|tuesday|wednesday|thursday|friday|weekend)|more than (?:just )?a logo|in this video we)\b/i,
];

/** Words that carry little on their own; many of them with no detail is filler. */
const ABSTRACT_WORDS = new Set(
  (
    'amazing awesome incredible innovative innovation innovate success successful succeed growth grow growing ' +
    'business businesses brand brands audience quality value solution solutions strategy strategic content ' +
    'engage engaging engagement passion passionate dream dreams goal goals mindset motivation inspire inspiration ' +
    'inspiring journey potential empower empowering leverage excellence exceptional experience experiences ' +
    'opportunity opportunities transform transformation digital future vision mission leadership leaders ' +
    'thrive awareness trust results tools dedicated dedication commitment customers partners products services ' +
    'perfect beautiful great best better powerful important essential modern marketing community'
  ).split(' ')
);

const ASK =
  /https?:\/\/\S+|\b(?:comment|reply|share|save|follow|subscribe|click|try|book|download|sign up|join us|visit|head to|link in (?:my |our |the )?bio|learn more|get started|get in touch|contact us|shop now|drop by|ring (?:us|the)|call (?:us|the)|message us|bring|send us)\b/i;

const CONTRAST =
  /\b(?:not|no|never|nobody|none|but|instead|until|without|still|yet|than|isn['’]t|aren['’]t|don['’]t|doesn['’]t|won['’]t|can['’]t|wasn['’]t)\b/i;

function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.!?…])\s+|\n+/)
    .map(sentence => sentence.trim())
    .filter(Boolean);
}

function wordsOf(text: string): string[] {
  return text.match(/[\p{L}\p{N}][\p{L}\p{N}'’&%-]*/gu) ?? [];
}

/** AI-disclosure labels are required on some posts, so they never cost points. */
function withoutDisclosure(caption: string): string {
  return caption
    .replace(/\[AI[- ]generated\]/gi, ' ')
    .replace(/(^|\s)#(?:AIGenerated|CreatedWithAI|MadeWithAI)\b/gi, '$1')
    .trim();
}

/** Dates a caption can borrow without saying anything about the business. */
const HOLIDAY_WORDS =
  /\b(?:christmas|easter|diwali|eid|hanukkah|halloween|thanksgiving|valentine['’]?s?(?: day)?|(?:mother|father|new year|labou?r|independence|black fri)['’]?s?(?: day| eve|day)?|happy \w+day)\b/gi;

const PAST_VERB =
  '(?:\\w{3,}ed|made|sold|bought|built|cut|sent|said|told|found|lost|ran|went|came|left|broke|took|gave|got|kept|paid|thought|taught|wrote|rang|spent|felt|sank|won|brought|saw|heard|met)';
/** Someone or something did something. */
const STORY = new RegExp(
  "\\b(?:I|[Ww]e|[Ss]he|[Hh]e|[Tt]hey|who|[Nn]obody|[Ss]omeone|[Ee]veryone|(?:[Tt]he|[Aa]n?|[Mm]y|[Oo]ur|[Yy]our|[Hh]is|[Hh]er) [\\p{L}'’]+|\\p{Lu}\\p{Ll}{2,})" +
    "(?:['’]d| had)?\\s+(?:never |just |only |finally |then )?" +
    PAST_VERB +
    '\\b',
  'u'
);

/**
 * Kinds of concrete substance in the post, each counted once. Any one of
 * them can be faked; the point is that a caption that would suit every
 * business has none.
 */
function countSubstance(body: string, sentences: string[]): number {
  const text = body.replace(HOLIDAY_WORDS, ' ');
  const wordCount = wordsOf(text).length;
  let kinds = 0;
  // An amount, a price, a count, a duration.
  if (
    /(?:^|[^\w[])[£$€]?\d[\d.,]*(?!\d*x\b|\/7)/.test(text.replace(/#\d+|\b100%|\b24\/7\b/g, ' ')) ||
    /\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|half|halved|twice|a third|dozen)\b/i.test(
      text
    )
  )
    kinds += 1;
  // A time someone could check.
  if (
    /\b(?:(?:on|by|until|every|last|this|back|closed) (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|in (?:january|february|march|april|may|june|july|august|september|october|november|december)|yesterday|last (?:week|month|year|night)|years? ago|weeks? ago|\d{1,2}(?::\d{2})? ?[ap]\.?m\b|o['’]clock)\b/i.test(
      text
    )
  )
    kinds += 1;
  // A capitalised word that follows a lower-case one is usually a name or place,
  // unless the whole line is written as a headline.
  const allWords = wordsOf(text);
  const capitalised = allWords.filter(word => /^\p{Lu}/u.test(word)).length;
  if (
    capitalised * 2 < allWords.length &&
    /[\p{Ll}\d,]\s+\p{Lu}\p{Ll}{2,}/u.test(text.replace(/\n/g, ' | '))
  )
    kinds += 1;
  if (/["“][^"”]{3,}["”]/.test(text)) kinds += 1;
  // Something that happened, told with enough words to say what.
  if (wordCount >= 12 && STORY.test(text)) kinds += 1;
  // A reason, a condition or a correction, worked through.
  if (
    wordCount >= 12 &&
    /\b(?:because|if|unless|until|instead of|rather than|the (?:trick|problem|reason|difference|fix) is|has no|have no|is not|which means|so that)\b/i.test(
      text
    )
  )
    kinds += 1;
  // A question narrow enough that it needed some words.
  if (sentences.some(sentence => /\?$/.test(sentence) && wordsOf(sentence).length >= 12))
    kinds += 1;
  return kinds;
}

/**
 * Promises a person should read before they go out: guarantees, health claims
 * and money or weight-loss results. Wider than the Safety/Claims rule because a
 * false alarm here costs one look, not a failed post.
 */
const RISKY_PROMISE =
  /\b(?:guarante\w*|risk[- ]free|(?:no|zero) risk|(?:always|never) (?:works?|fails?)|cures?|curing|cured (?:my|your|his|her|their|our)|diagnos\w*|heals?|treats?|treating|miracle|(?:clinically|medically|scientifically) (?:proven|tested)|(?:doubles?|triples?) your (?:money|income|investment|savings)|(?:earn|make) [£$€]\d|passive income|lose \d+ ?(?:kg|kilos?|lbs?|pounds?|stone))\b|\b100 ?(?:%|percent\b)/i;

/**
 * Why a post must not be approved or scheduled without a person reading it, or
 * null when it can be. The total can carry a post past a lost Safety/Claims
 * point, so callers that act without a person ask this as well as `passed`.
 */
export function needsPersonReason(
  quality: QualityResult,
  post: { caption: string; title?: string | null }
): string | null {
  const safety = quality.categories.find(category => category.name === 'Safety/Claims');
  const safe =
    safety !== undefined &&
    safety.score === safety.maxScore &&
    !RISKY_PROMISE.test(`${post.title ?? ''}\n${post.caption}`);
  return safe ? null : 'Makes a claim or promise a person should check before it goes out';
}

function clamp(score: number): number {
  return Math.max(0, Math.min(5, score));
}

export function evaluateDraftQuality(input: QualityInput): QualityResult {
  const base = evaluateQuality(input);
  const baseScore = (name: string): QualityCategory =>
    base.categories.find(category => category.name === name) as QualityCategory;

  const read = input.caption.trim().slice(0, MAX_READ_CHARS);
  const caption = withoutDisclosure(read);
  const title = (input.title ?? '').trim().slice(0, MAX_READ_CHARS);
  const hashtags = (caption.match(/(^|\s)#[\p{L}\p{N}_]+/gu) ?? []).length;
  const body = caption.replace(/(^|\s)#[\p{L}\p{N}_]+/gu, '$1').trim();
  const words = wordsOf(body);
  const sentences = sentencesOf(body);
  const opening = sentences[0] ?? '';
  const isShort = body.length <= SHORT_POST_CHARS;

  const substanceKinds = countSubstance(body, sentences);
  const stock = STOCK_PHRASES.filter(pattern => pattern.test(`${title}\n${body}`)).length;
  const bait = ENGAGEMENT_BAIT.test(body);
  const placeholder = PLACEHOLDER.test(read) || TEST_POST.test(read);
  const abstractShare =
    words.length > 0
      ? words.filter(word => ABSTRACT_WORDS.has(word.toLowerCase())).length / words.length
      : 0;
  // What is left once the sentences that only ask for something are removed.
  const wordsLeft = wordsOf(
    sentences.filter(sentence => !(ASK.test(sentence) && wordsOf(sentence).length <= 8)).join(' ')
  ).length;

  // 1. Hook Strength
  const openingWords = wordsOf(opening).length;
  let hook = 3;
  if (/\?$/.test(opening) || /\d/.test(opening) || CONTRAST.test(opening)) hook += 1;
  if (openingWords >= 3 && opening.length <= 90 && sentences.length > 1) hook += 1;
  if (openingWords < 2 || opening.length > 220) hook -= 1;
  if (STOCK_PHRASES.some(pattern => pattern.test(opening))) hook = Math.min(hook, 2);

  // 2. Message Clarity
  let clarity = 4;
  if (title.length > 0 && title.length <= 120) clarity += 1;
  if (words.length < THIN_WORDS) clarity -= 1;
  if (words.length < MIN_WORDS || placeholder) clarity = 2;

  // 3. Platform Fit: the strictest of the networks this post is going to.
  const notes: string[] = [];
  const platforms = input.platforms.length > 0 ? input.platforms : ['other'];
  const fit = Math.min(
    ...platforms.map(platform => {
      const id = platform.trim().toLowerCase();
      const key = id === 'x' ? 'twitter' : id;
      const shape = Object.prototype.hasOwnProperty.call(NETWORKS, key)
        ? NETWORKS[key]
        : OTHER_NETWORK;
      let score = 5;
      if (caption.length > shape.max) {
        score = 2;
        notes.push(`${shape.label}: over ${shape.max} characters.`);
      } else if (caption.length > shape.comfortable) {
        score -= 1;
        notes.push(`${shape.label}: longer than ${shape.comfortable} characters.`);
      }
      if (body.length < shape.min) {
        score -= 1;
        notes.push(`${shape.label}: shorter than most posts there.`);
      }
      if (hashtags > shape.hashtags) {
        score -= hashtags > shape.hashtags * 2 ? 3 : 2;
        notes.push(`${shape.label}: use ${shape.hashtags} hashtags or fewer.`);
      }
      if (shape.needsTitle && title.length === 0) {
        score = Math.min(score, 2);
        notes.push(`${shape.label}: add a title.`);
      }
      return score;
    })
  );

  // 5. Novelty
  const recent = (input.recentCaptions ?? [])
    .slice(0, 50)
    .map(text => text.slice(0, 5000))
    .filter(text => text.trim());
  let novelty = 2 + Math.min(3, substanceKinds);
  let noveltyDetail =
    substanceKinds > 0
      ? 'Has concrete detail of its own.'
      : 'Any business could post this. Add one real thing: a number, a name, a moment or a reason.';
  // Stock wording and abstract words use up the credit that detail earns.
  if (abstractShare >= 0.12) novelty -= 1;
  // One number or name in a handful of words is a headline, not yet a post.
  if (words.length < THIN_WORDS) novelty -= 1;
  if (stock > 0) {
    novelty -= stock;
    noveltyDetail =
      'Uses stock phrases that could appear in anyone’s post. Say the specific thing.';
  }
  if (wordsLeft < MIN_WORDS) {
    novelty = Math.min(novelty, 2);
    noveltyDetail = 'Little is left once the ask and hashtags are removed.';
  }
  if (recent.length > 0) {
    const similarity = Math.max(...recent.map(text => captionSimilarity(input.caption, text)));
    if (similarity >= 0.35) {
      novelty = Math.min(novelty, similarity < 0.5 ? 3 : similarity < 0.65 ? 2 : 1);
      noveltyDetail = 'Close to a recent caption.';
    }
  }
  const blockedTerms = base.blockers.filter(blocker => blocker.startsWith('Contains blocked term'));
  novelty -= Math.min(2, blockedTerms.length);

  // 6. CTA Strength
  const question = sentences.some(
    sentence => /\?$/.test(sentence) && wordsOf(sentence).length >= 4
  );
  let cta = 3;
  if (question || ASK.test(body)) cta += 1;
  if (bait) cta = 2;

  // 4. Brand Alignment: a short post does not have to say "you".
  const brand = baseScore('Brand Alignment');
  const brandScore = isShort && blockedTerms.length === 0 ? Math.max(3, brand.score) : brand.score;

  const categories: QualityCategory[] = [
    {
      name: 'Hook Strength',
      score: clamp(hook),
      maxScore: 5,
      detail:
        hook < 3
          ? 'The opening could start anyone’s post. Open with the specific point.'
          : 'Judged on the first sentence.',
    },
    {
      name: 'Message Clarity',
      score: clamp(clarity),
      maxScore: 5,
      detail: placeholder
        ? 'Replace the placeholder or test text.'
        : words.length < MIN_WORDS
          ? 'Too few words to make a point.'
          : 'One clear point is enough. Do not add length to raise this score.',
    },
    {
      name: 'Platform Fit',
      score: clamp(fit),
      maxScore: 5,
      detail: notes.length > 0 ? notes.join(' ') : 'Length and hashtags suit the network.',
    },
    { ...brand, score: brandScore },
    { name: 'Novelty', score: clamp(novelty), maxScore: 5, detail: noveltyDetail },
    {
      name: 'CTA Strength',
      score: clamp(cta),
      maxScore: 5,
      detail: bait
        ? 'Asks for likes, tags or shares instead of giving a reason to respond.'
        : 'A question or next step helps, but a post can close without one.',
    },
    baseScore('Safety/Claims'),
  ];

  const total = categories.reduce((sum, category) => sum + category.score, 0);
  const blockers = [
    ...categories
      .filter(category => category.score < 3)
      .map(category => `${category.name} below threshold (${category.score}/5)`),
    ...blockedTerms,
    ...(base.evidenceNeeded ? [base.evidenceNeeded] : []),
  ];
  return {
    threshold: base.threshold,
    total,
    maxTotal: base.maxTotal,
    categories,
    blockers,
    ...(base.evidenceNeeded ? { evidenceNeeded: base.evidenceNeeded } : {}),
    passed: total >= base.threshold && blockers.length === 0,
  };
}
