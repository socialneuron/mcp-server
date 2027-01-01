import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import type { ValidateApiKeyResult } from '../auth/api-keys.js';

// #3839 — this file was order-dependent under `--sequence.shuffle`. Two
// independent mock-registry races caused it; both are closed below.
//
// (1) The module under test is mocked globally by test-setup.ts (as
//     './lib/supabase.js'). A plain `await import('./supabase.js')` resolves
//     through the mock registry, so it raced that hoisted `vi.mock` against
//     this file's hoisted `vi.unmock` for the same resolved path. Every
//     dynamic import of the module under test therefore goes through
//     `vi.importActual`, which loads it by a registry-bypassing URL.
//
// (2) Necessary but not sufficient. The dependency doubles below used to be
//     installed per case with `vi.doMock` and released with `vi.doUnmock`.
//     Both mutate one registry through one unordered async queue, so a
//     `doUnmock` issued by a case's cleanup could settle AFTER the next case's
//     `doMock` and delete it. The real `../auth/api-keys.js` then loaded — it
//     statically imports this very module and performs a live `fetch` with
//     retry/backoff — so the case failed on the transient-auth path, and the
//     in-flight retries outlived it and corrupted a later `vi.resetModules()`
//     into `TypeError: <accessor> is not a function`. The doubles are
//     therefore hoisted `vi.mock` factories, written to the registry once
//     before the first import; no case mutates the registry.
//
// Repro recipe for the pre-fix behaviour, kept so a regression is one command
// away (both modes were reproducible on exact-locked Vitest 4.1.11):
//   npx vitest run src/lib/supabase.test.ts --sequence.shuffle --sequence.seed=N
//     N in {2, 11, 50, 91, 98, 102} — the doMock/doUnmock race
//   npx vitest run --sequence.shuffle
//     whole suite — the accessor TypeErrors
vi.unmock('./supabase.js');
vi.unmock('../lib/supabase.js');

// Doubles for the modules initializeAuth() pulls in via call-time dynamic
// imports. Hoisted so the registry is written once, before the first import,
// and never rewritten mid-run.
const authDoubles = vi.hoisted(() => ({
  validateApiKey: vi.fn(async (_apiKey: string): Promise<ValidateApiKeyResult> => ({
    valid: false,
    error: 'validateApiKey double not configured by this test',
    retryable: false,
  })),
  loadApiKey: vi.fn(async (): Promise<string | null> => null),
  saveApiKey: vi.fn(async (_apiKey: string): Promise<void> => {}),
  saveSupabaseUrl: vi.fn(async (_url: string): Promise<void> => {}),
  deleteApiKey: vi.fn(async (): Promise<void> => {}),
  promptAnswer: { value: '' },
  readValidationCache: vi.fn((_apiKey: string): ValidateApiKeyResult | null => null),
  writeValidationCache: vi.fn((_apiKey: string, _result: ValidateApiKeyResult): void => {}),
  clearValidationCache: vi.fn((): void => {}),
}));

vi.mock('../auth/api-keys.js', () => ({ validateApiKey: authDoubles.validateApiKey }));
vi.mock('../cli/credentials.js', () => ({
  loadApiKey: authDoubles.loadApiKey,
  saveApiKey: authDoubles.saveApiKey,
  saveSupabaseUrl: authDoubles.saveSupabaseUrl,
  deleteApiKey: authDoubles.deleteApiKey,
}));
// logMcpToolInvocation fires a dynamic import of ./posthog.js without
// awaiting it, and posthog.js imports ./supabase.js. Left real, that import
// can still be evaluating supabase.js after vi.resetModules() when the next
// case calls into it ("Cannot access ... before initialization").
vi.mock('./posthog.js', () => ({
  MCP_EVENT_SENTINEL: 'server:mcp-counter',
  initPostHog: vi.fn(),
  captureToolEvent: vi.fn(async () => {}),
  shutdownPostHog: vi.fn(async () => {}),
}));
// The CLI paste login reads one line through readline; answer it from the doubles.
vi.mock('node:readline', () => ({
  createInterface: () => ({
    once: () => {},
    question: (_q: string, cb: (answer: string) => void) => cb(authDoubles.promptAnswer.value),
    close: () => {},
  }),
}));
vi.mock('./validation-cache.js', () => ({
  readValidationCache: authDoubles.readValidationCache,
  writeValidationCache: authDoubles.writeValidationCache,
  clearValidationCache: authDoubles.clearValidationCache,
}));

// Mock createClient for the real supabase module
vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: { id: 'project-db' }, error: null }),
      insert: vi.fn().mockResolvedValue({ data: null, error: null }),
    })),
  })),
}));

/** The module keeps its client and auth state, so each case resets the module registry. */
describe('supabase module', () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    // Set env vars that the module reads at load time
    process.env.SOCIALNEURON_SUPABASE_URL = 'https://test.supabase.co';
    process.env.SOCIALNEURON_SERVICE_KEY = 'test-service-key';
    process.env.SOCIALNEURON_USER_ID = 'test-user-id';
    process.env.SOCIALNEURON_PROJECT_ID = 'test-project-id';
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    // Return the hoisted doubles to their defaults so a later shuffled case
    // cannot inherit another key's project scope. Never `vi.doUnmock` them —
    // releasing a mock is an async registry write that can land inside the
    // next case (see the #3839 note at the top of this file).
    authDoubles.validateApiKey.mockReset();
    authDoubles.loadApiKey.mockReset();
    authDoubles.readValidationCache.mockReset();
    authDoubles.writeValidationCache.mockReset();
    authDoubles.clearValidationCache.mockReset();
    vi.clearAllMocks();
    vi.resetModules();
  });

  // We import once — module-level constants are captured at this point
  // These tests verify runtime behavior of the module functions.

  describe('getSupabaseUrl', () => {
    it('returns URL when SOCIALNEURON_SUPABASE_URL is set', async () => {
      const { getSupabaseUrl } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      const url = getSupabaseUrl();
      expect(url).toContain('supabase.co');
    });
  });

  describe('getVerifiedScannerUserId', () => {
    const own = 'aaaaaaaa-bbbb-4ccc-8ddd-a1234567890b';
    it('ignores user-id environment fallback', async () => {
      process.env.SOCIALNEURON_USER_ID = own;
      process.env.MCP_TRANSPORT = 'stdio';
      const module = await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      expect(module.getVerifiedScannerUserId()).toBeUndefined();
    });
    it('accepts only validated stdio state and never leaks it into HTTP or invalid ALS', async () => {
      authDoubles.loadApiKey.mockResolvedValue('snk_synthetic_test_key');
      authDoubles.validateApiKey.mockResolvedValue({
        valid: true,
        userId: own,
        scopes: ['mcp:read'],
      });
      process.env.MCP_TRANSPORT = 'stdio';
      process.env.SN_CLI_QUIET = '1';
      const module = await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      await module.initializeAuth();
      expect(module.getVerifiedScannerUserId()).toBe(own);
      process.env.MCP_TRANSPORT = 'http';
      expect(module.getVerifiedScannerUserId()).toBeUndefined();
      const { requestContext } = await import('./request-context.js');
      const store = {
        userId: own,
        scopes: ['mcp:read'],
        token: 'synthetic-validated-token',
        creditsUsed: 0,
        assetsGenerated: 0,
        projectId: null,
      };
      expect(requestContext.run(store, () => module.getVerifiedScannerUserId())).toBe(own);
      process.env.MCP_TRANSPORT = 'stdio';
      expect(
        requestContext.run({ ...store, token: '' }, () => module.getVerifiedScannerUserId())
      ).toBeUndefined();
      for (const token of [undefined, null, 0, false, true, 42, {}]) {
        expect(
          requestContext.run({ ...store, token: token as unknown as string }, () =>
            module.getVerifiedScannerUserId()
          )
        ).toBeUndefined();
      }
      expect(
        requestContext.run({ ...store, userId: 'not-a-uuid' }, () =>
          module.getVerifiedScannerUserId()
        )
      ).toBeUndefined();
    });
  });

  describe('getDefaultUserId', () => {
    it('returns user ID from env', async () => {
      const { getDefaultUserId } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      const userId = await getDefaultUserId();
      expect(typeof userId).toBe('string');
      expect(userId.length).toBeGreaterThan(0);
    });

    it('returns consistent value on repeated calls (caching)', async () => {
      const { getDefaultUserId } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      const first = await getDefaultUserId();
      const second = await getDefaultUserId();
      expect(first).toBe(second);
    });
  });

  describe('getDefaultProjectId', () => {
    it('returns a project ID', async () => {
      const { getDefaultProjectId } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      const projectId = await getDefaultProjectId();
      expect(typeof projectId).toBe('string');
    });

    it('returns consistent value on repeated calls (caching)', async () => {
      const { getDefaultProjectId } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      const first = await getDefaultProjectId();
      const second = await getDefaultProjectId();
      expect(first).toBe(second);
    });
  });

  describe('getSupabaseClient', () => {
    it('returns a client with from() method', async () => {
      const { getSupabaseClient } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      const client = getSupabaseClient();
      expect(client).toBeDefined();
      expect(typeof client.from).toBe('function');
    });

    it('returns singleton (same reference)', async () => {
      const { getSupabaseClient } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      const a = getSupabaseClient();
      const b = getSupabaseClient();
      expect(a).toBe(b);
    });
  });

  describe('getServiceKey', () => {
    it('returns the service key when set', async () => {
      const { getServiceKey } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      const key = getServiceKey();
      expect(typeof key).toBe('string');
      expect(key.length).toBeGreaterThan(0);
    });
  });

  describe('isTelemetryDisabled', () => {
    it('returns true when DO_NOT_TRACK=1', async () => {
      process.env.DO_NOT_TRACK = '1';
      const { isTelemetryDisabled } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      expect(isTelemetryDisabled()).toBe(true);
    });

    it('returns true when DO_NOT_TRACK=true', async () => {
      process.env.DO_NOT_TRACK = 'true';
      const { isTelemetryDisabled } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      expect(isTelemetryDisabled()).toBe(true);
    });

    it('returns true when SOCIALNEURON_NO_TELEMETRY=1', async () => {
      process.env.SOCIALNEURON_NO_TELEMETRY = '1';
      const { isTelemetryDisabled } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      expect(isTelemetryDisabled()).toBe(true);
    });

    it('returns false when no opt-out env vars set', async () => {
      delete process.env.DO_NOT_TRACK;
      delete process.env.SOCIALNEURON_NO_TELEMETRY;
      const { isTelemetryDisabled } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      expect(isTelemetryDisabled()).toBe(false);
    });
  });

  describe('logMcpToolInvocation', () => {
    it('does not throw on success', async () => {
      const { logMcpToolInvocation } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      await expect(
        logMcpToolInvocation({ toolName: 'test', status: 'success', durationMs: 100 })
      ).resolves.not.toThrow();
    });

    it('respects DO_NOT_TRACK (returns immediately)', async () => {
      process.env.DO_NOT_TRACK = '1';
      const { logMcpToolInvocation } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      await expect(
        logMcpToolInvocation({ toolName: 'test', status: 'success', durationMs: 50 })
      ).resolves.not.toThrow();
    });

    it('does not write to the nonexistent activity_logs table (#4216)', async () => {
      delete process.env.DO_NOT_TRACK;
      delete process.env.SOCIALNEURON_NO_TELEMETRY;
      const { createClient } = await import('@supabase/supabase-js');
      const { logMcpToolInvocation, getSupabaseClient } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      // Create the client first so the spy below is not vacuous.
      getSupabaseClient();
      await logMcpToolInvocation({ toolName: 'test', status: 'success', durationMs: 5 });
      const tables = vi
        .mocked(createClient)
        .mock.results.flatMap(r =>
          (r.value as { from: ReturnType<typeof vi.fn> }).from.mock.calls.map(c => c[0])
        );
      expect(vi.mocked(createClient)).toHaveBeenCalled();
      expect(tables).not.toContain('activity_logs');
    });

    it('never throws even on insert failure', async () => {
      const { logMcpToolInvocation } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      await expect(
        logMcpToolInvocation({
          toolName: 'failing',
          status: 'error',
          durationMs: 0,
          details: { error: 'test' },
        })
      ).resolves.not.toThrow();
    });
  });

  describe('getMcpRunId', () => {
    // These two cases were the first to surface the file-wide fragility
    // documented in the top-of-file comment (#3839) — `importActual` here
    // predates that fix and is kept for its own sake, now consistent with
    // every other case in the file.
    it('returns a UUID v4 string', async () => {
      const { getMcpRunId } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      const runId = getMcpRunId();
      expect(runId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });

    it('returns same value across calls (stable per process)', async () => {
      const { getMcpRunId } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      expect(getMcpRunId()).toBe(getMcpRunId());
    });
  });

  describe('getAuthenticatedScopes', () => {
    it('returns an array of strings', async () => {
      const { getAuthenticatedScopes } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      const scopes = getAuthenticatedScopes();
      expect(Array.isArray(scopes)).toBe(true);
    });
  });

  describe('getAuthMode', () => {
    it('defaults to unauthenticated before initializeAuth', async () => {
      const { getAuthMode } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      expect(getAuthMode()).toBe('unauthenticated');
    });
  });

  describe('initializeAuth disk-cache bypass (stdio revocation fix)', () => {
    // Regression guard: initializeAuth() must NOT read from the disk validation cache.
    // A revoked snk_ key must be rejected immediately; serving a stale cached result
    // would leave it valid for up to 5 min (the hole closed by this PR).

    it('always calls validateApiKey remotely even when disk cache would be warm', async () => {
      const { validateApiKey, readValidationCache, loadApiKey } = authDoubles;
      validateApiKey.mockResolvedValue({
        valid: true,
        userId: 'user-revoke-test',
        scopes: ['mcp:full'],
      });

      // Return a "warm" cache hit to prove initializeAuth ignores it.
      readValidationCache.mockReturnValue({
        valid: true,
        userId: 'user-stale-cached',
        scopes: ['mcp:full'],
      });
      loadApiKey.mockResolvedValue('snk_live_testkey123');

      // supabase.ts captures auth state at module scope — reset so this case
      // reads a module that has never authenticated.
      vi.resetModules();
      const { initializeAuth } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');

      await initializeAuth();

      // The remote validator MUST have been called exactly once.
      expect(validateApiKey).toHaveBeenCalledTimes(1);
      expect(validateApiKey).toHaveBeenCalledWith('snk_live_testkey123');

      // The disk cache MUST NOT have been consulted.
      expect(readValidationCache).not.toHaveBeenCalled();
    });

    it('reports missing public configuration without telling the user to login again', async () => {
      authDoubles.loadApiKey.mockResolvedValue('snk_config_fixture');
      authDoubles.validateApiKey.mockResolvedValue({
        valid: false,
        retryable: false,
        configurationError: true,
        error: 'Missing public project key. Set SUPABASE_PUBLISHABLE_KEY.',
      });
      const { initializeAuth } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      await expect(initializeAuth()).rejects.toThrow(
        'Missing public project key. Set SUPABASE_PUBLISHABLE_KEY.'
      );
    });

    it('rejects a revoked key immediately without serving a cached result', async () => {
      const { validateApiKey, readValidationCache, loadApiKey } = authDoubles;
      validateApiKey.mockResolvedValue({
        valid: false,
        error: 'Key has been revoked',
        retryable: false,
      });
      readValidationCache.mockReturnValue({
        valid: true,
        userId: 'user-stale',
        scopes: ['mcp:full'],
      });
      loadApiKey.mockResolvedValue('snk_live_revokedkey');

      vi.resetModules();
      const { initializeAuth } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');

      await expect(initializeAuth()).rejects.toThrow(/invalid|expired|revoked/i);

      // Remote check was called; disk cache was not served.
      expect(validateApiKey).toHaveBeenCalledTimes(1);
      expect(readValidationCache).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Project-scope fix (v1.8.0): a
  // project-scoped API key calling a tool with no project_id argument of its
  // own (e.g. get_credit_balance) previously fell through to
  // getDefaultProjectId()'s "most recently created project" DB lookup, which
  // can legitimately disagree with the key's own scope on a multi-project
  // account — producing a false PROJECT_SCOPE_MISMATCH at mcp-gateway.
  // mcp-auth's validate-key-public response already resolves the key's own
  // project scope server-side; initializeAuth() must capture it and
  // getDefaultProjectId() must prefer it over the DB guess.
  // ---------------------------------------------------------------------------
  describe('authenticated key project scope (stdio mode)', () => {
    it('getDefaultProjectId() returns the validated key own scope, never the DB guess', async () => {
      authDoubles.validateApiKey.mockResolvedValue({
        valid: true,
        userId: 'user-scoped',
        scopes: ['mcp:read'],
        projectId: 'proj-key-own-scope',
      });
      authDoubles.loadApiKey.mockResolvedValue('snk_live_scopedkey');

      vi.resetModules();
      const { initializeAuth, getAuthenticatedProjectId, getDefaultProjectId } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');

      await initializeAuth();

      expect(getAuthenticatedProjectId()).toBe('proj-key-own-scope');
      // Must win over SOCIALNEURON_PROJECT_ID env and the DB "most recent
      // project" lookup (this describe block's beforeEach sets
      // SOCIALNEURON_PROJECT_ID='test-project-id', and the mocked Supabase
      // client would otherwise resolve 'project-db').
      await expect(getDefaultProjectId()).resolves.toBe('proj-key-own-scope');
    });

    it('getAuthenticatedProjectId() is null for an unscoped key', async () => {
      authDoubles.validateApiKey.mockResolvedValue({
        valid: true,
        userId: 'user-unscoped',
        scopes: ['mcp:read'],
        // no projectId — a normal, first-class unscoped key
      });
      authDoubles.loadApiKey.mockResolvedValue('snk_live_unscopedkey');

      vi.resetModules();
      const { initializeAuth, getAuthenticatedProjectId } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');

      await initializeAuth();

      expect(getAuthenticatedProjectId()).toBeNull();
    });
  });

  describe('getDefaultProjectId() HTTP-mode request context precedence', () => {
    it('never selects a process project without an HTTP request context', async () => {
      vi.resetModules();
      process.env.MCP_TRANSPORT = 'http';
      const api = await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
      expect(await api.getDefaultProjectId()).toBeNull();
    });

    it.each([false, true])(
      'does not reuse process defaults in HTTP after switching brands (authenticated=%s)',
      async authenticated => {
        vi.resetModules();
        const { requestContext } = await import('./request-context.js');
        const api = await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
        if (authenticated) {
          authDoubles.loadApiKey.mockResolvedValue('fixture');
          authDoubles.validateApiKey.mockResolvedValue({
            valid: true,
            userId: 'stdio',
            scopes: ['mcp:read'],
            projectId: 'project-A',
          });
          await api.initializeAuth();
        }
        const context = {
          userId: 'http',
          token: 'fixture',
          scopes: ['mcp:read'],
          creditsUsed: 0,
          assetsGenerated: 0,
          projectId: null,
        };
        await requestContext.run(context, async () => {
          expect(await api.resolveProjectStrict('project-B')).toEqual({ projectId: 'project-B' });
          expect(await api.getDefaultProjectId()).toBeNull();
          expect(await api.resolveProjectStrict()).toMatchObject({
            error: expect.stringContaining('project_id is required'),
          });
        });
        expect(
          await requestContext.run(
            { ...context, projectIds: ['project-A', 'project-B'] },
            api.getDefaultProjectId
          )
        ).toBeNull();
        expect(
          await requestContext.run(
            { ...context, projectIds: ['project-B'] },
            api.getDefaultProjectId
          )
        ).toBe('project-B');
        expect(await api.getDefaultProjectId()).toBe(
          authenticated ? 'project-A' : 'test-project-id'
        );
      }
    );

    it('prefers the per-request project scope over the module-level authenticated one', async () => {
      vi.resetModules();
      const { requestContext } = await import('./request-context.js');
      const { getDefaultProjectId } =
        await vi.importActual<typeof import('./supabase.js')>('./supabase.js');

      const result = await requestContext.run(
        {
          userId: 'user-http',
          scopes: ['mcp:read'],
          token: 'snk_live_httpkey',
          creditsUsed: 0,
          assetsGenerated: 0,
          projectId: 'proj-from-request-context',
        },
        () => getDefaultProjectId()
      );

      expect(result).toBe('proj-from-request-context');
    });
  });
});

describe('public key is bound to the resolved project', () => {
  const keyAliases = [
    'SUPABASE_PUBLISHABLE_KEY',
    'SOCIALNEURON_PUBLISHABLE_KEY',
    'VITE_SUPABASE_PUBLISHABLE_KEY',
    'SUPABASE_ANON_KEY',
    'SOCIALNEURON_ANON_KEY',
    'VITE_SUPABASE_ANON_KEY',
  ];
  const urlAliases = [
    'SOCIALNEURON_SUPABASE_URL',
    'SUPABASE_URL',
    'SOCIALNEURON_CLOUD_SUPABASE_URL',
  ];
  beforeEach(() => {
    for (const name of [...keyAliases, ...urlAliases, 'MCP_TRANSPORT']) vi.stubEnv(name, '');
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });
  it('keeps default-cloud zero-config', async () => {
    const m = await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
    expect(m.getSupabaseUrl()).toBe(m.CLOUD_SUPABASE_URL);
    expect(m.getSupabasePublicKey()).toBe(m.CLOUD_SUPABASE_PUBLISHABLE_KEY);
  });
  it.each(urlAliases)('does not inherit cloud key for custom %s', async name => {
    if (name === 'SUPABASE_URL') vi.stubEnv('MCP_TRANSPORT', 'http');
    vi.stubEnv(name, 'https://custom-project.supabase.co');
    const m = await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
    expect(m.getSupabaseUrl()).toBe('https://custom-project.supabase.co');
    expect(m.getSupabasePublicKey()).toBe('');
  });
  it.each(keyAliases)('keeps explicit custom-project key from %s', async name => {
    vi.stubEnv('SOCIALNEURON_SUPABASE_URL', 'https://custom-project.supabase.co');
    vi.stubEnv(
      name,
      name.includes('PUBLISHABLE') ? 'sb_publishable_custom_fixture' : 'legacy-custom-fixture'
    );
    const m = await vi.importActual<typeof import('./supabase.js')>('./supabase.js');
    expect(m.getSupabasePublicKey()).toBe(process.env[name]);
  });

  const load = () => vi.importActual<typeof import('./supabase.js')>('./supabase.js');

  it.each(['', 'stdio'])('ignores the shared names in the installed package (%j)', async mode => {
    vi.stubEnv('MCP_TRANSPORT', mode);
    vi.stubEnv('SUPABASE_URL', 'https://another-project.supabase.co');
    vi.stubEnv('SUPABASE_ANON_KEY', 'another-project-key');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'another-project-service-key');
    vi.stubEnv('SOCIALNEURON_SERVICE_KEY', '');
    const told = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const m = await load();
    expect(m.getSupabaseUrl()).toBe(m.CLOUD_SUPABASE_URL);
    expect(m.getSupabasePublicKey()).toBe(m.CLOUD_SUPABASE_PUBLISHABLE_KEY);
    expect(() => m.getServiceKey()).toThrow('Missing service key');
    expect(told).toHaveBeenCalledTimes(1);
    expect(told.mock.calls[0][0]).toContain('set SOCIALNEURON_SUPABASE_URL');
    expect(told.mock.calls[0][0]).not.toContain('another-project');
    told.mockRestore();
  });

  it('keeps every shared name for the HTTP server', async () => {
    vi.stubEnv('MCP_TRANSPORT', 'http');
    vi.stubEnv('SUPABASE_URL', 'http://supabase.internal:8000');
    vi.stubEnv('SUPABASE_ANON_KEY', 'server-key');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'server-service-key');
    vi.stubEnv('SOCIALNEURON_SERVICE_KEY', '');
    const m = await load();
    expect(m.getSupabaseUrl()).toBe('http://supabase.internal:8000');
    expect(m.getSupabasePublicKey()).toBe('server-key');
    expect(m.getServiceKey()).toBe('server-service-key');
  });

  it.each(['http://example.com', 'http://localhost.example.com', 'ftp://localhost', 'nonsense'])(
    'refuses %s as the address, without repeating it',
    async value => {
      vi.stubEnv('SOCIALNEURON_SUPABASE_URL', value);
      const m = await load();
      expect(() => m.getSupabaseUrl()).toThrow(/^SOCIALNEURON_SUPABASE_URL must be an https:/);
    }
  );

  it.each(['http://localhost:54321', 'http://127.0.0.1:54321', 'http://[::1]:54321'])(
    'allows %s for local development',
    async value => {
      vi.stubEnv('SOCIALNEURON_SUPABASE_URL', value);
      expect((await load()).getSupabaseUrl()).toBe(value);
    }
  );
});

// ---------------------------------------------------------------------------
// Stdio scope grants: an empty or malformed grant stays empty, and a running
// process re-validates its key so a downgrade or revocation applies without
// a restart.
// ---------------------------------------------------------------------------
describe('stdio scope grant', () => {
  const OWNER = 'user-stdio-owner';
  const KEY = 'snk_live_stdio_fixture';

  type Handler = (...args: unknown[]) => Promise<any>;

  async function bootStdio(scopes: unknown) {
    authDoubles.loadApiKey.mockResolvedValue(KEY);
    authDoubles.validateApiKey.mockResolvedValue({
      valid: true,
      userId: OWNER,
      scopes: scopes as string[],
    });
    vi.resetModules();
    const supabase = await import('./supabase.js');
    const { applyScopeEnforcement } = await import('./register-tools.js');
    const { requestContext } = await import('./request-context.js');
    await supabase.initializeAuth();

    const handlers = new Map<string, Handler>();
    const server = {
      tool: vi.fn((name: string, _schema: unknown, handler: Handler) => {
        handlers.set(name, handler);
      }),
    };
    applyScopeEnforcement(server as never, supabase.getAuthenticatedScopes);
    server.tool('fetch_trends', {}, async () => ({ content: [{ type: 'text', text: 'trends' }] }));
    server.tool('get_account_status', {}, async () => ({
      content: [{ type: 'text', text: 'status' }],
    }));
    return {
      supabase,
      requestContext,
      call: (name: string) => handlers.get(name)!(),
    };
  }

  function deniedScope(result: any): unknown {
    expect(result).toMatchObject({ isError: true });
    return JSON.parse(result.content[0].text);
  }

  beforeEach(() => {
    process.env.SN_CLI_QUIET = '1';
    process.env.SOCIALNEURON_SUPABASE_URL = 'https://test.supabase.co';
    delete process.env.SOCIALNEURON_SERVICE_KEY;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    authDoubles.validateApiKey.mockReset();
    authDoubles.loadApiKey.mockReset();
    authDoubles.saveApiKey.mockReset();
    delete process.env.SN_CLI_QUIET;
    vi.resetModules();
  });

  it.each([
    [null, []],
    [undefined, []],
    ['mcp:read', []],
    [{ 0: 'mcp:read' }, []],
    [[123, ''], []],
    [['  ', 'mcp:read', 7, null], ['mcp:read']],
  ])('normalizeScopes(%j) -> %j', async (input, expected) => {
    const { normalizeScopes } = await import('./supabase.js');
    expect(normalizeScopes(input)).toEqual(expected);
  });

  it.each([[[]], [null], [undefined], ['mcp:read'], [[123, '']]])(
    'initializeAuth keeps grant %j empty instead of fabricating mcp:read',
    async scopes => {
      const { supabase } = await bootStdio(scopes);
      expect(supabase.getAuthenticatedScopes()).toEqual([]);
    }
  );

  it('an empty grant denies mcp:read tools at dispatch while the exempt readiness tool runs', async () => {
    const { call } = await bootStdio([]);
    const denial = deniedScope(await call('fetch_trends'));
    expect(denial).toMatchObject({ required_scope: 'mcp:read', available_scopes: [] });
    expect(await call('get_account_status')).toEqual({
      content: [{ type: 'text', text: 'status' }],
    });
  });

  it('within the TTL a call uses the start-up scopes without re-validating', async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const { call } = await bootStdio(['mcp:read']);
    now.mockReturnValue(start + 59_000);
    expect(await call('fetch_trends')).toEqual({ content: [{ type: 'text', text: 'trends' }] });
    expect(authDoubles.validateApiKey).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an empty grant', { valid: true, userId: OWNER, scopes: [] }],
    ['a malformed grant', { valid: true, userId: OWNER, scopes: 'mcp:read' }],
    ['revocation', { valid: false, retryable: false, error: 'revoked' }],
    ['another owner', { valid: true, userId: 'someone-else', scopes: ['mcp:read'] }],
  ])('after the TTL, %s drops scopes on the next dispatch', async (_label, fresh) => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const { call, supabase } = await bootStdio(['mcp:read']);
    authDoubles.validateApiKey.mockResolvedValue(fresh as ValidateApiKeyResult);
    now.mockReturnValue(start + 60_001);

    const denial = deniedScope(await call('fetch_trends'));
    expect(denial).toMatchObject({ required_scope: 'mcp:read', available_scopes: [] });
    expect(authDoubles.validateApiKey).toHaveBeenCalledTimes(2);
    expect(authDoubles.validateApiKey).toHaveBeenLastCalledWith(KEY);
    expect(supabase.getAuthenticatedScopes()).toEqual([]);
    // The readiness tool still answers so the user can see why.
    expect(await call('get_account_status')).toEqual({
      content: [{ type: 'text', text: 'status' }],
    });
  });

  it('a grant restored after a downgrade is picked up at the next re-check', async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const { call } = await bootStdio(['mcp:read']);
    authDoubles.validateApiKey.mockResolvedValue({ valid: true, userId: OWNER, scopes: [] });
    now.mockReturnValue(start + 60_001);
    deniedScope(await call('fetch_trends'));
    authDoubles.validateApiKey.mockResolvedValue({
      valid: true,
      userId: OWNER,
      scopes: ['mcp:read'],
    });
    now.mockReturnValue(start + 120_002);
    expect(await call('fetch_trends')).toEqual({ content: [{ type: 'text', text: 'trends' }] });
  });

  it('a transient auth outage keeps last-known scopes, retries each call, and expires after the stale bound', async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const { call, supabase } = await bootStdio(['mcp:read']);
    authDoubles.validateApiKey.mockResolvedValue({ valid: false, retryable: true });

    now.mockReturnValue(start + 60_001);
    expect(await call('fetch_trends')).toEqual({ content: [{ type: 'text', text: 'trends' }] });
    now.mockReturnValue(start + 60_002);
    expect(await call('fetch_trends')).toEqual({ content: [{ type: 'text', text: 'trends' }] });
    expect(authDoubles.validateApiKey).toHaveBeenCalledTimes(3);

    now.mockReturnValue(start + supabase.STDIO_SCOPE_MAX_STALE_MS);
    deniedScope(await call('fetch_trends'));
  });

  it('concurrent calls after the TTL share one re-validation', async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const { call } = await bootStdio(['mcp:read']);
    authDoubles.validateApiKey.mockResolvedValue({ valid: true, userId: OWNER, scopes: [] });
    now.mockReturnValue(start + 60_001);
    const results = await Promise.all([call('fetch_trends'), call('fetch_trends')]);
    results.forEach(deniedScope);
    expect(authDoubles.validateApiKey).toHaveBeenCalledTimes(2);
  });

  it('never re-validates inside an HTTP request context', async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const { supabase, requestContext } = await bootStdio(['mcp:read']);
    now.mockReturnValue(start + 600_000);
    await requestContext.run(
      {
        userId: 'user-http',
        scopes: ['mcp:read'],
        token: 'tok',
        creditsUsed: 0,
        assetsGenerated: 0,
      },
      () => supabase.refreshStdioScopesIfStale()
    );
    expect(authDoubles.validateApiKey).toHaveBeenCalledTimes(1);
  });

  describe('CLI scope display', () => {
    let stderr: string[];
    let stdout: string[];
    beforeEach(() => {
      stderr = [];
      stdout = [];
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        stderr.push(args.join(' '));
      });
      vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
        stdout.push(String(chunk));
        return true;
      }) as never);
      vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`exit ${code}`);
      }) as never);
    });

    const EMPTY_GRANTS: unknown[] = [[], undefined, null, 'mcp:read', [42, '']];

    it.each(EMPTY_GRANTS.map(g => [g]))('whoami shows (none) for grant %j', async scopes => {
      authDoubles.loadApiKey.mockResolvedValue(KEY);
      authDoubles.validateApiKey.mockResolvedValue({
        valid: true,
        userId: OWNER,
        scopes: scopes as string[],
      });
      const { runWhoami } = await import('../cli/commands.js');
      await runWhoami();
      const line = stderr.find(l => l.includes('Scopes:'));
      expect(line).toMatch(/Scopes:\s+\(none\)$/);
      expect(stderr.join('\n')).not.toContain('mcp:full');
    });

    it.each(EMPTY_GRANTS.map(g => [g]))('whoami --json reports [] for grant %j', async scopes => {
      authDoubles.loadApiKey.mockResolvedValue(KEY);
      authDoubles.validateApiKey.mockResolvedValue({
        valid: true,
        userId: OWNER,
        scopes: scopes as string[],
      });
      const { runWhoami } = await import('../cli/commands.js');
      await runWhoami({ json: true });
      expect(JSON.parse(stdout.join('')).scopes).toEqual([]);
    });

    it('whoami still lists a real grant', async () => {
      authDoubles.loadApiKey.mockResolvedValue(KEY);
      authDoubles.validateApiKey.mockResolvedValue({
        valid: true,
        userId: OWNER,
        scopes: ['mcp:read', 'mcp:write'],
      });
      const { runWhoami } = await import('../cli/commands.js');
      await runWhoami();
      expect(stderr.find(l => l.includes('Scopes:'))).toMatch(/Scopes:\s+mcp:read, mcp:write$/);
    });

    it.each(EMPTY_GRANTS.map(g => [g]))('paste login shows (none) for grant %j', async scopes => {
      authDoubles.promptAnswer.value = KEY;
      authDoubles.validateApiKey.mockResolvedValue({
        valid: true,
        userId: OWNER,
        scopes: scopes as string[],
      });
      const { runLogin } = await import('../cli/commands.js');
      await runLogin('paste');
      expect(authDoubles.saveApiKey).toHaveBeenCalledWith(KEY);
      expect(stderr.find(l => l.includes('Scopes:'))).toMatch(/Scopes: \(none\)$/);
      expect(stderr.join('\n')).not.toContain('mcp:full');
    });
  });
});
