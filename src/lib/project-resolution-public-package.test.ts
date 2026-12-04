import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callEdgeFunction } from './edge-function.js';

// Import the REAL supabase module — the global test-setup mocks it via
// './lib/supabase.js'. Same unmock convention as project-resolution-isolation.test.ts.
vi.unmock('./supabase.js');
vi.unmock('../lib/supabase.js');

// The only transport available to the PUBLIC npm package: mcp-data via the
// gateway. `callEdgeFunction` is globally mocked in test-setup; each test sets
// its own resolved value below. We deliberately do NOT mock
// `@supabase/supabase-js`: if the code wrongly reaches getSupabaseClient()
// (which throws without a service key — the #2803 bug), it fails loudly.
const mockCallEdge = vi.mocked(callEdgeFunction);

/** A single mcp-data `projects` action row, in the EF's response shape. */
function projectRow(id: string, name: string) {
  return { id, name, hasConnectedAccounts: false, platforms: [] as string[] };
}

/** Make callEdgeFunction('mcp-data', {action:'projects'}) resolve to these rows. */
function mockProjectsEf(rows: ReturnType<typeof projectRow>[]) {
  mockCallEdge.mockResolvedValue({
    data: { success: true, projects: rows },
    error: null,
  } as never);
}

// ===========================================================================
// #2803 — sole-project auto-resolution for public-package / no-service-key
// users. Before the fix, getDefaultProjectId()'s sole-project branch resolved
// ONLY via the direct-DB client (getSupabaseClient()), which THROWS when no
// SUPABASE_SERVICE_KEY is set (the public npm package). The empty catch
// swallowed the throw → null → a false "project_id is required" error even
// though the user has exactly ONE project. This suite exercises the EF
// transport path with NO service key configured.
// ===========================================================================
describe('#2803 sole-project resolution without a service key (public package)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    // No service key of any kind — this is the public-package configuration.
    delete process.env.SOCIALNEURON_SERVICE_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SOCIALNEURON_PROJECT_ID;
    process.env.SOCIALNEURON_SUPABASE_URL = 'https://example.supabase.co';
    process.env.SOCIALNEURON_USER_ID = 'user-a';
    mockCallEdge.mockReset();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    mockCallEdge.mockReset();
  });

  describe('getDefaultProjectId', () => {
    it('auto-resolves the sole accessible project via the mcp-data EF', async () => {
      mockProjectsEf([projectRow('project-only', 'Only Brand')]);
      const { getDefaultProjectId } = await import('./supabase.js');

      await expect(getDefaultProjectId()).resolves.toBe('project-only');
      // It must reach the EF, not the direct-DB client.
      expect(mockCallEdge).toHaveBeenCalledWith(
        'mcp-data',
        expect.objectContaining({ action: 'projects', userId: 'user-a' }),
        expect.objectContaining({ skipProjectIdEnrichment: true })
      );
    });

    it('fails closed (null) when the user has ZERO projects', async () => {
      mockProjectsEf([]);
      const { getDefaultProjectId } = await import('./supabase.js');

      await expect(getDefaultProjectId()).resolves.toBeNull();
    });

    it('fails closed (null) when the user has 2+ projects (never guesses)', async () => {
      mockProjectsEf([projectRow('project-a', 'Brand A'), projectRow('project-b', 'Brand B')]);
      const { getDefaultProjectId } = await import('./supabase.js');

      await expect(getDefaultProjectId()).resolves.toBeNull();
    });

    it('fails closed (null) — never throws — when the EF call errors', async () => {
      mockCallEdge.mockResolvedValue({ data: null, error: 'boom' } as never);
      const { getDefaultProjectId } = await import('./supabase.js');

      await expect(getDefaultProjectId()).resolves.toBeNull();
    });
  });

  describe('resolveProjectStrict', () => {
    it('resolves the sole project id for a public-package user (the #2803 fix)', async () => {
      mockProjectsEf([projectRow('project-only', 'Only Brand')]);
      const { resolveProjectStrict } = await import('./supabase.js');

      const result = await resolveProjectStrict();

      expect(result.projectId).toBe('project-only');
      expect(result.error).toBeUndefined();
    });

    it('fails closed with the generic error and NO metadata when 2+ projects exist', async () => {
      mockProjectsEf([projectRow('project-a', 'Brand A'), projectRow('project-b', 'Brand B')]);
      const { resolveProjectStrict } = await import('./supabase.js');

      const result = await resolveProjectStrict();

      expect(result.projectId).toBeUndefined();
      // Non-disclosure invariant (mirrors project-resolution-isolation.test.ts):
      // this resolver is shared by tools whose key scope does not grant a
      // project list, so failures must never leak names/ids.
      expect(result.error).toBe(
        'project_id is required. Configure an explicit project or use an API key scoped to exactly one project.'
      );
      expect(result.error).not.toContain('Brand A');
      expect(result.error).not.toContain('Brand B');
      expect(result.error).not.toContain('project-a');
      expect(result.error).not.toContain('project-b');
      expect(result.projects).toBeUndefined();
    });

    it('fails closed with the generic error when ZERO projects exist', async () => {
      mockProjectsEf([]);
      const { resolveProjectStrict } = await import('./supabase.js');

      const result = await resolveProjectStrict();

      expect(result.projectId).toBeUndefined();
      expect(result.error).toContain('project_id is required');
      expect(result.projects).toBeUndefined();
    });

    it('still passes an explicit project_id straight through (no EF call)', async () => {
      const { resolveProjectStrict } = await import('./supabase.js');

      const result = await resolveProjectStrict('explicit-project');

      expect(result).toEqual({ projectId: 'explicit-project' });
      expect(mockCallEdge).not.toHaveBeenCalled();
    });
  });
});
