// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mountPicture } from './picture.js';
import type { Bridge, Result, View } from './ui.js';

const link = { structuredContent: { r2_key: 'demo.png', preview: { status: 'not_requested' } } };
const picture = (n: number) => ({
  structuredContent: {
    r2_key: 'demo.png',
    signed_url: `https://${'a'.repeat(32)}.r2.cloudflarestorage.com/demo.png?v=${n}`,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    preview: { status: 'available' },
  },
});
const write = 'Write a post with it';
const show = 'Show it here';
const renew = 'Load again';

let view: View;
afterEach(() => {
  view.dispose();
  document.body.replaceChildren();
});

function setup(initial: Result) {
  const root = document.createElement('main');
  const elsewhere = document.createElement('button');
  document.body.append(root, elsewhere);
  const responses: Array<(result: Result | null) => void> = [];
  const pending = () => new Promise<Result | null>(resolve => responses.push(resolve));
  const callServerTool = vi.fn<Bridge['callServerTool']>(pending);
  const sendMessage = vi.fn<Bridge['sendMessage']>(pending);
  view = mountPicture({ callServerTool, sendMessage, openLink: vi.fn() }, root);
  view.accept(initial);
  const button = (label: string) =>
    [...root.querySelectorAll('button')].find(item => item.textContent === label)!;
  function activate(label: string) {
    const target = button(label);
    target.focus();
    target.click();
    // Browsers blur a newly disabled button. jsdom leaves it active.
    if (target.disabled && document.activeElement === target) {
      target.disabled = false;
      target.blur();
      target.disabled = true;
    }
  }
  async function finish(result: Result | null) {
    responses.shift()!(result);
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  return { root, button, activate, finish, elsewhere, callServerTool, sendMessage };
}

it.each([true, false])('keeps keyboard focus after Show it here (accepted=%s)', async accepted => {
  const { root, button, activate, finish, callServerTool } = setup(link);
  expect(callServerTool).not.toHaveBeenCalled();
  expect(root.querySelector('img')).toBeNull();
  activate(show);
  await finish(accepted ? picture(1) : { isError: true });
  expect(callServerTool).toHaveBeenCalledTimes(1);
  expect(callServerTool).toHaveBeenCalledWith({
    name: 'get_media_url',
    arguments: { r2_key: 'demo.png', include_preview: true, response_format: 'json' },
  });
  expect(document.activeElement).toBe(button(accepted ? renew : show));
});

it.each([write, renew])('returns to %s after its host response', async label => {
  const { button, activate, finish, callServerTool, sendMessage } = setup(picture(1));
  activate(label);
  await finish(label === write ? { isError: true } : picture(2));
  expect(callServerTool).toHaveBeenCalledTimes(label === renew ? 1 : 0);
  expect(sendMessage).toHaveBeenCalledTimes(label === write ? 1 : 0);
  expect(document.activeElement).toBe(button(label));
});

it.each([write, renew, show])(
  'does not take focus back if the user moves away from %s',
  async label => {
    const { activate, finish, elsewhere } = setup(label === show ? link : picture(1));
    activate(label);
    elsewhere.focus();
    await finish(picture(2));
    expect(document.activeElement).toBe(elsewhere);
  }
);

it('ignores a late renewal after a newer link-only answer', async () => {
  const { activate, button, finish, root } = setup(picture(1));
  activate(renew);
  view.accept(link);
  button(show).focus();
  await finish(picture(2));
  expect(document.activeElement).toBe(button(show));
  expect(root.querySelector('img')).toBeNull();
});

it('leaves the newer action in charge when write and renewal overlap', async () => {
  const { activate, button, finish } = setup(picture(1));
  activate(renew);
  activate(write);
  await finish(picture(2));
  expect(document.activeElement).not.toBe(button(renew));
  await finish({ isError: true });
  expect(document.activeElement).toBe(button(write));
});

const job = '11111111-2222-4444-8888-000000000003';
const otherJob = '22222222-2222-4444-8888-000000000002';
const imageKey = 'org_demo/user_demo/project_test/images/brew.png';
const videoKey = 'org_demo/user_demo/project_test/videos/brew.mp4';
const origin = 'https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com';
function stored(key: string, jobId?: string) {
  return {
    r2_key: key,
    ...(jobId ? { job_id: jobId } : {}),
    signed_url: origin + '/bucket/' + key + '?v=2',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    preview: key.endsWith('.mp4')
      ? { status: 'unavailable', reason: 'unsupported_source', rendering_verified: false }
      : { status: 'available', rendering_verified: false },
  };
}
function linkOnly(data: Record<string, unknown>) {
  return {
    structuredContent: { ...data, preview: { status: 'not_requested', rendering_verified: false } },
  };
}
const privateResult = (metadataJob: string) => ({
  structuredContent: {
    ...stored(imageKey, job),
    signed_url: null,
    r2_key: null,
  },
  _meta: {
    image_access: {
      job_id: metadataJob,
      url: 'https://mcp.socialneuron.com/preview/image?token=' + 'a'.repeat(48),
    },
  },
});

it.each([
  ['empty reply', link, null],
  ['missing reference', link, { structuredContent: { preview: { status: 'available' } } }],
  [
    'same key but unavailable access',
    link,
    { structuredContent: { ...picture(1).structuredContent, signed_url: null } },
  ],
  ['different file', link, { structuredContent: stored(imageKey) }],
  [
    'different job',
    linkOnly(stored(imageKey, job)),
    { structuredContent: stored(imageKey, otherJob) },
  ],
  [
    'missing job',
    linkOnly(stored('owned/sample.png', job)),
    { structuredContent: stored('owned/sample.png') },
  ],
  ['different private image', linkOnly({ job_id: job }), privateResult(otherJob)],
  ['different video', linkOnly(stored(videoKey)), { structuredContent: stored('another.mp4') }],
  [
    'same job but another stored video when the key is absent',
    linkOnly({ ...stored(videoKey, job), r2_key: null }),
    { structuredContent: { ...stored('another.mp4', job), r2_key: null } },
  ],
  [
    'expired video response',
    linkOnly(stored(videoKey)),
    { structuredContent: { ...stored(videoKey), expires_at: '2001-01-01T00:00:00Z' } },
  ],
  [
    'unrelated video path',
    linkOnly(stored(videoKey)),
    { structuredContent: { ...stored(videoKey), signed_url: origin + '/extra.mp4' } },
  ],
  [
    'changed key for same job',
    linkOnly(stored(imageKey, job)),
    { structuredContent: stored('different.png', job) },
  ],
] as const)('keeps Show it here on the original link after %s', async (_why, initial, reply) => {
  const { root, button, activate, finish, callServerTool } = setup(initial);
  activate(show);
  await finish(reply);
  expect(root.querySelector('img, video')).toBeNull();
  expect(root.querySelector('.notice.warn')?.textContent).toBeTruthy();
  expect(document.activeElement).toBe(button(show));
  expect(callServerTool).toHaveBeenCalledTimes(1);
  activate(show);
  expect(callServerTool.mock.calls[1]).toEqual(callServerTool.mock.calls[0]);
  await finish({ isError: true });
});

it.each([
  { job_id: 'invalid' },
  { r2_key: ' ' },
  { r2_key: 'r2://' },
  { r2_key: 'https://example.com/one.png' },
  { r2_key: '[REDACTED]' },
])('does not offer to retrieve an unusable media reference %o', data => {
  const { root, callServerTool } = setup(linkOnly(data));
  expect(root.querySelector('button')).toBeNull();
  expect(callServerTool).not.toHaveBeenCalled();
});

it.each([
  [
    'picture',
    linkOnly({ r2_key: 'r2://' + imageKey }),
    { structuredContent: stored(imageKey) },
    { r2_key: imageKey },
  ],
  ['picture', linkOnly({ job_id: job, r2_key: null }), privateResult(job), { job_id: job }],
  [
    'picture',
    linkOnly(stored(imageKey, 'malformed')),
    { structuredContent: stored(imageKey) },
    { r2_key: imageKey },
  ],
  [
    'video',
    linkOnly(stored(videoKey, job)),
    { structuredContent: stored(videoKey, job) },
    { job_id: job },
  ],
] as const)(
  'opens the requested %s and asks only for a draft with a safe reference',
  async (kind, initial, reply, reference) => {
    const { root, activate, finish, sendMessage, callServerTool } = setup(initial);
    activate(show);
    await finish(reply);
    expect(callServerTool).toHaveBeenCalledExactlyOnceWith({
      name: 'get_media_url',
      arguments: { ...reference, include_preview: true, response_format: 'json' },
    });
    expect(
      root.querySelector(kind === 'video' ? 'video' : 'img')?.getAttribute('src')
    ).toBeTruthy();
    activate(write);
    await finish({});
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const text = sendMessage.mock.calls[0][0].content[0].text;
    expect(text).toContain(kind);
    expect(text).toMatch(/this preview/i);
    expect(text).toMatch(/draft/i);
    expect(text).toMatch(/ask.+before/i);
    expect(text).not.toMatch(/r2_key|https?:|org_demo|malformed|token=/);
    expect(text.includes(job)).toBe('job_id' in reference);
  }
);

it('keeps a newer answer when a Show response arrives late', async () => {
  const { root, activate, finish } = setup(linkOnly(stored(imageKey)));
  activate(show);
  view.accept(linkOnly(stored(videoKey)));
  await finish({ structuredContent: stored(imageKey) });
  expect(root.querySelector('img, video')).toBeNull();
  expect(root.textContent).toContain(show);
});

it('ignores a previous video error after a new picture arrives', async () => {
  const { root, activate, finish } = setup(linkOnly(stored(videoKey, job)));
  activate(show);
  await finish({ structuredContent: stored(videoKey, job) });
  const previous = root.querySelector('video')!;
  view.accept(picture(2));
  const current = root.textContent;
  previous.dispatchEvent(new Event('error'));
  expect(root.textContent).toBe(current);
});

const projectRead = {
  name: 'get_media_url',
  arguments: { r2_key: imageKey, include_preview: true, response_format: 'json' },
};

it.each([origin, origin + '/bucket.name', origin.replace('https://', 'https://sn-media.')])(
  'shows and renews a saved project image after its job was pruned (%s)',
  async rootUrl => {
    const file = rootUrl + '/' + imageKey;
    const old = {
      ...stored(imageKey, job),
      r2_key: 'r2://' + imageKey,
      signed_url: file + '?v=1',
      expires_at: new Date(Date.now() - 45 * 86_400_000).toISOString(),
    };
    const { activate, finish, root, callServerTool, button } = setup(linkOnly(old));
    expect(callServerTool).not.toHaveBeenCalled();
    activate(show);
    const fresh = { ...stored(imageKey), signed_url: file + '?v=2' };
    await finish({ structuredContent: fresh });
    expect(callServerTool).toHaveBeenCalledExactlyOnceWith(projectRead);
    expect(root.querySelector('img')?.src).toBe(fresh.signed_url);
    expect(document.activeElement).toBe(button(renew));
    activate(renew);
    await finish({ structuredContent: { ...fresh, signed_url: file + '?v=3' } });
    expect(callServerTool.mock.calls).toEqual([[projectRead], [projectRead]]);
    expect(root.querySelector('img')?.src).toBe(file + '?v=3');
  }
);

it.each([
  ['refused', { isError: true, content: [{ type: 'text', text: 'Access denied' }] }],
  ['expired', { structuredContent: { ...stored(imageKey), expires_at: '2001-01-01T00:00:00Z' } }],
  [
    'wrong bucket',
    { structuredContent: { ...stored(imageKey), signed_url: origin + '/different/' + imageKey } },
  ],
  [
    'wrong origin',
    {
      structuredContent: {
        ...stored(imageKey),
        signed_url: origin.replace('a'.repeat(32), 'b'.repeat(32)) + '/bucket/' + imageKey,
      },
    },
  ],
  ['wrong file', { structuredContent: stored(imageKey.replace('brew', 'grounds')) }],
  ['unrelated private access', privateResult(job)],
] satisfies Array<[string, Result]>)(
  'never falls back to a job when a saved image reply is %s',
  async (_reason, reply) => {
    const { activate, finish, root, callServerTool, button } = setup(
      linkOnly(stored(imageKey, job))
    );
    activate(show);
    await finish(reply);
    expect(callServerTool).toHaveBeenCalledExactlyOnceWith(projectRead);
    expect(root.querySelector('img')).toBeNull();
    expect(document.activeElement).toBe(button(show));
  }
);

it.each([
  ['ephemeral', { ...stored(imageKey, job), ephemeral: true }],
  ['unverified URL', { ...stored(imageKey, job), signed_url: origin + '/bucket/another.png' }],
  ['legacy file', stored('owned/sample.png', job)],
  ['no stored file', { job_id: job, r2_key: null }],
  ['no signed link', { job_id: job, r2_key: imageKey }],
] as const)('keeps the job route for %s', async (_reason, initial) => {
  const { activate, finish, callServerTool } = setup(linkOnly(initial));
  activate(show);
  await finish({ isError: true });
  expect(callServerTool).toHaveBeenCalledExactlyOnceWith({
    name: 'get_media_url',
    arguments: { job_id: job, include_preview: true, response_format: 'json' },
  });
});
