// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mountCalendar } from './calendar.js';
import type { Result } from './ui.js';

const brand = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const id = '33333333-3333-4333-8333-333333333333';
const at = '2032-01-06T11:00:00.000Z';
const next = '2032-01-06T13:30:00.000Z';
const reservation = {
  id,
  status: 'scheduled',
  title: 'Coffee basics',
  platform: 'instagram',
  scheduled_at: at,
  published_at: null,
  created_at: at,
  media_type: 'TEXT',
};
function week(extra: Record<string, unknown> = {}): Result {
  return {
    structuredContent: {
      start_date: '2032-01-05',
      project_id: brand,
      posts: [reservation],
      scopes: ['mcp:distribute'],
      ...extra,
    },
  };
}
function setup(extra: Record<string, unknown> = {}) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2032-01-05T00:00:00.000Z'));
  const root = document.createElement('main');
  document.body.append(root);
  const bridge = { callServerTool: vi.fn(), sendMessage: vi.fn(), openLink: vi.fn() };
  const view = mountCalendar(bridge, root);
  view.accept(week(extra));
  const button = (name: string) =>
    root.querySelector<HTMLButtonElement>('[data-focus="' + name + '"]')!;
  const click = (name: string) => {
    const b = button(name);
    b.focus();
    b.click();
  };
  function edit() {
    click('post-' + id);
    click('move');
    const hour = root.querySelector<HTMLInputElement>('input[type="time"]')!;
    hour.value = '13:30';
    hour.dispatchEvent(new Event('input'));
  }
  return { root, view, bridge, button, click, edit };
}
afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
  vi.useRealTimers();
});
async function tick() {
  await Promise.resolve();
  await Promise.resolve();
}
it.each([
  ['different brand', { project_id: other, start_date: '2032-01-12' }],
  ['different week', { start_date: '2032-01-19' }],
])('keeps the old brand and calendar on a reply for a %s', async (_reason, payload) => {
  const { root, bridge, button, click } = setup();
  bridge.callServerTool.mockResolvedValue({
    ...week({
      ...payload,
      posts: [{ ...reservation, scheduled_at: '2032-01-13T09:00:00Z', title: 'Foreign content' }],
    }),
    content: [{ type: 'text', text: 'Foreign caption' }],
  });
  click('right');
  await tick();
  expect(root.textContent).toContain('Coffee basics');
  expect(root.textContent).not.toMatch(/Foreign/);
  expect(root.querySelector('.notice.warn')).toBeTruthy();
  expect(document.activeElement).toBe(button('right'));
  expect(bridge.callServerTool).toHaveBeenCalledTimes(1);
});
it('keeps keyboard navigation after a successful load, a refusal and returning to this week', async () => {
  const { bridge, button, click } = setup();
  bridge.callServerTool
    .mockResolvedValueOnce(week({ start_date: '2032-01-12', posts: [] }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(week());
  click('right');
  await tick();
  expect(document.activeElement).toBe(button('right'));
  click('left');
  await tick();
  expect(document.activeElement).toBe(button('left'));
  click('today');
  await tick();
  expect(document.activeElement).toBe(button('day-2032-01-05'));
});
it('keeps the visible day label in the accessible name and marks today in UTC', () => {
  const { root, button } = setup();
  expect(root.querySelectorAll('.day')).toHaveLength(7);
  for (const el of root.querySelectorAll('.day')) {
    const shown = [el.childNodes[0].textContent, el.querySelector('b')!.textContent].join(' ');
    expect(el.getAttribute('aria-label')).toContain(shown);
  }
  expect(button('day-2032-01-05').getAttribute('aria-current')).toBe('date');
});
it('respects focus moved outside the view while the server answers', async () => {
  const { bridge, click } = setup();
  const outside = document.createElement('button');
  document.body.append(outside);
  bridge.callServerTool.mockResolvedValue(week({ start_date: '2032-01-12', posts: [] }));
  click('right');
  outside.focus();
  await tick();
  expect(document.activeElement).toBe(outside);
});
it('drops a late navigation reply after an explicit project switch', async () => {
  const { root, view, bridge, click } = setup();
  bridge.callServerTool.mockResolvedValue(week({ start_date: '2032-01-12', posts: [] }));
  click('right');
  view.accept(week({ project_id: other, posts: [{ ...reservation, title: 'New brand' }] }));
  await tick();
  expect(root.textContent).toContain('New brand');
  expect(root.textContent).not.toContain('Coffee basics');
});
it('never uses created_at to grant a change of time on an unscheduled draft', () => {
  const { root, click, bridge } = setup({
    posts: [{ ...reservation, status: 'draft', scheduled_at: null }],
  });
  click('post-' + id);
  expect(root.textContent).not.toContain('Change the time');
  expect(root.textContent).toContain('No time set');
  expect(bridge.callServerTool).not.toHaveBeenCalled();
});
it.each([
  { isError: false },
  { structuredContent: { data: { success: true } } },
  { isError: true },
  undefined,
])('only proposes a time in chat and never assumes a saved change (%#)', async result => {
  const { root, bridge, click, edit, button } = setup();
  bridge.sendMessage.mockResolvedValue(result);
  edit();
  expect(button('propose').textContent).toContain('Suggest');
  click('propose');
  click('propose');
  await tick();
  expect(bridge.callServerTool).not.toHaveBeenCalled();
  expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
  const message = bridge.sendMessage.mock.calls[0][0].content[0].text;
  for (const value of [id, brand, at, next, 'explicit confirmation'])
    expect(message).toContain(value);
  expect(root.querySelector('.cardhead')?.textContent).toContain('11:00 UTC');
  expect(root.textContent).not.toMatch(/Moved to|Saved|Time unconfirmed/);
  if (!result || result.isError)
    expect(root.querySelector('.notice.warn')?.textContent).toContain(message);
  else expect(root.querySelector('.notice')?.textContent).toMatch(/composer/);
});
it.each(['posted', 'published', 'failed'])('offers no time proposal for a %s post', status => {
  const { click, button } = setup({ posts: [{ ...reservation, status }] });
  click('post-' + id);
  expect(button('move')).toBeNull();
});

it('v2 hides rescheduling for all historical statuses and keeps the pending proposal', async () => {
  const host = await import('../../shared/host-bridge.js');
  const bridge = vi.spyOn(host, 'createHostBridge').mockReturnValue({} as never);
  document.body.innerHTML = '<main id="root"></main>';
  await import('../../content-calendar/src/mcp-app.js');
  const { onResult } = bridge.mock.calls[0][1];
  for (const status of ['pending', 'posted', 'failed', 'published']) {
    onResult(week({ posts: [{ ...reservation, id: status, status }] }));
    document.querySelector<HTMLButtonElement>('button.post')!.click();
    expect(document.querySelector('.details')?.textContent).toContain(status);
    expect(document.querySelector('.details input') !== null, status).toBe(status === 'pending');
    expect(
      document.querySelector('.details')?.textContent.includes('Suggest reschedule'),
      status
    ).toBe(status === 'pending');
  }
});

it('binds draft handoff to the displayed project and UTC day, without server actions', async () => {
  const { bridge, click } = setup();
  click('day-2032-01-08');
  click('plan');
  await tick();
  const message = bridge.sendMessage.mock.calls[0][0].content[0].text;
  expect(message).toContain(brand);
  expect(message).toContain('2032-01-08');
  expect(message).toContain('UTC');
  expect(bridge.callServerTool).not.toHaveBeenCalled();
});

it.each([
  ['missing post', [null]],
  ['missing platform', [{ ...reservation, platform: null }]],
  ['missing title type', [{ ...reservation, title: 123 }]],
  ['same post twice', [reservation, { ...reservation, title: 'Other' }]],
  ['unusable timestamp', [{ ...reservation, scheduled_at: 'tomorrow' }]],
  ['ambiguous timestamp', [{ ...reservation, scheduled_at: '2032-01-06T10:00:00' }]],
  ['mixed brand', [{ ...reservation, project_id: other }]],
])('rejects a malformed week with %s and removes old actions', (_why, posts) => {
  const { root, view, button } = setup();
  view.accept(week({ posts }));
  expect(root.querySelector('.notice.warn')).toBeTruthy();
  expect(button('post-' + id)).toBeNull();
  expect(root.textContent).not.toContain('Coffee basics');
});
it('does not treat a bad week response as a newly empty calendar', async () => {
  const { bridge, root, click, button } = setup();
  bridge.callServerTool.mockResolvedValue(week({ start_date: '2032-01-12', posts: [null] }));
  click('right');
  await tick();
  expect(button('post-' + id)).toBeTruthy();
  expect(root.querySelector('.notice.warn')).toBeTruthy();
  expect(root.textContent).not.toContain('Nothing is planned');
});
it('skips a redundant proposal and keeps the editor open', async () => {
  const { bridge, root, click, button } = setup();
  click('post-' + id);
  click('move');
  click('propose');
  await tick();
  expect(bridge.callServerTool).not.toHaveBeenCalled();
  expect(root.textContent).toContain('already');
  expect(button('propose')).toBeTruthy();
});
it.each([true, false])(
  'keeps focus outside while a chat response arrives (success=%s)',
  async success => {
    const { bridge, click, edit } = setup();
    const outside = document.createElement('button');
    document.body.append(outside);
    bridge.sendMessage.mockResolvedValue({ isError: !success });
    edit();
    click('propose');
    outside.focus();
    await tick();
    expect(document.activeElement).toBe(outside);
  }
);
it('keeps keyboard focus on a proposal while chat responds', async () => {
  const { bridge, click, edit, button } = setup();
  bridge.sendMessage.mockResolvedValue({ isError: false });
  edit();
  click('propose');
  expect(document.activeElement).toBe(button('propose'));
  expect(button('propose').getAttribute('aria-disabled')).toBe('true');
  click('propose');
  await tick();
  expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(button('propose'));
});
it('keeps the request button in place while chat decides and explains when a host only prefills the request', async () => {
  const { bridge, root, click, button } = setup();
  bridge.sendMessage.mockResolvedValue({ isError: false });
  click('plan');
  expect(document.activeElement).toBe(button('plan'));
  click('plan');
  await tick();
  expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
  expect(root.querySelector('.notice')?.textContent).toMatch(/composer/);
  expect(root.textContent).not.toMatch(/Sent to the chat/);
  expect(document.activeElement).toBe(button('plan'));
});
it('offers a copyable chat-only prompt after refusal without resending', async () => {
  const { bridge, root, click } = setup();
  bridge.sendMessage.mockResolvedValue({ isError: true });
  click('day-2032-01-08');
  click('plan');
  await tick();
  expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
  expect(root.querySelector('.notice.warn')?.textContent).toContain(
    bridge.sendMessage.mock.calls[0][0].content[0].text
  );
  expect(bridge.callServerTool).not.toHaveBeenCalled();
});
it('leaves focus alone during an update when the webview is no longer active', async () => {
  const { bridge, click } = setup();
  bridge.callServerTool.mockResolvedValue(week({ start_date: '2032-01-12', posts: [] }));
  click('right');
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  await tick();
  expect(focus).not.toHaveBeenCalled();
});
it('shows the change of year across the week and the precise year on the post', () => {
  const { view, root, click } = setup();
  view.accept(
    week({
      start_date: '2031-12-29',
      posts: [{ ...reservation, scheduled_at: '2032-01-01T10:15:00Z' }],
    })
  );
  expect(root.querySelector('h1')?.textContent).toMatch(/2031.*2032/);
  click('post-' + id);
  expect(root.querySelector('.cardhead')?.textContent).toContain('2032');
});
