import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import {
  IdempotencyCache,
  IdempotencyCapacityError,
  IdempotencyConflictError,
  IdempotencyAccessError,
  IdempotencyAccessUnavailableError,
  IdempotencyInputError,
  noStoreIf,
  sipHash24_128,
  withToolIdempotency,
} from './idempotency.js';
import { getDefaultUserId, resolveProjectStrict } from './supabase.js';
import { callEdgeFunction } from './edge-function.js';
import { requestContext } from './request-context.js';

describe('idempotent replay ships dark', () => {
  it('with MCP_IDEMPOTENT_REPLAY unset, every request executes and nothing is replayed', async () => {
    const saved = process.env.MCP_IDEMPOTENT_REPLAY;
    delete process.env.MCP_IDEMPOTENT_REPLAY;
    try {
      const cache = new IdempotencyCache();
      const execute = vi.fn(async () => ({ ok: true }));
      await cache.run('user', 'tool', 'key', { a: 1 }, execute, 'project');
      await cache.run('user', 'tool', 'key', { a: 1 }, execute, 'project');
      // A changed payload under the same key is not a 409 either: no cache at all.
      await cache.run('user', 'tool', 'key', { a: 2 }, execute, 'project');
      expect(execute).toHaveBeenCalledTimes(3);
    } finally {
      if (saved === undefined) delete process.env.MCP_IDEMPOTENT_REPLAY;
      else process.env.MCP_IDEMPOTENT_REPLAY = saved;
    }
  });

  it('withToolIdempotency with the flag unset executes every keyed call and never checks replay access', async () => {
    const saved = process.env.MCP_IDEMPOTENT_REPLAY;
    delete process.env.MCP_IDEMPOTENT_REPLAY;
    try {
      vi.mocked(callEdgeFunction).mockClear();
      vi.mocked(resolveProjectStrict).mockClear();
      for (let i = 0; i < 3; i++) {
        vi.mocked(resolveProjectStrict).mockResolvedValueOnce({ projectId: 'project' });
        vi.mocked(getDefaultUserId).mockResolvedValueOnce('dark-user');
      }
      let n = 0;
      const execute = vi.fn(async () => ({ job_id: `job-${++n}` }));
      const args = { request_id: 'dark-key', project_id: 'project' };
      expect(await withToolIdempotency('image', args, execute)).toEqual({ job_id: 'job-1' });
      // Same key and payload: runs again (no replay).
      expect(await withToolIdempotency('image', args, execute)).toEqual({ job_id: 'job-2' });
      // Same key, different payload: runs, not a 409.
      expect(
        await withToolIdempotency('image', { ...args, prompt: 'changed' } as typeof args, execute)
      ).toEqual({ job_id: 'job-3' });
      expect(execute).toHaveBeenCalledTimes(3);
      // The live replay-access lookup never runs while replay is off.
      expect(callEdgeFunction).not.toHaveBeenCalled();
      // Project and user resolution still run before executing.
      expect(resolveProjectStrict).toHaveBeenCalledTimes(3);
    } finally {
      if (saved === undefined) delete process.env.MCP_IDEMPOTENT_REPLAY;
      else process.env.MCP_IDEMPOTENT_REPLAY = saved;
    }
  });
});

describe('IdempotencyCache', () => {
  const savedReplayFlag = process.env.MCP_IDEMPOTENT_REPLAY;
  const permitIndependent = {
    explicitToolProjectIndependent: true,
    authorizeReplay: async () => 'ok' as const,
  };
  beforeAll(() => {
    process.env.MCP_IDEMPOTENT_REPLAY = '1';
  });
  afterAll(() => {
    if (savedReplayFlag === undefined) delete process.env.MCP_IDEMPOTENT_REPLAY;
    else process.env.MCP_IDEMPOTENT_REPLAY = savedReplayFlag;
  });
  it('deduplicates canonical requests and isolates users and tools', async () => {
    const cache = new IdempotencyCache();
    const execute = vi.fn(async () => ({ job_id: 'job' }));
    await cache.run('a', 'image', 'key', { b: 2, a: 1 }, execute, permitIndependent);
    expect(
      await cache.run('a', 'image', 'key', { a: 1, b: 2 }, execute, permitIndependent)
    ).toEqual({
      job_id: 'job',
    });
    expect(execute).toHaveBeenCalledTimes(1);
    await cache.run('b', 'image', 'key', {}, execute, permitIndependent);
    await cache.run('a', 'video', 'key', {}, execute, permitIndependent);
    expect(execute).toHaveBeenCalledTimes(3);
  });
  it("at the global cap never evicts another light user's completed entry", async () => {
    const cache = new IdempotencyCache({ maxEntries: 2, maxEntriesPerUser: 10 });
    const victim = vi.fn(async () => 'victim');
    await cache.run('victim', 'image', 'k', {}, victim, permitIndependent);
    await cache.run('other', 'image', 'k', {}, async () => 'other', permitIndependent);
    // A third light user arrives at the cap: refused, not served by evicting.
    await expect(
      cache.run('third', 'image', 'k', {}, async () => 'x', permitIndependent)
    ).rejects.toBeInstanceOf(IdempotencyCapacityError);
    // The victim's identical retry still replays rather than re-running.
    expect(await cache.run('victim', 'image', 'k', {}, victim, permitIndependent)).toBe('victim');
    expect(victim).toHaveBeenCalledTimes(1);
  });
  it('counts and logs every capacity refusal by bound, without user data', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const cache = new IdempotencyCache({ maxEntries: 1, maxEntriesPerUser: 1 });
      expect(cache.capacityRejections).toEqual({ per_user: 0, global: 0 });
      let release!: () => void;
      const pending = cache.run(
        'secret-user',
        'image',
        'k',
        {},
        () => new Promise<string>(r => (release = () => r('done')))
      );
      // Same user, pending entry cannot be evicted: per-user bound.
      await expect(
        cache.run('secret-user', 'image', 'k2', {}, async () => 'x')
      ).rejects.toBeInstanceOf(IdempotencyCapacityError);
      // Another user at the global cap: global bound.
      await expect(cache.run('someone', 'image', 'k', {}, async () => 'x')).rejects.toBeInstanceOf(
        IdempotencyCapacityError
      );
      expect(cache.capacityRejections).toEqual({ per_user: 1, global: 1 });
      const lines = log.mock.calls.map(c => String(c[0]));
      expect(lines.map(l => JSON.parse(l))).toEqual([
        { event: 'idempotency_capacity_rejected', bound: 'per_user', total: 1, entries: 1 },
        { event: 'idempotency_capacity_rejected', bound: 'global', total: 1, entries: 1 },
      ]);
      expect(lines.join('\n')).not.toMatch(/secret-user|someone|k2/);
      release();
      await pending;
    } finally {
      log.mockRestore();
    }
  });
  it('does not replay a result marked noStoreIf', async () => {
    const cache = new IdempotencyCache();
    const execute = vi.fn(async () => noStoreIf(true, { content: [] }));
    await cache.run('a', 'carousel', 'k', {}, execute, permitIndependent);
    await cache.run('a', 'carousel', 'k', {}, execute, permitIndependent);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(noStoreIf(true, { a: 1 }))).toBe('{"a":1}');
    const kept = vi.fn(async () => noStoreIf(false, { content: [] }));
    await cache.run('a', 'carousel', 'k2', {}, kept, permitIndependent);
    await cache.run('a', 'carousel', 'k2', {}, kept, permitIndependent);
    expect(kept).toHaveBeenCalledTimes(1);
  });
  it('maps a lone-surrogate caller key to 400, not 500', async () => {
    const cache = new IdempotencyCache();
    const execute = vi.fn();
    await expect(
      cache.run('a', 'image', 'bad\uD800key', {}, execute, permitIndependent)
    ).rejects.toBeInstanceOf(IdempotencyInputError);
    expect(execute).not.toHaveBeenCalled();
  });
  it('isolates the same key across projects', async () => {
    const cache = new IdempotencyCache();
    const execute = vi.fn(async () => 'ok');
    await cache.run('a', 'image', 'key', { p: 1 }, execute, {
      ...permitIndependent,
      projectScope: 'project-1',
    });
    await expect(
      cache.run('a', 'image', 'key', { p: 2 }, execute, {
        ...permitIndependent,
        projectScope: 'project-2',
      })
    ).resolves.toBe('ok');
    expect(execute).toHaveBeenCalledTimes(2);
  });
  it('maps any canonicalization failure, including deep-nesting RangeError, to 400', async () => {
    const cache = new IdempotencyCache();
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 100_000; i++) deep = { d: deep };
    const execute = vi.fn();
    await expect(
      cache.run('a', 'image', 'key', deep, execute, permitIndependent)
    ).rejects.toBeInstanceOf(IdempotencyInputError);
    expect(execute).not.toHaveBeenCalled();
  });
  it('retains neither raw user ids nor caller key text in cache state', async () => {
    const cache = new IdempotencyCache();
    await cache.run(
      'user-raw-id',
      'image',
      'person@example.test',
      {},
      async () => 'ok',
      permitIndependent
    );
    const state = cache as unknown as { entries: Map<string, { userId: string }> };
    const dump = JSON.stringify([
      ...state.entries.keys(),
      ...[...state.entries.values()].map(e => e.userId),
    ]);
    expect(dump).not.toContain('user-raw-id');
    expect(dump).not.toContain('person@example.test');
  });
  it('matches published SipHash-2-4-128 reference vectors', () => {
    const key = Buffer.from([...Array(16).keys()]);
    expect(sipHash24_128(key, Buffer.alloc(0))).toBe('a3817f04ba25a8e66df67214c7550293');
    expect(sipHash24_128(key, Buffer.from([...Array(15).keys()]))).toBe(
      '5493e99933b0a8117e08ec0f97cfc3d9'
    );
  });
  it('an expired request that later fails does not evict its replacement', async () => {
    let clock = 0;
    const cache = new IdempotencyCache({ pendingTtlMs: 10, now: () => clock });
    let failOld!: (e: Error) => void;
    const stale = cache.run(
      'a',
      'image',
      'key',
      {},
      () =>
        new Promise((_, reject) => {
          failOld = reject;
        }),
      permitIndependent
    );
    clock = 20;
    const fresh = vi.fn(async () => 'fresh');
    expect(await cache.run('a', 'image', 'key', {}, fresh, permitIndependent)).toBe('fresh');
    failOld(new Error('late failure'));
    await expect(stale).rejects.toThrow('late failure');
    expect(await cache.run('a', 'image', 'key', {}, fresh, permitIndependent)).toBe('fresh');
    expect(fresh).toHaveBeenCalledTimes(1);
  });
  it('rejects changed payloads and shares in-flight requests', async () => {
    const cache = new IdempotencyCache();
    let finish!: (v: string) => void;
    const execute = vi.fn(
      () =>
        new Promise<string>(resolve => {
          finish = resolve;
        })
    );
    const first = cache.run('a', 'image', 'key', {}, execute, permitIndependent);
    const second = cache.run('a', 'image', 'key', {}, execute, permitIndependent);
    await expect(
      cache.run('a', 'image', 'key', { changed: true }, execute, permitIndependent)
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    finish('done');
    expect(await Promise.all([first, second])).toEqual(['done', 'done']);
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it('does not pin thrown or structured errors', async () => {
    const cache = new IdempotencyCache();
    const execute = vi
      .fn()
      .mockRejectedValueOnce(new Error('failed'))
      .mockResolvedValueOnce({ isError: true })
      .mockResolvedValue({ ok: true });
    await expect(cache.run('a', 'image', 'key', {}, execute, permitIndependent)).rejects.toThrow(
      'failed'
    );
    await cache.run('a', 'image', 'key', {}, execute, permitIndependent);
    await cache.run('a', 'image', 'key', {}, execute, permitIndependent);
    await cache.run('a', 'image', 'key', {}, execute, permitIndependent);
    expect(execute).toHaveBeenCalledTimes(3);
  });
  it('re-checks live access before every replay; a revoked caller never gets the cached result', async () => {
    const cache = new IdempotencyCache();
    const execute = vi.fn(async () => ({ data: 'project-secret' }));
    let verdict: 'ok' | 'denied' | 'unavailable' = 'ok';
    const authorizeReplay = vi.fn(async () => verdict);
    const run = () =>
      cache.run('user', 'tool', 'key', { a: 1 }, execute, {
        projectScope: 'project',
        explicitToolProjectIndependent: true,
        authorizeReplay,
      });
    await run();
    expect(authorizeReplay).not.toHaveBeenCalled();
    await expect(run()).resolves.toEqual({ data: 'project-secret' });
    expect(authorizeReplay).toHaveBeenCalledTimes(1);
    verdict = 'unavailable';
    await expect(run()).rejects.toBeInstanceOf(IdempotencyAccessUnavailableError);
    verdict = 'denied';
    await expect(run()).rejects.toBeInstanceOf(IdempotencyAccessError);
    expect(execute).toHaveBeenCalledTimes(1);
    verdict = 'ok';
    await run();
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('expires results and evicts least recently used completed entries', async () => {
    let now = 0;
    const cache = new IdempotencyCache({ ttlMs: 100, maxEntries: 2, now: () => now });
    const execute = vi.fn(async () => 'ok');
    await cache.run('a', 'tool', '1', {}, execute, permitIndependent);
    await cache.run('a', 'tool', '2', {}, execute, permitIndependent);
    await cache.run('a', 'tool', '1', {}, execute, permitIndependent);
    await cache.run('a', 'tool', '3', {}, execute, permitIndependent);
    await cache.run('a', 'tool', '2', {}, execute, permitIndependent);
    expect(execute).toHaveBeenCalledTimes(4);
    now = 101;
    await cache.run('a', 'tool', '2', {}, execute, permitIndependent);
    expect(execute).toHaveBeenCalledTimes(5);
  });
  it('never evicts active work at capacity, and validates bounds', async () => {
    expect(() => new IdempotencyCache({ maxEntries: 0 })).toThrow();
    const cache = new IdempotencyCache({ maxEntries: 1 });
    let finish!: (v: string) => void;
    const pending = cache.run(
      'a',
      'tool',
      '1',
      {},
      () =>
        new Promise<string>(resolve => {
          finish = resolve;
        }),
      permitIndependent
    );
    await expect(
      cache.run('a', 'tool', '2', {}, async () => 'bad', permitIndependent)
    ).rejects.toThrow('capacity');
    finish('ok');
    await pending;
  });
  it('isolates per-user eviction under sustained tenant churn (P1-1)', async () => {
    const cache = new IdempotencyCache({ maxEntries: 10, maxEntriesPerUser: 2 });
    const execB = vi.fn(async () => 'b-ok');
    const execA = vi.fn(async () => 'a-ok');
    await cache.run('tenant-b', 'image', 'b1', {}, execB, permitIndependent);
    await cache.run('tenant-a', 'image', 'a1', {}, execA, permitIndependent);
    await cache.run('tenant-a', 'image', 'a2', {}, execA, permitIndependent);
    await cache.run('tenant-a', 'image', 'a3', {}, execA, permitIndependent);
    expect(await cache.run('tenant-b', 'image', 'b1', {}, execB, permitIndependent)).toBe('b-ok');
    expect(execB).toHaveBeenCalledTimes(1);
    await cache.run('tenant-a', 'image', 'a1', {}, execA, permitIndependent);
    expect(execA).toHaveBeenCalledTimes(4);
  });
  it('rejects lone-surrogate payloads with IdempotencyInputError and expires stale pending entries', async () => {
    let now = 0;
    const cache = new IdempotencyCache({ pendingTtlMs: 50, now: () => now });
    await expect(
      cache.run('a', 'tool', 'bad', '\ud800', async () => 'no', permitIndependent)
    ).rejects.toBeInstanceOf(IdempotencyInputError);
    const hung = cache.run(
      'a',
      'tool',
      'hung',
      {},
      () => new Promise<string>(() => undefined),
      permitIndependent
    );
    void hung;
    now = 51;
    const retried = vi.fn(async () => 'recovered');
    expect(await cache.run('a', 'tool', 'hung', {}, retried, permitIndependent)).toBe('recovered');
    expect(retried).toHaveBeenCalledTimes(1);
  });
});

describe('withToolIdempotency', () => {
  const savedReplayFlag = process.env.MCP_IDEMPOTENT_REPLAY;
  const savedApiKey = process.env.SOCIALNEURON_API_KEY;
  const verifyTokenUncached = vi.fn(async () => ({
    kind: 'ok' as const,
    userId: 'generation-user',
    authInfo: {
      token: 'snk_test_key',
      clientId: 'api-key',
      scopes: ['mcp:write'],
      extra: { userId: 'generation-user', authMode: 'api-key' },
    },
  }));
  beforeAll(() => {
    process.env.MCP_IDEMPOTENT_REPLAY = '1';
    process.env.SOCIALNEURON_API_KEY = 'snk_test_key';
  });
  afterAll(() => {
    if (savedReplayFlag === undefined) delete process.env.MCP_IDEMPOTENT_REPLAY;
    else process.env.MCP_IDEMPOTENT_REPLAY = savedReplayFlag;
    if (savedApiKey === undefined) delete process.env.SOCIALNEURON_API_KEY;
    else process.env.SOCIALNEURON_API_KEY = savedApiKey;
  });
  it('preserves the legacy path when no request_id is supplied', async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    await withToolIdempotency('generate_image', {}, execute);
    await withToolIdempotency('generate_image', {}, execute);
    expect(execute).toHaveBeenCalledTimes(2);
  });
  it('deduplicates completed generation and maps payload conflicts', async () => {
    vi.mocked(resolveProjectStrict).mockResolvedValue({ projectId: 'project' });
    vi.mocked(callEdgeFunction).mockResolvedValue({
      status: 200,
      data: { success: true, projects: [{ id: 'project' }] },
      error: null,
    });
    vi.mocked(getDefaultUserId).mockResolvedValue('generation-user');
    const execute = vi.fn(async () => ({ job_id: 'job' }));
    const args = { request_id: 'request-generation', project_id: 'project', prompt: 'one' };
    const runWithContext = <R>(fn: () => Promise<R>) =>
      requestContext.run(
        {
          authMode: 'api-key',
          userId: 'generation-user',
          scopes: ['mcp:write'],
          token: 'snk_test_key',
        },
        fn
      );
    await runWithContext(async () => {
      await withToolIdempotency('generate_image', args, execute, { verifyTokenUncached });
      expect(
        await withToolIdempotency('generate_image', args, execute, { verifyTokenUncached })
      ).toEqual({ job_id: 'job' });
      const changed = await withToolIdempotency(
        'generate_image',
        { ...args, project_id: 'other' },
        execute,
        { verifyTokenUncached }
      );
      expect(changed).toEqual({ job_id: 'job' });
      const conflict = await withToolIdempotency(
        'generate_image',
        { ...args, request_id: args.request_id, prompt: 'two' } as typeof args,
        execute,
        { verifyTokenUncached }
      );
      expect(conflict).toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'idempotency_conflict', status: 409 } },
      });
      expect(execute).toHaveBeenCalledTimes(1);
      vi.mocked(callEdgeFunction).mockResolvedValueOnce({
        status: 200,
        data: { success: true, projects: [{ id: 'some-other-project' }] },
        error: null,
      });
      expect(
        await withToolIdempotency('generate_image', args, execute, { verifyTokenUncached })
      ).toMatchObject({
        isError: true,
        structuredContent: { error: { error_type: 'permission_denied' } },
      });
      expect(execute).toHaveBeenCalledTimes(1);
      vi.mocked(resolveProjectStrict).mockResolvedValueOnce({ error: 'Access revoked' });
      expect(
        await withToolIdempotency('generate_image', args, execute, { verifyTokenUncached })
      ).toMatchObject({ isError: true });
      expect(execute).toHaveBeenCalledTimes(1);
    });
  });
  it('maps invalid canonical payloads to validation_error', async () => {
    vi.mocked(resolveProjectStrict).mockResolvedValueOnce({ projectId: 'project' });
    vi.mocked(getDefaultUserId).mockResolvedValueOnce('generation-user');
    const execute = vi.fn();
    const res = await withToolIdempotency(
      'generate_image',
      { request_id: 'req-bad', bad: '\ud800' } as unknown as {
        request_id?: string;
        project_id?: string;
      },
      execute
    );
    expect(res).toMatchObject({
      isError: true,
      structuredContent: {
        error: { error_type: 'validation_error', code: 'invalid_idempotency_payload', status: 400 },
      },
    });
    expect(execute).not.toHaveBeenCalled();
  });
  it('fails closed without an authenticated user', async () => {
    vi.mocked(resolveProjectStrict).mockResolvedValueOnce({ projectId: 'project' });
    vi.mocked(getDefaultUserId).mockResolvedValueOnce(null);
    const execute = vi.fn();
    expect(
      await withToolIdempotency('generate_image', { request_id: 'anonymous' }, execute)
    ).toMatchObject({
      isError: true,
    });
    expect(execute).not.toHaveBeenCalled();
  });
});
