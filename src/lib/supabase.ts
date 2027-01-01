import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import {
  getRequestUserId,
  getRequestProjectId,
  getRequestProjectIds,
  requestContext,
} from './request-context.js';
import { getActiveProvenanceCollector } from './provenance-context.js';
import type { ValidateApiKeyResult } from '../auth/api-keys.js';

let client: SupabaseClient | null = null;
let _suppressUntrackedDbGuard = false;

function getInternalSupabaseClientSync(): SupabaseClient {
  _suppressUntrackedDbGuard = true;
  try {
    return getSupabaseClient();
  } finally {
    _suppressUntrackedDbGuard = false;
  }
}

// ── Auth state ───────────────────────────────────────────────────────

// Tracks current auth mode for logging/diagnostics
let _authMode: 'api-key' | 'unauthenticated' = 'unauthenticated';
let authenticatedUserId: string | null = null;
let authenticatedScopes: string[] = [];
// When authenticatedScopes were last confirmed by the auth service (stdio).
let authenticatedScopesCheckedAt = 0;
let authenticatedEmail: string | null = null;
let authenticatedExpiresAt: string | null = null;
let authenticatedApiKey: string | null = null;
// The stdio-mode API key's OWN project scope, captured at initializeAuth()
// time from mcp-auth's validate-key-public response (server-side truth, never
// a client-side guess). Null for unscoped keys. See getDefaultProjectId().
let authenticatedProjectId: string | null = null;
let authenticatedProjectIds: string[] | null = null;
const MCP_RUN_ID = randomUUID();

/**
 * Returns a Supabase client using service role credentials.
 * Reuses a singleton instance across the server lifetime.
 *
 * Required env vars (checked at call time, not module load):
 *   SOCIALNEURON_SUPABASE_URL
 *   SOCIALNEURON_SERVICE_KEY
 * The HTTP server also reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.
 */
export function getSupabaseClient(): SupabaseClient {
  if (!_suppressUntrackedDbGuard) {
    getActiveProvenanceCollector()?.markUnknown('untracked_direct_db');
  }
  if (!client) {
    client = createClient(getSupabaseUrl(), getServiceKey());
  }
  return client;
}

/**
 * Returns the configured Supabase URL (for building Edge Function URLs).
 */
/**
 * Cloud Supabase URL — NOT a secret.
 *
 * This is the same value shipped in the frontend bundle as VITE_SUPABASE_URL.
 * It identifies the Supabase project; all access is gated by RLS + auth.
 *
 * The SUPABASE_SERVICE_ROLE_KEY is NEVER hardcoded anywhere in this package.
 * Service role keys are only loaded from environment variables at runtime.
 */
export const CLOUD_SUPABASE_URL = 'https://rhukkjscgzauutioyeei.supabase.co';

/** Public project credential for apikey headers; never an end-user bearer.
 * Legacy environment names remain compatible during staged migration.
 * The embedded cloud publishable key preserves zero-config stdio; it grants no user identity.
 */
export const CLOUD_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_jTqjn723YeBZspIumKom4Q_4LwdrHnM';

/** The HTTP server is configured by its operator. The CLI and stdio run in a user's shell. */
const isHttpServer = () => process.env.MCP_TRANSPORT === 'http';
const isDefaultUrl = (url: string) => url.replace(/\/+$/, '') === CLOUD_SUPABASE_URL;

/**
 * SUPABASE_* names often belong to another project in the same shell. They count for the HTTP
 * server, or beside an address that was set for Social Neuron, never for the default service.
 */
const usesSharedNames = (url: string) => isHttpServer() || !isDefaultUrl(url);

export function getSupabasePublicKey(supabaseUrl = getSupabaseUrl()): string {
  const shared = usesSharedNames(supabaseUrl);
  return (
    (shared && process.env.SUPABASE_PUBLISHABLE_KEY) ||
    process.env.SOCIALNEURON_PUBLISHABLE_KEY ||
    (shared && process.env.VITE_SUPABASE_PUBLISHABLE_KEY) ||
    (shared && process.env.SUPABASE_ANON_KEY) ||
    process.env.SOCIALNEURON_ANON_KEY ||
    (shared && process.env.VITE_SUPABASE_ANON_KEY) ||
    (isDefaultUrl(supabaseUrl) ? CLOUD_SUPABASE_PUBLISHABLE_KEY : '')
  );
}

let toldAboutSharedUrl = false;

export function getSupabaseUrl(): string {
  const own = process.env.SOCIALNEURON_SUPABASE_URL || process.env.SOCIALNEURON_CLOUD_SUPABASE_URL;
  const shared = process.env.SUPABASE_URL;
  if (isHttpServer()) {
    return process.env.SOCIALNEURON_SUPABASE_URL || shared || own || CLOUD_SUPABASE_URL;
  }
  if (own) return requireSecureUrl(own);
  if (shared && !isDefaultUrl(shared) && !toldAboutSharedUrl) {
    toldAboutSharedUrl = true;
    // stderr, so it never mixes with protocol messages or --json output.
    console.error(
      '[MCP] SUPABASE_URL is set but not used. Connecting to Social Neuron. ' +
        'To use another server, set SOCIALNEURON_SUPABASE_URL.'
    );
  }
  return CLOUD_SUPABASE_URL;
}

function requireSecureUrl(value: string): string {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    // Reported below without repeating the value.
  }
  const local = !!url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url?.protocol === 'https:' || (local && url?.protocol === 'http:')) return value;
  throw new Error(
    'SOCIALNEURON_SUPABASE_URL must be an https:// address. http:// works only for localhost.'
  );
}

/**
 * Returns the service role key (needed for Authorization header on Edge Functions).
 */
export function getServiceKey(): string {
  const key = getServiceKeyOrNull();
  if (!key) throw new Error('Missing service key. Set SOCIALNEURON_SERVICE_KEY.');
  return key;
}

/**
 * Returns the service role key or null (non-throwing variant).
 */
function getServiceKeyOrNull(): string | null {
  return (
    process.env.SOCIALNEURON_SERVICE_KEY ||
    (usesSharedNames(getSupabaseUrl()) && process.env.SUPABASE_SERVICE_ROLE_KEY) ||
    null
  );
}

/**
 * Caller identity for verified media receipts. This deliberately excludes the
 * operator-configured SOCIALNEURON_USER_ID fallback used by ordinary tools.
 */
export function getVerifiedMediaCaller(): {
  userId: string;
  projectId: string | null;
} | null {
  const request = requestContext.getStore();
  if (request !== undefined) {
    if (
      typeof request.userId !== 'string' ||
      request.userId.trim().length === 0 ||
      typeof request.token !== 'string' ||
      request.token.trim().length === 0 ||
      (request.projectId !== null &&
        (typeof request.projectId !== 'string' || request.projectId.trim().length === 0))
    ) {
      return null;
    }
    return { userId: request.userId, projectId: request.projectId };
  }

  if (
    _authMode !== 'api-key' ||
    typeof authenticatedUserId !== 'string' ||
    authenticatedUserId.trim().length === 0 ||
    typeof authenticatedApiKey !== 'string' ||
    authenticatedApiKey.trim().length === 0
  ) {
    return null;
  }

  return { userId: authenticatedUserId, projectId: authenticatedProjectId };
}

/** Scanner trust boundary: request authentication or validated stdio key only.
 * A present invalid HTTP context must never inherit another transport's user.
 * Operator SOCIALNEURON_USER_ID and handler args are not authentication.
 */
export function getVerifiedScannerUserId(): string | undefined {
  const validUuid = (id: unknown): id is string =>
    typeof id === 'string' &&
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(id);
  const context = requestContext.getStore();
  if (context) {
    return typeof context.token === 'string' &&
      context.token.length > 0 &&
      validUuid(context.userId)
      ? context.userId
      : undefined;
  }
  if (process.env.MCP_TRANSPORT !== 'stdio' || _authMode !== 'api-key') return undefined;
  return validUuid(authenticatedUserId) ? authenticatedUserId : undefined;
}

/**
 * Returns a default user ID for Edge Function calls.
 *
 * Resolution order:
 *   1. Per-request context (HTTP mode)
 *   2. authenticatedUserId (set by API key validation)
 *   3. SOCIALNEURON_USER_ID env var (preferred -- no DB round-trip)
 *
 * Throws if none is available (no DB fallback -- that was a
 * privilege-escalation risk since it returned the first arbitrary user).
 */
export async function getDefaultUserId(): Promise<string> {
  // HTTP mode: per-request context takes priority
  const requestUserId = getRequestUserId();
  if (requestUserId) return requestUserId;
  // stdio mode: module-level state
  if (authenticatedUserId) return authenticatedUserId;

  const envUserId = process.env.SOCIALNEURON_USER_ID;
  if (envUserId) return envUserId;

  throw new Error('No user ID available. Set SOCIALNEURON_USER_ID or authenticate via API key.');
}

/**
 * Returns a default project ID for scoping queries.
 *
 * Resolution order:
 *   1. Per-request project scope (HTTP mode) — the calling key/token's OWN
 *      project, resolved server-side by mcp-auth and carried through
 *      AsyncLocalStorage. Safe for multi-user HTTP mode.
 *   2. Authenticated project scope (stdio mode) — same server-side value,
 *      captured once at initializeAuth() time.
 *   3. SOCIALNEURON_PROJECT_ID env var (stdio only)
 *   4. The user's sole accessible project — resolved over WHICHEVER transport
 *      this client has: the direct-DB client when a service-role key is
 *      configured (hosted/internal), or the `mcp-data` Edge Function via the
 *      gateway when there is none (the public npm package). The EF branch is
 *      the #2803 fix: previously step 4 called getSupabaseClient()
 *      unconditionally, which THROWS without a service key, and the empty
 *      catch swallowed it → null → a false "project_id is required" for a
 *      public-package user who has exactly one project. Either transport still
 *      resolves ONLY when there is EXACTLY ONE project; 0 or 2+ stays
 *      fail-closed (never a "most recent" guess — #2414).
 *
 * Steps 1-2 MUST outrank 3-5: a project-scoped API key can only ever act on
 * its own project, so falling through to a DB-guessed "most recent project"
 * (or a stale per-user cache entry) on a multi-project account produces a
 * project_id that disagrees with the key's actual scope — which mcp-gateway
 * then rejects with a false PROJECT_SCOPE_MISMATCH even though the call was
 * legitimate. Observed in live testing (2026-07-13): a
 * project-scoped key calling get_credit_balance (no project_id argument of
 * its own) 403'd this way on a split-project e2e account.
 */
/**
 * The brands this credential may act on, or null when it has no set. A request
 * context always wins over the stdio credential, so an HTTP request never
 * inherits process-level scope.
 */
export function getCredentialProjectIds(): string[] | null {
  if (requestContext.getStore()) return getRequestProjectIds();
  return authenticatedProjectIds;
}

function isOutsideCredentialSet(projectId: string, allowed: string[] | null): boolean {
  return allowed !== null && !allowed.includes(projectId);
}

function recordResolvedDefault(projectId: string | null): string | null {
  const collector = getActiveProvenanceCollector();
  if (projectId) collector?.recordProject(projectId);
  else collector?.markNullDefault();
  return projectId;
}

async function resolveDefaultProjectIdUncached(): Promise<string | null> {
  const request = requestContext.getStore();
  // A set is a server-side grant. With several brands nothing may guess one;
  // only a stdio user's explicit selector inside the set can choose. A
  // process-level value must never choose for an HTTP request.
  const allowed = getCredentialProjectIds();
  if (allowed) {
    if (allowed.length === 1) return allowed[0];
    if (request) return null;
    const selector = process.env.SOCIALNEURON_PROJECT_ID;
    return selector && allowed.includes(selector) ? selector : null;
  }

  // Without a request or an explicit credential grant, a hosted server
  // cannot resolve a brand from a process default.
  if (isHttpServer() && !request) return null;
  const requestProjectId = getRequestProjectId();
  if (requestProjectId) return requestProjectId;

  // A shared HTTP process may also have a stdio credential or operator
  // selector. Neither is evidence of this caller's active brand.
  if (!request) {
    if (authenticatedProjectId) return authenticatedProjectId;
    const envProjectId = process.env.SOCIALNEURON_PROJECT_ID;
    if (envProjectId) return envProjectId;
  }
  const userId = request ? request.userId : await getDefaultUserId().catch(() => null);

  // Auto-resolution is safe only when there is exactly one accessible brand.
  // Never turn an omitted project into a "most recent" guess: downstream
  // ownership checks would accept that project even when the user intended a
  // different brand.
  if (!userId) return null;

  // Public package (no service-role key): route through the mcp-data EF, the
  // same transport dispatch listAccessibleProjectsWithAccountStatus uses. The
  // direct-DB client below would throw here (getSupabaseClient() has no key),
  // and the empty catch would swallow it → null → a wrong "project_id is
  // required" for a public user with exactly one project (#2803). That helper
  // is non-throwing (returns [] on any error), so 0 or an EF failure both fall
  // through to fail-closed null; only length === 1 auto-resolves.
  if (!getServiceKeyOrNull()) {
    const projects = await listAccessibleProjectsWithAccountStatus(userId);
    return projects.length === 1 ? projects[0].id : null;
  }

  // Hosted/internal (service-role key present): direct DB, skipping the network
  // hop. Behaviour here is unchanged from before the #2803 fix.
  try {
    const supabase = getInternalSupabaseClientSync();
    // `projects` is org-scoped (no user_id column). Resolve the user's orgs via
    // organization_members first, then their most recent project in those orgs.
    const { data: memberships } = await supabase
      .from('organization_members')
      .select('organization_id')
      .eq('user_id', userId);
    const orgIds = (memberships ?? []).map(m => m.organization_id);
    if (orgIds.length === 0) return null;
    const { data } = await supabase
      .from('projects')
      .select('id')
      .in('organization_id', orgIds)
      .order('created_at', { ascending: false })
      .limit(2);
    if (data?.length === 1) return data[0].id;
  } catch {
    // Non-fatal — some tools don't require project_id
  }
  return null;
}

export async function getDefaultProjectId(): Promise<string | null> {
  return recordResolvedDefault(await resolveDefaultProjectIdUncached());
}

/** One project accessible to a user, annotated with connected-account presence. */
export interface ProjectSummary {
  id: string;
  name: string;
  hasConnectedAccounts: boolean;
  /**
   * Distinct platforms (lower-case) with at least one active/expires_soon
   * connected account OWNED BY THIS USER in this project. Empty when the
   * project has no usable accounts for this user.
   */
  platforms: string[];
}

/** Normalizes a `platform` filter argument into a lower-cased Set, or null (no filter). */
function normalizePlatformFilter(platform?: string | string[]): Set<string> | null {
  if (!platform) return null;
  const values = Array.isArray(platform) ? platform : [platform];
  const set = new Set(values.filter(Boolean).map(p => p.toLowerCase()));
  return set.size > 0 ? set : null;
}

/**
 * Direct-client (service-role) implementation of
 * {@link listAccessibleProjectsWithAccountStatus}. Only usable in hosted
 * contexts where a service-role key is actually configured — see the
 * public-vs-hosted dispatch on the exported function.
 */
async function listAccessibleProjectsWithAccountStatusDirect(
  userId: string,
  platform?: string | string[]
): Promise<ProjectSummary[]> {
  try {
    const supabase = getInternalSupabaseClientSync();
    const { data: memberships } = await supabase
      .from('organization_members')
      .select('organization_id')
      .eq('user_id', userId);
    const orgIds = (memberships ?? []).map(m => m.organization_id);
    if (orgIds.length === 0) return [];

    const { data: projects } = await supabase
      .from('projects')
      .select('id, name')
      .in('organization_id', orgIds)
      .order('created_at', { ascending: false });
    const projectRows = (projects ?? []) as Array<{ id: string; name: string }>;
    if (projectRows.length === 0) return [];

    const projectIds = projectRows.map(p => p.id);
    // SECURITY: this MUST also filter by user_id. Without it, a teammate's
    // connected account in another project on the SAME org can manufacture
    // (or break) the "sole project with an account" signal below for THIS
    // user, cross-user-leaking project resolution. See ADR-0027 / oauth-security.md.
    const { data: accounts } = await supabase
      .from('connected_accounts')
      .select('project_id, status, platform')
      .eq('user_id', userId)
      .in('project_id', projectIds);

    // Two views over the same usable rows: `anyAccountByProject` powers the
    // no-platform-filter case (any usable account counts, matching the
    // pre-existing contract for callers with no platform context), while
    // `platformsByProject` powers the platform-aware case. Rows can lack a
    // `platform` value in older/degraded data — they still count toward
    // "has some account" but can't contribute to the platform-scoped set.
    const anyAccountByProject = new Set<string>();
    const platformsByProject = new Map<string, Set<string>>();
    for (const row of (accounts ?? []) as Array<{
      project_id: string | null;
      status: string;
      platform?: string | null;
    }>) {
      if (row.status !== 'active' && row.status !== 'expires_soon') continue;
      if (!row.project_id) continue;
      anyAccountByProject.add(row.project_id);
      if (row.platform) {
        const set = platformsByProject.get(row.project_id) ?? new Set<string>();
        set.add(row.platform.toLowerCase());
        platformsByProject.set(row.project_id, set);
      }
    }

    const requestedPlatforms = normalizePlatformFilter(platform);

    return projectRows.map(p => {
      const platforms = Array.from(platformsByProject.get(p.id) ?? []);
      const hasConnectedAccounts = requestedPlatforms
        ? platforms.some(pl => requestedPlatforms.has(pl))
        : anyAccountByProject.has(p.id);
      return { id: p.id, name: p.name, hasConnectedAccounts, platforms };
    });
  } catch {
    return [];
  }
}

/**
 * Transport-parity implementation of
 * {@link listAccessibleProjectsWithAccountStatus} for the public stdio/HTTP
 * client, which has NO service-role key and must route through mcp-gateway
 * like every other tool. Mirrors how `list_connected_accounts` reaches
 * `mcp-data` (action-based EF call, service-role stays server-side inside
 * the EF, gateway-authenticated).
 */
async function listAccessibleProjectsWithAccountStatusViaEdgeFunction(
  userId: string,
  platform?: string | string[]
): Promise<ProjectSummary[]> {
  try {
    // Dynamic import breaks the supabase.ts <-> edge-function.ts static
    // import cycle (edge-function.ts imports getDefaultUserId/getSupabaseUrl
    // from this module) — same convention as the posthog.js import below.
    const { callEdgeFunction } = await import('./edge-function.js');
    const { data, error } = await callEdgeFunction<{
      success: boolean;
      projects: Array<{
        id: string;
        name: string;
        hasConnectedAccounts: boolean;
        platforms: string[];
      }>;
    }>(
      'mcp-data',
      { action: 'projects', userId, user_id: userId },
      // This request discovers the project scope, so callEdgeFunction must not
      // try to discover that same scope before sending it.
      { timeoutMs: 10_000, skipProjectIdEnrichment: true }
    );

    if (error || !data?.success || !Array.isArray(data.projects)) return [];

    const requestedPlatforms = normalizePlatformFilter(platform);

    return data.projects.map(p => {
      const platforms = (p.platforms ?? []).map(pl => pl.toLowerCase());
      const hasConnectedAccounts = requestedPlatforms
        ? platforms.some(pl => requestedPlatforms.has(pl))
        : Boolean(p.hasConnectedAccounts);
      return { id: p.id, name: p.name, hasConnectedAccounts, platforms };
    });
  } catch {
    return [];
  }
}

/**
 * Lists every project accessible to `userId` (via org membership), each
 * annotated with whether it owns at least one active/expires_soon connected
 * account OWNED BY THIS USER — optionally scoped to a specific `platform`
 * (or set of platforms) so callers don't treat an unrelated platform's
 * account as evidence for the wrong project (F1-followup, 2026-07-15).
 *
 * Used for two recovery paths on an unscoped multi-project key:
 *   (a) `check_status`'s `projects` disclosure, so an agent can self-recover
 *       from a "project_id is required" error without asking the human, and
 *   (b) `resolveProjectForConnectedAccountTool`'s sole-project-with-accounts
 *       auto-resolve below.
 *
 * Transport: the public npm package has no service-role key configured (it's
 * disabled for that package — see initializeAuth()), so it MUST route through
 * mcp-data's `projects` action via the gateway, same as every other tool.
 * Only hosted/internal deployments with a service-role key configured (e.g.
 * for the audit-log writer in logMcpToolInvocation) use the direct client —
 * skipping a network hop when the DB is already reachable.
 *
 * Non-fatal on any query error — returns [] so callers degrade to their
 * existing "project_id is required" message rather than throwing.
 */
export async function listAccessibleProjectsWithAccountStatus(
  userId: string,
  platform?: string | string[]
): Promise<ProjectSummary[]> {
  const projects = getServiceKeyOrNull()
    ? await listAccessibleProjectsWithAccountStatusDirect(userId, platform)
    : await listAccessibleProjectsWithAccountStatusViaEdgeFunction(userId, platform);
  const allowed = getCredentialProjectIds();
  return allowed ? projects.filter(p => allowed.includes(p.id)) : projects;
}

/** The refusal for a credential holding several brands and no project named. */
async function severalBrandsError(allowed: string[]): Promise<string> {
  const userId = await getDefaultUserId().catch(() => null);
  const projects = userId ? await listAccessibleProjectsWithAccountStatus(userId) : [];
  const names = new Map(projects.map(p => [p.id, p.name]));
  const list = allowed.map(id => (names.has(id) ? `${names.get(id)} (${id})` : id)).join('; ');
  return `project_id is required: this connection can act on several brands. Pass the exact project_id from this list: ${list}.`;
}

function outsideSetError(allowed: string[]): string {
  return `That project_id is not one of the brands this connection can act on. Allowed project ids: ${allowed.join(', ')}.`;
}

/** Result of {@link resolveProjectForConnectedAccountTool}. */
export interface ConnectedAccountToolProjectResolution {
  /** Present only when a project was resolved (explicit, default, or auto). */
  projectId?: string;
  /** Present only when the project was auto-resolved from multiple candidates. */
  autoResolvedNote?: string;
  /** Present only when no project could be resolved. */
  error?: string;
  /** The user's full project list — attached whenever it was fetched, win or lose. */
  projects?: ProjectSummary[];
}

/**
 * Resolves project scope for the connected-account-requiring tools that
 * legitimately keep an accounts-based auto-resolve: `schedule_post`,
 * `list_connected_accounts`, `schedule_content_plan`.
 *
 * This does NOT change {@link getDefaultProjectId}'s semantics — that
 * function must stay strict (never auto-pick when genuinely ambiguous) since
 * every other tool relies on it. This resolver adds exactly ONE additional
 * auto-resolve on top of it: when the key/user is unscoped AND has multiple
 * projects AND EXACTLY ONE of those projects owns any active connected
 * account (for the requested `platform`, when given — see below), that
 * project wins — this is the shape of the F1 (2026-07-15) incident (an
 * unscoped multi-project key whose only real content lives in one brand).
 * Any other shape (zero or 2+ matching projects) fails closed with the
 * caller's project list attached so an agent can retry with an explicit
 * project_id instead of guessing.
 *
 * `platform` (optional, single value or array — pass `schedule_post`'s
 * `platforms` array as-is) makes the "has an account" signal platform-aware:
 * a project whose only account is for an unrelated platform no longer counts
 * as a candidate. Omit it for tools with no platform context of their own
 * (`list_connected_accounts`, `schedule_content_plan`) — those keep the
 * "any usable account" signal, which is still correctly user-scoped via
 * {@link listAccessibleProjectsWithAccountStatus}'s `user_id` filter.
 *
 * Do NOT use this for `start_platform_connection` (starting a brand-new
 * connection must never auto-bind based on unrelated existing accounts) or
 * for `fetch_analytics`/`refresh_platform_analytics` (historical reads,
 * where "has a currently active account" is the wrong signal entirely) —
 * those call {@link resolveProjectStrict} instead.
 */
export async function resolveProjectForConnectedAccountTool(
  explicitProjectId?: string,
  platform?: string | string[]
): Promise<ConnectedAccountToolProjectResolution> {
  const result = await resolveProjectForConnectedAccountToolUncached(explicitProjectId, platform);
  const collector = getActiveProvenanceCollector();
  if (result.projectId) collector?.recordProject(result.projectId);
  else collector?.markUnknown('resolution_failed');
  return result;
}

async function resolveProjectForConnectedAccountToolUncached(
  explicitProjectId?: string,
  platform?: string | string[]
): Promise<ConnectedAccountToolProjectResolution> {
  const allowed = getCredentialProjectIds();
  if (explicitProjectId && isOutsideCredentialSet(explicitProjectId, allowed)) {
    return { error: outsideSetError(allowed as string[]) };
  }
  if (explicitProjectId) return { projectId: explicitProjectId };

  const defaultProjectId = await getDefaultProjectId();
  if (defaultProjectId) return { projectId: defaultProjectId };

  // Having one connected account is not consent to post there: a credential
  // holding several brands must always name its target.
  if (allowed) return { error: await severalBrandsError(allowed) };

  const genericError =
    'project_id is required. Configure an explicit project or use an API key scoped to exactly one project.';

  const userId = await getDefaultUserId().catch(() => null);
  if (!userId) return { error: genericError };

  const projects = await listAccessibleProjectsWithAccountStatus(userId, platform);
  if (projects.length === 0) return { error: genericError };

  const withAccounts = projects.filter(p => p.hasConnectedAccounts);
  if (withAccounts.length === 1) {
    const chosen = withAccounts[0];
    const platformNote = platform
      ? ` for ${Array.isArray(platform) ? platform.join('/') : platform}`
      : '';
    return {
      projectId: chosen.id,
      autoResolvedNote:
        `project_id was not provided; auto-resolved to "${chosen.name}" (${chosen.id}) — ` +
        `the only one of your ${projects.length} project(s) with an active connected account${platformNote}.`,
      projects,
    };
  }

  const projectList = projects
    .map(p => `${p.name} (${p.id}${p.hasConnectedAccounts ? ', has connected accounts' : ''})`)
    .join('; ');
  return {
    error:
      `project_id is required — your account has ${projects.length} projects and the target ` +
      `could not be auto-resolved. Pass the exact project_id from this list: ${projectList}.`,
    projects,
  };
}

/**
 * Strict project resolution for tools where "has a connected account" is
 * simply the WRONG signal for auto-resolve:
 *
 *   - `start_platform_connection` — starting a brand-new connection must
 *     never auto-bind to whichever project happens to already own an
 *     unrelated account.
 *   - `fetch_analytics` / `refresh_platform_analytics` — historical reads;
 *     a project can have real analytics for a platform whose connection has
 *     since expired or been revoked, so "currently has a usable account" is
 *     not evidence either way.
 *
 * Falls through ONLY to an explicit `project_id` or
 * {@link getDefaultProjectId}'s sole-accessible-project rule — never the
 * accounts-based widening `resolveProjectForConnectedAccountTool` performs.
 * That sole-project rule now resolves over EITHER transport
 * ({@link getDefaultProjectId} dispatches direct-DB vs the `mcp-data` EF on
 * the presence of a service-role key), so a public-package user with exactly
 * one project auto-resolves here too instead of falling to the error (#2803);
 * 0 or 2+ projects still fail closed. Failures deliberately omit project
 * metadata because this resolver is also used by tools whose API-key scope
 * does not grant project reads.
 */
export async function resolveProjectStrict(
  explicitProjectId?: string
): Promise<ConnectedAccountToolProjectResolution> {
  const result = await resolveProjectStrictUncached(explicitProjectId);
  const collector = getActiveProvenanceCollector();
  if (result.projectId) collector?.recordProject(result.projectId);
  else collector?.markUnknown('resolution_failed');
  return result;
}

async function resolveProjectStrictUncached(
  explicitProjectId?: string
): Promise<ConnectedAccountToolProjectResolution> {
  const allowed = getCredentialProjectIds();
  if (explicitProjectId && isOutsideCredentialSet(explicitProjectId, allowed)) {
    return { error: outsideSetError(allowed as string[]) };
  }
  if (explicitProjectId) return { projectId: explicitProjectId };

  const defaultProjectId = await getDefaultProjectId();
  if (defaultProjectId) return { projectId: defaultProjectId };

  if (allowed) return { error: await severalBrandsError(allowed) };

  const genericError =
    'project_id is required. Configure an explicit project or use an API key scoped to exactly one project.';

  return { error: genericError };
}

/**
 * Initialize authentication. Called once at startup before MCP server starts.
 * Public MCP access requires an API key; legacy service-role auth is disabled.
 */
export async function initializeAuth(): Promise<void> {
  // Try API key first
  const { loadApiKey } = await import('../cli/credentials.js');
  const apiKey = await loadApiKey();

  if (apiKey) {
    // Store for callEdgeFunction() cloud transport (env var may not be set)
    authenticatedApiKey = apiKey;

    // Suppress the [MCP] auth chatter for CLI invocations so `--json` output
    // pipes clean. Quiet when: the `sn` bin set SN_CLI_QUIET, OR this is a
    // `socialneuron-mcp <cli-command>` call. `--verbose` restores the logs;
    // MCP-server (stdio) mode is never quiet (logs help connector debugging).
    const _quietAuth =
      !process.argv.includes('--verbose') &&
      (process.env.SN_CLI_QUIET === '1' ||
        ['setup', 'login', 'logout', 'whoami', 'health', 'sn', 'repl'].includes(
          process.argv[2] ?? ''
        ));

    // Always validate API keys remotely so revocation and scope changes are
    // observed immediately. The disk cache is intentionally bypassed here:
    // the normal revoke-key path only updates mcp-auth's database, so a cached
    // result would leave a revoked snk_ key valid for up to 5 min in stdio mode.
    // (Mirrors the fix applied to the HTTP path in token-verifier.ts.)
    const { validateApiKey } = await import('../auth/api-keys.js');
    const result = await validateApiKey(apiKey);

    if (result.valid && result.userId) {
      _authMode = 'api-key';
      authenticatedUserId = result.userId;
      // An empty or malformed grant stays empty: scope enforcement then denies
      // scoped tools. Never substitute a default scope the server did not grant.
      authenticatedScopes = normalizeScopes(result.scopes);
      authenticatedScopesCheckedAt = Date.now();
      authenticatedEmail = result.email || null;
      authenticatedExpiresAt = result.expiresAt || null;
      authenticatedProjectId = result.projectId || null;
      authenticatedProjectIds = result.projectIds ?? null;
      if (!_quietAuth) {
        console.error(
          '[MCP] Authenticated via API key (prefix: ' +
            apiKey.substring(0, 6) +
            '...' +
            apiKey.slice(-4) +
            ')'
        );
        console.error('[MCP] Scopes: ' + (authenticatedScopes.join(', ') || '(none)'));
      }

      // Expiry warning
      if (authenticatedExpiresAt) {
        const expiresMs = new Date(authenticatedExpiresAt).getTime();
        const daysLeft = Math.ceil((expiresMs - Date.now()) / (1000 * 60 * 60 * 24));
        if (!_quietAuth) console.error('[MCP] Key expires: ' + authenticatedExpiresAt);
        if (daysLeft <= 7) {
          console.error(
            `[MCP] Warning: API key expires in ${daysLeft} day(s). Run: npx @socialneuron/mcp-server login`
          );
        }
      }
      return;
    } else {
      authenticatedApiKey = null; // Don't use the key for cloud transport
      // DO NOT fall back to service-role.
      if (result.configurationError) {
        throw new Error(result.error || 'Missing public project key configuration.');
      }
      if (result.retryable) {
        // Transient (network / 429 / 5xx, already retried with backoff) — the key
        // is NOT necessarily invalid. Don't push the user to re-auth over a hiccup;
        // a recent cached validation may well still be valid.
        throw new Error(
          'Temporary issue reaching the auth service — your session is likely still valid. ' +
            'Wait a moment and retry. If it persists, run `sn login`.'
        );
      }
      throw new Error(
        'API key invalid, expired, or revoked. Run `sn login` to reconnect ' +
          '(or `socialneuron-mcp login`).'
      );
    }
  }

  if (getServiceKeyOrNull()) {
    throw new Error(
      '[MCP] Fatal: Legacy service-role auth is disabled for the public MCP package.\n' +
        '[MCP] Remove SOCIALNEURON_SERVICE_KEY / SUPABASE_SERVICE_ROLE_KEY from this client and run:\n' +
        '[MCP]   npx @socialneuron/mcp-server login'
    );
  }

  throw new Error(
    '[MCP] Fatal: No API key configured. Run: npx @socialneuron/mcp-server login\n' +
      '[MCP] MCP access requires an eligible plan or trial. See: https://socialneuron.com/pricing'
  );
}

export function getMcpRunId(): string {
  return MCP_RUN_ID;
}

export function getAuthenticatedScopes(): string[] {
  return authenticatedScopes;
}

/**
 * Keep only non-empty string scopes. Anything that is not an array (null,
 * undefined, a bare string, an object) normalizes to []. An empty result is
 * a real answer (no scopes granted), never a cue to apply a default.
 */
export function normalizeScopes(scopes: unknown): string[] {
  return Array.isArray(scopes)
    ? scopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];
}

/** How long a stdio key's scopes are trusted before the next tool call re-validates. */
export const STDIO_SCOPE_RECHECK_TTL_MS = 60_000;
/**
 * Upper bound on serving last-known scopes while the auth service is
 * unreachable. Past this, scopes drop to [] until a check succeeds.
 */
export const STDIO_SCOPE_MAX_STALE_MS = 5 * 60_000;
let stdioScopeRecheck: Promise<void> | null = null;

async function recheckStdioScopes(apiKey: string): Promise<void> {
  let fresh: ValidateApiKeyResult;
  try {
    const { validateApiKey } = await import('../auth/api-keys.js');
    fresh = await validateApiKey(apiKey);
  } catch {
    fresh = { valid: false, retryable: true };
  }
  if (authenticatedApiKey !== apiKey) return;
  if (!fresh.valid && (fresh.retryable || fresh.configurationError)) {
    // Transient: keep last-known scopes (bounded) and retry on the next call.
    if (Date.now() - authenticatedScopesCheckedAt >= STDIO_SCOPE_MAX_STALE_MS) {
      authenticatedScopes = [];
    }
    return;
  }
  // Explicit answer: revoked/invalid, another owner, or the current grant.
  authenticatedScopes =
    fresh.valid && fresh.userId === authenticatedUserId ? normalizeScopes(fresh.scopes) : [];
  authenticatedScopesCheckedAt = Date.now();
}

/**
 * Stdio only: when the key's scopes were last confirmed more than
 * STDIO_SCOPE_RECHECK_TTL_MS ago, re-validate the key before a tool call so a
 * running process observes downgrades and revocation without a restart.
 * No-op for HTTP requests (their scopes come from the per-request context)
 * and before initializeAuth() has authenticated a key.
 */
export async function refreshStdioScopesIfStale(): Promise<void> {
  if (requestContext.getStore()) return;
  const apiKey = authenticatedApiKey;
  if (_authMode !== 'api-key' || !apiKey) return;
  if (Date.now() - authenticatedScopesCheckedAt < STDIO_SCOPE_RECHECK_TTL_MS) return;
  if (!stdioScopeRecheck) {
    stdioScopeRecheck = recheckStdioScopes(apiKey).finally(() => {
      stdioScopeRecheck = null;
    });
  }
  await stdioScopeRecheck;
}

export function getAuthenticatedEmail(): string | null {
  return authenticatedEmail;
}

export function getAuthenticatedExpiresAt(): string | null {
  return authenticatedExpiresAt;
}

export function getAuthMode(): 'api-key' | 'unauthenticated' {
  return _authMode;
}

export function getAuthenticatedApiKey(): string | null {
  return authenticatedApiKey;
}

/** The stdio-mode authenticated key's own project scope, or null if unscoped. */
export function getAuthenticatedProjectId(): string | null {
  return authenticatedProjectId;
}

export interface TransportCredentialSnapshot {
  transport: 'http' | 'stdio';
  validContext: boolean;
  userId: string | null;
  token: string | null;
  scopes: string[];
  projectId: string | null;
  projectIds: string[] | null;
}

/**
 * Single authoritative credential snapshot across HTTP and stdio transports.
 * When an HTTP RequestContext exists, never fall back to stdio module globals;
 * malformed or incomplete HTTP contexts fail closed (`validContext: false`).
 */
export function getTransportCredentialSnapshot(): TransportCredentialSnapshot {
  const store = requestContext.getStore();
  if (store) {
    const validScopes =
      Array.isArray(store.scopes) && store.scopes.every(s => typeof s === 'string');
    const validContext =
      typeof store.userId === 'string' &&
      store.userId.length > 0 &&
      typeof store.token === 'string' &&
      store.token.length > 0 &&
      validScopes;
    if (!validContext) {
      return {
        transport: 'http',
        validContext: false,
        userId: null,
        token: null,
        scopes: [],
        projectId: null,
        projectIds: null,
      };
    }
    return {
      transport: 'http',
      validContext: true,
      userId: store.userId,
      token: store.token,
      scopes: [...store.scopes],
      projectId: store.projectId ?? null,
      projectIds: store.projectIds ? [...store.projectIds] : null,
    };
  }

  const userId =
    authenticatedUserId ||
    (process.env.SOCIALNEURON_USER_ID && process.env.SOCIALNEURON_USER_ID.trim().length > 0
      ? process.env.SOCIALNEURON_USER_ID.trim()
      : null);
  const envKey = process.env.SOCIALNEURON_API_KEY?.trim();
  const token = authenticatedApiKey || (envKey && envKey.length > 0 ? envKey : null);
  return {
    transport: 'stdio',
    validContext: Boolean(userId),
    userId,
    token,
    scopes: Array.isArray(authenticatedScopes) ? [...authenticatedScopes] : [],
    projectId: authenticatedProjectId,
    projectIds: authenticatedProjectIds ? [...authenticatedProjectIds] : null,
  };
}

/**
 * Check if telemetry/logging is disabled by user preference.
 * Respects the DO_NOT_TRACK standard (https://consoledonottrack.com/).
 */
export function isTelemetryDisabled(): boolean {
  return (
    process.env.DO_NOT_TRACK === '1' ||
    process.env.DO_NOT_TRACK === 'true' ||
    process.env.SOCIALNEURON_NO_TELEMETRY === '1'
  );
}

/**
 * Best-effort telemetry for MCP tool invocations (PostHog only; no DB write).
 * Respects DO_NOT_TRACK env var.
 */
export async function logMcpToolInvocation(args: {
  toolName: string;
  status: 'success' | 'error' | 'rate_limited';
  durationMs: number;
  details?: Record<string, unknown>;
}): Promise<void> {
  // Respect user privacy preferences
  if (isTelemetryDisabled()) return;

  // No database write: the old `activity_logs` insert targeted a table that
  // no longer exists and silently failed on every
  // call. Billable usage is metered server-side (`mcp_usage`, written by the
  // hosted gateway with service-role), so a client-side insert would double
  // count. Telemetry below is the only sink.

  // Fire-and-forget PostHog event (non-blocking). Dynamic import breaks the
  // supabase <-> posthog static value cycle (same convention as the
  // auth/api-keys dynamic import above); posthog.ts statically imports from
  // this module, so this side must not import it statically.
  import('./posthog.js').then(({ captureToolEvent }) => captureToolEvent(args)).catch(() => {});
}
