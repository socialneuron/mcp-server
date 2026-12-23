import { afterAll, describe, expect, it } from 'vitest';
import { cp, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validatePlugin } from '../../scripts/validate-plugin.mjs';

const repo = resolve(__dirname, '../..');
const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'plugin-hygiene-'));
  roots.push(root);
  for (const file of ['plugins', '.cursor-plugin', '.claude-plugin', 'registry', 'package.json', 'mcp.json', 'tools.lock.json']) {
    await cp(join(repo, file), join(root, file), { recursive: true });
  }
  await mkdir(join(root, 'src/lib'), { recursive: true });
  await cp(join(repo, 'src/lib/tool-catalog.ts'), join(root, 'src/lib/tool-catalog.ts'));
  return root;
}
afterAll(async () => { await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))); });

describe('Slice 2A plugin hygiene', () => {
  it.each([
    ['get_budget_status', 'request-local budget counter'],
    ['https://socialneuron.com/pricing', 'pricing link'],
    ['Social Neuron for Grok', 'Grok-only branding'],
    ['Quality gate: 70+', 'obsolete quality scale'],
    ['socialneuron-hosted', 'retired connection name'],
  ])('rejects %s in documentation and decoded JSON', async (text, label) => {
    const root = await fixture();
    const readme = join(root, 'plugins/socialneuron/README.md');
    await writeFile(readme, `${await readFile(readme, 'utf8')}\n${text}\n`);
    const json = join(root, 'plugins/socialneuron/hygiene.json');
    const escaped = Array.from(text, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
    await writeFile(json, `{"note":"${escaped}"}`);
    const { errors } = await validatePlugin(root);
    for (const file of ['README.md', 'hygiene.json']) {
      expect(errors.some(error => error.includes(file) && error.includes(label))).toBe(true);
    }
  });

  it('does not flag arithmetic such as 70 + 30 credits', async () => {
    const root = await fixture();
    const readme = join(root, 'plugins/socialneuron/README.md');
    await writeFile(readme, `${await readFile(readme, 'utf8')}\nA run of 70 + 30 credits.\n`);
    const { errors } = await validatePlugin(root);
    expect(errors.some(error => error.includes('obsolete quality scale'))).toBe(false);
  });

  it.each(['mcp.json', '.mcp.json'])('rejects a noncanonical server name in %s', async file => {
    const root = await fixture();
    const target = join(root, 'plugins/socialneuron', file);
    const data = JSON.parse(await readFile(target, 'utf8'));
    data.mcpServers = { 'socialneuron-hosted': Object.values(data.mcpServers)[0] };
    await writeFile(target, JSON.stringify(data));
    expect((await validatePlugin(root)).errors.some(error => error.includes('server name must be socialneuron'))).toBe(true);
  });

  it('rejects upfront write scopes', async () => {
    const root = await fixture();
    const file = join(root, 'plugins/socialneuron/.mcp.json');
    const data = JSON.parse(await readFile(file, 'utf8'));
    (Object.values(data.mcpServers)[0] as { oauth: { scopes: string } }).oauth.scopes = 'mcp:read mcp:write';
    await writeFile(file, JSON.stringify(data));
    expect((await validatePlugin(root)).errors.some(error => error.includes('default scopes must be mcp:read only'))).toBe(true);
  });

  it('ships the plugin with a clean manifest', async () => {
    expect((await validatePlugin(await fixture())).errors).toEqual([]);
  });

  it.each(['.mcp.json', 'grok.mcp.json'])('rejects a missing read-only default in %s', async name => {
    const root = await fixture();
    const file = join(root, 'plugins/socialneuron', name);
    const original = await readFile(file, 'utf8');
    for (const oauth of [undefined, {}]) {
      const data = JSON.parse(original);
      (Object.values(data.mcpServers)[0] as { oauth?: unknown }).oauth = oauth;
      await writeFile(file, JSON.stringify(data));
      const { errors } = await validatePlugin(root);
      expect(errors.some(error => error.includes('oauth.scopes'))).toBe(true);
    }
  });
  it('rejects a scopes list, which makes Claude Code drop the server', async () => {
    const root = await fixture();
    const file = join(root, 'plugins/socialneuron/.mcp.json');
    const data = JSON.parse(await readFile(file, 'utf8'));
    (Object.values(data.mcpServers)[0] as { oauth: { scopes: unknown } }).oauth.scopes = ['mcp:read'];
    await writeFile(file, JSON.stringify(data));
    expect((await validatePlugin(root)).errors.some(error => error.includes('must be a non-empty space-separated string'))).toBe(true);
  });

  it('rejects a scopes string for Grok, which makes Grok Build drop the server', async () => {
    const root = await fixture();
    const file = join(root, 'plugins/socialneuron/grok.mcp.json');
    const data = JSON.parse(await readFile(file, 'utf8'));
    (Object.values(data.mcpServers)[0] as { oauth: { scopes: unknown } }).oauth.scopes = 'mcp:read';
    await writeFile(file, JSON.stringify(data));
    expect((await validatePlugin(root)).errors.some(error => error.includes('must be a non-empty list of strings'))).toBe(true);
  });

  it('rejects upfront write scopes for Grok', async () => {
    const root = await fixture();
    const file = join(root, 'plugins/socialneuron/grok.mcp.json');
    const data = JSON.parse(await readFile(file, 'utf8'));
    (Object.values(data.mcpServers)[0] as { oauth: { scopes: string[] } }).oauth.scopes.push('mcp:write');
    await writeFile(file, JSON.stringify(data));
    expect((await validatePlugin(root)).errors.some(error => error.includes('default scopes must be mcp:read only'))).toBe(true);
  });

  it('requires the Grok manifest to name its own server file', async () => {
    const root = await fixture();
    const file = join(root, 'plugins/socialneuron/.grok-plugin/plugin.json');
    const data = JSON.parse(await readFile(file, 'utf8'));
    delete data.mcpServers;
    await writeFile(file, JSON.stringify(data));
    expect((await validatePlugin(root)).errors.some(error => error.includes('mcpServers must be "./grok.mcp.json"'))).toBe(true);
  });

  it.each(['claude', 'cursor', 'codex'])('rejects Grok keywords in %s manifest', async host => {
    const root = await fixture();
    const file = join(root, `plugins/socialneuron/.${host}-plugin/plugin.json`);
    const data = JSON.parse(await readFile(file, 'utf8'));
    data.keywords.push('grok-bot');
    await writeFile(file, JSON.stringify(data));
    expect((await validatePlugin(root)).errors.some(error => error.includes('grok-bot is reserved for Grok'))).toBe(true);
  });
});
