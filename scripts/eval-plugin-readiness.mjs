import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePlugin } from './validate-plugin.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const plugin = 'plugins/socialneuron';
const read = file => readFileSync(join(root, file), 'utf8');
const { version } = JSON.parse(read('package.json'));
const skills = [
  'socialneuron', 'sn-approve-publish', 'sn-brands', 'sn-campaign', 'sn-instagram',
  'sn-plan', 'sn-research', 'sn-review-learn', 'sn-routines', 'sn-setup', 'sn-studio',
  'sn-tiktok', 'sn-troubleshoot', 'sn-x', 'sn-youtube',
];

// Reuse the release gate for frontmatter, body lines, tool names, mailboxes,
// pricing, assets and manifest versions. Never print matched private values.
const { errors } = await validatePlugin(root);
if (errors.length) {
  for (const error of errors) console.error('error: ' + error);
  process.exit(1);
}
function check(ok, message) {
  if (!ok) errors.push(message);
}

check(typeof version === 'string' && version.length > 0, 'Missing package version');
const readme = read(plugin + '/README.md').replaceAll('\r\n', '\n');
check(readme.split('\n').includes('Version **' + version + '**'), 'README version mismatch');
check(read(plugin + '/CHANGELOG.md').match(/^## .+$/m)?.[0] === '## [' + version + ']', 'Changelog version mismatch');

const marketplaces = ['.claude-plugin/marketplace.json', '.cursor-plugin/marketplace.json'];
for (const file of marketplaces) {
  const market = JSON.parse(read(file));
  check(market.metadata?.version === version &&
    market.plugins.find(p => p.name === 'socialneuron')?.version === version,
    file + ' version mismatch');
}

const files = readdirSync(join(root, plugin), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'));
let bytes = 0;
for (const file of [...files, ...marketplaces]) {
  if (file.startsWith(plugin + '/skills/')) bytes += readFileSync(join(root, file)).length;
  if (file.endsWith('.png')) continue;
  const raw = read(file);
  const text = file.endsWith('.json') ? JSON.stringify(JSON.parse(raw)) : raw;
  check(!/anthropic-directory/i.test(text), file + ' exposes a host profile');
  if (file.includes('.claude-plugin/')) check(!/grok-bot/i.test(text), file + ' has a foreign keyword');
  if (file.endsWith('.md') || file.endsWith('.mdc')) {
    check(!/respond_plan_approval/i.test(text), file + ' mentions delegated approval');
  }
}
const skillFiles = files.filter(file => file.startsWith(plugin + '/skills/') && file.endsWith('/SKILL.md'));
check(skillFiles.length === skills.length, 'Expected exactly 15 skills');
for (const name of skills) {
  check(skillFiles.includes(plugin + '/skills/' + name + '/SKILL.md'), 'Missing skill ' + name);
}
for (const file of skillFiles) {
  check(read(file).includes('Never call `auto_approve_plan` or `run_content_pipeline`, and never enable autopilot.'),
    file + ' must explicitly prohibit auto_approve_plan, run_content_pipeline and autopilot');
}
check(bytes < 75000, 'Skill files must total less than 75000 bytes');

const lengths = [];
for (const label of ['What it does', 'How to test it']) {
  const parts = readme.split('\n### ' + label + '\n');
  const value = parts[1]?.split(/^##+ /m)[0].trim() ?? '';
  check(parts.length === 2 && value.length > 0 && value.length <= 600, label + ' must occur once with 1–600 characters');
  lengths.push(label + ' ' + value.length + '/600');
}
for (const error of errors) console.error('error: ' + error);
if (errors.length) process.exitCode = 1;
else console.log('Plugin ' + version + ' OK — ' + skillFiles.length + ' skills, ' + bytes + ' bytes, ' + lengths.join(', '));
