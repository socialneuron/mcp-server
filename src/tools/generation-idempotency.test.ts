import { describe, it, expect, vi } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerContentTools } from './content.js';
import { registerCarouselTools } from './carousel.js';
import { registerRemotionTools } from './remotion.js';
import { registerMusicTools } from './music.js';
import { withToolIdempotency } from '../lib/idempotency.js';

vi.mock('../lib/idempotency.js', () => ({
  withToolIdempotency: vi.fn(async () => ({ content: [{ type: 'text', text: 'cached-result' }] })),
}));

describe('generation request_id wiring', () => {
  it.each([
    ['generate_image', registerContentTools],
    ['generate_video', registerContentTools],
    ['generate_music', registerMusicTools],
    ['create_carousel', registerCarouselTools],
    ['render_template_video', registerRemotionTools],
  ] as const)(
    '%s exposes an optional UUID and passes the complete request to deduplication',
    async (name, register) => {
      const server = createMockServer();
      register(server as never);
      const schema = server.tool.mock.calls.find(call => call[0] === name)![2];
      expect(schema.request_id.safeParse(undefined).success).toBe(true);
      expect(schema.request_id.safeParse('invalid').success).toBe(false);
      const args = {
        request_id: '11111111-1111-4111-8111-111111111111',
        project_id: 'p',
        ...(name === 'create_carousel' ? { topic: 'test' } : { prompt: 'test' }),
      };
      expect(await server.getHandler(name)!(args)).toEqual({
        content: [{ type: 'text', text: 'cached-result' }],
      });
      expect(withToolIdempotency).toHaveBeenLastCalledWith(name, args, expect.any(Function));
    }
  );
});
