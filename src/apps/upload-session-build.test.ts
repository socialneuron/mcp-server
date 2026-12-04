import { describe, expect, it } from 'vitest';
import { renderSingleHtml } from '../../apps/upload-session/build.mjs';

const marker = '<script type="module" src="/src/mcp-app.ts"></script>';
const output = (text = 'globalThis.fixture = 1;') => ({
  outputFiles: [{ path: '/app.js', text }],
  metafile: { outputs: { '/app.js': { imports: [] } } },
});

describe('upload App single HTML build contract', () => {
  it('inlines executable code without a script URL', () => {
    expect(renderSingleHtml('<html>' + marker + '</html>', output())).toBe(
      '<html><script>globalThis.fixture = 1;</script></html>'
    );
  });
  it('escapes case-insensitive closing script sequences in bundled strings', () => {
    const html = renderSingleHtml(
      marker,
      output('globalThis.fixture = "</ScRiPt><script>bad()</script>";')
    );
    expect(html.match(/<\/script/gi)).toHaveLength(1);
    expect(html).toContain('<\\/ScRiPt>');
  });
  it.each([
    '<html></html>',
    '<script type="module" src="wrong.js"></script>',
    marker + marker,
    marker + '<script src="other.js"></script>',
  ])('rejects missing, repeated, or additional script markers', template => {
    expect(() => renderSingleHtml(template, output())).toThrow(/script/i);
  });
  it.each([
    { outputFiles: [] },
    { outputFiles: [output().outputFiles[0], output().outputFiles[0]] },
  ])('rejects zero or multiple output files', ({ outputFiles }) => {
    expect(() => renderSingleHtml(marker, { ...output(), outputFiles })).toThrow(/output/i);
  });
  it('rejects non-JavaScript output', () => {
    expect(() =>
      renderSingleHtml(marker, { ...output(), outputFiles: [{ path: '/app.css', text: '' }] })
    ).toThrow(/output/i);
  });
  it('rejects a remaining external bundle import', () => {
    expect(() =>
      renderSingleHtml(marker, {
        ...output(),
        metafile: {
          outputs: { '/app.js': { imports: [{ path: 'external.js', external: true }] } },
        },
      })
    ).toThrow(/import/i);
  });
  it('rejects external stylesheet references in the template', () => {
    expect(() =>
      renderSingleHtml('<link rel="stylesheet" href="remote.css">' + marker, output())
    ).toThrow(/asset/i);
  });
});
