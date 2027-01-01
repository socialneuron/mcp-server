// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mountGeneration } from './generation.js';
import type { Bridge, Result, View } from './ui.js';

const job = 'aaaaaaaa-bbbb-4333-8444-cccccccccccc';
const other = '22222222-1111-4222-8111-333333333333';
const start = (job_id = job, kind = 'image') => ({
  structuredContent: { generation: { job_id, kind } },
});
const key = 'org_demo/user_demo/project_test/images/test.png';
const origin = 'https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com/';
const reply = (status: string, extra: Record<string, unknown> = {}) => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify({ _meta: {}, data: { job_id: job, progress: null, status, ...extra } }),
    },
  ],
});
const done = reply('completed', {
  r2_key: key,
  rehost_pending: false,
  credits_charged: 15,
  credits_refunded: 0,
  billing_status: 'charged',
});
function image(job_id = job) {
  return {
    structuredContent: {
      job_id,
      r2_key: key,
      signed_url: origin + key + '?example=private',
      expires_at: new Date(Date.now() + 300000).toISOString(),
      preview: { status: 'available', rendering_verified: false },
    },
  };
}
let view: View | undefined;
afterEach(() => {
  view?.dispose();
  view = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function setup(first: Result = start()) {
  vi.useFakeTimers();
  const root = document.createElement('main');
  document.body.append(root);
  const call = vi.fn<Bridge['callServerTool']>();
  const say = vi.fn<Bridge['sendMessage']>();
  view = mountGeneration({ callServerTool: call, sendMessage: say, openLink: vi.fn() }, root);
  view.accept(first);
  const find = (label: string) =>
    [...root.querySelectorAll('button')].find(b => b.textContent === label);
  const click = (label = 'Check status') => {
    const b = find(label)!;
    b.focus();
    b.click();
  };
  const tick = (delay = 0) => vi.advanceTimersByTimeAsync(delay);
  const text = () => root.textContent!;
  return { root, call, say, tick, click, find, text, view };
}

it('shows an indeterminate dot animation until reported progress arrives, then a real percentage', async () => {
  const { root, call, say, tick, text } = setup();
  expect(root.querySelector('h1')?.textContent).toBe('Creating your image');
  expect(root.querySelector('[aria-hidden=true].generation-art')).toBeTruthy();
  expect(text()).not.toMatch(/%|example=|credit|aaaa/);
  call
    .mockResolvedValueOnce(reply('processing'))
    .mockResolvedValueOnce(reply('processing', { progress: 42 }));
  await tick(11999);
  expect(call).not.toHaveBeenCalled();
  await tick(1);
  expect(call).toHaveBeenCalledExactlyOnceWith({
    name: 'check_status',
    arguments: { job_id: job, response_format: 'json' },
  });
  expect(text()).not.toContain('%');
  await tick(12000);
  expect(text()).toContain('42%');
  expect(root.querySelector('progress')?.value).toBe(42);
  expect(say).not.toHaveBeenCalled();
});

it('opens the same stored image only on a click and never starts another job', async () => {
  const { call, click, root, tick, find, say, text } = setup();
  call.mockResolvedValueOnce(done).mockResolvedValueOnce(image());
  click();
  await tick();
  expect(text()).toContain('15 credits charged');
  expect(text()).not.toContain('refunded');
  expect(root.querySelector('img')).toBeNull();
  expect(document.activeElement).toBe(find('Preview image'));
  await tick(180000);
  expect(call).toHaveBeenCalledTimes(1);
  click('Preview image');
  await tick();
  expect(call).toHaveBeenLastCalledWith({
    name: 'get_media_url',
    arguments: { job_id: job, include_preview: true, response_format: 'json' },
  });
  expect(root.querySelector('img')?.src).toContain(key);
  expect(document.activeElement).toBe(find('Load again'));
  expect(text()).not.toMatch(/private|aaaa/);
  expect(say).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledTimes(2);
});

it.each([job, other])(
  'finishes a private job, then checks preview identity (%s)',
  async metadataJob => {
    const { call, click, tick, root, find, text } = setup();
    const url = 'https://mcp.socialneuron.com/preview/image?token=' + 'a'.repeat(48);
    call
      .mockResolvedValueOnce(
        reply('completed', { media_access: 'job_id_only', r2_key: null, rehost_pending: false })
      )
      .mockResolvedValueOnce({
        structuredContent: { ...image().structuredContent, r2_key: null, signed_url: null },
        _meta: { image_access: { job_id: metadataJob, url } },
      });
    click();
    await tick(180000);
    expect(text()).toContain('Your image is ready');
    expect(call).toHaveBeenCalledTimes(1);
    expect(find('Check status')).toBeUndefined();
    click('Preview image');
    await tick();
    expect(call).toHaveBeenLastCalledWith({
      name: 'get_media_url',
      arguments: { job_id: job, include_preview: true, response_format: 'json' },
    });
    expect(root.querySelector('img')?.src).toBe(metadataJob === job ? url : undefined);
    expect(text()).not.toContain('token=');
    expect(call).toHaveBeenCalledTimes(2);
  }
);

it('uses typed status fields, withholds the preview while storage is pending and plays a stored video', async () => {
  const { root, call, tick, click, text } = setup(start(job, 'video'));
  expect(text()).toContain('Creating your video');
  const videoKey = key.replace('images/test.png', 'videos/test.mp4');
  call
    .mockResolvedValueOnce({
      structuredContent: {
        data: {
          status: 'completed',
          job_id: job,
          rehost_pending: true,
          result_url: 'https://example.invalid/test',
        },
      },
    })
    .mockResolvedValueOnce({
      structuredContent: {
        job_id: job,
        status: 'completed',
        r2_key: videoKey,
        rehost_pending: false,
      },
    })
    .mockResolvedValueOnce({
      structuredContent: {
        job_id: job,
        signed_url: origin + videoKey,
        r2_key: videoKey,
        expires_at: new Date(Date.now() + 300000).toISOString(),
        preview: { status: 'unavailable', reason: 'unsupported_source' },
      },
    });
  click();
  await tick();
  expect(text()).toContain('Saving your video');
  expect(text()).not.toMatch(/ready|example|Preview video/i);
  click();
  await tick();
  click('Preview video');
  await tick();
  expect(root.querySelector('video')).toBeTruthy();
  expect(call.mock.calls.map(([req]) => req.name)).toEqual([
    'check_status',
    'check_status',
    'get_media_url',
  ]);
});

it.each(['failed', 'cancelled', 'canceled'])(
  'keeps charge, refund and retry separate on %s',
  async status => {
    const { call, tick, text, root } = setup();
    call.mockResolvedValueOnce(
      reply(status, {
        credits_cost: 50,
        credits_charged: 15,
        credits_refunded: 8,
        error: 'Example provider detail',
      })
    );
    await tick(240000);
    expect(text()).toContain('15 credits charged');
    expect(text()).toContain('8 credits refunded');
    expect(text()).not.toMatch(/50|Example|try again|ready|Preview/i);
    expect(call).toHaveBeenCalledTimes(1);
    expect(root.querySelector('button')).toBeNull();
  }
);

it.each([
  reply('completed', { job_id: other, r2_key: key }),
  reply('completed', { credits_cost: 12 }),
  reply('completed', { r2_key: null }),
  reply('completed', { job_id: other, r2_key: null, media_access: 'job_id_only' }),
  reply('unknown'),
  { content: [{ type: 'text', text: 'provider URL https://example.invalid/' }] },
  { isError: true, content: [{ type: 'text', text: 'hidden error details' }] },
  null,
])('does not infer success or expose raw details on ambiguous status %#', async bad => {
  const { call, click, tick, text, find, root } = setup();
  call.mockResolvedValueOnce(bad);
  click();
  await tick(180000);
  expect(call).toHaveBeenCalledTimes(1);
  expect(find('Check status')).toBeTruthy();
  expect(root.querySelector('[role=status]')?.textContent).toMatch(/couldn.t confirm/i);
  expect(text()).not.toMatch(/ready|charged|https|hidden|aaa|12 credits/i);
});

it('stops after eight automatic reads and leaves a manual check', async () => {
  const { call, tick, click, text } = setup();
  call.mockResolvedValue(reply('processing', { progress: 101 }));
  await tick(300000);
  expect(call).toHaveBeenCalledTimes(8);
  expect(text()).toContain('Automatic checks paused');
  expect(text()).not.toContain('%');
  click();
  await tick(300000);
  expect(call).toHaveBeenCalledTimes(9);
});

it('pauses polling when hidden or at user request and does not replay an existing receipt', async () => {
  const { call, click, view, tick } = setup();
  let hidden = true;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  document.dispatchEvent(new Event('visibilitychange'));
  call.mockResolvedValue(reply('queued'));
  await tick(30000);
  expect(call).not.toHaveBeenCalled();
  hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(12000);
  expect(call).toHaveBeenCalledTimes(1);
  click('Pause updates');
  view.accept(start());
  await tick(30000);
  expect(call).toHaveBeenCalledTimes(1);
  click('Resume updates');
  await tick(12000);
  expect(call).toHaveBeenCalledTimes(2);
  view.dispose();
  await tick(120000);
  expect(call).toHaveBeenCalledTimes(2);
});

it('keeps a single request in flight, times it out, and ignores the late result', async () => {
  const { call, click, tick, find, text } = setup();
  let finish!: (r: Result) => void;
  call.mockImplementationOnce(
    () =>
      new Promise(r => {
        finish = r;
      })
  );
  const button = find('Check status')!;
  click();
  button.click();
  await tick(20000);
  expect(call).toHaveBeenCalledTimes(1);
  await tick(9000);
  expect(text()).toMatch(/couldn.t confirm/i);
  finish(done);
  await tick(120000);
  expect(text()).not.toMatch(/ready/);
  expect(call).toHaveBeenCalledTimes(1);
});

it.each([true, false])(
  'ignores an answer after disposal or a new job (disposed=%s)',
  async disposed => {
    const { view, call, tick, click, root, text } = setup();
    let finish!: (r: Result) => void;
    call.mockImplementationOnce(
      () =>
        new Promise(r => {
          finish = r;
        })
    );
    click();
    if (disposed) view.dispose();
    else view.accept(start(other, 'video'));
    finish(done);
    await tick();
    expect(text()).not.toMatch(/ready|Preview image|charged/);
    if (disposed) expect(root.childNodes).toHaveLength(0);
    else expect(text()).toContain('Creating your video');
  }
);

it.each([image(other), { ...image(), isError: true }, null])(
  'rejects mismatched or missing media %#',
  async bad => {
    const { root, click, tick, find, call, text } = setup();
    call.mockResolvedValueOnce(done).mockResolvedValueOnce(bad);
    click();
    await tick();
    click('Preview image');
    await tick();
    expect(root.querySelector('img')).toBeNull();
    expect(text()).not.toMatch(/private|link is in the chat/);
    expect(find('Preview image')).toBeTruthy();
  }
);

it.each([start(''), start(job, 'audio'), start('invalid job'), { ...start(), isError: true }])(
  'does not poll without a valid receipt %#',
  async first => {
    const { call, root, tick, text } = setup(first);
    await tick(300000);
    expect(call).not.toHaveBeenCalled();
    expect(text()).toContain('Check the original request in chat');
    expect(root.querySelector('button')).toBeNull();
    expect(text()).not.toMatch(/creating|charged|ready/i);
  }
);

it('announces the charge once at completion, without re-announcing identical processing polls', async () => {
  const { root, call, tick, view } = setup();
  const live = root.querySelector('[role=status]')!;
  call
    .mockResolvedValueOnce(reply('processing'))
    .mockResolvedValueOnce(reply('processing'))
    .mockResolvedValueOnce(done);
  await tick(12000);
  const unchanged = live.firstChild;
  await tick(12000);
  expect(live.firstChild).toBe(unchanged);
  await tick(12000);
  expect(root.querySelector('[role=status]')).toBe(live);
  expect(live.textContent).toMatch(/image is ready.*15 credits charged/i);
  const first = live.firstChild;
  view.accept(start());
  expect(live.firstChild).toBe(first);
  expect(call).toHaveBeenCalledTimes(3);
});
it('announces refunds and leaves keyboard users on the result heading when controls disappear', async () => {
  const { root, call, click, tick } = setup();
  call.mockResolvedValueOnce(reply('failed', { credits_charged: 15, credits_refunded: 15 }));
  click();
  await tick();
  expect(document.activeElement).toBe(root.querySelector('h1'));
  expect(root.querySelector('[role=status]')?.textContent).toMatch(
    /Generation failed.*15 credits refunded/
  );
});
it('does not steal focus from outside the widget when a background job fails', async () => {
  const { root, call, click, tick } = setup();
  const other = document.createElement('button');
  document.body.append(other);
  call.mockResolvedValueOnce(reply('failed', { credits_refunded: 15 }));
  click();
  other.focus();
  await tick();
  expect(document.activeElement).toBe(other);
  expect(root.querySelector('[role=status]')?.textContent).toContain('15 credits refunded');
});
it('accepts the stored r2 prefix without accepting a provider URL as a saved file', async () => {
  const { call, tick, click, find, root } = setup();
  call
    .mockResolvedValueOnce(reply('completed', { r2_key: 'https://example.invalid/file' }))
    .mockResolvedValueOnce(reply('completed', { r2_key: 'r2://' + key }))
    .mockResolvedValueOnce(image());
  click();
  await tick();
  expect(find('Preview image')).toBeUndefined();
  click();
  await tick();
  expect(find('Preview image')).toBeTruthy();
  click('Preview image');
  await tick();
  expect(root.querySelector('img')?.src).toContain(key);
});
it('will not display another stored file even when the preview echoes the expected job ID', async () => {
  const { root, click, tick, find, call } = setup();
  const wrong = image();
  wrong.structuredContent.r2_key = key.replace('test.png', 'wrong.png');
  wrong.structuredContent.signed_url = origin + wrong.structuredContent.r2_key;
  call.mockResolvedValueOnce(done).mockResolvedValueOnce(wrong);
  click();
  await tick();
  click('Preview image');
  await tick();
  expect(root.querySelector('img')).toBeNull();
  expect(find('Preview image')).toBeTruthy();
});
