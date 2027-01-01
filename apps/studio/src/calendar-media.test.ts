// @vitest-environment happy-dom
import { it, expect, vi, afterEach } from 'vitest';
import { mountCalendar } from './calendar.js';
import { mediaLinks } from '../../post-review/src/media.js';
import type { Result } from './ui.js';
const project = '11111111-1111-4111-8111-111111111111';
const job = '22222222-2222-4222-8222-222222222222';
const key = 'org_demo/user_demo/project_demo/images/coffee.jpg';
const other = 'org_demo/user_demo/project_demo/images/different.jpg';
const host = 'https://' + '0'.repeat(32) + '.r2.cloudflarestorage.com/';
const asset = { kind: 'r2_key' as const, value: key };
function signed(n = 1, extra: Record<string, unknown> = {}) {
  return {
    structuredContent: {
      r2_key: key,
      signed_url: host + key + '?sample=' + n,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      ...extra,
    },
  };
}
const at = '2032-01-06T09:00:00.000Z';
const meta = { media_keys: { p1: key } };
function week(_meta: Record<string, unknown> = meta): Result {
  return {
    structuredContent: {
      project_id: project,
      start_date: '2032-01-05',
      scopes: ['mcp:read'],
      posts: [
        {
          id: 'p1',
          status: 'pending',
          platform: 'instagram',
          title: 'Test picture',
          media_type: 'IMAGE',
          scheduled_at: at,
          published_at: null,
          created_at: at,
        },
      ],
    },
    _meta,
  };
}
function setup() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2032-01-05T00:00:00Z'));
  const root = document.createElement('main');
  document.body.append(root);
  const callServerTool = vi.fn();
  const view = mountCalendar({ callServerTool, sendMessage: vi.fn(), openLink: vi.fn() }, root);
  const click = (key: string) =>
    root.querySelector<HTMLButtonElement>('[data-focus="' + key + '"]')!.click();
  return { root, click, view, callServerTool };
}
async function settle() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});
it.each([
  ['key in another post', { r2_key: other, signed_url: host + other }],
  ['different URL despite key echo', { signed_url: host + other }],
  [
    'a query parameter instead of a matching object path',
    { signed_url: host + other + '?file=' + key },
  ],
  ['no key', { r2_key: null }],
  ['expired link', { expires_at: '2026-03-01T00:00:00Z' }],
  ['unusable expiry', { expires_at: 'pending' }],
  ['missing expiry', { expires_at: undefined }],
])('never requests a picture from an unverified signed reply (%s)', async (_why, reply) => {
  const { view, click, root, callServerTool } = setup();
  callServerTool.mockResolvedValue(signed(1, reply));
  view.accept(week());
  click('post-p1');
  await settle();
  expect(root.querySelector('.file img')).toBeNull();
  expect(root.textContent).toContain('Open Social Neuron');
  expect(callServerTool).toHaveBeenCalledTimes(1);
});
it.each(['mcp_tool_result', 'call_tool_result'])(
  'handles the %s metadata wrapper',
  async wrapper => {
    const { view, callServerTool, root, click } = setup();
    callServerTool.mockResolvedValue(
      signed(1, { signed_url: host + 'bucket/' + key + '?sample=2' })
    );
    view.accept(week({ [wrapper]: { _meta: meta } }));
    click('post-p1');
    await settle();
    expect(callServerTool).toHaveBeenCalledTimes(1);
    expect(root.querySelector<HTMLImageElement>('.file img')?.src).toBe(
      host + 'bucket/' + key + '?sample=2'
    );
  }
);
it.each([
  { status: 'failed', ...meta },
  { call_tool_result: { isError: true, _meta: meta }, ...meta },
  { mcp_tool_result: { structuredContent: { project_id: 'other' }, _meta: meta } },
  { mcp_tool_result: { structuredContent: { start_date: '2032-01-12' }, _meta: meta } },
])('skips invalid or mismatched metadata', async metadata => {
  const { view, callServerTool, click } = setup();
  callServerTool.mockResolvedValue(signed());
  view.accept(week(metadata));
  click('post-p1');
  await settle();
  expect(callServerTool).not.toHaveBeenCalled();
});
it('refreshes expired media across repeated deliveries, reusing one request per current file', async () => {
  const { view, callServerTool, root, click } = setup();
  let n = 0;
  callServerTool.mockImplementation(async () => signed(++n));
  view.accept(week());
  click('post-p1');
  await settle();
  expect(root.querySelector<HTMLImageElement>('.file img')?.src).toContain('sample=1');
  expect(callServerTool).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 120_000);
  view.accept(week());
  click('post-p1');
  await settle();
  expect(root.querySelector<HTMLImageElement>('.file img')?.src).toContain('sample=2');
  expect(callServerTool).toHaveBeenCalledTimes(2);
});
it('renews when reopening an expired draft in the same week', async () => {
  const { view, callServerTool, root, click } = setup();
  let n = 0;
  callServerTool.mockImplementation(async () => signed(++n));
  view.accept(week());
  click('post-p1');
  await settle();
  click('back');
  vi.setSystemTime(Date.now() + 120_000);
  click('post-p1');
  await settle();
  expect(root.querySelector<HTMLImageElement>('.file img')?.src).toContain('sample=2');
  expect(callServerTool).toHaveBeenCalledTimes(2);
});
it('does not allow a late error event from an old project to invalidate its replacement', async () => {
  const { view, callServerTool, root, click } = setup();
  let n = 0;
  callServerTool.mockImplementation(async () => signed(++n));
  view.accept(week());
  click('post-p1');
  await settle();
  const old = root.querySelector<HTMLImageElement>('.file img')!;
  const next = week();
  next.structuredContent!.project_id = job;
  view.accept(next);
  click('post-p1');
  await settle();
  old.dispatchEvent(new Event('error'));
  click('back');
  click('post-p1');
  await settle();
  expect(root.querySelector<HTMLImageElement>('.file img')?.src).toContain('sample=2');
  expect(callServerTool).toHaveBeenCalledTimes(2);
});
it('does not retain provider links beyond the in-flight read and verifies job identity', async () => {
  const response = {
    structuredContent: {
      job_id: job,
      signed_url: host + 'example.jpg',
      r2_key: null,
      ephemeral: true,
    },
  };
  const callServerTool = vi
    .fn()
    .mockResolvedValueOnce({
      structuredContent: { ...response.structuredContent, job_id: project },
    })
    .mockResolvedValue(response);
  const links = mediaLinks({ callServerTool });
  const request = { kind: 'job_id' as const, value: job };
  expect(await links.get(request)).toBeNull();
  expect(await links.get(request)).toBe(host + 'example.jpg');
  expect(await links.get(request)).toBe(host + 'example.jpg');
  expect(callServerTool).toHaveBeenCalledTimes(3);
});
