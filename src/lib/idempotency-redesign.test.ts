import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('./supabase.js');
vi.unmock('./edge-function.js');

const { loadApiKeyMock } = vi.hoisted(() => ({
  loadApiKeyMock: vi.fn<() => Promise<string | null>>(async () => null),
}));

vi.mock('../cli/credentials.js', () => ({
  loadApiKey: loadApiKeyMock,
}));

import {
  IdempotencyAccessError,
  IdempotencyAccessUnavailableError,
  IdempotencyCache,
  IdempotencyCapacityError,
  IdempotencyConflictError,
  authorizeReplay,
  noStoreIf,
  withToolIdempotency,
} from './idempotency.js';
import { addAssetsGenerated, addCreditsUsed, getCurrentBudgetStatus } from './budget.js';
import { RESPONSE_PROJECT_EXTRACTORS, callEdgeFunction } from './edge-function.js';
import { getActiveProvenanceCollector } from './provenance-context.js';
import { requestContext } from './request-context.js';
import {
  getDefaultProjectId,
  getSupabaseClient,
  getTransportCredentialSnapshot,
  initializeAuth,
  resolveProjectForConnectedAccountTool,
  resolveProjectStrict,
} from './supabase.js';
import { createTokenVerifier, evictFromCache } from './token-verifier.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('r5 idempotency replay redesign', () => {
  const originalFetch = globalThis.fetch;
  const savedFlag = process.env.MCP_IDEMPOTENT_REPLAY;
  const savedSupabaseUrl = process.env.SOCIALNEURON_SUPABASE_URL;
  const savedAnonKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  const savedUserId = process.env.SOCIALNEURON_USER_ID;
  const savedProjectId = process.env.SOCIALNEURON_PROJECT_ID;
  const savedServiceKey = process.env.SOCIALNEURON_SERVICE_KEY;
  const savedApiKey = process.env.SOCIALNEURON_API_KEY;

  beforeEach(() => {
    process.env.MCP_IDEMPOTENT_REPLAY = '1';
    process.env.SOCIALNEURON_SUPABASE_URL = 'https://test.supabase.co';
    process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon-key';
    delete process.env.SOCIALNEURON_USER_ID;
    delete process.env.SOCIALNEURON_PROJECT_ID;
    delete process.env.SOCIALNEURON_SERVICE_KEY;
    delete process.env.SOCIALNEURON_API_KEY;
    loadApiKeyMock.mockResolvedValue(null);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (savedFlag === undefined) delete process.env.MCP_IDEMPOTENT_REPLAY;
    else process.env.MCP_IDEMPOTENT_REPLAY = savedFlag;
    if (savedSupabaseUrl === undefined) delete process.env.SOCIALNEURON_SUPABASE_URL;
    else process.env.SOCIALNEURON_SUPABASE_URL = savedSupabaseUrl;
    if (savedAnonKey === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY;
    else process.env.SUPABASE_PUBLISHABLE_KEY = savedAnonKey;
    if (savedUserId === undefined) delete process.env.SOCIALNEURON_USER_ID;
    else process.env.SOCIALNEURON_USER_ID = savedUserId;
    if (savedProjectId === undefined) delete process.env.SOCIALNEURON_PROJECT_ID;
    else process.env.SOCIALNEURON_PROJECT_ID = savedProjectId;
    if (savedServiceKey === undefined) delete process.env.SOCIALNEURON_SERVICE_KEY;
    else process.env.SOCIALNEURON_SERVICE_KEY = savedServiceKey;
    if (savedApiKey === undefined) delete process.env.SOCIALNEURON_API_KEY;
    else process.env.SOCIALNEURON_API_KEY = savedApiKey;
  });

  function runAsHttp<T>(
    fn: () => Promise<T>,
    overrides: Partial<{
      userId: string;
      token: string;
      scopes: string[];
      projectId: string | null;
      projectIds: string[] | null;
    }> = {}
  ): Promise<T> {
    return requestContext.run(
      {
        authMode: 'api-key',
        userId: overrides.userId ?? 'user-1',
        token: overrides.token ?? 'snk_live_token_1',
        scopes: overrides.scopes ?? ['mcp:full'],
        creditsUsed: 0,
        assetsGenerated: 0,
        projectId: overrides.projectId ?? null,
        projectIds: overrides.projectIds ?? null,
        surface: 'rest',
      },
      fn
    );
  }

  describe('1. unknown provenance & pending no-store / rejection safety', () => {
    it('blocks unknown success containing a secret from pending waiters even when Stage 1 passes', async () => {
      const cache = new IdempotencyCache({
        authorizeReplay: async prov => (prov.kind === 'project-independent' ? 'ok' : 'denied'),
      });
      const gate = deferred<{ secret: string }>();
      const execute = vi.fn(() => gate.promise);

      const first = runAsHttp(() => cache.run('user-1', 'rest:op', 'k1', { a: 1 }, execute));
      const waiter = runAsHttp(() => cache.run('user-1', 'rest:op', 'k1', { a: 1 }, execute));

      await Promise.resolve();
      gate.resolve({ secret: 'project-only-secret' });

      await expect(first).resolves.toEqual({ secret: 'project-only-secret' });
      const waiterErr = await waiter.catch(e => e);
      expect(waiterErr).toBeInstanceOf(IdempotencyAccessError);
      expect((waiterErr as Error).message).not.toContain('secret');
      expect(execute).toHaveBeenCalledTimes(1);

      // Unknown result was not stored: fresh retry runs again.
      await expect(
        runAsHttp(() =>
          cache.run('user-1', 'rest:op', 'k1', { a: 1 }, async () => ({ secret: 'v2' }))
        )
      ).resolves.toEqual({ secret: 'v2' });
    });

    it('blocks unknown & revoked known thrown errors from waiters and poisons outer catchers', async () => {
      let allowProjA = false;
      const cache = new IdempotencyCache({
        authorizeReplay: async prov => {
          if (prov.kind === 'project-scoped' && prov.projectIds.includes('proj-a')) {
            return allowProjA ? 'ok' : 'denied';
          }
          return 'ok';
        },
      });

      // Unknown throw: waiter gets generic error and outer catcher cannot cache.
      const errGate = deferred<never>();
      const throwExecute = vi.fn(() => errGate.promise);
      const r1 = runAsHttp(() => cache.run('user-1', 'inner', 'uk', {}, throwExecute));
      let capturedOuterOutcome: unknown;
      const outerCatcherWaiter = runAsHttp(() =>
        cache.run(
          'user-1',
          'outer',
          'ok-outer',
          {},
          async () => {
            try {
              await cache.run('user-1', 'inner', 'uk', {}, throwExecute);
            } catch (err) {
              capturedOuterOutcome = err;
            }
            return { caught: true };
          },
          { explicitToolProjectIndependent: true }
        )
      );
      await Promise.resolve();
      errGate.reject(Object.assign(new Error('secret project LEAK'), { projectSecret: 's1' }));

      await expect(r1).rejects.toThrow('secret project LEAK');
      // Outer catcher joined waiter: received generic payload-free error AND outer entry refused replay.
      await expect(outerCatcherWaiter).resolves.toEqual({ caught: true });
      expect(capturedOuterOutcome).toBeInstanceOf(IdempotencyAccessError);
      expect((capturedOuterOutcome as Error).message).not.toContain('LEAK');
      expect(throwExecute).toHaveBeenCalledTimes(1);

      // Outer entry was poisoned by nested unknown rejection so retrying outer denies/re-runs instead of replaying.
      const outerRetryExec = vi.fn(async () => ({ fresh: true }));
      await expect(
        runAsHttp(() =>
          cache.run('user-1', 'outer', 'ok-outer', {}, outerRetryExec, {
            explicitToolProjectIndependent: true,
          })
        )
      ).resolves.toEqual({ fresh: true });
      expect(outerRetryExec).toHaveBeenCalledTimes(1);

      // Known throw when proj-a access is revoked while pending vs permitted.
      const knownGate = deferred<never>();
      const knownExec = vi.fn(async () => {
        getActiveProvenanceCollector()?.recordProject('proj-a');
        return knownGate.promise;
      });
      const k1 = runAsHttp(() => cache.run('user-1', 'known-err', 'ke', {}, knownExec));
      let knownCatchErr: unknown;
      const kWaiter = runAsHttp(() =>
        cache.run(
          'user-1',
          'outer-k',
          'ok2',
          {},
          async () => {
            try {
              await cache.run('user-1', 'known-err', 'ke', {}, knownExec);
            } catch (e) {
              knownCatchErr = e;
            }
            return { handled: true };
          },
          { explicitToolProjectIndependent: true }
        )
      );
      await Promise.resolve();
      knownGate.reject(new Error('proj-a secret row missing'));
      await expect(k1).rejects.toThrow('proj-a secret row missing');
      await kWaiter;
      expect(knownCatchErr).toBeInstanceOf(IdempotencyAccessError);
      expect((knownCatchErr as Error).message).not.toContain('proj-a secret');
      expect(knownExec).toHaveBeenCalledTimes(1);

      // Now permit proj-a: known throw relays original error and merges provenance.
      allowProjA = true;
      const knownGate2 = deferred<never>();
      const knownExec2 = vi.fn(async () => {
        getActiveProvenanceCollector()?.recordProject('proj-a');
        return knownGate2.promise;
      });
      const p1 = runAsHttp(() => cache.run('user-1', 'known-err2', 'ke2', {}, knownExec2));
      const p2 = runAsHttp(() => cache.run('user-1', 'known-err2', 'ke2', {}, knownExec2));
      await Promise.resolve();
      knownGate2.reject(new Error('known safe upstream error'));
      await expect(p1).rejects.toThrow('known safe upstream error');
      await expect(p2).rejects.toThrow('known safe upstream error');
      expect(knownExec2).toHaveBeenCalledTimes(1);
    });

    it('authorizes no-store-known waiters against recorded project provenance', async () => {
      let permitted = true;
      const cache = new IdempotencyCache({
        authorizeReplay: async () => (permitted ? 'ok' : 'denied'),
      });
      const gate = deferred<Record<string, unknown>>();
      const exec = vi.fn(async () => {
        getActiveProvenanceCollector()?.recordProject('proj-a');
        return noStoreIf(true, await gate.promise);
      });

      const a = runAsHttp(() => cache.run('user-1', 't', 'k-ns1', {}, exec));
      const b = runAsHttp(() => cache.run('user-1', 't', 'k-ns1', {}, exec));
      await Promise.resolve();
      gate.resolve({ partial: true });
      await expect(a).resolves.toEqual({ partial: true });
      await expect(b).resolves.toEqual({ partial: true });
      expect(exec).toHaveBeenCalledTimes(1);

      // Revoked while pending -> waiter denied, execute stayed 1.
      permitted = false;
      const gate2 = deferred<Record<string, unknown>>();
      const exec2 = vi.fn(async () => {
        getActiveProvenanceCollector()?.recordProject('proj-a');
        return noStoreIf(true, await gate2.promise);
      });
      const a2 = runAsHttp(() => cache.run('user-1', 't', 'k-ns2', {}, exec2));
      const b2 = runAsHttp(() => cache.run('user-1', 't', 'k-ns2', {}, exec2));
      await Promise.resolve();
      gate2.resolve({ partial: 'secret' });
      await expect(a2).resolves.toEqual({ partial: 'secret' });
      await expect(b2).rejects.toBeInstanceOf(IdempotencyAccessError);
      expect(exec2).toHaveBeenCalledTimes(1);
    });
  });

  describe('2. two-stage uncached auth, gateway cache bypass & status-first tables', () => {
    it('bypasses warm 60s tokenValidationCache & gateway validationCache on sno_ revocation / 402 tier drop', async () => {
      let connectorAuthStatus = 200;
      let connectorAuthBody: unknown = {
        valid: true,
        userId: 'user-1',
        scopes: ['mcp:write', 'mcp:read'],
        resource: 'https://mcp.socialneuron.com',
      };
      // Simulated warm 60s gateway cache that STILL thinks connector token is valid & user has proj-a.
      let gatewayCachedValid = true;
      let gatewayProjectsStatus = 200;
      let gatewayProjectsBody: unknown = { success: true, projects: [{ id: 'proj-a' }] };

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('action=validate-connector-token')) {
          return jsonResponse(connectorAuthStatus, connectorAuthBody);
        }
        if (url.includes('/mcp-gateway')) {
          if (!gatewayCachedValid) return jsonResponse(401, { error: 'INVALID_KEY' });
          const parsed = JSON.parse(String(init?.body ?? '{}'));
          if (parsed.body?.action === 'projects') {
            return jsonResponse(gatewayProjectsStatus, gatewayProjectsBody);
          }
          return jsonResponse(200, { success: true, job: 'ok' });
        }
        return jsonResponse(404, {});
      }) as typeof fetch;

      const token = 'sno_access_warm_cache_token';
      const verifier = createTokenVerifier({
        supabaseUrl: 'https://test.supabase.co',
        supabaseAnonKey: 'test-anon-key',
      });
      // Warm tokenValidationCache for 60s.
      await verifier.verifyAccessToken(token);

      const cache = new IdempotencyCache();
      const exec = vi.fn(async () => {
        await callEdgeFunction('mcp-data', { action: 'some-op', projectId: 'proj-a' });
        return { done: 1 };
      });
      await runAsHttp(
        () =>
          cache.run('user-1', 'rest:write', 'k-cache', {}, exec, {
            requiredScope: 'mcp:write',
            toolName: 'generate_image',
          }),
        { token, scopes: ['mcp:full'] }
      );
      // Warm replay succeeds while Stage 1 + Stage 2 pass.
      await expect(
        runAsHttp(
          () =>
            cache.run('user-1', 'rest:write', 'k-cache', {}, exec, {
              requiredScope: 'mcp:write',
              toolName: 'generate_image',
            }),
          { token, scopes: ['mcp:full'] }
        )
      ).resolves.toEqual({ done: 1 });
      expect(exec).toHaveBeenCalledTimes(1);

      // Now revoke/downgrade to 402 TIER_LIMIT on mcp-auth while both 60s caches remain warm!
      connectorAuthStatus = 402;
      connectorAuthBody = { valid: false, error: 'TIER_LIMIT' };
      await expect(
        runAsHttp(
          () =>
            cache.run('user-1', 'rest:write', 'k-cache', {}, exec, {
              requiredScope: 'mcp:write',
              toolName: 'generate_image',
            }),
          { token, scopes: ['mcp:full'] }
        )
      ).rejects.toBeInstanceOf(IdempotencyAccessError);
      expect(exec).toHaveBeenCalledTimes(1);

      // Entry was dropped and tokenValidationCache was evicted: verifyAccessToken re-hits fetch now.
      connectorAuthStatus = 200;
      connectorAuthBody = {
        valid: true,
        userId: 'user-1',
        scopes: ['mcp:read'],
        resource: 'https://mcp.socialneuron.com',
      };
      await verifier.verifyAccessToken(token);
      evictFromCache(token);

      // Stage 1 500+{valid:false} -> unavailable (entry NOT dropped); Stage 2 201 -> unavailable; Stage 2 404 -> denied!
      gatewayCachedValid = true;
      await runAsHttp(
        () =>
          cache.run('user-1', 'rest:read', 'k-s', {}, exec, {
            requiredScope: 'mcp:read',
            toolName: 'get_brand_profile',
          }),
        { token, scopes: ['mcp:full'] }
      );
      connectorAuthStatus = 500;
      connectorAuthBody = { valid: false };
      await expect(
        runAsHttp(
          () =>
            cache.run('user-1', 'rest:read', 'k-s', {}, exec, {
              requiredScope: 'mcp:read',
              toolName: 'get_brand_profile',
            }),
          { token, scopes: ['mcp:full'] }
        )
      ).rejects.toBeInstanceOf(IdempotencyAccessUnavailableError);

      // Restore Stage 1 to valid (hierarchical mcp:full <-> mcp:read transition works!)
      connectorAuthStatus = 200;
      connectorAuthBody = {
        valid: true,
        userId: 'user-1',
        scopes: ['mcp:read'],
        resource: 'https://mcp.socialneuron.com',
      };
      // Stage 2 HTTP 201 with valid body -> still unavailable (status !== 200)!
      gatewayProjectsStatus = 201;
      await expect(
        runAsHttp(
          () =>
            cache.run('user-1', 'rest:read', 'k-s', {}, exec, {
              requiredScope: 'mcp:read',
              toolName: 'get_brand_profile',
            }),
          { token, scopes: ['mcp:full'] }
        )
      ).rejects.toBeInstanceOf(IdempotencyAccessUnavailableError);

      // Stage 2 HTTP 200 restores replay without re-executing!
      gatewayProjectsStatus = 200;
      await expect(
        runAsHttp(
          () =>
            cache.run('user-1', 'rest:read', 'k-s', {}, exec, {
              requiredScope: 'mcp:read',
              toolName: 'get_brand_profile',
            }),
          { token, scopes: ['mcp:full'] }
        )
      ).resolves.toEqual({ done: 1 });
      expect(exec).toHaveBeenCalledTimes(2);

      // Stage 2 HTTP 404 -> denied (entry dropped).
      gatewayProjectsStatus = 404;
      await expect(
        runAsHttp(
          () =>
            cache.run('user-1', 'rest:read', 'k-s', {}, exec, {
              requiredScope: 'mcp:read',
              toolName: 'get_brand_profile',
            }),
          { token, scopes: ['mcp:full'] }
        )
      ).rejects.toBeInstanceOf(IdempotencyAccessError);
    });

    it('checks hierarchical hasScope transitions and SCOPE_EXEMPT_TOOLS in authorizeReplay', async () => {
      const baseSnap = {
        transport: 'http' as const,
        validContext: true,
        userId: 'u1',
        token: 'snk_k',
        scopes: ['mcp:full'],
        projectId: null,
        projectIds: null,
      };
      const liveFull = async () => ({
        kind: 'ok' as const,
        userId: 'u1',
        authInfo: { token: 'snk_k', clientId: 'c', scopes: ['mcp:full'], extra: { userId: 'u1' } },
      });
      const liveRead = async () => ({
        kind: 'ok' as const,
        userId: 'u1',
        authInfo: { token: 'snk_k', clientId: 'c', scopes: ['mcp:read'], extra: { userId: 'u1' } },
      });
      const prov = { kind: 'project-independent' as const };

      // full -> read for mcp:read -> ok
      expect(
        await authorizeReplay(prov, {
          toolName: 'get_credit_balance',
          requiredScope: 'mcp:read',
          ownerUserId: 'u1',
          snapshot: baseSnap,
          verifyTokenUncached: liveRead,
        })
      ).toBe('ok');

      // read -> full for mcp:read -> ok
      expect(
        await authorizeReplay(prov, {
          toolName: 'get_credit_balance',
          requiredScope: 'mcp:read',
          ownerUserId: 'u1',
          snapshot: { ...baseSnap, scopes: ['mcp:read'] },
          verifyTokenUncached: liveFull,
        })
      ).toBe('ok');

      // write removed -> denied for mcp:write
      expect(
        await authorizeReplay(prov, {
          toolName: 'generate_image',
          requiredScope: 'mcp:write',
          ownerUserId: 'u1',
          snapshot: baseSnap,
          verifyTokenUncached: liveRead,
        })
      ).toBe('denied');

      // get_account_status is scope-exempt even if live token has empty scopes
      expect(
        await authorizeReplay(prov, {
          toolName: 'get_account_status',
          requiredScope: 'mcp:read',
          ownerUserId: 'u1',
          snapshot: { ...baseSnap, scopes: [] },
          verifyTokenUncached: async () => ({
            kind: 'ok',
            userId: 'u1',
            authInfo: { token: 'snk_k', clientId: 'c', scopes: [], extra: { userId: 'u1' } },
          }),
        })
      ).toBe('ok');
    });
  });

  describe('3. provenance capture, credit-balance across 0/1/multi projects, nested inner hit, stdio & budget isolation', () => {
    it('captures connected-account fallback after null default, explicit override, multi-project union, and direct-DB guard', async () => {
      let accessibleProjects: Array<{
        id: string;
        name: string;
        hasConnectedAccounts: boolean;
        platforms: string[];
      }> = [
        { id: 'proj-a', name: 'A', hasConnectedAccounts: false, platforms: [] },
        { id: 'proj-b', name: 'B', hasConnectedAccounts: true, platforms: ['linkedin'] },
      ];
      let accountsForProjects: Record<string, Array<{ id: string; project_id: string }>> = {
        'proj-a': [],
        'proj-b': [{ id: 'acc-1', project_id: 'proj-b' }],
      };

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('action=validate-key-public')) {
          return jsonResponse(200, { valid: true, userId: 'user-1', scopes: ['mcp:full'] });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        if (parsed.body?.action === 'projects') {
          return jsonResponse(200, { success: true, projects: accessibleProjects });
        }
        if (parsed.body?.action === 'connected-accounts') {
          const pid = parsed.body.projectId;
          return jsonResponse(200, {
            success: true,
            accounts: accountsForProjects[pid] ?? [],
          });
        }
        return jsonResponse(200, { success: true });
      }) as typeof fetch;

      const cache = new IdempotencyCache();
      // Connected-account fallback after null default -> resolves proj-b.
      const connExec = vi.fn(async () => {
        const def = await getDefaultProjectId();
        expect(def).toBeNull();
        const res = await resolveProjectForConnectedAccountTool();
        expect(res.projectId).toBe('proj-b');
        await callEdgeFunction('mcp-data', {
          action: 'connected-accounts',
          projectId: res.projectId,
        });
        return { chosen: res.projectId };
      });
      await expect(
        runAsHttp(() =>
          cache.run('user-1', 'list_connected_accounts', 'k-conn', {}, connExec, {
            requiredScope: 'mcp:read',
          })
        )
      ).resolves.toEqual({ chosen: 'proj-b' });

      // Revoke proj-b -> replay denied (403); proj-a remains intact!
      accessibleProjects = [
        { id: 'proj-a', name: 'A', hasConnectedAccounts: false, platforms: [] },
      ];
      await expect(
        runAsHttp(() =>
          cache.run('user-1', 'list_connected_accounts', 'k-conn', {}, connExec, {
            requiredScope: 'mcp:read',
          })
        )
      ).rejects.toBeInstanceOf(IdempotencyAccessError);
      expect(connExec).toHaveBeenCalledTimes(1);

      // Multi-project execution: touches both proj-a and proj-b -> revoking either denies replay!
      accessibleProjects = [
        { id: 'proj-a', name: 'A' },
        { id: 'proj-b', name: 'B' },
      ];
      const multiExec = vi.fn(async () => {
        await callEdgeFunction('mcp-data', { action: 'x', projectId: 'proj-a' });
        await callEdgeFunction('mcp-data', { action: 'y', projectId: 'proj-b' });
        return { multi: true };
      });
      await runAsHttp(() =>
        cache.run('user-1', 'multi', 'k-multi', {}, multiExec, { requiredScope: 'mcp:read' })
      );
      accessibleProjects = [{ id: 'proj-a', name: 'A' }];
      await expect(
        runAsHttp(() =>
          cache.run('user-1', 'multi', 'k-multi', {}, multiExec, { requiredScope: 'mcp:read' })
        )
      ).rejects.toBeInstanceOf(IdempotencyAccessError);

      // Direct uninstrumented getSupabaseClient() -> marks untracked_direct_db -> never cached.
      const dbExec = vi.fn(async () => {
        try {
          getSupabaseClient();
        } catch {
          // ignore missing service key; guard still fired
        }
        return { db: true };
      });
      await runAsHttp(() => cache.run('user-1', 'db-tool', 'k-db', {}, dbExec));
      await runAsHttp(() => cache.run('user-1', 'db-tool', 'k-db', {}, dbExec));
      expect(dbExec).toHaveBeenCalledTimes(2);
    });

    it('runs real credit-balance cleanly for 0/1/multi projects while keeping mixed unresolved calls unknown', async () => {
      let projectCount = 0;
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('action=validate-key-public')) {
          return jsonResponse(200, { valid: true, userId: 'user-1', scopes: ['mcp:read'] });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        if (parsed.body?.action === 'projects') {
          const list = Array.from({ length: projectCount }, (_, i) => ({
            id: `proj-${i + 1}`,
            name: `P${i + 1}`,
          }));
          return jsonResponse(200, { success: true, projects: list });
        }
        if (parsed.body?.action === 'credit-balance') {
          expect(parsed.body.projectId).toBeUndefined();
          expect(parsed.body.project_id).toBeUndefined();
          return jsonResponse(200, { success: true, balance: 42 });
        }
        return jsonResponse(200, { success: true });
      }) as typeof fetch;

      const cache = new IdempotencyCache();
      for (const n of [0, 1, 2]) {
        projectCount = n;
        const exec = vi.fn(async () => {
          const { data } = await callEdgeFunction('mcp-data', { action: 'credit-balance' });
          return data;
        });
        await runAsHttp(() =>
          cache.run('user-1', 'get_credit_balance', `k-bal-${n}`, {}, exec, {
            requiredScope: 'mcp:read',
          })
        );
        await expect(
          runAsHttp(() =>
            cache.run('user-1', 'get_credit_balance', `k-bal-${n}`, {}, exec, {
              requiredScope: 'mcp:read',
            })
          )
        ).resolves.toEqual({ success: true, balance: 42 });
        expect(exec).toHaveBeenCalledTimes(1);
      }

      // Mixed execution (credit-balance + unresolved default-null call without project) -> freezes unknown (uncached).
      projectCount = 0;
      const mixedExec = vi.fn(async () => {
        await callEdgeFunction('mcp-data', { action: 'credit-balance' });
        await getDefaultProjectId(); // returns null -> sets sawNullDefault
        return { mixed: true };
      });
      await runAsHttp(() =>
        cache.run('user-1', 'mixed', 'k-mixed', {}, mixedExec, { requiredScope: 'mcp:read' })
      );
      await runAsHttp(() =>
        cache.run('user-1', 'mixed', 'k-mixed', {}, mixedExec, { requiredScope: 'mcp:read' })
      );
      expect(mixedExec).toHaveBeenCalledTimes(2);
    });

    it('rejects wrapper/execute project mismatch in withToolIdempotency and propagates nested inner cache hit', async () => {
      let projects = [{ id: 'proj-a' }, { id: 'proj-b' }];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('action=validate-key-public')) {
          return jsonResponse(200, {
            valid: true,
            userId: 'user-1',
            scopes: ['mcp:write', 'mcp:read'],
          });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        if (parsed.body?.action === 'projects') {
          return jsonResponse(200, { success: true, projects });
        }
        return jsonResponse(200, { success: true });
      }) as typeof fetch;

      // Wrapper expects proj-a, execute calls proj-b -> wrapper_execute_mismatch -> never cached.
      const mismatchExec = vi.fn(async () => {
        await callEdgeFunction('mcp-data', { action: 'gen', projectId: 'proj-b' });
        return { job: 'b' };
      });
      await runAsHttp(() =>
        withToolIdempotency(
          'generate_image',
          { request_id: 'k-mis', project_id: 'proj-a' },
          mismatchExec
        )
      );
      await runAsHttp(() =>
        withToolIdempotency(
          'generate_image',
          { request_id: 'k-mis', project_id: 'proj-a' },
          mismatchExec
        )
      );
      expect(mismatchExec).toHaveBeenCalledTimes(2);

      // Nested inner hit test: prime inner first (1 run), outer miss calls inner hit (inner still 1),
      // then revoke proj-a -> outer replay returns 403!
      const cache = new IdempotencyCache();
      const innerExec = vi.fn(async () => {
        await callEdgeFunction('mcp-data', { action: 'gen', projectId: 'proj-a' });
        return { inner: 'ok' };
      });
      await runAsHttp(() =>
        withToolIdempotency(
          'generate_image',
          { request_id: 'k-inner', project_id: 'proj-a' },
          innerExec
        )
      );
      expect(innerExec).toHaveBeenCalledTimes(1);

      await runAsHttp(() =>
        cache.run(
          'user-1',
          'rest:outer',
          'k-outer',
          {},
          () =>
            withToolIdempotency(
              'generate_image',
              { request_id: 'k-inner', project_id: 'proj-a' },
              innerExec
            ),
          { requiredScope: 'mcp:read', toolName: 'get_brand_profile' }
        )
      );
      expect(innerExec).toHaveBeenCalledTimes(1);

      projects = [{ id: 'proj-b' }]; // revoke proj-a
      await expect(
        runAsHttp(() =>
          cache.run(
            'user-1',
            'rest:outer',
            'k-outer',
            {},
            () =>
              withToolIdempotency(
                'generate_image',
                { request_id: 'k-inner', project_id: 'proj-a' },
                innerExec
              ),
            { requiredScope: 'mcp:read', toolName: 'get_brand_profile' }
          )
        )
      ).rejects.toBeInstanceOf(IdempotencyAccessError);
      expect(innerExec).toHaveBeenCalledTimes(1);
    });

    it('preserves budget counters across provenanceContext, isolates concurrent stdio, and binds stdio scopes', async () => {
      // Test budget preservation across child provenanceContext inside HTTP requestContext.
      const cache = new IdempotencyCache({ authorizeReplay: async () => 'ok' });
      let observedBudgetAfter = -1;
      await runAsHttp(async () => {
        addCreditsUsed(2);
        addAssetsGenerated(1);
        await cache.run(
          'user-1',
          'tool',
          'k-budget',
          {},
          async () => {
            addCreditsUsed(5);
            addAssetsGenerated(3);
            return { ok: true };
          },
          { explicitToolProjectIndependent: true }
        );
        observedBudgetAfter = getCurrentBudgetStatus().creditsUsedThisRun;
        expect(getCurrentBudgetStatus().assetsGeneratedThisRun).toBe(4);
      });
      expect(observedBudgetAfter).toBe(7);

      // Present-but-invalid HTTP context fails closed without falling back to stdio globals.
      process.env.SOCIALNEURON_USER_ID = 'stdio-fallback-user';
      const snapInvalid = await requestContext.run(
        {
          userId: '',
          token: '',
          scopes: [],
          creditsUsed: 0,
          assetsGenerated: 0,
          projectId: null,
        },
        async () => getTransportCredentialSnapshot()
      );
      expect(snapInvalid.transport).toBe('http');
      expect(snapInvalid.validContext).toBe(false);
      await expect(
        requestContext.run(
          {
            userId: '',
            token: '',
            scopes: [],
            creditsUsed: 0,
            assetsGenerated: 0,
            projectId: null,
          },
          () => cache.run('u1', 't', 'k', {}, async () => 'no')
        )
      ).rejects.toBeInstanceOf(IdempotencyAccessError);

      // Stdio snapshot includes authenticatedScopes; changing scopes changes digest -> 409!
      let stdioScopes = ['mcp:write'];
      loadApiKeyMock.mockResolvedValue('snk_stdio_key');
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('action=validate-key-public')) {
          return jsonResponse(200, { valid: true, userId: 'stdio-user', scopes: stdioScopes });
        }
        return jsonResponse(200, { success: true, projects: [{ id: 'proj-s' }] });
      }) as typeof fetch;

      await initializeAuth();
      expect(getTransportCredentialSnapshot().scopes).toEqual(['mcp:write']);
      const stdioExec = vi.fn(async () => {
        await callEdgeFunction('mcp-data', { action: 'gen', projectId: 'proj-s' });
        return { stdio: 1 };
      });
      await expect(
        withToolIdempotency(
          'generate_image',
          { request_id: 'k-stdio', project_id: 'proj-s' },
          stdioExec
        )
      ).resolves.toEqual({ stdio: 1 });

      // Scope change in stdio produces conflict (409) instead of replaying old digest!
      stdioScopes = ['mcp:write', 'mcp:read'];
      await initializeAuth();
      const scopeMismatchRes = await withToolIdempotency(
        'generate_image',
        { request_id: 'k-stdio', project_id: 'proj-s' },
        stdioExec
      );
      expect(scopeMismatchRes).toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'idempotency_conflict', status: 409 } },
      });

      // Concurrent isolation across (1) HTTP siblings, (2) stdio siblings, and (3) HTTP + stdio overlap:
      // verify collector object identity across awaits, budgets, and independent replay authorization!
      let isoAllowed = ['proj-a', 'proj-b'];
      loadApiKeyMock.mockResolvedValue('snk_stdio_key');
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('action=validate-key-public')) {
          return jsonResponse(200, {
            valid: true,
            userId: 'iso-user',
            scopes: ['mcp:full'],
          });
        }
        return jsonResponse(200, {
          success: true,
          projects: isoAllowed.map(id => ({ id })),
        });
      }) as typeof fetch;
      await initializeAuth();
      const isoCache = new IdempotencyCache();

      // (1) Concurrent HTTP siblings: proj-a vs proj-b
      const hAEntered = deferred<void>();
      const hBEntered = deferred<void>();
      const hRelease = deferred<void>();
      let hColABefore: unknown;
      let hColAAfter: unknown;
      let hColBBefore: unknown;
      let hColBAfter: unknown;

      const isoRunAsHttp = <T>(fn: () => Promise<T>) =>
        runAsHttp(fn, { userId: 'iso-user', token: 'snk_iso_token' });
      const httpSibA = isoRunAsHttp(() =>
        isoCache.run('iso-user', 'brand', 'k-conc-http-a', { p: 'a' }, async () => {
          hColABefore = getActiveProvenanceCollector();
          await callEdgeFunction('mcp-data', { action: 'brand-profile', projectId: 'proj-a' });
          hAEntered.resolve();
          await hRelease.promise;
          hColAAfter = getActiveProvenanceCollector();
          return { sib: 'http-a' };
        })
      );
      const httpSibB = isoRunAsHttp(() =>
        isoCache.run('iso-user', 'brand', 'k-conc-http-b', { p: 'b' }, async () => {
          await hAEntered.promise;
          hColBBefore = getActiveProvenanceCollector();
          await callEdgeFunction('mcp-data', { action: 'brand-profile', projectId: 'proj-b' });
          hBEntered.resolve();
          await hRelease.promise;
          hColBAfter = getActiveProvenanceCollector();
          return { sib: 'http-b' };
        })
      );
      await hBEntered.promise;
      hRelease.resolve();
      await expect(Promise.all([httpSibA, httpSibB])).resolves.toEqual([
        { sib: 'http-a' },
        { sib: 'http-b' },
      ]);
      expect(hColABefore).toBeDefined();
      expect(hColABefore).toBe(hColAAfter);
      expect(hColBBefore).toBeDefined();
      expect(hColBBefore).toBe(hColBAfter);
      expect(hColABefore).not.toBe(hColBBefore);

      // Revoke proj-b -> k-conc-http-b denied (403) while k-conc-http-a still replays (200)!
      isoAllowed = ['proj-a'];
      await expect(
        isoRunAsHttp(() =>
          isoCache.run('iso-user', 'brand', 'k-conc-http-b', { p: 'b' }, async () => ({
            sib: 'nope',
          }))
        )
      ).rejects.toBeInstanceOf(IdempotencyAccessError);
      await expect(
        isoRunAsHttp(() =>
          isoCache.run('iso-user', 'brand', 'k-conc-http-a', { p: 'a' }, async () => ({
            sib: 'nope',
          }))
        )
      ).resolves.toEqual({ sib: 'http-a' });

      // (2) Concurrent stdio siblings: proj-a vs proj-b
      isoAllowed = ['proj-a', 'proj-b'];
      const sAEntered = deferred<void>();
      const sBEntered = deferred<void>();
      const sRelease = deferred<void>();
      let sColABefore: unknown;
      let sColAAfter: unknown;
      let sColBBefore: unknown;
      let sColBAfter: unknown;

      const stdioSibA = isoCache.run(
        'iso-user',
        'brand',
        'k-conc-stdio-a',
        { p: 'sa' },
        async () => {
          sColABefore = getActiveProvenanceCollector();
          await callEdgeFunction('mcp-data', { action: 'brand-profile', projectId: 'proj-a' });
          sAEntered.resolve();
          await sRelease.promise;
          sColAAfter = getActiveProvenanceCollector();
          return { sib: 'stdio-a' };
        }
      );
      const stdioSibB = (async () => {
        await sAEntered.promise;
        return isoCache.run('iso-user', 'brand', 'k-conc-stdio-b', { p: 'sb' }, async () => {
          sColBBefore = getActiveProvenanceCollector();
          await callEdgeFunction('mcp-data', { action: 'brand-profile', projectId: 'proj-b' });
          sBEntered.resolve();
          await sRelease.promise;
          sColBAfter = getActiveProvenanceCollector();
          return { sib: 'stdio-b' };
        });
      })();
      await sBEntered.promise;
      sRelease.resolve();
      await expect(Promise.all([stdioSibA, stdioSibB])).resolves.toEqual([
        { sib: 'stdio-a' },
        { sib: 'stdio-b' },
      ]);
      expect(sColABefore).toBeDefined();
      expect(sColABefore).toBe(sColAAfter);
      expect(sColBBefore).toBeDefined();
      expect(sColBBefore).toBe(sColBAfter);
      expect(sColABefore).not.toBe(sColBBefore);

      // Revoke proj-b -> k-conc-stdio-b denied (403) while k-conc-stdio-a still replays!
      isoAllowed = ['proj-a'];
      await expect(
        isoCache.run('iso-user', 'brand', 'k-conc-stdio-b', { p: 'sb' }, async () => ({
          sib: 'nope',
        }))
      ).rejects.toBeInstanceOf(IdempotencyAccessError);
      await expect(
        isoCache.run('iso-user', 'brand', 'k-conc-stdio-a', { p: 'sa' }, async () => ({
          sib: 'nope',
        }))
      ).resolves.toEqual({ sib: 'stdio-a' });

      // (3) Concurrent HTTP (proj-a + budgets) vs stdio (credit-balance project-independent) overlap:
      const httpEntered = deferred<void>();
      const stdioEntered = deferred<void>();
      const releaseBoth = deferred<void>();
      let concurrentStdioBudgetSnap: number | null = null;
      let concurrentHttpBudgetEnd = -1;
      let httpColMix: unknown;
      let stdioColMix: unknown;

      const httpTask = isoRunAsHttp(async () => {
        addCreditsUsed(4);
        return isoCache.run(
          'iso-user',
          'get_brand_profile',
          'k-mix-http',
          { project_id: 'proj-a' },
          async () => {
            httpColMix = getActiveProvenanceCollector();
            await callEdgeFunction('mcp-data', { action: 'brand-profile', projectId: 'proj-a' });
            addCreditsUsed(6);
            httpEntered.resolve();
            await releaseBoth.promise;
            concurrentHttpBudgetEnd = getCurrentBudgetStatus().creditsUsedThisRun;
            return { from: 'http' };
          }
        );
      });

      const stdioTask = (async () => {
        await httpEntered.promise;
        return isoCache.run(
          'iso-user',
          'get_credit_balance',
          'k-mix-stdio',
          {},
          async () => {
            stdioColMix = getActiveProvenanceCollector();
            concurrentStdioBudgetSnap = getCurrentBudgetStatus().creditsUsedThisRun;
            await callEdgeFunction('mcp-data', { action: 'credit-balance' });
            stdioEntered.resolve();
            await releaseBoth.promise;
            return { from: 'stdio' };
          },
          { explicitToolProjectIndependent: true }
        );
      })();

      await stdioEntered.promise;
      releaseBoth.resolve();
      await expect(Promise.all([httpTask, stdioTask])).resolves.toEqual([
        { from: 'http' },
        { from: 'stdio' },
      ]);
      expect(concurrentHttpBudgetEnd).toBe(10);
      expect(concurrentStdioBudgetSnap).toBe(0);
      expect(httpColMix).toBeDefined();
      expect(stdioColMix).toBeDefined();
      expect(httpColMix).not.toBe(stdioColMix);

      // Revoking proj-a denies HTTP replay (403) while stdio project-independent still replays!
      isoAllowed = [];
      await expect(
        isoRunAsHttp(() =>
          isoCache.run(
            'iso-user',
            'get_brand_profile',
            'k-mix-http',
            { project_id: 'proj-a' },
            async () => ({
              from: 'nope',
            })
          )
        )
      ).rejects.toBeInstanceOf(IdempotencyAccessError);
      await expect(
        isoCache.run(
          'iso-user',
          'get_credit_balance',
          'k-mix-stdio',
          {},
          async () => ({ from: 'nope' }),
          {
            explicitToolProjectIndependent: true,
          }
        )
      ).resolves.toEqual({ from: 'stdio' });
    });

    it('marks unscoped HTTP error (404) unknown after scoped call and merges raw child sawNullDefault on success', async () => {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('action=validate-key-public')) {
          return jsonResponse(200, { valid: true, userId: 'user-1', scopes: ['mcp:full'] });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        if (parsed.body?.action === 'projects') {
          return jsonResponse(200, {
            success: true,
            projects: [
              { id: 'proj-a', name: 'A' },
              { id: 'proj-b', name: 'B' },
            ],
          });
        }
        if (parsed.body?.action === 'missing-resource') {
          return jsonResponse(404, { error: 'not_found' });
        }
        return jsonResponse(200, { success: true, balance: 42 });
      }) as typeof fetch;

      const cache = new IdempotencyCache();
      // P1: scoped call + unscoped 404 must freeze unknown (not project-scoped ['proj-a']) and never replay!
      let execCount = 0;
      const mixed404 = vi.fn(async () => {
        execCount++;
        await callEdgeFunction('mcp-data', { action: 'ok-call', projectId: 'proj-a' });
        await callEdgeFunction('mcp-data', { action: 'missing-resource' });
        return { partial: execCount };
      });
      await expect(
        runAsHttp(() => cache.run('user-1', 'mixed_tool', 'k-404', {}, mixed404))
      ).resolves.toEqual({ partial: 1 });
      await expect(
        runAsHttp(() => cache.run('user-1', 'mixed_tool', 'k-404', {}, mixed404))
      ).resolves.toEqual({ partial: 2 });
      expect(mixed404).toHaveBeenCalledTimes(2);

      // P2: successful child that saw null default (after multi-project projects lookup) merges sawNullDefault
      // into parent, so a parent with project-independent flag still becomes unknown (never stored/replayed).
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('action=validate-key-public')) {
          return jsonResponse(200, { valid: true, userId: 'user-1', scopes: ['mcp:full'] });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        if (parsed.body?.action === 'projects') {
          return jsonResponse(200, {
            success: true,
            projects: [
              { id: 'proj-a', name: 'A' },
              { id: 'proj-b', name: 'B' },
            ],
          });
        }
        return jsonResponse(200, { success: true, balance: 50 });
      }) as typeof fetch;

      const parentExec = vi.fn(async () => {
        await callEdgeFunction('mcp-data', { action: 'credit-balance' });
        await cache.run('user-1', 'child_tool', 'k-child-nulldef', {}, async () => {
          expect(await getDefaultProjectId()).toBeNull();
          return { childOk: true };
        });
        return { parentOk: true };
      });
      await expect(
        runAsHttp(() =>
          cache.run('user-1', 'parent_tool', 'k-parent-nulldef', {}, parentExec, {
            explicitToolProjectIndependent: true,
          })
        )
      ).resolves.toEqual({ parentOk: true });
      await expect(
        runAsHttp(() =>
          cache.run('user-1', 'parent_tool', 'k-parent-nulldef', {}, parentExec, {
            explicitToolProjectIndependent: true,
          })
        )
      ).resolves.toEqual({ parentOk: true });
      expect(parentExec).toHaveBeenCalledTimes(2);

      // P1-2: unannotated child (freeze() -> unknown no_provenance_recorded) inside a
      // project-independent parent MUST poison parent as unknown (never cache/replay child output).
      let outerRuns = 0;
      let childRuns = 0;
      const runOuterWithUnannotatedChild = () =>
        runAsHttp(() =>
          cache.run(
            'user-1',
            'parent_independent',
            'k-parent-unannotated-child',
            {},
            async () => {
              outerRuns++;
              const childRes = await cache.run(
                'user-1',
                'unannotated_child',
                'k-child-unannotated',
                {},
                async () => {
                  childRuns++;
                  return { secret: `s-${childRuns}` };
                }
              );
              return { outerRuns, childRes };
            },
            { explicitToolProjectIndependent: true }
          )
        );
      await expect(runOuterWithUnannotatedChild()).resolves.toEqual({
        outerRuns: 1,
        childRes: { secret: 's-1' },
      });
      await expect(runOuterWithUnannotatedChild()).resolves.toEqual({
        outerRuns: 2,
        childRes: { secret: 's-2' },
      });
      expect(outerRuns).toBe(2);
      expect(childRuns).toBe(2);
    });
  });

  describe('4. separated concurrency barriers, hung pending sweep, expiry & heavy-tenant capacity', () => {
    it('wakes joined waiter immediately on pendingTtlMs sweep when R1 hangs, and preserves R3 after late R1 settle', async () => {
      let now = 0;
      const cache = new IdempotencyCache({
        ttlMs: 1_000,
        pendingTtlMs: 50,
        now: () => now,
        authorizeReplay: async () => 'ok',
      });
      const r1Gate = deferred<string>();
      const r1 = cache.run('u', 't', 'k', {}, () => r1Gate.promise, {
        explicitToolProjectIndependent: true,
      });
      const r2 = cache.run('u', 't', 'k', {}, async () => 'should-not-run-directly', {
        explicitToolProjectIndependent: true,
      });

      // Advance past pendingTtlMs; trigger R3 -> sweep settles hung R1 waiter R2 -> R2 restarts cleanly!
      now = 60;
      const r3Gate = deferred<string>();
      const r3 = cache.run('u', 't', 'k', {}, () => r3Gate.promise, {
        explicitToolProjectIndependent: true,
      });
      r3Gate.resolve('r3-winner');

      await expect(r3).resolves.toBe('r3-winner');
      await expect(r2).resolves.toBe('r3-winner');

      // Late R1 completion returns to R1 without touching R3's completed entry.
      r1Gate.resolve('r1-late');
      await expect(r1).resolves.toBe('r1-late');
      await expect(
        cache.run('u', 't', 'k', {}, async () => 'fresh-bad', {
          explicitToolProjectIndependent: true,
        })
      ).resolves.toBe('r3-winner');
    });

    it('handles completed-entry replacement barriers across ok, denied, and unavailable without losing R3', async () => {
      for (const verdict of ['ok', 'denied', 'unavailable'] as const) {
        let now = 0;
        const authGate = deferred<'ok' | 'denied' | 'unavailable'>();
        let useAuthGate = false;
        const cache = new IdempotencyCache({
          ttlMs: 100,
          now: () => now,
          authorizeReplay: async () => (useAuthGate ? authGate.promise : 'ok'),
        });

        await cache.run('u', 't', 'k', { v: 1 }, async () => 'C1', {
          explicitToolProjectIndependent: true,
        });

        // R2 pauses in authorizeReplay(C1).
        useAuthGate = true;
        const r2 = cache.run('u', 't', 'k', { v: 1 }, async () => 'R2-should-not-run', {
          explicitToolProjectIndependent: true,
        });

        // Expire C1 and admit R3 with DIFFERENT digest while R2 awaits authGate!
        now = 200;
        useAuthGate = false;
        await cache.run('u', 't', 'k', { v: 2 }, async () => 'R3', {
          explicitToolProjectIndependent: true,
        });

        // Release R2's stale authGate.
        authGate.resolve(verdict);
        if (verdict === 'ok') {
          // Restarts loop and sees R3's different digest -> 409!
          await expect(r2).rejects.toBeInstanceOf(IdempotencyConflictError);
        } else if (verdict === 'denied') {
          // Identity guard leaves R3 untouched and rejects R2 with 403!
          await expect(r2).rejects.toBeInstanceOf(IdempotencyAccessError);
        } else {
          await expect(r2).rejects.toBeInstanceOf(IdempotencyAccessUnavailableError);
        }

        // In ALL cases R3 survives!
        await expect(
          cache.run('u', 't', 'k', { v: 2 }, async () => 'R3-reexec-bad', {
            explicitToolProjectIndependent: true,
          })
        ).resolves.toBe('R3');
      }

      // Same-digest completed replacement across ok / denied / unavailable:
      for (const verdict of ['ok', 'denied', 'unavailable'] as const) {
        let now = 0;
        const authGate = deferred<'ok' | 'denied' | 'unavailable'>();
        let useAuthGate = false;
        const cache = new IdempotencyCache({
          ttlMs: 100,
          now: () => now,
          authorizeReplay: async () => (useAuthGate ? authGate.promise : 'ok'),
        });

        await cache.run('u', 't', 'k-same', { v: 1 }, async () => 'C1', {
          explicitToolProjectIndependent: true,
        });

        useAuthGate = true;
        const r2 = cache.run('u', 't', 'k-same', { v: 1 }, async () => 'R2-should-not-run', {
          explicitToolProjectIndependent: true,
        });

        now = 200;
        useAuthGate = false;
        await cache.run('u', 't', 'k-same', { v: 1 }, async () => 'R3-same', {
          explicitToolProjectIndependent: true,
        });

        authGate.resolve(verdict);
        if (verdict === 'ok') {
          await expect(r2).resolves.toBe('R3-same');
        } else if (verdict === 'denied') {
          await expect(r2).rejects.toBeInstanceOf(IdempotencyAccessError);
        } else {
          await expect(r2).rejects.toBeInstanceOf(IdempotencyAccessUnavailableError);
        }

        // C3 (same-digest R3) still intact!
        await expect(
          cache.run('u', 't', 'k-same', { v: 1 }, async () => 'R3-reexec-bad', {
            explicitToolProjectIndependent: true,
          })
        ).resolves.toBe('R3-same');
      }

      // Pending replacement while R2 pauses in authorizeReplay(C1) across ok / denied / unavailable:
      for (const verdict of ['ok', 'denied', 'unavailable'] as const) {
        let now = 0;
        const authGate = deferred<'ok' | 'denied' | 'unavailable'>();
        const r3Gate = deferred<string>();
        let useAuthGate = false;
        const cache = new IdempotencyCache({
          ttlMs: 100,
          now: () => now,
          authorizeReplay: async () => (useAuthGate ? authGate.promise : 'ok'),
        });

        await cache.run('u', 't', 'k-pend', { v: 1 }, async () => 'C1', {
          explicitToolProjectIndependent: true,
        });

        useAuthGate = true;
        const r2 = cache.run('u', 't', 'k-pend', { v: 1 }, async () => 'R2-should-not-run', {
          explicitToolProjectIndependent: true,
        });

        now = 200;
        useAuthGate = false;
        const r3 = cache.run('u', 't', 'k-pend', { v: 1 }, () => r3Gate.promise, {
          explicitToolProjectIndependent: true,
        });

        authGate.resolve(verdict);
        if (verdict === 'denied') {
          await expect(r2).rejects.toBeInstanceOf(IdempotencyAccessError);
        } else if (verdict === 'unavailable') {
          await expect(r2).rejects.toBeInstanceOf(IdempotencyAccessUnavailableError);
        }

        r3Gate.resolve('R3-pending-winner');
        await expect(r3).resolves.toBe('R3-pending-winner');
        if (verdict === 'ok') {
          await expect(r2).resolves.toBe('R3-pending-winner');
        }
        await expect(
          cache.run('u', 't', 'k-pend', { v: 1 }, async () => 'R3-reexec-bad', {
            explicitToolProjectIndependent: true,
          })
        ).resolves.toBe('R3-pending-winner');
      }
    });

    it('evicts expired entry encountered during authorizeReplay, re-checks capacity, and keeps heavy-tenant threshold', async () => {
      let now = 0;
      const authGate = deferred<'ok'>();
      let pauseAuth = false;
      const cache = new IdempotencyCache({
        ttlMs: 100,
        maxEntries: 3,
        maxEntriesPerUser: 10,
        now: () => now,
        authorizeReplay: async () => (pauseAuth ? authGate.promise : 'ok'),
      });

      const exec1 = vi.fn(async () => 'v1');
      await cache.run('u1', 't', 'k1', {}, exec1, { explicitToolProjectIndependent: true });

      // R2 starts authorizeReplay while TTL still valid, but clock expires BEFORE auth resolves!
      pauseAuth = true;
      const r2 = cache.run('u1', 't', 'k1', {}, exec1, { explicitToolProjectIndependent: true });
      now = 150;
      pauseAuth = false;
      authGate.resolve('ok');
      await expect(r2).resolves.toBe('v1');
      expect(exec1).toHaveBeenCalledTimes(2);

      // Retain heavy-tenant threshold (> Math.max(1, Math.ceil(maxEntriesPerUser / 2)) = 5):
      // Tenant B holds 2 completed entries (between 2 and threshold 5) + Tenant A holds 1 = 3/3 maxEntries.
      // New Tenant C must receive IdempotencyCapacityError rather than evicting Tenant B!
      const capCache = new IdempotencyCache({
        maxEntries: 3,
        maxEntriesPerUser: 10,
        authorizeReplay: async () => 'ok',
      });
      await capCache.run('tenant-b', 't', 'b1', {}, async () => 'b1', {
        explicitToolProjectIndependent: true,
      });
      await capCache.run('tenant-b', 't', 'b2', {}, async () => 'b2', {
        explicitToolProjectIndependent: true,
      });
      await capCache.run('tenant-a', 't', 'a1', {}, async () => 'a1', {
        explicitToolProjectIndependent: true,
      });
      await expect(
        capCache.run('tenant-c', 't', 'c1', {}, async () => 'c1', {
          explicitToolProjectIndependent: true,
        })
      ).rejects.toBeInstanceOf(IdempotencyCapacityError);
    });
  });

  describe('5. a default project the server does not enforce never scopes replay', () => {
    const UUID_B = '22222222-2222-4222-8222-222222222222';

    function mockGateway(opts: {
      projects: () => Array<{ id: string }>;
      respond: (body: Record<string, unknown>, fn: string) => Response;
      sent: Array<{ fn: string; body: Record<string, unknown> }>;
    }) {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('action=validate-key-public')) {
          return jsonResponse(200, { valid: true, userId: 'user-1', scopes: ['mcp:full'] });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        const body = (parsed.body ?? {}) as Record<string, unknown>;
        if (body.action === 'projects') {
          return jsonResponse(200, { success: true, projects: opts.projects() });
        }
        opts.sent.push({ fn: String(parsed.functionName), body });
        return opts.respond(body, String(parsed.functionName));
      }) as typeof fetch;
    }

    it('a legacy job-status poll that got default project A is unknown, so revoking B cannot replay B’s job', async () => {
      let projects = [{ id: 'proj-a' }, { id: 'proj-b' }];
      const sent: Array<{ fn: string; body: Record<string, unknown> }> = [];
      mockGateway({
        projects: () => projects,
        sent,
        respond: () =>
          jsonResponse(200, { success: true, job: { id: 'job-b', status: 'completed' } }),
      });

      const cache = new IdempotencyCache();
      let frozen: unknown;
      const exec = vi.fn(async () => {
        const { data } = await callEdgeFunction('mcp-data', {
          action: 'job-status',
          jobId: 'job-b',
        });
        frozen = getActiveProvenanceCollector()?.freeze();
        return data;
      });
      const run = () =>
        runAsHttp(
          () =>
            cache.run('user-1', 'check_status', 'k-job-b', { job_id: 'job-b' }, exec, {
              requiredScope: 'mcp:read',
            }),
          { projectId: 'proj-a' }
        );

      await expect(run()).resolves.toEqual({
        success: true,
        job: { id: 'job-b', status: 'completed' },
      });
      // The wire still carries the default for backward compatibility.
      expect(sent[0].body.projectId).toBe('proj-a');
      expect(sent[0].body.project_id).toBe('proj-a');
      expect(frozen).toEqual({ kind: 'unknown', reason: 'resource_scoped_without_project_id' });

      // B is revoked, A stays: the job is never replayed from cache; the retry runs live.
      projects = [{ id: 'proj-a' }];
      await expect(run()).resolves.toEqual({
        success: true,
        job: { id: 'job-b', status: 'completed' },
      });
      expect(exec).toHaveBeenCalledTimes(2);
    });

    it('a default-injected call reads the response project: replay needs B, not only A', async () => {
      let projects = [{ id: 'proj-a' }, { id: UUID_B }];
      const sent: Array<{ fn: string; body: Record<string, unknown> }> = [];
      mockGateway({
        projects: () => projects,
        sent,
        respond: () => jsonResponse(200, { project_id: UUID_B, resource: 'r-b' }),
      });

      const key = 'mcp-data:test-unscoped-resource';
      RESPONSE_PROJECT_EXTRACTORS.set(key, data =>
        data &&
        typeof data === 'object' &&
        typeof (data as Record<string, unknown>).project_id === 'string'
          ? ((data as Record<string, unknown>).project_id as string)
          : null
      );
      try {
        const cache = new IdempotencyCache();
        let frozen: unknown;
        const exec = vi.fn(async () => {
          const { data } = await callEdgeFunction('mcp-data', {
            action: 'test-unscoped-resource',
            resourceId: 'r-b',
          });
          frozen = getActiveProvenanceCollector()?.freeze();
          return data;
        });
        const run = () =>
          runAsHttp(
            () =>
              cache.run('user-1', 'resource_tool', 'k-res-b', {}, exec, {
                requiredScope: 'mcp:read',
              }),
            { projectId: 'proj-a' }
          );

        await expect(run()).resolves.toEqual({ project_id: UUID_B, resource: 'r-b' });
        expect(sent[0].body.projectId).toBe('proj-a');
        expect(frozen).toEqual({ kind: 'project-scoped', projectIds: [UUID_B, 'proj-a'].sort() });

        // Both projects live: replay, no second execution.
        await expect(run()).resolves.toEqual({ project_id: UUID_B, resource: 'r-b' });
        expect(exec).toHaveBeenCalledTimes(1);

        // B revoked while A stays: replay is denied, then a retry runs live.
        projects = [{ id: 'proj-a' }];
        await expect(run()).rejects.toBeInstanceOf(IdempotencyAccessError);
        expect(exec).toHaveBeenCalledTimes(1);
        await expect(run()).resolves.toEqual({ project_id: UUID_B, resource: 'r-b' });
        expect(exec).toHaveBeenCalledTimes(2);
      } finally {
        RESPONSE_PROJECT_EXTRACTORS.delete(key);
      }
    });

    it.each([
      ['mcp-data', { action: 'job-status', jobId: 'job-b' }],
      ['mcp-data', { action: 'get-pipeline-status', pipeline_id: 'pipe-b' }],
      ['kie-task-status', { taskId: 'task-b' }],
      ['kie-task-status', { action: 'poll', taskId: 'task-b' }],
      ['kie-tts-status', { taskId: 'task-b' }],
    ] as const)(
      'an explicit projectId on %s still needs response provenance (legacy polls are account-wide)',
      async (fn, body) => {
        const sent: Array<{ fn: string; body: Record<string, unknown> }> = [];
        mockGateway({
          projects: () => [{ id: 'proj-a' }, { id: 'proj-b' }],
          sent,
          respond: () => jsonResponse(200, { success: true, status: 'completed' }),
        });

        const cache = new IdempotencyCache();
        let frozen: unknown;
        const exec = vi.fn(async () => {
          const { data } = await callEdgeFunction(fn, { ...body, projectId: 'proj-a' });
          frozen = getActiveProvenanceCollector()?.freeze();
          return data;
        });
        const run = () =>
          runAsHttp(() =>
            cache.run('user-1', `poll_${fn}`, 'k-explicit', {}, exec, {
              requiredScope: 'mcp:read',
            })
          );

        await run();
        expect(sent[0].fn).toBe(fn);
        expect(frozen).toEqual({ kind: 'unknown', reason: 'resource_scoped_without_project_id' });
        await run();
        expect(exec).toHaveBeenCalledTimes(2);
      }
    );

    it('a default-injected call that fails on the network is unknown, never scoped to A', async () => {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('action=validate-key-public')) {
          return jsonResponse(200, { valid: true, userId: 'user-1', scopes: ['mcp:full'] });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        if (parsed.body?.action === 'projects') {
          return jsonResponse(200, { success: true, projects: [{ id: 'proj-a' }] });
        }
        throw new TypeError('fetch failed');
      }) as typeof fetch;

      const cache = new IdempotencyCache();
      let frozen: unknown;
      let failureKind: unknown;
      const exec = vi.fn(async () => {
        const res = await callEdgeFunction('mcp-data', { action: 'some-resource', id: 'r-1' });
        failureKind = res.failure?.kind;
        frozen = getActiveProvenanceCollector()?.freeze();
        return { error: res.error };
      });
      const run = () =>
        runAsHttp(
          () =>
            cache.run('user-1', 'resource_tool', 'k-net', {}, exec, { requiredScope: 'mcp:read' }),
          { projectId: 'proj-a' }
        );

      await run();
      expect(failureKind).toBe('network');
      expect(frozen).toEqual({ kind: 'unknown', reason: 'resource_scoped_without_project_id' });
      await run();
      expect(exec).toHaveBeenCalledTimes(2);
    });
  });
});
