/**
 * Stand-in for the MCP Apps SDK in view tests. The SDK is installed only inside
 * each app's own folder, so vitest.config.ts points the import here and the
 * tests run without `npm run install:apps`.
 */
export class App {}
