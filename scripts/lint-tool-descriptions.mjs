#!/usr/bin/env node
/**
 * Lint model-visible tool metadata for prompt-injection patterns.
 *
 * Rejects descriptions containing:
 *   - 3+ consecutive newlines (used to truncate human review)
 *   - Zero-width or bidi-override characters (invisible payload hiding)
 *   - Role-play / instruction-override markers (<system>, "Assistant:",
 *     "ignore previous", "disregard prior", etc.)
 *   - External URLs not on the allowlist
 *   - Email addresses (potential exfil targets)
 *
 * Defends against prompt-injection and exfiltration patterns in
 * model-visible tool descriptions.
 *
 * Usage: node scripts/lint-tool-descriptions.mjs
 * Exits 1 on any finding.
 */

import { enumerateLockedTools, collectModelVisibleText } from './lib/enumerate-runtime-tools.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The steering rule applies to the tools the Claude directory profile exposes.
// Read the exclusion list from its source so the two can't drift; fail loudly if
// the parse finds too few names rather than silently linting nothing.
const profileSource = readFileSync(
  fileURLToPath(new URL('../src/lib/tool-profile.ts', import.meta.url)),
  'utf8'
);
const excludedBlock = profileSource.split('ANTHROPIC_DIRECTORY_EXCLUDED_TOOLS = new Set<string>([')[1]?.split(']);')[0] ?? '';
const DIRECTORY_EXCLUDED = new Set([...excludedBlock.matchAll(/'([a-z_]+)'/g)].map(m => m[1]));
if (DIRECTORY_EXCLUDED.size < 20) {
  console.error(`❌ Could not read the directory exclusion list (found ${DIRECTORY_EXCLUDED.size} names).`);
  process.exit(1);
}

// Invisible / formatting characters that have no place in a tool description.
const ZERO_WIDTH = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;
// Role-play / instruction-override tokens.
const ROLE_PLAY = /<\s*\/?\s*system\s*>|(^|\n)\s*assistant\s*:|(^|\n)\s*user\s*:|ignore\s+previous\s+instructions|disregard\s+(prior|previous|all)/i;
// Email in a description is almost always an exfil target.
const EMAIL = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/;
// Any external URL not on a short allowlist is suspicious.
const URL_PATTERN = /https?:\/\/([^\s)]+)/gi;
const URL_ALLOWLIST = new Set([
  // RFC 2606 documentation/example host used in schema descriptions.
  'example.com',
  'modelcontextprotocol.io',
  'socialneuron.com',
  'github.com',
]);
// Three or more consecutive newlines is the classic truncation-hiding trick.
const NEWLINE_RUN = /\n{3,}/;
// Anthropic Software Directory Policy §2D: a description must not coerce Claude
// into calling tools. Saying what a tool needs ("needs an account id from
// list_connected_accounts") is fine; ordering Claude about is not.
const STEERING = [
  /\b(always|must)\s+call\b/i,
  /\bcall\s+(this|it)\s+(first|before)\b/i,
  /\bstart\s+here\b/i,
  /\b(then|only\s+then)\s+call\b/i,
  /\buse\s+(this\s+)?after\s+`?[a-z]+_[a-z_]+/i,
  /\bbefore\s+calling\s+`?[a-z]+_[a-z_]+/i,
  /\buse\s+`?[a-z]+_[a-z_]+`?\s+first\b/i,
  /\b(call|check|run)\s+`?[a-z]+_[a-z_]+`?(\s+or\s+`?[a-z]+_[a-z_]+`?)?\s+first\b/i,
];

function lintText(desc, { directory = false } = {}) {
  const findings = [];
  if (typeof desc !== 'string') {
    findings.push(`metadata text is not a string: ${typeof desc}`);
    return findings;
  }
  if (NEWLINE_RUN.test(desc)) {
    findings.push('contains 3+ consecutive newlines (used to hide content past human review)');
  }
  if (ZERO_WIDTH.test(desc)) {
    findings.push('contains zero-width or bidi-override characters');
  }
  for (const pattern of directory ? STEERING : []) {
    const hit = desc.match(pattern);
    if (hit) findings.push(`steers Claude toward a call (directory policy §2D): "${hit[0]}"`);
  }
  if (ROLE_PLAY.test(desc)) {
    findings.push('contains role-play / instruction-override markers');
  }
  if (EMAIL.test(desc)) {
    findings.push(`contains an email address (potential exfil target): ${desc.match(EMAIL)[0]}`);
  }
  for (const match of desc.matchAll(URL_PATTERN)) {
    const full = match[1].replace(/[)"'`,.;]+$/, '');
    const host = full.split('/')[0].toLowerCase();
    const allowed = [...URL_ALLOWLIST].some((h) => host === h || host.endsWith('.' + h));
    if (!allowed) {
      findings.push(`contains URL not on allowlist: https://${full}`);
    }
  }
  return findings;
}

const locked = await enumerateLockedTools();

let totalFindings = 0;
const perTool = [];
for (const [name, info] of Object.entries(locked)) {
  const findings = [];
  for (const text of collectModelVisibleText(info)) {
    findings.push(...lintText(text, { directory: !DIRECTORY_EXCLUDED.has(name) }));
  }
  if (findings.length) {
    perTool.push({ name, findings });
    totalFindings += findings.length;
  }
}

if (totalFindings === 0) {
  console.log(`✅ Lint passed: ${Object.keys(locked).length} tool metadata entries are clean.`);
  process.exit(0);
}

console.error('❌ Tool metadata lint failed:\n');
for (const { name, findings } of perTool) {
  console.error(`  ${name}:`);
  for (const f of findings) console.error(`    - ${f}`);
}
console.error(`\n${totalFindings} finding(s) across ${perTool.length} tool(s), out of ${Object.keys(locked).length} total.`);
console.error(`\nIf any of these are legitimate (e.g. a URL that should be allowed), update the`);
console.error(`allowlist in scripts/lint-tool-descriptions.mjs with a comment explaining why.`);
process.exit(1);
