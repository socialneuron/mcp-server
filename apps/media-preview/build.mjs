import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderSingleHtml } from '../upload-session/build.mjs';

// Reuse the checked single-file bundler contract; no network assets or installs.
const appRoot = dirname(fileURLToPath(import.meta.url));
const result = await build({
  absWorkingDir: appRoot,
  entryPoints: ['src/mcp-app.ts'],
  outfile: 'app.js',
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  minify: true,
  legalComments: 'inline',
  write: false,
  metafile: true,
});
const html = renderSingleHtml(await readFile(join(appRoot, 'mcp-app.html'), 'utf8'), result);
await mkdir(join(appRoot, 'dist'), { recursive: true });
await writeFile(join(appRoot, 'dist/mcp-app.html'), html);
console.log('Built media-preview/dist/mcp-app.html (' + Buffer.byteLength(html) + ' bytes)');
