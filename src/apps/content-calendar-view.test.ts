// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const apps = vi.hoisted(() => {
  const state = { latest: null as any, context: undefined as unknown, module: null as any };
  state.module = () => ({
    App: class {
      callServerTool = vi.fn();
      connect = vi.fn();
      getHostContext = vi.fn(() => state.context);
      onteardown?: () => unknown;
      ontoolresult?: (result: unknown) => void;
      onhostcontextchanged?: (context: unknown) => void;
      constructor() {
        state.latest = this;
      }
    },
  });
  return state;
});
const fakeExtApps = () => apps.module();

vi.mock('@modelcontextprotocol/ext-apps', () => fakeExtApps());

const appDir = (name: string) => resolve(process.cwd(), 'apps', name);
const html = (name: string) => readFileSync(resolve(appDir(name), 'mcp-app.v1.html'), 'utf8');

function loadPage(name: string) {
  const parsed = new DOMParser().parseFromString(html(name), 'text/html');
  parsed.querySelectorAll('script').forEach(script => script.remove());
  document.head.innerHTML = parsed.head.innerHTML;
  document.body.innerHTML = parsed.body.innerHTML;
}

const SCHEDULED = '2027-03-16T10:30:00.000Z';
const payload = (status = 'scheduled', scopes = ['mcp:read', 'mcp:distribute']) => ({
  structuredContent: {
    start_date: '2027-03-15',
    project_id: 'project-1',
    scopes,
    posts: [
      {
        id: 'post-1',
        platform: 'youtube',
        status,
        title: 'Launch',
        scheduled_at: SCHEDULED,
        published_at: null,
        external_post_id: null,
        created_at: '2027-03-01T00:00:00.000Z',
      },
    ],
  },
});

async function openCalendar(result = payload()) {
  vi.resetModules();
  loadPage('content-calendar');
  await import('../../apps/content-calendar/src/mcp-app.v1.js');
  const app = apps.latest;
  app.ontoolresult(result);
  (document.querySelector('.post-card') as HTMLElement).click();
  return app;
}

const dateInput = () => document.querySelector<HTMLInputElement>('#reschedule-date');
const timeInput = () => document.querySelector<HTMLInputElement>('#reschedule-time');
const saveButton = () => document.querySelector<HTMLButtonElement>('#reschedule-save');
const toast = () => document.getElementById('toast')?.textContent ?? '';

function choose(date: string, time: string) {
  dateInput()!.value = date;
  timeInput()!.value = time;
}

describe('content calendar project isolation', () => {
  const calendar = (projectId = 'project-1', scopes = ['mcp:distribute']) => {
    const { structuredContent } = payload('scheduled', scopes);
    return {
      structuredContent: {
        ...structuredContent,
        project_id: projectId,
        start_date: '2099-01-05',
        posts: structuredContent.posts.map(post => ({
          ...post,
          title: projectId,
          scheduled_at: '2099-01-06T10:30:00.000Z',
        })),
      },
    };
  };

  function deferredResult() {
    let resolve!: (value: unknown) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<unknown>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  const settle = () => new Promise(done => setTimeout(done, 0));

  function draft(text: string) {
    document.querySelector<HTMLButtonElement>('.add-btn')!.click();
    const caption = document.querySelector<HTMLTextAreaElement>('#modal textarea')!;
    caption.value = text;
    caption.dispatchEvent(new Event('input'));
    const submit = document.querySelector<HTMLButtonElement>('#modal button.primary')!;
    expect(submit.disabled).toBe(false);
    return { submit, caption };
  }

  it.each(['project', 'scope', 'week', 'teardown', 'missing scopes', 'legacy text'])(
    'retires a writable editor after %s changes',
    async change => {
      const app = await openCalendar(calendar());
      const { submit } = draft('First project only');
      const { structuredContent: next } = calendar();
      if (change === 'project') app.ontoolresult(calendar('project-2'));
      if (change === 'scope') app.ontoolresult(calendar('project-1', ['mcp:read']));
      if (change === 'week')
        app.ontoolresult({ structuredContent: { ...next, start_date: '2099-01-12' } });
      if (change === 'teardown') app.onteardown();
      if (change === 'missing scopes')
        app.ontoolresult({ structuredContent: { ...next, scopes: undefined } });
      if (change === 'legacy text') {
        const text = JSON.stringify({ ...next, scopes: undefined });
        app.ontoolresult({ content: [{ type: 'text', text }] });
      }
      submit.click();
      expect(app.callServerTool).not.toHaveBeenCalled();
      expect(document.querySelector('#modal textarea')).toBeNull();
      expect(saveButton()).toBeNull();
    }
  );

  it('ignores stale slot actions and a drag across two projects with matching post IDs', async () => {
    const app = await openCalendar(calendar());
    const oldAdd = document.querySelector<HTMLButtonElement>('.add-btn')!;
    const oldSuggest = document.querySelector<HTMLButtonElement>('.suggest-btn')!;
    const oldCard = document.querySelector<HTMLElement>('.post-card')!;
    const oldMove = saveButton()!;
    timeInput()!.value = '09:00';
    const dataTransfer = { getData: () => 'post-1', setData: vi.fn() };
    const drag = () =>
      oldCard.dispatchEvent(Object.assign(new Event('dragstart'), { dataTransfer }));
    const drop = () =>
      document
        .querySelector('[data-date="2099-01-07"]')!
        .dispatchEvent(Object.assign(new Event('drop'), { dataTransfer }));
    drag();
    app.ontoolresult(calendar('project-2'));
    drop();
    drag();
    drop();
    oldSuggest.click();
    oldMove.click();
    oldAdd.click();
    expect(app.callServerTool).not.toHaveBeenCalled();
    expect(document.querySelector('#modal textarea')).toBeNull();
  });

  it('blocks a repeated move while the first is pending', async () => {
    const app = await openCalendar(calendar());
    app.callServerTool.mockReturnValue(new Promise(() => {}));
    timeInput()!.value = '09:00';
    saveButton()!.click();
    timeInput()!.value = '08:00';
    saveButton()!.click();
    expect(app.callServerTool).toHaveBeenCalledOnce();
  });

  it.each(['successful', 'rejected'])(
    'ignores a %s schedule result after switching brands',
    async outcome => {
      const app = await openCalendar(calendar());
      const pending = deferredResult();
      app.callServerTool.mockReturnValueOnce(pending.promise);
      draft('First project only').submit.click();
      app.ontoolresult(calendar('project-2'));
      draft('Second project only');
      if (outcome === 'successful') pending.resolve({ content: [] });
      else pending.reject(new Error('Stale failure'));
      await Promise.resolve();
      expect(app.callServerTool).toHaveBeenCalledOnce();
      expect(document.querySelector<HTMLTextAreaElement>('#modal textarea')?.value).toBe(
        'Second project only'
      );
      expect(document.querySelector('#modal .error-msg')).toBeNull();
    }
  );

  it.each(['successful', 'refused', 'failed'])(
    'ignores a %s move that finishes after switching brands',
    async outcome => {
      const app = await openCalendar(calendar());
      const pending = deferredResult();
      app.callServerTool.mockReturnValueOnce(pending.promise);
      timeInput()!.value = '09:00';
      saveButton()!.click();
      expect(app.callServerTool.mock.calls[0][0].arguments.project_id).toBe('project-1');
      app.ontoolresult(calendar('project-2'));
      if (outcome === 'successful') pending.resolve({ content: [] });
      if (outcome === 'refused')
        pending.resolve({ isError: true, content: [{ type: 'text', text: 'Slot taken.' }] });
      if (outcome === 'failed') pending.reject(new Error('Stale failure'));
      await settle();
      expect(toast()).toBe('');
      (document.querySelector('.post-card') as HTMLElement).click();
      expect(timeInput()?.value).toBe('10:30');
    }
  );

  it.each(['refused', 'failed'])(
    'reports a %s move when the same week refreshed while it was pending',
    async outcome => {
      const app = await openCalendar(calendar());
      const pending = deferredResult();
      app.callServerTool.mockReturnValueOnce(pending.promise);
      timeInput()!.value = '09:00';
      saveButton()!.click();
      app.ontoolresult(calendar());
      if (outcome === 'refused')
        pending.resolve({ isError: true, content: [{ type: 'text', text: 'Slot taken.' }] });
      else pending.reject(new Error('Network'));
      await settle();
      expect(toast()).toContain(outcome === 'refused' ? 'Slot taken.' : 'Reschedule failed.');
      expect(timeInput()?.value).toBe('10:30');
    }
  );

  it.each([
    ['still has the old time', '2099-01-06T10:30:00.000Z', '09:00'],
    ['has a newer time', '2099-01-06T15:00:00.000Z', '15:00'],
  ])('keeps the right time when a refresh during a move %s', async (_label, refreshed, shown) => {
    const app = await openCalendar(calendar());
    const pending = deferredResult();
    app.callServerTool.mockReturnValueOnce(pending.promise);
    timeInput()!.value = '09:00';
    saveButton()!.click();
    const next = calendar();
    next.structuredContent.posts[0].scheduled_at = refreshed;
    app.ontoolresult(next);
    pending.resolve({ content: [] });
    await settle();
    expect(toast()).toContain('Rescheduled');
    expect(timeInput()?.value).toBe(shown);
  });

  it.each([
    ['is formatted differently', '2099-01-06T10:30:00+00:00', '2099-01-06T10:30:00.000Z'],
    ['is undated', null, null],
  ])('shows the new time when the refreshed post %s', async (_label, refreshed, original) => {
    const dated = (scheduled_at: string | null) => {
      const next = calendar();
      Object.assign(next.structuredContent.posts[0], {
        scheduled_at,
        created_at: '2099-01-06T10:30:00.000Z',
      });
      return next;
    };
    const app = await openCalendar(dated(original));
    const pending = deferredResult();
    app.callServerTool.mockReturnValueOnce(pending.promise);
    timeInput()!.value = '09:00';
    saveButton()!.click();
    app.ontoolresult(dated(refreshed));
    pending.resolve({ content: [] });
    await settle();
    expect(toast()).toContain('Rescheduled');
    expect(timeInput()?.value).toBe('09:00');
  });

  it('ignores a slot that is found after switching brands', async () => {
    const app = await openCalendar(calendar());
    const pending = deferredResult();
    app.callServerTool.mockReturnValueOnce(pending.promise);
    document.querySelector<HTMLButtonElement>('.suggest-btn')!.click();
    app.ontoolresult(calendar('project-2'));
    const slots = [{ platform: 'youtube', datetime: '2099-01-07T10:00:00.000Z' }];
    pending.resolve({ structuredContent: { data: { slots } } });
    await settle();
    expect(toast()).toBe('');
  });

  it('ignores a theme change after teardown', async () => {
    const app = await openCalendar(calendar());
    app.onhostcontextchanged({ theme: 'light' });
    app.onteardown();
    app.onhostcontextchanged({ theme: 'dark' });
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it.each([
    ['another brand', 'project-2', ''],
    ['the same brand', 'project-1', 'Failed to find a slot'],
  ])('handles a slot lookup that fails after %s loads', async (_label, project, message) => {
    const app = await openCalendar(calendar());
    const pending = deferredResult();
    app.callServerTool.mockReturnValueOnce(pending.promise);
    document.querySelector<HTMLButtonElement>('.suggest-btn')!.click();
    app.ontoolresult(calendar(project));
    pending.reject(new Error('Network'));
    await settle();
    if (message) expect(toast()).toContain(message);
    else expect(toast()).toBe('');
  });

  it('stays closed when an old filter is clicked after teardown', async () => {
    const app = await openCalendar(calendar());
    const filter = document.querySelector<HTMLElement>('.pill')!;
    app.onteardown();
    filter.click();
    expect(document.getElementById('toolbar')?.childElementCount).toBe(0);
    expect(document.getElementById('root')?.childElementCount).toBe(0);
  });

  it.each(['newer result', 'wrong brand', 'wrong week', 'late error'])(
    'keeps the accepted calendar on refresh with %s',
    async scenario => {
      const app = await openCalendar(calendar());
      const pending = deferredResult();
      app.callServerTool
        .mockResolvedValueOnce({ content: [] })
        .mockReturnValueOnce(pending.promise);
      draft('Test').submit.click();
      await vi.waitFor(() => expect(app.callServerTool).toHaveBeenCalledTimes(2));
      expect(app.callServerTool.mock.calls[1][0].name).toBe('open_content_calendar');
      const switched = scenario === 'newer result' || scenario === 'late error';
      if (switched) app.ontoolresult(calendar('project-2'));
      const current = switched ? 'project-2' : 'project-1';
      const stale = calendar(scenario === 'wrong brand' ? 'project-2' : 'project-1');
      if (scenario === 'wrong week') stale.structuredContent.start_date = '2099-01-12';
      if (scenario === 'late error') pending.reject(new Error('Old host error'));
      else pending.resolve(stale);
      await Promise.resolve();
      app.onhostcontextchanged({ theme: 'dark', toolOutput: stale.structuredContent });
      expect(document.querySelector('.post-card')?.textContent).toContain(current);
      if (switched) expect(toast()).toBe('');
      app.callServerTool.mockReturnValueOnce(new Promise(() => {}));
      draft('New draft').submit.click();
      expect(app.callServerTool.mock.calls[2][0].arguments.project_id).toBe(current);
    }
  );

  it('preserves a same-week draft on a newer result and allows only one pending save', async () => {
    const app = await openCalendar(calendar());
    app.callServerTool.mockReturnValue(new Promise(() => {}));
    draft('Keep this draft');
    app.ontoolresult(calendar());
    const submit = document.querySelector<HTMLButtonElement>('#modal button.primary')!;
    submit.click();
    submit.click();
    expect(app.callServerTool).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: 'schedule_post',
        arguments: expect.objectContaining({ project_id: 'project-1', caption: 'Keep this draft' }),
      })
    );
  });

  it('fails closed if a calendar result loses the project identifier', async () => {
    const app = await openCalendar(calendar());
    const { submit } = draft('Do not send');
    app.ontoolresult({
      structuredContent: { ...calendar().structuredContent, project_id: undefined },
    });
    submit.click();
    expect(app.callServerTool).not.toHaveBeenCalled();
    expect(document.querySelector('.add-btn')).toBeNull();
    expect(document.querySelector('#modal textarea')).toBeNull();
  });

  it('leaves a pending editor in place when a second add event arrives', async () => {
    const app = await openCalendar(calendar());
    app.callServerTool.mockReturnValue(new Promise(() => {}));
    draft('Pending post').submit.click();
    document.querySelector<HTMLButtonElement>('.add-btn')!.click();
    expect(document.querySelector<HTMLTextAreaElement>('#modal textarea')?.value).toBe(
      'Pending post'
    );
    expect(document.querySelector<HTMLButtonElement>('#modal button.primary')?.disabled).toBe(true);
  });

  it('does not hand a new draft to controls left over from another brand', async () => {
    const app = await openCalendar(calendar());
    const first = draft('First project only');
    app.ontoolresult(calendar('project-2'));
    const second = draft('Second project only');
    first.caption.value = 'Retired text';
    first.caption.dispatchEvent(new Event('input'));
    first.submit.click();
    expect(app.callServerTool).not.toHaveBeenCalled();
    app.callServerTool.mockReturnValue(new Promise(() => {}));
    second.submit.click();
    second.submit.click();
    expect(app.callServerTool).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: 'schedule_post',
        arguments: expect.objectContaining({
          project_id: 'project-2',
          caption: 'Second project only',
        }),
      })
    );
  });
});

describe('content calendar on a phone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('offers a date and time control after tapping a post, filled with its current time', async () => {
    await openCalendar();
    expect(dateInput()?.value).toBe('2027-03-16');
    expect(timeInput()?.value).toBe('10:30');
    expect(saveButton()).not.toBeNull();
  });

  it('reschedules without dragging', async () => {
    const app = await openCalendar();
    app.callServerTool.mockResolvedValue({ content: [] });
    choose('2027-03-18', '09:15');
    saveButton()!.click();
    await vi.waitFor(() => expect(app.callServerTool).toHaveBeenCalledOnce());
    expect(app.callServerTool).toHaveBeenCalledWith({
      name: 'reschedule_post',
      arguments: {
        post_id: 'post-1',
        project_id: 'project-1',
        scheduled_at: '2027-03-18T09:15:00.000Z',
        expected_scheduled_at: SCHEDULED,
      },
    });
    await vi.waitFor(() => expect(toast()).toContain('Rescheduled'));
  });

  it('puts the post back and says why when the server refuses', async () => {
    const app = await openCalendar();
    app.callServerTool.mockResolvedValue({
      isError: true,
      content: [{ type: 'text', text: 'Slot taken.' }],
    });
    choose('2027-03-18', '09:15');
    saveButton()!.click();
    await vi.waitFor(() => expect(toast()).toContain('Slot taken.'));
    expect(dateInput()?.value).toBe('2027-03-16');
  });

  it('refuses a missing or unchanged time without calling the server', async () => {
    const app = await openCalendar();
    choose('', '');
    saveButton()!.click();
    expect(toast()).toContain('Choose a date and time');
    choose('2027-03-16', '10:30');
    saveButton()!.click();
    await new Promise(done => setTimeout(done, 0));
    expect(app.callServerTool).not.toHaveBeenCalled();
  });

  it.each([
    ['a published post', payload('published')],
    ['a connection without distribute access', payload('scheduled', ['mcp:read'])],
  ])('offers no reschedule control for %s', async (_label, result) => {
    await openCalendar(result);
    expect(dateInput()).toBeNull();
    expect(saveButton()).toBeNull();
  });

  it('gives each reschedule control a 44 px target', () => {
    const css = html('content-calendar');
    expect(css).toMatch(/\.modal input,[\s\S]*?min-height: 44px/);
    expect(css).toMatch(/\.reschedule input\s*\{[\s\S]*?min-height: 44px/);
  });
});
