import { describe, expect, it, vi } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { registerInsightsTools } from './insights.js';

describe('hosted performance insights', () => {
  const projectId = '11111111-1111-4111-8111-111111111111';

  it('forwards the requested 90-day insight window and reports it in JSON and text', async () => {
    const server = createMockServer();
    registerInsightsTools(server as never);
    for (const response_format of ['json', 'text']) {
      vi.mocked(callEdgeFunction).mockResolvedValueOnce({
        data: { success: true, insights: [] },
        error: null,
      });
      const result = await server.getHandler('get_performance_insights')!({
        days: 90,
        project_id: projectId,
        response_format,
      });
      expect(callEdgeFunction).toHaveBeenLastCalledWith(
        'mcp-data',
        expect.objectContaining({ action: 'performance-insights', days: 90 })
      );
      expect(result.structuredContent.data.days).toBe(90);
      if (response_format === 'json') {
        expect(JSON.parse(result.content[0].text).data.days).toBe(90);
      } else {
        expect(result.content[0].text).toBe(
          'No performance insights found for the last 30 days. Cached insights must be unexpired and meet the 30-day freshness limit, even for a 90-day measurement period.'
        );
      }
    }
  });
});
