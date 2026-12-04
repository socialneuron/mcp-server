import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerDistributionTools } from './distribution.js';
import { resolveProjectStrict } from '../lib/supabase.js';
import { callEdgeFunction } from '../lib/edge-function.js';

describe('find_next_slots project and availability failures', () => {
  const args = {
    project_id: 'foreign-project',
    platforms: ['instagram'],
    count: 3,
    min_gap_hours: 4,
    response_format: 'json',
  };
  beforeEach(() => vi.clearAllMocks());
  it('rejects a foreign project before querying its posts', async () => {
    vi.mocked(resolveProjectStrict).mockResolvedValueOnce({ error: 'Project access denied.' });
    const server = createMockServer();
    registerDistributionTools(server as never);
    const result = await server.getHandler('find_next_slots')!(args);
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.error_type).toBe('permission_denied');
    expect(callEdgeFunction).not.toHaveBeenCalled();
  });
  it('does not present failed schedule reads as available slots', async () => {
    vi.mocked(resolveProjectStrict).mockResolvedValueOnce({ projectId: 'owned-project' });
    vi.mocked(callEdgeFunction).mockResolvedValueOnce({
      data: null,
      error: 'upstream unavailable',
    });
    const server = createMockServer();
    registerDistributionTools(server as never);
    const result = await server.getHandler('find_next_slots')!(args);
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.error_type).toBe('upstream_error');
    expect(result.structuredContent.slots).toBeUndefined();
    expect(callEdgeFunction).toHaveBeenCalledWith(
      'mcp-data',
      expect.objectContaining({ project_id: 'owned-project' })
    );
  });
  it('returns slots only after a successful strictly scoped schedule read', async () => {
    vi.mocked(resolveProjectStrict).mockResolvedValueOnce({ projectId: 'owned-project' });
    vi.mocked(callEdgeFunction).mockResolvedValueOnce({ data: { posts: [] }, error: null });
    const server = createMockServer();
    registerDistributionTools(server as never);
    const result = await server.getHandler('find_next_slots')!(args);
    expect(result.isError).toBe(false);
    expect(resolveProjectStrict).toHaveBeenCalledWith('foreign-project');
    expect(callEdgeFunction).toHaveBeenCalledWith(
      'mcp-data',
      expect.objectContaining({ project_id: 'owned-project' })
    );
  });
});
