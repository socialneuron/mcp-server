import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { TOOL_SCOPES } from './auth/scopes.js';
import { normalizePlatforms, parseSnArgs } from './cli/sn/parse.js';
import { printSnUsage } from './cli/sn.js';
import { buildDiscoveryCatalog } from './lib/discovery-catalog.js';
import { evaluateQuality } from './lib/quality.js';

/**
 * The published REST examples must call routes and arguments that the server accepts.
 * The only REST routes are GET /v1/tools, GET /v1/openapi.json and POST /v1/tools/{name}.
 */
const REST_DIR = 'examples/rest/';
const REST_EXAMPLES = readdirSync(REST_DIR)
  .filter(name => name.endsWith('.sh'))
  .map(name => REST_DIR + name);

type Schema = { properties?: Record<string, unknown> };
const schemas = new Map<string, Schema>();

beforeAll(async () => {
  for (const tool of await buildDiscoveryCatalog('full')) {
    schemas.set(tool.name, tool.inputSchema as Schema);
  }
});

function expectValidCall(tool: string, body: string): void {
  const schema = schemas.get(tool);
  expect(schema, `unknown tool ${tool}`).toBeDefined();
  const args = JSON.parse(body) as Record<string, unknown>;
  const unknown = Object.keys(args).filter(key => !(key in (schema?.properties ?? {})));
  expect(unknown, `${tool}: unknown arguments`).toEqual([]);
  const result = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]).safeParse(args);
  expect(result.error?.issues ?? [], `${tool}: invalid arguments`).toEqual([]);
}

/** Stands in for curl: records each request and answers like the hosted server. */
const FAKE_CURL = `#!/usr/bin/env bash
body=null
while [ $# -gt 0 ]; do
  case "$1" in
    -d) body="$2"; shift ;;
    -H) shift ;;
    http*) url="$1" ;;
  esac
  shift
done
jq -cn --arg url "$url" --arg body "$body" '{url: $url, body: $body}' >> "$CALLS"
case "$url" in
  */tools) echo '{"tools":[{"name":"get_brand_profile","description":"Brand","module":"content"}]}' ;;
  *) jq -cn --arg text "$REPLY_TEXT" '{content: [{type: "text", text: $text}]}' ;;
esac
`;
const PLAN_ID = '3f0c8a51-0d7e-4c55-9a55-0f5b1c1f7a10';
const PROJECT_ID = '7b0f2c1e-6f0a-4a39-8d3e-2f7c1b9d4e21';
const JSON_REPLY = JSON.stringify({
  data: { plan_id: PLAN_ID, jobId: 'job-1', status: 'completed', result_url: 'https://x.test/v' },
});

/** Runs a script as published, so arguments built with jq are checked too. */
function runExample(file: string, reply = JSON_REPLY) {
  const dir = mkdtempSync(join(tmpdir(), 'rest-example-'));
  try {
    const calls = join(dir, 'calls');
    writeFileSync(calls, '');
    writeFileSync(join(dir, 'curl'), FAKE_CURL, { mode: 0o755 });
    const run = spawnSync('bash', [file], {
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        CALLS: calls,
        REPLY_TEXT: reply,
        SOCIALNEURON_API_KEY: 'test-key',
        SOCIALNEURON_PROJECT_ID: PROJECT_ID,
        COMMENT_ID: 'comment-1',
      },
    });
    const requests = readFileSync(calls, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { url: string; body: string });
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, requests };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('published REST examples', () => {
  it.each(REST_EXAMPLES)('%s sends only requests that the server accepts', file => {
    const { status, stderr, requests } = runExample(file);
    expect(stderr).toBe('');
    expect(status).toBe(0);
    expect(requests.length).toBeGreaterThan(0);

    const scopes =
      readFileSync(file, 'utf8')
        .match(/^# Scope: (.*)$/m)?.[1]
        .split(', ') ?? [];
    const called = new Set<string>();
    for (const { url, body } of requests) {
      // GET /v1/tools reads no search parameters, so an example must not use any.
      const route = url.match(/^https:\/\/mcp\.socialneuron\.com\/v1\/tools(?:\/([a-z_]+))?$/);
      expect(route, `unknown route ${url}`).not.toBeNull();
      const tool = route![1];
      if (!tool) continue;
      called.add(tool);
      expectValidCall(tool, body);
      expect(scopes, `${tool} needs a scope the header leaves out`).toContain(TOOL_SCOPES[tool]);
      if (tool !== 'schedule_post') continue;
      const args = JSON.parse(body) as { platforms: string[]; platform_metadata?: object };
      if (args.platforms.includes('tiktok'))
        expect(args.platform_metadata, 'TikTok needs a privacy status').toHaveProperty(
          'tiktok.privacy_status'
        );
    }
    // Every tool the script names was reached, so no call went unchecked.
    const named = [...readFileSync(file, 'utf8').matchAll(/call_tool ([a-z_]+)/g)].map(m => m[1]);
    expect([...called].sort()).toEqual([...new Set(named)].sort());
  });

  it.each(['04-analytics.sh', '06-brand-extract.sh'])(
    '%s prints a plain "nothing yet" reply',
    name => {
      const { status, stdout } = runExample(REST_DIR + name, 'Nothing to show yet.');
      expect(status).toBe(0);
      expect(stdout).toContain('Nothing to show yet.');
    }
  );

  // Once a plan has approval rows, schedule_content_plan fails until one is approved,
  // and dry_run does not skip that check.
  it.each([
    ['examples/rest/05-content-plan.sh', 'call_tool schedule_content_plan', 'call_tool submit_'],
    ['examples/sdk/02-content-plan-workflow.ts', 'await sn.plans.schedule(', 'submitForApproval('],
  ])('%s previews the schedule before asking for approval', (file, preview, submit) => {
    const text = readFileSync(file, 'utf8');
    expect(text.indexOf(preview)).toBeGreaterThan(-1);
    expect(text.indexOf(submit)).toBeGreaterThan(text.indexOf(preview));
  });

  it.each(['docs/rest-api.md', 'docs/integration-methods.md'])(
    '%s shows tool calls with arguments they accept',
    file => {
      const commands = readFileSync(file, 'utf8')
        .split(/^(?=curl )/m)
        .slice(1)
        .map(text => text.split(/\n(?:\n|```)/)[0]);
      const calls = commands.flatMap(command => {
        const tool = command.match(/\/v1\/tools\/([a-z_]+)/)?.[1];
        return tool ? [[tool, command.match(/-d '([^']*)'/)?.[1] ?? '{}']] : [];
      });
      expect(calls.length).toBeGreaterThan(0);
      for (const [tool, body] of calls) expectValidCall(tool, body);
    }
  );

  it('the SDK plan example keeps the plan on its project when it asks for approval', () => {
    const text = readFileSync('examples/sdk/02-content-plan-workflow.ts', 'utf8');
    expect(text).toContain('submitForApproval(planId, { project_id })');
  });
});

/** Stands in for sn, socialneuron-mcp and npx: records each argument list. */
const FAKE_CLI = `#!/bin/bash
printf '%s\\x1f' "\${0##*/}" "$@" >> "$CALLS"
printf '\\x1e' >> "$CALLS"
echo '{"balance":12.5}'
`;
const PIPELINE = 'examples/cli/04-ci-cd-pipeline.sh';
const PIPELINE_ENV: Record<string, string> = {
  SOCIALNEURON_API_KEY: 'test-key',
  SOCIALNEURON_PRIVACY_POLICY_URL: 'https://example.com/privacy',
  SOCIALNEURON_TERMS_URL: 'https://example.com/terms',
  SOCIALNEURON_MAX_CREDITS_PER_RUN: '100',
  SOCIALNEURON_MAX_ASSETS_PER_RUN: '5',
  VIDEO_URL: 'https://example.com/video.mp4',
  TITLE: 'Title',
  CAPTION: 'Caption',
};

/** The sn commands in a guide's code blocks, with placeholders and optional parts filled in. */
function guideCommands(file: string): string {
  const blocks = readFileSync(file, 'utf8').matchAll(/^```(?:bash|yaml)\n(.*?)^```/gms);
  return [...blocks]
    .flatMap(([, block]) => block.replace(/\\\n\s*/g, ' ').split('\n'))
    .map(line => line.replace(/^\s*- run: /, ''))
    .filter(line => /^(sn|socialneuron-mcp sn|npx @socialneuron\/mcp-server sn) /.test(line))
    .map(line => line.replace(/<([\w-]+)>/g, '$1').replace(/\[(--[^\]]*)\]/g, '$1'))
    .join('\n');
}

/** Lets bash split the commands, then returns the arguments that each sn call received. */
function runCliExample(file: string, env = PIPELINE_ENV) {
  const dir = mkdtempSync(join(tmpdir(), 'cli-example-'));
  try {
    const calls = join(dir, 'calls');
    writeFileSync(calls, '');
    for (const name of ['sn', 'socialneuron-mcp', 'npx'])
      writeFileSync(join(dir, name), FAKE_CLI, { mode: 0o755 });
    const guide = file.endsWith('.md');
    const script = guide ? `set -e\n${guideCommands(file)}` : readFileSync(file, 'utf8');
    const run = spawnSync('bash', ['-c', script], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 20_000,
      env: { PATH: `${dir}${delimiter}${process.env.PATH}`, CALLS: calls, ...env },
    });
    const commands = readFileSync(calls, 'utf8')
      .split('\x1e')
      .map(call => call.split('\x1f').slice(0, -1))
      .filter(argv => argv.includes('sn'))
      .map(argv => argv.slice(argv.indexOf('sn') + 1));
    return { status: run.status, commands };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Command name to its group and usage line, as `sn --help` prints them. */
function readCliHelp() {
  const print = vi.spyOn(console, 'error').mockImplementation(() => {});
  printSnUsage();
  const lines = print.mock.calls.map(([line]) => String(line));
  print.mockRestore();
  const help = new Map<string, { group: string; usage: string }>();
  let group = '';
  for (const line of lines) {
    group = line.match(/^([A-Z]\w+):$/)?.[1].toLowerCase() ?? group;
    const [, name, usage] = line.match(/^ {2}([a-z][\w-]*)(.*)$/) ?? [];
    if (name) help.set(name, { group, usage });
  }
  return help;
}

describe('published CLI examples', () => {
  const scripts = readdirSync('examples/cli').map(name => `examples/cli/${name}`);
  const guides = ['README.md', 'docs/cli-guide.md', 'docs/integration-methods.md'];
  const help = readCliHelp();
  const groups = new Set([...help.values()].map(entry => entry.group));
  const flags = (usage: string) => [...usage.matchAll(/--([a-z][a-z-]*)/g)].map(m => m[1]);

  it.each([...guides, ...scripts])('%s uses sn commands that the CLI accepts', file => {
    const { status, commands } = runCliExample(file);
    expect(status).toBe(0);
    expect(commands.length).toBeGreaterThan(0);

    const checkedCaptions = new Set<unknown>();
    for (const argv of commands) {
      const label = `sn ${argv.join(' ')}`;
      const [name, ...rest] = groups.has(argv[0]) ? argv.slice(1) : argv;
      const entry = help.get(name);
      if (!entry) throw new Error(`The help does not list: ${label}`);
      if (groups.has(argv[0])) expect(entry.group, label).toBe(argv[0]);

      const { _: words, ...args } = parseSnArgs(rest);
      const choices = entry.usage.match(/^ \(([a-z|]+)\)/)?.[1].split('|');
      if (choices) expect(choices, label).toContain(words[0]);
      expect(words, `stray words: ${label}`).toHaveLength(choices ? 1 : 0);

      expect(flags(entry.usage), label).toEqual(expect.arrayContaining(Object.keys(args)));
      const required = flags(entry.usage.replace(/\[[^\]]*\]|\([^)]*\)/g, ''));
      if (name === 'plan' && words[0] !== 'list') required.push('plan-id');
      if (name === 'preset' && words[0] !== 'list') required.push('name');
      if (words[0] === 'save') required.push('platform', 'max-length');
      if (name === 'oauth-refresh' && !args.all) required.push('platforms');

      const platforms = normalizePlatforms(String(args.platforms));
      if (name === 'quality-check') checkedCaptions.add(args.caption);
      if (name === 'publish' || name === 'e2e') {
        if (platforms.includes('YouTube')) required.push('title');
        expect(platforms, 'the CLI cannot set the privacy status TikTok needs').not.toContain(
          'TikTok'
        );
        // A guide that checks a caption and then publishes it must use one that passes.
        const { caption, title } = args as { caption: string; title?: string };
        if (checkedCaptions.has(caption))
          expect(evaluateQuality({ caption, title, platforms }), label).toMatchObject({
            passed: true,
            blockers: [],
          });
      }
      for (const flag of new Set([...required, ...Object.keys(args)]))
        expect(typeof args[flag], `--${flag}: ${label}`).toBe(
          entry.usage.includes(`--${flag} <`) ? 'string' : 'boolean'
        );
    }
  });

  it.each(Object.keys(PIPELINE_ENV))('the pipeline stops at once without %s', name => {
    const { [name]: _missing, ...env } = PIPELINE_ENV;
    const { status, commands } = runCliExample(PIPELINE, env);
    expect(status).not.toBe(0);
    expect(commands).toEqual([]);
  });

  it('the pipeline refreshes the sign-ins it publishes to before the pre-flight check', () => {
    const { commands } = runCliExample(PIPELINE);
    expect(commands.map(([name]) => name)).toEqual([
      'oauth-refresh',
      'preflight',
      'credits',
      'publish',
    ]);
    expect(parseSnArgs(commands[0]).platforms).toBe(parseSnArgs(commands[3]).platforms);
  });
});
