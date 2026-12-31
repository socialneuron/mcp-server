import { afterAll, describe, expect, it, vi } from 'vitest';
import { cp, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validatePlugin } from '../../scripts/validate-plugin.mjs';

import { readdirSync, readFileSync } from 'node:fs';
import { createMockServer } from '../test-setup.js';
import { registerAnalyticsTools } from '../tools/analytics.js';
import { callEdgeFunction } from '../lib/edge-function.js';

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

const plugin = resolve(import.meta.dirname, '../../plugins/socialneuron');
const read = (file: string) => readFileSync(resolve(plugin, file), 'utf8');
const skills = readdirSync(resolve(plugin, 'skills')).map(name => 'skills/' + name + '/SKILL.md');

// The host loads skills individually. Inspect the actual shipped prompt, then
// exercise its literal sample arguments against the registered tool below.
describe('First-Look package contract', () => {
  it('puts the chat-only decision ahead of any tool in every entry point', () => {
    expect(skills).toHaveLength(15);
    for (const file of [...skills, 'rules/socialneuron.mdc']) {
      const body = read(file).split('---\n').slice(2).join('---\n');
      const first = body.trim().split('\n\n')[1];
      expect(first, file).toMatch(
        /^If the person asks for chat-only, no files or no tools, or declines sign-in, that overrides all steps/
      );
      expect(first, file).toContain('Otherwise use tools as below');
      expect(body, file).not.toContain('Chat-only or no files overrides');
      expect(first, file).toContain('use no tools');
      expect(first, file).toContain('even with OAuth');
      expect(first, file).toContain('Never open offloaded results');
    }
    expect(skills.reduce((total, path) => total + Buffer.byteLength(read(path)), 0)).toBeLessThan(
      75000
    );
  });

  it.each(['sn-setup', 'socialneuron'])('%s keeps the brief useful after a refusal', name => {
    const skill = read('skills/' + name + '/SKILL.md');
    expect(skill).toContain('declined sign-in');
    expect(skill).toContain('brief-only drafts');
    expect(skill).toContain('even without analytics');
    expect(skill).toContain('Preserve measured zeros even if reach is missing');
    expect(skill).toContain('Never retry through another tool, skill or card');
  });

  it('states that Social Neuron does not train AI models on user content', () => {
    const readme = read('README.md');
    expect(readme).toContain(
      'Social Neuron does not use your content to train its own AI models.'
    );
    expect(readme).toContain('Kie.ai does not offer a data processing agreement');
    expect(readme).toContain('https://socialneuron.com/privacy');
    expect(readme).toContain(
      'route read-only evidence synthesis to `sn-analyst` unless the person asked for chat-only, no files or no tools, or declined sign-in.'
    );
  });

  it('rejects chat-only delegation and credential echoes in the analyst', () => {
    const analyst = read('agents/sn-analyst.md');
    expect(analyst).toContain('tools: []');
    expect(analyst).toContain('Decline delegation if the person asks for chat-only, no files or no tools, or declines sign-in');
    expect(analyst).toContain('Never use files, scripts or offloaded results');
    expect(analyst).toContain('Never repeat credentials');
  });

  it('stops troubleshooting after a sample failure or missing project', async () => {
    const step = read('skills/sn-troubleshoot/SKILL.md')
      .split('**Missing analytics.**')[1]
      .split('\n')[0];
    expect(step).toContain('Never retry');
    expect(step).toContain('offloaded');
    const args = JSON.parse(
      step.match(/\x60fetch_analytics\x60 with \x60(\{[^\n]+?\})\x60/)?.[1] ?? '{}'
    );
    delete args.project_id;
    const server = createMockServer();
    registerAnalyticsTools(server as any);
    const edge = vi.mocked(callEdgeFunction);
    edge.mockClear();
    const result = await server.getHandler('fetch_analytics')!(args);
    expect(result.content[0].text).toContain('Skip analytics');
    expect(edge).not.toHaveBeenCalled();
  });

  it.each(['sn-setup', 'socialneuron', 'sn-troubleshoot'])(
    '%s requests only a safe sample for the verified brand',
    async name => {
      const skill = read('skills/' + name + '/SKILL.md');
      const args = JSON.parse(
        skill.match(/\x60fetch_analytics\x60 with \x60(\{[^\n]+?\})\x60/)?.[1] ?? '{}'
      );
      expect(args).toEqual({
        project_id: '<verified>',
        limit: 3,
        days: 30,
        response_format: 'sample',
      });
      const server = createMockServer();
      registerAnalyticsTools(server as any);
      const project = '0905f2c1-c500-455d-819e-5f93a35c920c';
      const edge = vi.mocked(callEdgeFunction);
      edge.mockClear();
      edge.mockResolvedValueOnce({
        data: {
          success: true,
          rows: Array.from({ length: 6 }, (_, i) => ({
            post_id: 'test-' + i,
            platform: 'youtube',
            views: i ? 0 : null,
            captured_at: '2026-11-01T00:00:00Z',
            posts: { title: '💬'.repeat(10000) },
          })),
        },
        error: null,
      });
      const result = await server.getHandler('fetch_analytics')!({ ...args, project_id: project });
      expect(edge).toHaveBeenCalledExactlyOnceWith(
        'mcp-data',
        expect.objectContaining({
          action: 'analytics',
          projectId: project,
          project_id: project,
          limit: 3,
        })
      );
      expect(result.structuredContent.data.posts).toHaveLength(3);
      expect(result.content[0].text).toContain('unknown views');
      expect(result.content[0].text).toContain('0 views');
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(4096);
      expect(skill).toContain('skip analytics');
      expect(skill).toContain('three editable');
    }
  );
});
