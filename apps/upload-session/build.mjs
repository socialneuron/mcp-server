import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = dirname(fileURLToPath(import.meta.url));
const entryMarker = '<script type="module" src="/src/mcp-app.ts"></script>';

/** Keep the resource self-contained and fail when the template/build contract drifts. */
export function renderSingleHtml(template, result) {
  if (
    template.split(entryMarker).length !== 2 ||
    (template.match(/<script\b/gi) ?? []).length !== 1
  ) {
    throw new Error('Expected exactly one known entry script in the App template');
  }
  if (/<(?:link|img|iframe|source|video|audio)\b[^>]*\b(?:href|src)\s*=/i.test(template)) {
    throw new Error('External template assets are not supported');
  }
  if (result.outputFiles?.length !== 1 || !result.outputFiles[0].path.endsWith('.js')) {
    throw new Error('Expected exactly one JavaScript output');
  }
  const outputs = Object.values(result.metafile?.outputs ?? {});
  if (outputs.length !== 1 || outputs.some(output => output.imports.length !== 0)) {
    throw new Error('Bundled App must not retain imports');
  }
  const code = result.outputFiles[0].text.replace(
    /<\/script/gi,
    closing => '<\\/' + closing.slice(2)
  );
  return template.replace(entryMarker, () => '<script>' + code + '</script>');
}

async function buildApp() {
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
  console.log('Built dist/mcp-app.html (' + Buffer.byteLength(html) + ' bytes)');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildApp();
}
