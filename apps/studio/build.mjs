import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderSingleHtml } from '../upload-session/build.mjs';

// One self-contained file for the calendar, results and picture views. The look comes from the
// post review view, so there is one set of colours, type and network drawings.
const appRoot = dirname(fileURLToPath(import.meta.url));
const result = await build({
  absWorkingDir: appRoot,
  entryPoints: ['src/mcp-app.ts'],
  nodePaths: [join(appRoot, '../media-preview/node_modules')],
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
const shared = (await readFile(join(appRoot, '../post-review/mcp-app.html'), 'utf8')).match(
  /<style>([\s\S]*?)<\/style>/
)?.[1];
const marker = '/* shared styles */';
const template = await readFile(join(appRoot, 'mcp-app.html'), 'utf8');
if (!shared || template.split(marker).length !== 2) throw new Error('Shared styles not found');
const html = renderSingleHtml(
  template.replace(marker, () => shared),
  result
);
await mkdir(join(appRoot, 'dist'), { recursive: true });
await writeFile(join(appRoot, 'dist/mcp-app.html'), html);
console.log('Built studio/dist/mcp-app.html (' + Buffer.byteLength(html) + ' bytes)');
