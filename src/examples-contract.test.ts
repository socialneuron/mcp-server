import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { TOOL_SCOPES } from './auth/scopes.js';
import { printSnUsage } from './cli/sn.js';
import { buildDiscoveryCatalog } from './lib/discovery-catalog.js';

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

describe('published CLI examples', () => {
  const files = [
    'README.md',
    'docs/cli-guide.md',
    'docs/integration-methods.md',
    ...readdirSync('examples/cli').map(name => `examples/cli/${name}`),
  ];

  it.each(files)('%s uses sn commands and flags that the help lists', file => {
    const print = vi.spyOn(console, 'error').mockImplementation(() => {});
    printSnUsage();
    const help = print.mock.calls.map(([line]) => String(line));
    print.mockRestore();
    const flags = (text: string) => [...text.matchAll(/--[a-z][a-z-]*/g)].map(match => match[0]);
    const known = new Map(
      help.filter(line => /^ {2}[a-z]/.test(line)).map(line => [line.split(' ')[2], flags(line)])
    );
    const text = readFileSync(file, 'utf8').replace(/\\\n\s*/g, ' ');
    const commands = [...text.matchAll(/^(?!#).*?\bsn (?!<)([a-z].*)$/gm)].map(match => match[1]);
    for (const command of commands) {
      const words = command.split(/[\s)]+/);
      const grouped = ['content', 'account', 'analytics', 'system', 'discovery'];
      const name = grouped.includes(words[0]) ? words[1] : words[0];
      expect([...known.keys()], command).toContain(name);
      for (const flag of flags(command.split(/ [|#>]/)[0]))
        expect(known.get(name), command).toContain(flag);
      expect(command, 'the CLI cannot set the privacy status TikTok needs').not.toContain('tiktok');
    }
  });
});
