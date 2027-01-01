import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@modelcontextprotocol/ext-apps': new URL('./src/apps/ext-apps-stub.ts', import.meta.url)
        .pathname,
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'apps/studio/src/**/*.test.ts'],
    setupFiles: ['src/test-setup.ts'],
  },
});
