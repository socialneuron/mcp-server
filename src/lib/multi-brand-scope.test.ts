import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('./supabase.js');
vi.unmock('../lib/supabase.js');

const ALL_BRANDS = [
  { id: 'brand-a', name: 'Alpha' },
  { id: 'brand-b', name: 'Beta' },
  { id: 'brand-c', name: 'Outside' },
];

const accountRows = [
  { project_id: 'brand-a', status: 'active', platform: 'youtube' },
  { project_id: 'brand-c', status: 'active', platform: 'youtube' },
];

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn((table: string) => {
      if (table === 'organization_members') {
        const query = {
          select: vi.fn(() => query),
          eq: vi.fn(async () => ({ data: [{ organization_id: 'org-a' }], error: null })),
        };
        return query;
      }
      if (table === 'projects') {
        const limited = { data: ALL_BRANDS.slice(0, 2), error: null };
        const ordered = Object.assign(Promise.resolve({ data: ALL_BRANDS, error: null }), {
          limit: vi.fn(async () => limited),
        });
        const query = {
          select: vi.fn(() => query),
          in: vi.fn(() => query),
          order: vi.fn(() => ordered),
        };
        return query;
      }
      if (table === 'connected_accounts') {
        const query = {
          select: vi.fn(() => query),
          eq: vi.fn(() => query),
          in: vi.fn(async () => ({ data: accountRows, error: null })),
        };
        return query;
      }
      throw new Error(`unexpected table ${table}`);
    }),
  })),
}));

async function loadModules() {
  vi.resetModules();
  // These names count only for the HTTP server.
  process.env.MCP_TRANSPORT = 'http';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role';
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  const supabase = await import('./supabase.js');
  const { requestContext, parseCredentialProjectIds } = await import('./request-context.js');
  return { ...supabase, requestContext, parseCredentialProjectIds };
}

function context(projectId: string | null, projectIds: string[] | null) {
  return {
    userId: 'user-1',
    scopes: ['mcp:read', 'mcp:write'],
    token: 'token',
    creditsUsed: 0,
    assetsGenerated: 0,
    projectId,
    projectIds,
  };
}

describe('multi-brand credential scope', () => {
  const savedSelector = process.env.SOCIALNEURON_PROJECT_ID;

  beforeEach(() => {
    delete process.env.SOCIALNEURON_PROJECT_ID;
  });

  afterEach(() => {
    if (savedSelector === undefined) delete process.env.SOCIALNEURON_PROJECT_ID;
    else process.env.SOCIALNEURON_PROJECT_ID = savedSelector;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  describe('getDefaultProjectId', () => {
    it('never picks a brand for a credential holding several', async () => {
      const m = await loadModules();
      const result = await m.requestContext.run(context(null, ['brand-a', 'brand-b']), () =>
        m.getDefaultProjectId()
      );
      expect(result).toBeNull();
    });

    it('uses the only brand of a one-brand set', async () => {
      const m = await loadModules();
      const result = await m.requestContext.run(context(null, ['brand-a']), () =>
        m.getDefaultProjectId()
      );
      expect(result).toBe('brand-a');
    });

    async function loadStdio(projectIds: string[]) {
      const m = await loadModules();
      vi.doMock('../cli/credentials.js', () => ({ loadApiKey: vi.fn(async () => 'snk_test_key') }));
      vi.doMock('../auth/api-keys.js', () => ({
        validateApiKey: vi.fn(async () => ({
          valid: true,
          userId: 'user-1',
          scopes: ['mcp:read'],
          projectId: null,
          projectIds,
        })),
      }));
      await m.initializeAuth();
      return m;
    }

    afterEach(() => {
      vi.doUnmock('../cli/credentials.js');
      vi.doUnmock('../auth/api-keys.js');
    });

    it('lets SOCIALNEURON_PROJECT_ID select a brand inside the set on stdio', async () => {
      process.env.SOCIALNEURON_PROJECT_ID = 'brand-b';
      const m = await loadStdio(['brand-a', 'brand-b']);
      await expect(m.getDefaultProjectId()).resolves.toBe('brand-b');
    });

    it('ignores SOCIALNEURON_PROJECT_ID outside the set on stdio', async () => {
      process.env.SOCIALNEURON_PROJECT_ID = 'brand-c';
      const m = await loadStdio(['brand-a', 'brand-b']);
      await expect(m.getDefaultProjectId()).resolves.toBeNull();
    });

    it('never lets a process-level selector choose a brand for an HTTP request', async () => {
      process.env.SOCIALNEURON_PROJECT_ID = 'brand-b';
      const m = await loadModules();
      const result = await m.requestContext.run(context(null, ['brand-a', 'brand-b']), () =>
        m.getDefaultProjectId()
      );
      expect(result).toBeNull();
    });

    it('leaves a scalar key unchanged when no set is present', async () => {
      const m = await loadModules();
      const result = await m.requestContext.run(context('brand-c', null), () =>
        m.getDefaultProjectId()
      );
      expect(result).toBe('brand-c');
    });
  });

  describe('listAccessibleProjectsWithAccountStatus', () => {
    it('shows only the brands in the set', async () => {
      const m = await loadModules();
      const projects = await m.requestContext.run(context(null, ['brand-a', 'brand-b']), () =>
        m.listAccessibleProjectsWithAccountStatus('user-1')
      );
      expect(projects.map(p => p.id)).toEqual(['brand-a', 'brand-b']);
    });

    it('lists every brand when the credential has no set', async () => {
      const m = await loadModules();
      const projects = await m.requestContext.run(context(null, null), () =>
        m.listAccessibleProjectsWithAccountStatus('user-1')
      );
      expect(projects.map(p => p.id)).toEqual(['brand-a', 'brand-b', 'brand-c']);
    });
  });

  describe('resolveProjectForConnectedAccountTool', () => {
    it('never auto-resolves from connected accounts for several brands', async () => {
      const m = await loadModules();
      const result = await m.requestContext.run(context(null, ['brand-a', 'brand-b']), () =>
        m.resolveProjectForConnectedAccountTool(undefined, 'youtube')
      );
      expect(result.projectId).toBeUndefined();
      expect(result.autoResolvedNote).toBeUndefined();
      expect(result.error).toContain('Alpha (brand-a)');
      expect(result.error).toContain('Beta (brand-b)');
      expect(result.error).not.toContain('Outside');
      expect(result.error).not.toContain('brand-c');
    });

    it('refuses a named brand outside the set', async () => {
      const m = await loadModules();
      const result = await m.requestContext.run(context(null, ['brand-a', 'brand-b']), () =>
        m.resolveProjectForConnectedAccountTool('brand-c')
      );
      expect(result.projectId).toBeUndefined();
      expect(result.error).toContain('not one of the brands');
    });

    it('accepts a named brand inside the set', async () => {
      const m = await loadModules();
      const result = await m.requestContext.run(context(null, ['brand-a', 'brand-b']), () =>
        m.resolveProjectForConnectedAccountTool('brand-b')
      );
      expect(result.projectId).toBe('brand-b');
    });

    it('keeps the existing auto-resolve for an unscoped key', async () => {
      const m = await loadModules();
      const result = await m.requestContext.run(context(null, null), () =>
        m.resolveProjectForConnectedAccountTool(undefined, 'tiktok')
      );
      expect(result.autoResolvedNote).toBeUndefined();
      expect(result.error).toContain('Outside');
    });
  });

  describe('resolveProjectStrict', () => {
    it('names the allowed brands when several are held', async () => {
      const m = await loadModules();
      const result = await m.requestContext.run(context(null, ['brand-a', 'brand-b']), () =>
        m.resolveProjectStrict()
      );
      expect(result.projectId).toBeUndefined();
      expect(result.error).toContain('Alpha (brand-a)');
      expect(result.error).not.toContain('Outside');
    });

    it('still names the ids if the brand names cannot be loaded', async () => {
      const m = await loadModules();
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      const result = await m.requestContext.run(context(null, ['brand-a', 'brand-b']), () =>
        m.resolveProjectStrict()
      );
      expect(result.error).toContain('brand-a');
      expect(result.error).toContain('brand-b');
    });

    it('refuses a named brand outside the set', async () => {
      const m = await loadModules();
      const result = await m.requestContext.run(context(null, ['brand-a', 'brand-b']), () =>
        m.resolveProjectStrict('brand-c')
      );
      expect(result.projectId).toBeUndefined();
      expect(result.error).toContain('not one of the brands');
    });

    it('keeps the plain error for a credential with no set', async () => {
      const m = await loadModules();
      const result = await m.requestContext.run(context(null, null), () =>
        m.resolveProjectStrict('brand-c')
      );
      expect(result.projectId).toBe('brand-c');
    });
  });

  describe('parseCredentialProjectIds', () => {
    it('treats an absent set as no set', async () => {
      const { parseCredentialProjectIds } = await loadModules();
      expect(parseCredentialProjectIds(undefined)).toBeNull();
      expect(parseCredentialProjectIds(null)).toBeNull();
    });

    it('returns a valid set without duplicates', async () => {
      const { parseCredentialProjectIds } = await loadModules();
      expect(parseCredentialProjectIds(['a', 'b', 'a'])).toEqual(['a', 'b']);
    });

    it.each([[[]], ['brand-a'], [[1]], [['']], [{}]])(
      'refuses a malformed set instead of reading it as unscoped: %j',
      async value => {
        const { parseCredentialProjectIds } = await loadModules();
        expect(() => parseCredentialProjectIds(value)).toThrow(/project scope/i);
      }
    );
  });
});
