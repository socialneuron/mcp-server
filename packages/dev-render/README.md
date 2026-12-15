# Local demo renderer

This private developer package is excluded from npm client installs. Cloud tools use the
server's template catalog and job API. They need no local renderer.

Run `npm ci --ignore-scripts` in the repository root, then `npm run build:dev-render`.
The package uses the repository's TypeScript, esbuild, Zod and MCP SDK. It installs its own
locked Remotion pair. Import `registerDemoRenderTool` from `packages/dev-render/dist/index.js`
only in a trusted local developer harness. The working directory must contain a trusted
`remotion/index.ts` project. A render writes to `public/videos/`.

Installing this package does not enable the tool in the published server or any hosted profile.
The normal server tests exercise the handler with a mocked renderer. The separate build checks
the actual renderer types without invoking a render.
