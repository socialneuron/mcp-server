import { callEdgeFunction } from '../../lib/edge-function.js';
import { initializeAuth, getDefaultProjectId, getDefaultUserId } from '../../lib/supabase.js';
import { emitSnResult, classifySupabaseCliError, tryGetSupabaseClient } from './parse.js';
import type { SnArgs } from './types.js';

async function ensureAuth(): Promise<string> {
  await initializeAuth();
  return getDefaultUserId();
}

export async function handlePosts(args: SnArgs, asJson: boolean): Promise<void> {
  const userId = await ensureAuth();
  const projectId =
    (typeof args['project-id'] === 'string' ? args['project-id'] : undefined) ??
    (await getDefaultProjectId()) ??
    undefined;
  if (!projectId) {
    throw new Error(
      'Posts require --project-id unless the authenticated key has exactly one project.'
    );
  }
  const supabase = tryGetSupabaseClient();
  const daysRaw = args.days;
  const days = typeof daysRaw === 'string' ? Number(daysRaw) : 7;
  const lookbackDays = Number.isFinite(days) && days > 0 ? Math.min(days, 90) : 7;

  const since = new Date();
  since.setDate(since.getDate() - lookbackDays);

  let posts: any[] = [];

  if (supabase) {
    let query = supabase
      .from('posts')
      .select(
        'id, platform, status, title, external_post_id, scheduled_at, published_at, created_at'
      )
      .eq('user_id', userId)
      .eq('project_id', projectId)
      .gte('created_at', since.toISOString())
      .order('created_at', { ascending: false })
      .limit(50);

    if (typeof args.platform === 'string') {
      // Normalize casing so this direct-Supabase branch matches the EF
      // fallback branch below, which resolves case-insensitively.
      query = query.eq('platform', args.platform.toLowerCase());
    }
    if (typeof args.status === 'string') {
      query = query.eq('status', args.status);
    }

    const { data, error } = await query;
    if (error) {
      const formatted = classifySupabaseCliError('fetch posts', error);
      throw new Error(formatted.message);
    }

    posts = data ?? [];
  } else {
    const { data, error } = await callEdgeFunction<{ success: boolean; posts: any[] }>('mcp-data', {
      action: 'recent-posts',
      userId,
      projectId,
      project_id: projectId,
      days: lookbackDays,
      limit: 50,
      platform: typeof args.platform === 'string' ? args.platform : undefined,
      status: typeof args.status === 'string' ? args.status : undefined,
    });

    if (error || !data?.success) {
      throw new Error('Failed to fetch posts: ' + (error ?? 'Unknown error'));
    }

    posts = data.posts ?? [];
  }

  if (!posts || posts.length === 0) {
    if (asJson) {
      emitSnResult({ ok: true, command: 'posts', posts: [] }, true);
    } else {
      console.error('No posts found.');
    }
    process.exit(0);
  }

  if (asJson) {
    emitSnResult({ ok: true, command: 'posts', posts }, true);
  } else {
    for (const post of posts) {
      console.error(
        `${post.created_at} | ${post.platform} | ${post.status} | ${post.title ?? '(untitled)'} | ${post.id}`
      );
    }
  }
  process.exit(0);
}

export async function handleRefreshAnalytics(args: SnArgs, asJson: boolean): Promise<void> {
  await ensureAuth();
  const projectId =
    (typeof args['project-id'] === 'string' ? args['project-id'] : undefined) ??
    (await getDefaultProjectId()) ??
    undefined;
  if (!projectId) {
    throw new Error(
      'Analytics refresh requires --project-id unless the authenticated key has exactly one project.'
    );
  }
  const { data, error } = await callEdgeFunction<{ success: boolean; postsProcessed: number }>(
    'fetch-analytics',
    { projectId, project_id: projectId }
  );
  if (error || !data?.success) {
    throw new Error(`Analytics refresh failed: ${error ?? 'Unknown error'}`);
  }
  if (asJson) {
    emitSnResult(
      { ok: true, command: 'refresh-analytics', postsProcessed: data.postsProcessed },
      true
    );
  } else {
    console.error(`Analytics refresh queued for ${data.postsProcessed} post(s).`);
  }
  process.exit(0);
}

export async function handleLoop(args: SnArgs, asJson: boolean): Promise<void> {
  const userId = await ensureAuth();
  const supabase = tryGetSupabaseClient();

  let hasProfile: boolean;
  let recentContent: Array<Record<string, unknown>>;
  let currentInsights: Array<Record<string, unknown>>;

  if (supabase) {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const [brandResult, contentResult, insightsResult] = await Promise.all([
      supabase
        .from('brand_profiles')
        .select('id')
        .eq('user_id', userId)
        .eq('is_active', true)
        .limit(1)
        .maybeSingle(),
      supabase
        .from('content_history')
        .select('id, content_type, created_at')
        .eq('user_id', userId)
        .gte('created_at', thirtyDaysAgo.toISOString())
        .order('created_at', { ascending: false })
        .limit(10),
      supabase
        .from('performance_insights')
        .select('id, insight_type, generated_at')
        .gte('generated_at', thirtyDaysAgo.toISOString())
        .gt('expires_at', new Date().toISOString())
        .limit(20),
    ]);

    hasProfile = !!brandResult.data;
    recentContent = contentResult.data ?? [];
    currentInsights = insightsResult.data ?? [];
  } else {
    // Cloud mode: route through mcp-gateway
    const { data, error } = await callEdgeFunction<{
      success: boolean;
      hasProfile: boolean;
      recentContent: Array<Record<string, unknown>>;
      currentInsights: Array<Record<string, unknown>>;
      error?: string;
    }>('mcp-data', { action: 'loop-summary', userId });

    if (error || !data?.success) {
      throw new Error(`Loop summary failed: ${error ?? data?.error ?? 'Unknown error'}`);
    }

    hasProfile = data.hasProfile;
    recentContent = data.recentContent ?? [];
    currentInsights = data.currentInsights ?? [];
  }

  let nextAction = 'Generate content to start building your feedback loop';
  if (!hasProfile) nextAction = 'Set up your brand profile first';
  else if (recentContent.length === 0)
    nextAction = 'Generate and publish content to collect performance data';
  else if (currentInsights.length === 0)
    nextAction = 'Publish more content — insights need 5+ data points';
  else nextAction = 'Loop is active — use insights to improve next content batch';

  if (asJson) {
    emitSnResult(
      {
        ok: true,
        command: 'loop',
        brandStatus: { hasProfile },
        recentContent,
        currentInsights,
        recommendedNextAction: nextAction,
      },
      true
    );
  } else {
    console.error('Feedback Loop Summary');
    console.error('=====================');
    console.error(`Brand Profile: ${hasProfile ? 'Ready' : 'Missing'}`);
    console.error(`Recent Content: ${recentContent.length} items (last 30 days)`);
    console.error(`Current Insights: ${currentInsights.length} active`);
    console.error(`\nNext Action: ${nextAction}`);
  }
  process.exit(0);
}
