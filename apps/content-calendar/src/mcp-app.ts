import { App } from '@modelcontextprotocol/ext-apps';
import {
  applyHostContext,
  createHostBridge,
  createProposalLedger,
  LOADING_TIMEOUT_MESSAGE,
  type ToolResultLike,
} from '../../shared/host-bridge';
import {
  dayLabel,
  draftPostPrompt,
  groupByDay,
  localDateTime,
  localTime,
  postInstant,
  reschedulePrompt,
  retainedPlatformFilter,
  shiftWeek,
  timeZoneName,
  weekDates,
  type AgendaDay,
  type AgendaPost,
} from './agenda';
import { emptyWeekView, platformName, weekRangeLabel, type NextPost } from './emptyWeek';

// Read-only by design. This view calls exactly one tool, the one that opened it, to
// change week. Moving or creating a post is drafted into chat so it always passes the
// brand, quality and explicit-approval checks there.
const OPEN_TOOL = 'open_content_calendar';
const WEEK_FAILED = 'That week could not load. Ask in chat to open the calendar for it.';
const NO_BRAND = 'This calendar has no brand. Ask in chat to open the calendar for one brand.';
const HOST_ERROR = 'The calendar could not load. Ask in chat to open it again.';

/** Why the view is empty after it had a result: no brand owns it, or the host reported an error. */
type Gone = 'no-owner' | 'error';

interface CalendarPayload {
  start_date: string;
  project_id: string;
  /** The connection's access as the server reported it, if it did. Part of who owns the view. */
  access: string;
  posts: AgendaPost[];
  next_post: NextPost | null;
}

/** A calendar, or `'no-owner'` for a calendar that names no brand. Null is not a calendar. */
type ParsedResult = CalendarPayload | 'no-owner' | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function agendaPost(value: unknown): AgendaPost | null {
  if (!isRecord(value)) return null;
  const { id, platform, status, platform_label: label } = value;
  if (typeof id !== 'string' || !id || typeof platform !== 'string' || !platform) return null;
  if (typeof status !== 'string') return null;
  return {
    id,
    platform,
    ...(typeof label === 'string' && label ? { platform_label: label } : {}),
    status,
    title: stringOrNull(value.title),
    scheduled_at: stringOrNull(value.scheduled_at),
    published_at: stringOrNull(value.published_at),
  };
}

function nextPost(value: unknown): NextPost | null {
  if (!isRecord(value)) return null;
  const { scheduled_at: scheduledAt, platform, week_start: weekStart } = value;
  if (typeof scheduledAt !== 'string' || !Number.isFinite(new Date(scheduledAt).getTime())) {
    return null;
  }
  if (typeof platform !== 'string' || !isIsoDate(weekStart)) return null;
  return { scheduled_at: scheduledAt, platform, week_start: weekStart };
}

function parseResult(result: ToolResultLike): ParsedResult {
  let candidate = result.structuredContent;
  // Older hosts forward only text. The text is used only when no structured payload came:
  // a structured payload that is not a calendar is never rescued by narration.
  if (candidate == null) {
    const text = result.content?.find(block => block.type === 'text')?.text;
    if (!text) return null;
    try {
      candidate = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!isRecord(candidate)) return null;
  const { start_date: startDate, project_id: projectId, posts, scopes } = candidate;
  if (!isIsoDate(startDate) || !Array.isArray(posts)) return null;
  // A calendar that names no brand replaces whatever was on screen, and shows no posts:
  // unowned posts are never drawn and nothing can be proposed for them.
  if (typeof projectId !== 'string' || !projectId.trim()) return 'no-owner';
  return {
    start_date: startDate,
    project_id: projectId,
    access:
      Array.isArray(scopes) && scopes.every(scope => typeof scope === 'string')
        ? [...(scopes as string[])].sort().join(' ')
        : '',
    posts: posts.map(agendaPost).filter((post): post is AgendaPost => post !== null),
    next_post: nextPost(candidate.next_post),
  };
}

const timeZone = timeZoneName();
const state: {
  payload: CalendarPayload | null;
  /** Set when the last result took the calendar away. The view stays empty until a good one. */
  gone: Gone | null;
  platformFilter: string | null;
  selectedDay: string | null;
  openPostId: string | null;
  /** The time typed into an open card, by post, so a redraw of the same week keeps it. */
  pickedTimes: Map<string, string>;
  loading: boolean;
  /** A navigation failure to keep on screen across renders, until the next load or result. */
  notice: string;
} = {
  payload: null,
  gone: null,
  platformFilter: null,
  selectedDay: null,
  openPostId: null,
  pickedTimes: new Map(),
  loading: false,
  notice: '',
};

let disposed = false;
// Moves on every accepted result, every navigation and teardown. A navigation that comes
// back to a different number has been overtaken and is dropped.
let generation = 0;
// Moves on every draw. A control from an earlier draw does nothing: it belongs to a week,
// a brand or a selection that is no longer on screen.
let drawn = 0;
/** The controls now on screen that show a chat proposal, by proposal. */
const proposalNodes = new Map<string, { control: HTMLButtonElement; note: HTMLElement }>();

const byId = (id: string) => document.getElementById(id);

function el(tag: string, className?: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A handler that only runs for the draw that made it, and never after teardown. */
function live(action: () => void): () => void {
  const mine = drawn;
  return () => {
    if (!disposed && mine === drawn) action();
  };
}

function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const node = el('button', className, label) as HTMLButtonElement;
  node.type = 'button';
  node.addEventListener('click', live(onClick));
  return node;
}

function setStatus(message: string) {
  const status = byId('status');
  if (status) status.textContent = message;
}

function showProposal(key: string) {
  const nodes = proposalNodes.get(key);
  if (!nodes) return;
  const status = proposals.get(key);
  nodes.note.textContent = status?.message ?? '';
  nodes.control.disabled = Boolean(status?.pending);
}

// Declared before the bridge: a host may tear the view down inside connect().
const proposals = createProposalLedger(
  text => bridge.prefillChat(text),
  key => {
    if (!disposed) showProposal(key);
  }
);

/** A button that proposes in chat, with its status line. Never sends twice while pending. */
function proposalControls(
  key: string,
  label: string,
  className: string,
  prompt: () => string
): [HTMLButtonElement, HTMLElement] {
  const note = el('p', 'note');
  note.setAttribute('role', 'status');
  const control = button(label, className, () => void proposals.send(key, prompt()));
  proposalNodes.set(key, { control, note });
  showProposal(key);
  return [control, note];
}

function clearSelections() {
  state.selectedDay = null;
  state.openPostId = null;
  state.pickedTimes.clear();
  proposals.reset();
}

/**
 * Take a calendar as the one on screen. A different brand, access or week retires what
 * was selected, typed and proposed for the old one; the same week keeps what still exists.
 */
function adopt(payload: CalendarPayload) {
  const previous = state.payload;
  const sameOwner =
    previous !== null &&
    previous.project_id === payload.project_id &&
    previous.access === payload.access;
  const sameWeek = sameOwner && previous.start_date === payload.start_date;
  generation++;
  if (sameWeek) {
    const ids = new Set(payload.posts.map(post => post.id));
    if (state.openPostId && !ids.has(state.openPostId)) state.openPostId = null;
    for (const id of [...state.pickedTimes.keys()]) {
      if (!ids.has(id)) state.pickedTimes.delete(id);
    }
  } else {
    clearSelections();
  }
  // A filter never crosses to another brand. Within one brand it follows the week when
  // that week has the platform.
  state.platformFilter = sameOwner
    ? retainedPlatformFilter(state.platformFilter, payload.posts)
    : null;
  state.payload = payload;
  state.gone = null;
  state.loading = false;
  state.notice = '';
}

/**
 * Empty the view: no brand owns it, the host reported an error, or the host closed it.
 * What was on screen, selected, typed, proposed or still loading goes with it.
 */
function retire(gone: Gone | null) {
  generation++;
  state.payload = null;
  state.gone = gone;
  state.platformFilter = null;
  state.loading = false;
  state.notice = '';
  clearSelections();
}

const app = new App({ name: 'Content Calendar', version: '1.0.0' });
const bridge = createHostBridge(app, {
  onResult(result) {
    if (disposed) return false;
    if (result.isError) {
      // Before any calendar: refuse it, so the bridge's timeout guidance still appears.
      if (!state.payload && !state.gone) return false;
      // After one: the host says this calendar failed. It is not left on screen to act on.
      retire('error');
      render();
      return true;
    }
    const parsed = parseResult(result);
    // Only this view's own payload owns the calendar; other results are ignored.
    if (!parsed) return false;
    if (parsed === 'no-owner') retire('no-owner');
    else adopt(parsed);
    render();
    return true;
  },
  onHostContext: context => applyHostContext(context),
  onTimeout() {
    if (!disposed && !state.payload && !state.gone) setStatus(LOADING_TIMEOUT_MESSAGE);
  },
  onTeardown() {
    disposed = true;
    retire(null);
    render();
  },
});

async function loadWeek(startDate: string) {
  const current = state.payload;
  if (disposed || !current || state.loading || !isIsoDate(startDate)) return;
  const mine = ++generation;
  state.loading = true;
  state.notice = '';
  setStatus('Loading week…');
  let loaded: CalendarPayload | null = null;
  try {
    const result = await bridge.callTool(OPEN_TOOL, {
      project_id: current.project_id,
      start_date: startDate,
    });
    const parsed = result.isError ? null : parseResult(result);
    // Only the brand that asked and the week that was asked for. Anything else is a failure.
    if (
      parsed &&
      parsed !== 'no-owner' &&
      parsed.project_id === current.project_id &&
      parsed.start_date === startDate
    ) {
      loaded = parsed;
    }
  } catch {
    loaded = null;
  }
  // Overtaken by a newer result, another brand or teardown: this answer belongs to no one.
  if (disposed || mine !== generation) return;
  if (loaded) {
    adopt(loaded);
  } else {
    state.loading = false;
    // Kept in state: the render below would otherwise wipe it in the same pass.
    state.notice = WEEK_FAILED;
  }
  render();
}

function visiblePosts(payload: CalendarPayload): AgendaPost[] {
  return state.platformFilter
    ? payload.posts.filter(post => post.platform.toLowerCase() === state.platformFilter)
    : payload.posts;
}

const labelOf = (post: AgendaPost) => post.platform_label ?? platformName(post.platform);

function renderToolbar(payload: CalendarPayload, days: AgendaDay[]) {
  const toolbar = byId('toolbar');
  if (!toolbar) return;
  const nav = el('div', 'row');
  const prev = button(
    '‹ Previous',
    'ghost',
    () => void loadWeek(shiftWeek(payload.start_date, -1))
  );
  const next = button('Next ›', 'ghost', () => void loadWeek(shiftWeek(payload.start_date, 1)));
  prev.disabled = next.disabled = state.loading;
  nav.append(prev, next);

  const platforms = [...new Set(payload.posts.map(post => post.platform.toLowerCase()))].sort();
  const filters = el('div', 'row');
  if (platforms.length > 1) {
    const all = button('All', 'pill', () => {
      state.platformFilter = null;
      render();
    });
    all.setAttribute('aria-pressed', String(state.platformFilter === null));
    filters.append(all);
    for (const platform of platforms) {
      const pill = button(platformName(platform), 'pill', () => {
        state.platformFilter = state.platformFilter === platform ? null : platform;
        render();
      });
      pill.setAttribute('aria-pressed', String(state.platformFilter === platform));
      filters.append(pill);
    }
  }

  // Compact day selector: the narrow layout's replacement for seven columns.
  const dayPills = el('div', 'row day-pills');
  dayPills.setAttribute('aria-label', 'Days');
  for (const day of days) {
    const pill = button(dayLabel(day.date, 'pill'), 'pill day-pill', () => {
      state.selectedDay = state.selectedDay === day.date ? null : day.date;
      render();
    });
    pill.setAttribute('aria-pressed', String(state.selectedDay === day.date));
    if (day.posts.length > 0) pill.append(el('span', 'count', String(day.posts.length)));
    dayPills.append(pill);
  }
  toolbar.replaceChildren(nav, filters, dayPills);
}

function renderDetails(post: AgendaPost, payload: CalendarPayload): HTMLElement {
  // In normal flow under the card: no drawer, no overlay, no fixed positioning.
  const details = el('div', 'details');
  const instant = postInstant(post);
  const facts = el('dl');
  const fact = (name: string, value: string) =>
    facts.append(el('dt', undefined, name), el('dd', undefined, value));
  fact('When', instant ? `${localDateTime(instant, timeZone)} (${timeZone})` : 'No time set');
  if (instant) fact('UTC', `${new Date(instant).toISOString().slice(0, 16).replace('T', ' ')} UTC`);
  fact('Platform', labelOf(post));
  fact('Status', post.status);
  details.append(facts);

  if (['published', 'posted', 'failed'].includes(post.status.toLowerCase())) {
    details.append(el('p', 'hint', 'Published and failed posts cannot be rescheduled.'));
    return details;
  }

  const label = el('label', 'field', 'New time (optional)');
  const input = document.createElement('input');
  input.type = 'datetime-local';
  input.value = state.pickedTimes.get(post.id) ?? '';
  input.addEventListener(
    'input',
    live(() => state.pickedTimes.set(post.id, input.value))
  );
  label.append(input);
  const [suggest, note] = proposalControls(
    `move:${post.id}`,
    'Suggest reschedule',
    'primary',
    () => {
      state.pickedTimes.set(post.id, input.value);
      const picked = input.value ? new Date(input.value) : null;
      const requested = picked && Number.isFinite(picked.getTime()) ? picked.toISOString() : null;
      return reschedulePrompt(post, payload.project_id, timeZone, requested);
    }
  );
  details.append(
    label,
    suggest,
    el('p', 'hint', 'Nothing moves from this card. The request goes to chat for your approval.'),
    note
  );
  return details;
}

function renderDay(day: AgendaDay, payload: CalendarPayload): HTMLElement {
  const section = el('section', 'day');
  if (state.selectedDay && state.selectedDay !== day.date) section.classList.add('unselected');
  if (!day.inWeek) section.classList.add('outside');
  if (day.posts.some(post => post.id === state.openPostId)) section.classList.add('has-open');
  const head = el('div', 'day-head');
  head.append(el('h2', undefined, dayLabel(day.date, 'heading')));
  section.append(head);

  if (day.posts.length === 0) section.append(el('p', 'none', 'Nothing scheduled'));
  for (const post of day.posts) {
    const instant = postInstant(post);
    const open = state.openPostId === post.id;
    const card = button('', 'post', () => {
      state.openPostId = open ? null : post.id;
      render();
    });
    card.setAttribute('aria-expanded', String(open));
    const top = el('span', 'post-top');
    top.append(
      el('span', 'time', instant ? localTime(instant, timeZone) : '—'),
      el('span', 'platform', labelOf(post)),
      el('span', 'status', post.status)
    );
    card.append(top, el('span', 'title', post.title ?? 'Untitled post'));
    section.append(card);
    if (open) section.append(renderDetails(post, payload));
  }

  section.append(
    ...proposalControls(`draft:${day.date}`, 'Draft post in chat', 'ghost small', () =>
      draftPostPrompt(day.date, payload.project_id, timeZone)
    )
  );
  return section;
}

function render() {
  drawn++;
  proposalNodes.clear();
  const payload = state.payload;
  const root = byId('root');
  const subtitle = byId('subtitle');
  const zone = byId('timezone');
  if (!payload) {
    // Before the first result the page keeps its loading copy. A view with no brand, one
    // the host failed or one it closed shows nothing from the calendar that was there.
    if (!disposed && !state.gone) return;
    byId('toolbar')?.replaceChildren();
    root?.replaceChildren();
    if (subtitle) subtitle.textContent = '';
    if (zone) zone.textContent = '';
    setStatus(state.gone === 'no-owner' ? NO_BRAND : state.gone === 'error' ? HOST_ERROR : '');
    return;
  }
  if (!root) return;
  const posts = visiblePosts(payload);
  const days = groupByDay(posts, payload.start_date, timeZone);
  if (zone) zone.textContent = `Times in ${timeZone}`;
  if (subtitle) {
    subtitle.textContent =
      `${weekRangeLabel(weekDates(payload.start_date))} · ${posts.length} post${posts.length === 1 ? '' : 's'}` +
      (state.platformFilter ? ` on ${platformName(state.platformFilter)}` : '');
  }
  if (!state.loading) setStatus(state.notice);
  renderToolbar(payload, days);

  if (posts.length === 0) {
    const view = emptyWeekView(payload.next_post, state.platformFilter);
    const empty = el('div', 'empty');
    empty.append(el('p', undefined, view.text));
    if (view.kind === 'next') {
      empty.append(
        el('p', 'next', view.nextLine),
        button(view.buttonLabel, 'primary', () => void loadWeek(view.weekStart))
      );
    }
    empty.append(
      ...proposalControls(`draft:${payload.start_date}`, 'Draft post in chat', 'ghost', () =>
        draftPostPrompt(payload.start_date, payload.project_id, timeZone)
      )
    );
    root.replaceChildren(empty);
    return;
  }

  const agenda = el('div', 'agenda');
  for (const day of days) agenda.append(renderDay(day, payload));
  root.replaceChildren(agenda);
}
