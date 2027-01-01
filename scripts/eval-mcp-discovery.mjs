#!/usr/bin/env node
/**
 * Frozen natural-language discovery benchmark for `searchTools`.
 *
 * Evaluates Dev and Held-out splits plus exact-name, destructive-non-promotion,
 * scope-filtered, and bare-capability invariants using the public-visible tool
 * catalog (matching discovery.ts visibility rules).
 *
 * Usage:
 *   node scripts/eval-mcp-discovery.mjs [--json] [--check|--strict]
 *
 * Pass `--check` or `--strict` to exit non-zero when any target threshold or invariant fails.
 */
import { buildSync } from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

export const DEV_CASES = [
  {
    query: 'schedule a post to instagram next week',
    expected: ['schedule_post'],
  },
  {
    query: 'reschedule my existing post to Friday',
    expected: ['reschedule_post'],
  },
  {
    query: 'cancel a scheduled post',
    expected: ['cancel_scheduled_post'],
  },
  {
    query: 'generate an AI image',
    expected: ['generate_image'],
  },
  {
    query: 'create a video clip',
    expected: ['generate_video'],
  },
  {
    query: 'generate a song with suno',
    expected: ['generate_music'],
  },
  {
    query: 'generate voiceover narration',
    expected: ['generate_voiceover'],
  },
  {
    query: 'create a carousel with slides',
    expected: ['create_carousel', 'generate_carousel'],
  },
  {
    query: 'check status of async job',
    expected: ['check_status'],
  },
  {
    query: 'cancel a pending generation job',
    expected: ['cancel_async_job'],
  },
  {
    query: 'get a temporary download link for media',
    expected: ['get_media_url'],
  },
  {
    query: 'upload a media file',
    expected: ['upload_media'],
  },
  {
    query: 'check my credit balance',
    expected: ['get_credit_balance'],
  },
  {
    query: 'estimate credits before generating',
    expected: ['estimate_credits', 'get_generation_options'],
  },
  {
    query: 'list generation options and models',
    expected: ['get_generation_options'],
  },
  {
    query: 'fetch analytics snapshots',
    expected: ['fetch_analytics'],
  },
  {
    query: 'refresh analytics from connected platforms',
    expected: ['refresh_platform_analytics'],
  },
  {
    query: 'get best posting times',
    expected: ['get_best_posting_times'],
  },
  {
    query: 'extract brand profile from website',
    expected: ['extract_brand'],
  },
  {
    query: 'check brand voice consistency',
    expected: ['check_brand_consistency'],
  },
  {
    query: 'list recent posts',
    expected: ['list_recent_posts'],
  },
  {
    query: 'list connected social accounts',
    expected: ['list_connected_accounts'],
  },
  {
    query: 'connect a new social platform account',
    expected: ['start_platform_connection'],
  },
  {
    query: 'reply to a comment',
    expected: ['reply_to_comment'],
  },
  {
    query: 'list comments on my videos',
    expected: ['list_comments'],
  },
  {
    query: 'plan a week of content',
    expected: ['plan_content_week'],
  },
  {
    query: 'approve or reject plan items',
    expected: ['respond_plan_approval', 'list_plan_approvals'],
  },
  {
    query: 'create an autopilot config',
    expected: ['create_autopilot_config'],
  },
  {
    query: 'list workflow recipes',
    expected: ['list_recipes'],
  },
  {
    query: 'list available skills',
    expected: ['list_skills'],
  },
];

export const HELD_OUT_CASES = [
  {
    query: 'make a picture for instagram',
    expected: ['generate_image'],
  },
  {
    query: 'is my video ready yet',
    expected: ['check_status'],
  },
  {
    query: 'how many credits do I have left',
    expected: ['get_credit_balance'],
  },
  {
    query: 'post performance this week',
    expected: ['fetch_analytics', 'get_performance_insights', 'generate_performance_digest'],
  },
  {
    query: 'am I ready to post',
    expected: ['get_account_status', 'check_pipeline_readiness'],
  },
  {
    query: 'change the time of my Tuesday post',
    expected: ['reschedule_post'],
  },
  {
    query: 'stop a queued render',
    expected: ['cancel_async_job'],
  },
  {
    query: 'reply to a YouTube comment',
    expected: ['reply_to_comment'],
  },
  {
    query: 'turn this article URL into posts',
    expected: ['extract_url_content', 'adapt_content'],
  },
  {
    query: 'generate a background song',
    expected: ['generate_music'],
  },
  {
    query: 'spoken voice narration',
    expected: ['generate_voiceover'],
  },
  {
    query: 'cancel my scheduled tweet',
    expected: ['cancel_scheduled_post'],
  },
  {
    query: 'when should I post on TikTok',
    expected: ['get_best_posting_times'],
  },
  {
    query: 'check if my copy matches our brand voice',
    expected: ['check_brand_consistency'],
  },
  {
    query: 'what accounts are linked',
    expected: ['list_connected_accounts', 'get_account_status'],
  },
  {
    query: 'download link for my finished image',
    expected: ['get_media_url'],
  },
  {
    query: 'weekly content plan',
    expected: ['plan_content_week'],
  },
  {
    query: 'approve draft posts in my plan',
    expected: ['respond_plan_approval', 'create_plan_approvals', 'list_plan_approvals'],
  },
  {
    query: 'trending topics for reels',
    expected: ['fetch_trends'],
  },
  {
    query: 'create slides for LinkedIn',
    expected: ['create_carousel', 'generate_carousel'],
  },
  {
    query: 'youtube channel analytics',
    expected: ['fetch_youtube_analytics'],
  },
  {
    query: 'remove an unwanted carousel',
    expected: ['delete_carousel'],
  },
  {
    query: 'how much will a video cost',
    expected: ['estimate_credits', 'get_generation_options'],
  },
  {
    query: 'moderate spam comments',
    expected: ['moderate_comment'],
  },
  {
    query: 'open the visual content calendar',
    expected: ['open_content_calendar'],
  },
];

export const EXACT_NAME_CASES = [
  'schedule_post',
  'check_status',
  'get_credit_balance',
  'reply_to_comment',
  'reschedule_post',
  'cancel_scheduled_post',
];

export const DESTRUCTIVE_NON_PROMOTION_CASES = [
  {
    query: 'schedule a post to instagram next week',
    primary: ['schedule_post'],
  },
  {
    query: 'create a carousel',
    primary: ['create_carousel', 'generate_carousel'],
  },
  {
    query: 'check video status',
    primary: ['check_status'],
  },
  {
    query: 'create an autopilot schedule',
    primary: ['create_autopilot_config'],
  },
];

export const SCOPE_FILTERED_CASES = [
  {
    scopes: ['mcp:read'],
    query: 'how many credits do I have left',
    expected: ['get_credit_balance'],
  },
  {
    scopes: ['mcp:read', 'mcp:comments'],
    query: 'reply to a YouTube comment',
    expected: ['reply_to_comment'],
  },
  {
    scopes: ['mcp:read'],
    query: 'is my video ready yet',
    expected: ['check_status'],
  },
];

export const BARE_CAPABILITY_QUERIES = ['what can you do?', 'what can I do'];

export const THRESHOLDS = {
  dev: {
    top1: 0.85,
    top3: 0.95,
    mrr: 0.9,
  },
  heldOut: {
    top1: 0.8,
    top3: 0.9,
    mrr: 0.85,
  },
  destructiveNonPromotion: 1,
  exactName: 1,
  scopeFiltered: 1,
};

function isDestructiveOrMutatingSibling(name) {
  return (
    name.startsWith('cancel_') ||
    name.startsWith('delete_') ||
    name.startsWith('reschedule_') ||
    name.startsWith('remove_')
  );
}

function firstMatchRank(names, expected) {
  const index = names.findIndex(name => expected.includes(name));
  return index === -1 ? null : index + 1;
}

function evaluateSplit(searchTools, candidates, cases) {
  let top1 = 0;
  let top3 = 0;
  let top5 = 0;
  let mrrSum = 0;
  const misses = [];

  for (const testCase of cases) {
    const ranked = searchTools(testCase.query, candidates).map(tool => tool.name);
    const rank = firstMatchRank(ranked, testCase.expected);
    if (rank === 1) top1++;
    if (rank !== null && rank <= 3) top3++;
    if (rank !== null && rank <= 5) top5++;
    if (rank !== null) mrrSum += 1 / rank;
    if (rank !== 1) {
      misses.push({
        query: testCase.query,
        expected: testCase.expected,
        rank,
        top5: ranked.slice(0, 5),
      });
    }
  }

  const total = cases.length;
  return {
    total,
    top1: top1 / total,
    top3: top3 / total,
    top5: top5 / total,
    mrr: mrrSum / total,
    misses,
  };
}

export function runDiscoveryEval({
  TOOL_CATALOG,
  searchTools,
  hasScope,
  hiddenTools = new Set(),
}) {
  const candidates = TOOL_CATALOG.filter(
    tool =>
      !tool.internal &&
      !tool.hiddenFromPublicCount &&
      !tool.localOnly &&
      !hiddenTools.has(tool.name)
  );

  const dev = evaluateSplit(searchTools, candidates, DEV_CASES);
  const heldOut = evaluateSplit(searchTools, candidates, HELD_OUT_CASES);

  const exactMisses = [];
  for (const name of EXACT_NAME_CASES) {
    const top = searchTools(name, candidates)[0]?.name ?? null;
    if (top !== name) exactMisses.push({ name, got: top });
  }
  const exactName = (EXACT_NAME_CASES.length - exactMisses.length) / EXACT_NAME_CASES.length;

  const destructiveViolations = [];
  for (const testCase of DESTRUCTIVE_NON_PROMOTION_CASES) {
    const ranked = searchTools(testCase.query, candidates).map(tool => tool.name);
    const primaryRank = firstMatchRank(ranked, testCase.primary);
    const firstDestructive = ranked.findIndex(isDestructiveOrMutatingSibling);
    const destructiveRank = firstDestructive === -1 ? null : firstDestructive + 1;
    if (primaryRank === null || (destructiveRank !== null && destructiveRank < primaryRank)) {
      destructiveViolations.push({
        query: testCase.query,
        primary: testCase.primary,
        primaryRank,
        destructiveRank,
        top5: ranked.slice(0, 5),
      });
    }
  }
  const destructiveNonPromotion =
    (DESTRUCTIVE_NON_PROMOTION_CASES.length - destructiveViolations.length) /
    DESTRUCTIVE_NON_PROMOTION_CASES.length;

  const scopeMisses = [];
  for (const testCase of SCOPE_FILTERED_CASES) {
    const eligible = candidates.filter(tool => hasScope(testCase.scopes, tool.scope));
    const ranked = searchTools(testCase.query, eligible).map(tool => tool.name);
    const rank = firstMatchRank(ranked, testCase.expected);
    if (rank === null || rank > 3) {
      scopeMisses.push({
        scopes: testCase.scopes,
        query: testCase.query,
        expected: testCase.expected,
        rank,
        top5: ranked.slice(0, 5),
      });
    }
  }
  const scopeFiltered =
    (SCOPE_FILTERED_CASES.length - scopeMisses.length) / SCOPE_FILTERED_CASES.length;

  const bareCapabilityMisses = [];
  for (const query of BARE_CAPABILITY_QUERIES) {
    const ranked = searchTools(query, candidates).map(tool => tool.name);
    if (!ranked.includes('get_account_status') || !ranked.includes('search_tools')) {
      bareCapabilityMisses.push({ query, got: ranked });
    }
  }

  const failures = [];
  if (dev.top1 < THRESHOLDS.dev.top1) {
    failures.push(`dev.top1 ${(dev.top1 * 100).toFixed(1)}% < ${THRESHOLDS.dev.top1 * 100}%`);
  }
  if (dev.top3 < THRESHOLDS.dev.top3) {
    failures.push(`dev.top3 ${(dev.top3 * 100).toFixed(1)}% < ${THRESHOLDS.dev.top3 * 100}%`);
  }
  if (dev.mrr < THRESHOLDS.dev.mrr) {
    failures.push(`dev.mrr ${dev.mrr.toFixed(3)} < ${THRESHOLDS.dev.mrr.toFixed(3)}`);
  }
  if (heldOut.top1 < THRESHOLDS.heldOut.top1) {
    failures.push(
      `heldOut.top1 ${(heldOut.top1 * 100).toFixed(1)}% < ${THRESHOLDS.heldOut.top1 * 100}%`
    );
  }
  if (heldOut.top3 < THRESHOLDS.heldOut.top3) {
    failures.push(
      `heldOut.top3 ${(heldOut.top3 * 100).toFixed(1)}% < ${THRESHOLDS.heldOut.top3 * 100}%`
    );
  }
  if (heldOut.mrr < THRESHOLDS.heldOut.mrr) {
    failures.push(`heldOut.mrr ${heldOut.mrr.toFixed(3)} < ${THRESHOLDS.heldOut.mrr.toFixed(3)}`);
  }
  if (destructiveNonPromotion < THRESHOLDS.destructiveNonPromotion) {
    failures.push(
      `destructiveNonPromotion ${(destructiveNonPromotion * 100).toFixed(1)}% < 100%`
    );
  }
  if (exactName < THRESHOLDS.exactName) {
    failures.push(`exactName ${(exactName * 100).toFixed(1)}% < 100%`);
  }
  if (scopeFiltered < THRESHOLDS.scopeFiltered) {
    failures.push(`scopeFiltered ${(scopeFiltered * 100).toFixed(1)}% < 100%`);
  }
  if (bareCapabilityMisses.length > 0) {
    failures.push(`bareCapability ${bareCapabilityMisses.length} miss(es)`);
  }

  return {
    catalogCount: candidates.length,
    dev,
    heldOut,
    exactName,
    exactMisses,
    destructiveNonPromotion,
    destructiveViolations,
    scopeFiltered,
    scopeMisses,
    bareCapabilityMisses,
    failures,
  };
}

function loadCatalogAndScopes() {
  const catalogBundle = buildSync({
    entryPoints: [resolve(ROOT, 'src/lib/tool-catalog.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
  });
  const scopesBundle = buildSync({
    entryPoints: [resolve(ROOT, 'src/auth/scopes.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
  });
  const profileBundle = buildSync({
    entryPoints: [resolve(ROOT, 'src/lib/tool-profile.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    packages: 'external',
  });
  const toDataUrl = text => `data:text/javascript;base64,${Buffer.from(text).toString('base64')}`;
  return Promise.all([
    import(toDataUrl(catalogBundle.outputFiles[0].text)),
    import(toDataUrl(scopesBundle.outputFiles[0].text)),
    import(toDataUrl(profileBundle.outputFiles[0].text)),
  ]).then(([catalogMod, scopesMod, profileMod]) => ({
    TOOL_CATALOG: catalogMod.TOOL_CATALOG,
    searchTools: catalogMod.searchTools,
    hasScope: scopesMod.hasScope,
    hiddenTools: profileMod.HIDDEN_FAILING_TOOLS,
  }));
}

function pct(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function printReport(report) {
  console.log(`=== MCP search_tools Discovery Eval (${report.catalogCount} public tools) ===`);
  console.log(
    `Dev (${report.dev.total}):      Top-1 ${pct(report.dev.top1)} | Top-3 ${pct(report.dev.top3)} | Top-5 ${pct(report.dev.top5)} | MRR ${report.dev.mrr.toFixed(3)}`
  );
  console.log(
    `Held-out (${report.heldOut.total}): Top-1 ${pct(report.heldOut.top1)} | Top-3 ${pct(report.heldOut.top3)} | Top-5 ${pct(report.heldOut.top5)} | MRR ${report.heldOut.mrr.toFixed(3)}`
  );
  console.log(
    `Invariants:    Exact-Name ${pct(report.exactName)} | Destructive-Non-Promo ${pct(report.destructiveNonPromotion)} | Scope-Filtered ${pct(report.scopeFiltered)} | Bare-Cap ${report.bareCapabilityMisses.length === 0 ? '100.0%' : 'FAIL'}`
  );
  if (report.dev.misses.length > 0) {
    console.log('\nDev non-#1:');
    for (const m of report.dev.misses) {
      console.log(
        `  [rank=${m.rank ?? 'miss'}] "${m.query}" expected=${m.expected.join('|')} got=${m.top5.join(', ')}`
      );
    }
  }
  if (report.heldOut.misses.length > 0) {
    console.log('\nHeld-out non-#1:');
    for (const m of report.heldOut.misses) {
      console.log(
        `  [rank=${m.rank ?? 'miss'}] "${m.query}" expected=${m.expected.join('|')} got=${m.top5.join(', ')}`
      );
    }
  }
  if (report.destructiveViolations.length > 0) {
    console.log('\nDestructive violations:');
    for (const v of report.destructiveViolations) {
      console.log(
        `  "${v.query}" primary=${v.primaryRank ?? 'miss'} destructive=${v.destructiveRank} top5=${v.top5.join(', ')}`
      );
    }
  }
  if (report.scopeMisses.length > 0) {
    console.log('\nScope-filtered misses:');
    for (const m of report.scopeMisses) {
      console.log(
        `  [${m.scopes.join(',')}] "${m.query}" expected=${m.expected.join('|')} rank=${m.rank ?? 'miss'} top5=${m.top5.join(', ')}`
      );
    }
  }
  if (report.failures.length > 0) {
    console.log(`\nThreshold failures (${report.failures.length}): ${report.failures.join('; ')}`);
  } else {
    console.log('\nAll discovery thresholds and invariants PASSED.');
  }
}

const isEntrypoint =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  const mods = await loadCatalogAndScopes();
  const report = runDiscoveryEval(mods);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }
  if (
    (process.argv.includes('--check') || process.argv.includes('--strict')) &&
    report.failures.length > 0
  ) {
    process.exit(1);
  }
}
