import { App } from '@modelcontextprotocol/ext-apps';

interface ScheduledPost {
  id: string;
  platform: string;
  status: string;
  title: string | null;
  scheduled_at: string | null;
  published_at: string | null;
  external_post_id: string | null;
  created_at: string;
}

interface CalendarPayload {
  start_date: string;
  project_id: string;
  posts: ScheduledPost[];
  scopes: string[];
}

interface PostingSlot {
  platform: string;
  datetime: string;
  day_of_week: number;
  hour: number;
  engagement_score?: number;
  conflict?: boolean;
}

const PLATFORMS = [
  'youtube',
  'tiktok',
  'instagram',
  'twitter',
  'linkedin',
  'facebook',
  'threads',
  'bluesky',
] as const;

// This wave has a text composer, not an asset picker. Keep quick-create to
// channels where a text-only post is a valid, live operation. Media-first
// channels remain visible and reschedulable in the calendar.
const QUICK_CREATE_PLATFORMS = ['twitter', 'facebook', 'threads', 'bluesky'] as const;

const PLATFORM_CHAR_LIMITS: Record<string, number> = {
  twitter: 280,
  bluesky: 300,
  threads: 500,
  instagram: 2200,
  tiktok: 2200,
  linkedin: 3000,
  youtube: 5000,
  facebook: 63206,
};

const SCOPE_HIERARCHY: Record<string, string[]> = {
  'mcp:full': [
    'mcp:read',
    'mcp:write',
    'mcp:distribute',
    'mcp:analytics',
    'mcp:comments',
    'mcp:autopilot',
  ],
};

function hasScope(userScopes: string[], required: string): boolean {
  if (userScopes.includes(required)) return true;
  for (const userScope of userScopes) {
    const children = SCOPE_HIERARCHY[userScope];
    if (children?.includes(required)) return true;
  }
  return false;
}

// Scope-denied responses arrive as success-shaped tool calls with a content
// prefix. See `the content-calendar MCP-app design spec (private tracker)` Auth flow.
function isScopeDenied(result: {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}): boolean {
  const structured = result.structuredContent as { error?: { error_type?: string } } | undefined;
  if (structured?.error?.error_type === 'permission_denied') return true;
  const text = result.content?.find(c => c.type === 'text')?.text ?? '';
  if (!result.isError) return false;
  try {
    return (JSON.parse(text) as { error_type?: string }).error_type === 'permission_denied';
  } catch {
    return /permission denied|insufficient.scope/i.test(text);
  }
}

function calendarPayloadFromResult(result: {
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}): CalendarPayload | null {
  let candidate = result.structuredContent;
  // Older hosts may only forward the text payload. A missing scope list
  // must never inherit write access from a previous calendar.
  if (candidate == null) {
    const text = result.content?.find(c => c.type === 'text')?.text;
    if (!text) return null;
    try {
      candidate = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== 'object') return null;
  const { start_date, project_id, posts, scopes } = candidate as Partial<CalendarPayload>;
  if (typeof start_date !== 'string' || !Array.isArray(posts)) return null;
  // A calendar with no project must replace any previous writable editor,
  // but cannot grant a default project access or display unscoped posts.
  if (typeof project_id !== 'string' || !project_id.trim()) {
    return { start_date, project_id: '', posts: [], scopes: [] };
  }
  return {
    start_date,
    project_id,
    posts,
    scopes: Array.isArray(scopes) && scopes.every(scope => typeof scope === 'string') ? scopes : [],
  };
}

const emptyModal = () => ({
  open: false,
  date: '',
  platform: 'instagram',
  caption: '',
  time: '12:00',
  idempotencyKey: '',
  submitting: false,
  error: null as string | null,
});

const state: {
  posts: ScheduledPost[];
  startDate: string;
  projectId: string;
  canSchedule: boolean;
  platformFilter: string | null;
  selectedPostId: string | null;
  suggestedSlot: { date: string; platform: string } | null;
  modal: ReturnType<typeof emptyModal>;
} = {
  posts: [],
  startDate: '',
  projectId: '',
  canSchedule: false,
  platformFilter: null,
  selectedPostId: null,
  suggestedSlot: null,
  modal: emptyModal(),
};

interface HostContextLike {
  theme?: string;
  safeAreaInsets?: { top: number; right: number; bottom: number; left: number };
}

// Follow the host's theme and keep content clear of a phone's notch and home bar.
function applyHostContext(context: HostContextLike | undefined) {
  if (!context || disposed) return;
  if (context.theme === 'dark' || context.theme === 'light') {
    document.documentElement.style.colorScheme = context.theme;
    document.documentElement.dataset.theme = context.theme;
  }
  const insets = context.safeAreaInsets;
  if (insets) {
    // Fixed layers (drilldown, toast, modal) don't move with body padding.
    const root = document.documentElement.style;
    root.setProperty('--safe-top', `${insets.top}px`);
    root.setProperty('--safe-right', `${insets.right}px`);
    root.setProperty('--safe-bottom', `${insets.bottom}px`);
    root.setProperty('--safe-left', `${insets.left}px`);
    document.body.style.paddingTop = `calc(${insets.top}px + 16px)`;
    document.body.style.paddingRight = `calc(${insets.right}px + 16px)`;
    document.body.style.paddingBottom = `calc(${insets.bottom}px + 16px)`;
    document.body.style.paddingLeft = `calc(${insets.left}px + 16px)`;
  }
}

const app = new App({ name: 'Content Calendar', version: '0.5.0' });
let disposed = false;
// A new result supersedes a pending calendar read, even when a user switches
// away and back. Drafts, moves and slot lookups outlive a refresh of the same
// week, so the user still sees how they ended. clearInteractions retires them.
let revision = 0;
let draggingPostId: string | null = null;
let movesPending = new Set<string>();
app.onteardown = () => {
  disposed = true;
  revision++;
  state.canSchedule = false;
  state.posts = [];
  clearInteractions();
  renderModal();
  renderDrilldown();
  for (const id of ['root', 'subtitle', 'toolbar', 'permission-banner-slot']) {
    document.getElementById(id)?.replaceChildren();
  }
  return {};
};
app.onhostcontextchanged = context => applyHostContext(context as HostContextLike);

// Global Escape key — close whichever overlay is open (modal first, then drilldown).
document.addEventListener('keydown', ev => {
  if (disposed || ev.key !== 'Escape') return;
  if (state.modal.open && !state.modal.submitting) {
    closeQuickCreate();
    return;
  }
  if (state.selectedPostId !== null) {
    state.selectedPostId = null;
    renderDrilldown();
  }
});

app.ontoolresult = result => {
  if (disposed || result.isError) return;
  const payload = calendarPayloadFromResult(result);
  // Ignore callback results from reschedule/schedule/find_next_slots. Only the
  // open_content_calendar payload owns the calendar state.
  if (payload) applyCalendar(payload);
};

function clearInteractions() {
  state.modal = emptyModal();
  state.selectedPostId = null;
  state.platformFilter = null;
  state.suggestedSlot = null;
  draggingPostId = null;
  movesPending = new Set<string>();
  const toast = document.getElementById('toast');
  toast?.classList.remove('show');
  toast?.replaceChildren();
}

function applyCalendar(payload: CalendarPayload) {
  revision++;
  const canSchedule = hasScope(payload.scopes, 'mcp:distribute');
  if (
    payload.project_id !== state.projectId ||
    payload.start_date !== state.startDate ||
    (state.canSchedule && !canSchedule)
  ) {
    clearInteractions();
  }
  state.posts = payload.posts;
  state.startDate = payload.start_date;
  state.projectId = payload.project_id;
  state.canSchedule = canSchedule;
  renderAll();
}

function getWeekDates(): string[] {
  const start = new Date(`${state.startDate}T00:00:00.000Z`);
  if (!Number.isFinite(start.getTime())) return [];
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(start);
    d.setUTCDate(start.getUTCDate() + i);
    return d.toISOString().split('T')[0];
  });
}

// The server queries a UTC week. Keep all calendar dates and controls in UTC,
// including rows whose timestamp happens to carry a non-zero ISO offset.
function utcIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function utcLabel(value: string | null | undefined): string {
  const iso = utcIso(value);
  return iso ? `${iso.slice(0, 19).replace('T', ' ')} UTC` : '—';
}

function el(tag: string, className?: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function visiblePosts(): ScheduledPost[] {
  if (!state.platformFilter) return state.posts;
  return state.posts.filter(p => p.platform === state.platformFilter);
}

// ─── Toolbar (filter pills + suggest button) ──────────────────────────

function renderToolbar() {
  const bar = document.getElementById('toolbar');
  if (!bar) return;

  const pills = el('div', 'filter-pills');
  const allPill = el('div', `pill${state.platformFilter === null ? ' active' : ''}`, 'All');
  allPill.addEventListener('click', () => {
    state.platformFilter = null;
    state.suggestedSlot = null;
    renderAll();
  });
  pills.append(allPill);

  // Surface only the platforms with at least one post (avoid pill noise).
  const presentPlatforms = new Set(state.posts.map(p => p.platform.toLowerCase()));
  for (const platform of PLATFORMS) {
    if (!presentPlatforms.has(platform)) continue;
    const pill = el('div', `pill${state.platformFilter === platform ? ' active' : ''}`, platform);
    pill.addEventListener('click', () => {
      state.platformFilter = state.platformFilter === platform ? null : platform;
      state.suggestedSlot = null;
      renderAll();
    });
    pills.append(pill);
  }

  const suggest = document.createElement('button');
  suggest.className = 'suggest-btn';
  suggest.textContent = 'Suggest next slot';
  // Need at least one platform to suggest for. If a filter is set, use it; otherwise
  // use any platforms that have at least one post (so the button stays useful in "All").
  const candidatePlatforms = state.platformFilter
    ? [state.platformFilter]
    : Array.from(presentPlatforms);
  suggest.disabled = !state.canSchedule || candidatePlatforms.length === 0;
  if (suggest.disabled) {
    suggest.title = !state.canSchedule
      ? 'Scheduling requires the mcp:distribute scope'
      : 'No platforms with posts to suggest for';
  }
  suggest.addEventListener('click', () => {
    if (!suggest.isConnected || candidatePlatforms.length === 0) return;
    void suggestNextSlot(candidatePlatforms);
  });

  bar.replaceChildren(pills, suggest);
}

// ─── Calendar grid ────────────────────────────────────────────────────

function renderAccessBanner(): HTMLElement | null {
  if (state.canSchedule) return null;
  const wrap = el('div', 'permission-banner');
  wrap.append(
    document.createTextNode(
      'Read-only — scheduling and rescheduling require the mcp:distribute scope. '
    )
  );
  const link = document.createElement('a');
  link.href = 'https://socialneuron.com/developers';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = 'Check access in Developers →';
  wrap.append(link);
  return wrap;
}

function renderPostCard(post: ScheduledPost): HTMLElement {
  const canReschedule =
    state.canSchedule && ['pending', 'scheduled', 'draft'].includes(post.status.toLowerCase());
  const card = el('div', `post-card${canReschedule ? '' : ' disabled'}`);
  card.dataset.postId = post.id;
  if (canReschedule) {
    card.draggable = true;
    card.addEventListener('dragstart', onCardDragStart);
    card.addEventListener('dragend', onCardDragEnd);
  }
  card.addEventListener('click', () => {
    if (!card.isConnected) return;
    state.selectedPostId = post.id;
    renderDrilldown();
  });
  card.append(el('div', 'post-platform', post.platform));
  const label = (post.title ?? post.external_post_id ?? post.id).slice(0, 80);
  card.append(el('div', undefined, label));
  return card;
}

function renderSlot(date: string, posts: ScheduledPost[]): HTMLElement {
  const slot = el('div', 'slot');
  slot.dataset.date = date;
  if (state.suggestedSlot && state.suggestedSlot.date === date) {
    slot.classList.add('suggested');
  }
  if (state.canSchedule) {
    slot.addEventListener('dragover', onSlotDragOver);
    slot.addEventListener('dragleave', onSlotDragLeave);
    slot.addEventListener('drop', onSlotDrop);
  }
  for (const post of posts) {
    slot.append(renderPostCard(post));
  }
  if (state.canSchedule) {
    const addBtn = document.createElement('button');
    addBtn.className = 'add-btn';
    addBtn.textContent = '+ Post';
    addBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      if (addBtn.isConnected) openQuickCreate(date);
    });
    slot.append(addBtn);
  }
  return slot;
}

function renderCalendar() {
  const root = document.getElementById('root');
  const subtitle = document.getElementById('subtitle');
  const banner = document.getElementById('permission-banner-slot');
  if (!root || !subtitle || !banner) return;

  const accessBanner = renderAccessBanner();
  banner.replaceChildren(...(accessBanner ? [accessBanner] : []));

  const visible = visiblePosts();
  const dates = getWeekDates();
  const range = `${dates[0]} – ${dates[dates.length - 1]} · UTC`;

  if (visible.length === 0) {
    subtitle.textContent = state.platformFilter
      ? `No ${state.platformFilter} posts · ${range}`
      : `No scheduled posts · ${range}`;
    root.replaceChildren(el('div', 'empty-state', "When you schedule posts, they'll appear here."));
    return;
  }

  subtitle.textContent =
    state.platformFilter !== null
      ? `${visible.length} ${state.platformFilter} post${visible.length === 1 ? '' : 's'} · ${range}`
      : `${visible.length} scheduled post${visible.length === 1 ? '' : 's'} · ${range}`;

  const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  const postsByDate = new Map<string, ScheduledPost[]>();
  for (const post of visible) {
    const ts = utcIso(post.scheduled_at ?? post.published_at ?? post.created_at);
    if (!ts) continue;
    const date = ts.split('T')[0];
    if (!postsByDate.has(date)) postsByDate.set(date, []);
    postsByDate.get(date)!.push(post);
  }

  const grid = el('div', 'week-grid');
  grid.append(el('div', 'header'));
  for (const date of dates) {
    const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay();
    grid.append(el('div', 'header', `${dayLabels[weekday]} ${date.slice(5)}`));
  }
  grid.append(el('div', 'hour-label', 'All day'));
  for (const date of dates) {
    grid.append(renderSlot(date, postsByDate.get(date) ?? []));
  }
  root.replaceChildren(grid);
}

// ─── Drilldown side panel ─────────────────────────────────────────────

function renderDrilldown() {
  const panel = document.getElementById('drilldown');
  if (!panel) return;

  if (!state.selectedPostId) {
    panel.classList.remove('open');
    panel.setAttribute('aria-hidden', 'true');
    panel.replaceChildren();
    return;
  }

  const post = state.posts.find(p => p.id === state.selectedPostId);
  if (!post) {
    state.selectedPostId = null;
    panel.classList.remove('open');
    return;
  }

  const close = document.createElement('button');
  close.className = 'drilldown-close';
  close.setAttribute('aria-label', 'Close');
  close.textContent = '×';
  close.addEventListener('click', () => {
    state.selectedPostId = null;
    renderDrilldown();
  });

  const heading = el('h2', 'drilldown-heading', post.title ?? 'Post');

  const fields: Array<[string, string]> = [
    ['Platform', post.platform],
    ['Status', post.status],
    ['Scheduled for (UTC)', utcLabel(post.scheduled_at ?? post.published_at)],
    ['Created (UTC)', utcLabel(post.created_at)],
    ['External ID', post.external_post_id ?? '—'],
    ['Internal ID', post.id],
  ];

  const KNOWN_STATUSES = new Set(['scheduled', 'published', 'draft', 'failed']);

  const rows = fields.map(([label, value]) => {
    const row = el('div', 'drilldown-row');
    row.append(el('div', 'label', label));
    if (label === 'Status') {
      const statusClass = KNOWN_STATUSES.has(value.toLowerCase()) ? value.toLowerCase() : 'draft';
      const pill = el('span', `status-pill ${statusClass}`, value);
      const wrap = el('div', 'value');
      wrap.append(pill);
      row.append(wrap);
    } else {
      row.append(el('div', 'value', value));
    }
    return row;
  });

  const control = renderRescheduleControl(post);
  panel.replaceChildren(close, heading, ...rows, ...(control ? [control] : []));
  panel.classList.add('open');
  panel.setAttribute('aria-hidden', 'false');
  // Move focus into the panel so screen readers announce it and Escape works
  // even if the user dragged-and-dropped just before clicking a card.
  close.focus();
}

// Tap route for phones, where drag and drop doesn't work.
function renderRescheduleControl(post: ScheduledPost): HTMLElement | null {
  if (!state.canSchedule || !RESCHEDULABLE_STATUSES.includes(post.status.toLowerCase())) {
    return null;
  }
  const current = post.scheduled_at ?? post.published_at ?? post.created_at;
  const instant = utcIso(current);
  if (!instant) return null;

  const section = el('div', 'reschedule');
  section.append(el('h3', 'reschedule-heading', 'Change date and time (UTC)'));

  const dateLabel = el('label', undefined, 'Date') as HTMLLabelElement;
  dateLabel.htmlFor = 'reschedule-date';
  const date = document.createElement('input');
  date.id = 'reschedule-date';
  date.type = 'date';
  date.value = instant.slice(0, 10);

  const timeLabel = el('label', undefined, 'Time') as HTMLLabelElement;
  timeLabel.htmlFor = 'reschedule-time';
  const time = document.createElement('input');
  time.id = 'reschedule-time';
  time.type = 'time';
  time.value = instant.slice(11, 16);

  const save = document.createElement('button');
  save.id = 'reschedule-save';
  save.className = 'primary';
  save.textContent = 'Save new time';
  save.addEventListener('click', () => {
    if (!save.isConnected) return;
    const next = new Date(`${date.value}T${time.value}:00.000Z`);
    if (!date.value || !time.value || !Number.isFinite(next.getTime())) {
      showError('Choose a date and time.');
      return;
    }
    if (next.toISOString() === instant) return;
    void reschedulePost(post, current, next.toISOString());
  });

  section.append(dateLabel, date, timeLabel, time, save);
  return section;
}

// ─── Suggest next slot ────────────────────────────────────────────────

async function suggestNextSlot(platforms: string[]) {
  if (!state.canSchedule) return;
  const view = movesPending;
  try {
    const result = await app.callServerTool({
      name: 'find_next_slots',
      arguments: {
        project_id: state.projectId,
        platforms,
        count: 1,
        response_format: 'json',
      },
    });

    if (view !== movesPending) return;
    if (isScopeDenied(result)) {
      showError(
        'Finding slots requires the mcp:read scope. Check access at socialneuron.com/developers.'
      );
      return;
    }

    const structured = result.structuredContent as
      { data?: { slots?: PostingSlot[] }; slots?: PostingSlot[] } | undefined;
    const text = result.content?.find(c => c.type === 'text')?.text ?? '';
    const parsed =
      structured ??
      (() => {
        try {
          return JSON.parse(text) as { data?: { slots?: PostingSlot[] }; slots?: PostingSlot[] };
        } catch {
          return null;
        }
      })();

    const slots: PostingSlot[] = parsed?.data?.slots ?? parsed?.slots ?? [];
    const label = platforms.length === 1 ? platforms[0] : 'any platform';
    if (slots.length === 0) {
      showError(`No available slots found for ${label} this week.`);
      return;
    }

    const slot = slots[0];
    const instant = utcIso(slot.datetime);
    if (!instant) {
      showError('The suggested slot has an invalid time. Try another slot.');
      return;
    }
    const date = instant.split('T')[0];
    const dates = getWeekDates();
    if (!dates.includes(date)) {
      showToast(`Next ${slot.platform} slot: ${utcLabel(instant)} (outside current week view).`);
      return;
    }

    state.suggestedSlot = { date, platform: slot.platform };
    renderCalendar();
    showToast(`Suggested ${slot.platform} slot: ${utcLabel(instant)}`);
  } catch {
    if (view === movesPending) showError('Failed to find a slot. Please retry.');
  }
}

// ─── Drag-drop reschedule ─────────────────────────────────────────────

const RESCHEDULABLE_STATUSES = ['pending', 'scheduled', 'draft'];

function onCardDragStart(ev: DragEvent) {
  const card = ev.currentTarget as HTMLElement;
  const postId = card.dataset.postId;
  if (!card.isConnected || !state.canSchedule || !postId || !ev.dataTransfer) return;
  draggingPostId = postId;
  ev.dataTransfer.effectAllowed = 'move';
  ev.dataTransfer.setData('text/plain', postId);
  card.classList.add('dragging');
}

function onCardDragEnd(ev: DragEvent) {
  const card = ev.currentTarget as HTMLElement;
  card.classList.remove('dragging');
  draggingPostId = null;
}

function onSlotDragOver(ev: DragEvent) {
  ev.preventDefault();
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
  (ev.currentTarget as HTMLElement).classList.add('drop-target');
}

function onSlotDragLeave(ev: DragEvent) {
  (ev.currentTarget as HTMLElement).classList.remove('drop-target');
}

async function onSlotDrop(ev: DragEvent) {
  ev.preventDefault();
  const slot = ev.currentTarget as HTMLElement;
  slot.classList.remove('drop-target');
  const newDate = slot.dataset.date;
  const postId = ev.dataTransfer?.getData('text/plain') ?? draggingPostId;
  if (!slot.isConnected || !postId || postId !== draggingPostId || !newDate) return;
  draggingPostId = null;

  const post = state.posts.find(p => p.id === postId);
  if (!post) return;
  if (!RESCHEDULABLE_STATUSES.includes(post.status.toLowerCase())) {
    showError(`A ${post.status} post cannot be rescheduled.`);
    return;
  }

  const oldScheduledAt = post.scheduled_at ?? post.published_at ?? post.created_at;
  const oldInstant = utcIso(oldScheduledAt);
  if (!oldInstant) {
    showError('This post has an invalid schedule time. Refresh the calendar.');
    return;
  }
  const oldDate = oldInstant.split('T')[0];
  if (oldDate === newDate) return;

  const time = oldInstant.split('T')[1];
  await reschedulePost(post, oldScheduledAt, `${newDate}T${time}`);
}

async function reschedulePost(post: ScheduledPost, oldScheduledAt: string, newScheduledAt: string) {
  const postId = post.id;
  const pending = movesPending;
  if (!state.canSchedule || !state.posts.includes(post) || pending.has(postId)) return;
  pending.add(postId);
  post.scheduled_at = newScheduledAt;
  renderCalendar();
  renderDrilldown();

  try {
    const result = await app.callServerTool({
      name: 'reschedule_post',
      arguments: {
        post_id: postId,
        project_id: state.projectId,
        scheduled_at: newScheduledAt,
        expected_scheduled_at: oldScheduledAt,
      },
    });
    if (pending !== movesPending) return;
    if (isScopeDenied(result)) {
      revertPost(post, oldScheduledAt);
      showError(
        'Rescheduling requires the mcp:distribute scope. Check access at socialneuron.com/developers.'
      );
      return;
    }
    if ((result as { isError?: boolean }).isError) {
      const text = result.content?.find(c => c.type === 'text')?.text ?? 'Reschedule failed.';
      revertPost(post, oldScheduledAt);
      showError(text);
      return;
    }
    // A refresh that was read before the move landed still has the old time.
    const current = state.posts.find(p => p.id === postId);
    if (
      current &&
      current !== post &&
      utcIso(current.scheduled_at ?? current.published_at ?? current.created_at) ===
        utcIso(oldScheduledAt)
    ) {
      current.scheduled_at = newScheduledAt;
      renderCalendar();
      renderDrilldown();
    }
    showToast(`Rescheduled to ${utcLabel(newScheduledAt)}.`);
  } catch {
    if (pending !== movesPending) return;
    revertPost(post, oldScheduledAt);
    showError('Reschedule failed. Please refresh and retry.');
  } finally {
    pending.delete(postId);
  }
}

function revertPost(post: ScheduledPost, oldScheduledAt: string | null) {
  // After a refresh the calendar already shows the server's time for this post.
  if (!state.posts.includes(post)) return;
  post.scheduled_at = oldScheduledAt;
  renderCalendar();
  renderDrilldown();
}

// ─── Toast / error UI ─────────────────────────────────────────────────

let toastTimer: number | null = null;

function showToast(msg: string, kind: 'info' | 'error' = 'info') {
  const node = document.getElementById('toast');
  if (!node) return;
  node.textContent = msg;
  node.classList.toggle('error', kind === 'error');
  // Errors should be announced immediately; info toasts can wait for the next
  // screen-reader pause. See WAI-ARIA aria-live spec.
  node.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
  node.classList.add('show');
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => node.classList.remove('show'), 4000);
}

function showError(msg: string) {
  showToast(msg, 'error');
  const subtitle = document.getElementById('subtitle');
  if (subtitle) subtitle.textContent = msg;
}

// ─── Quick-create modal ───────────────────────────────────────────────

function openQuickCreate(date: string) {
  if (!state.canSchedule || state.modal.open) return;
  const requestedPlatform = state.platformFilter;
  const defaultPlatform = QUICK_CREATE_PLATFORMS.includes(
    requestedPlatform as (typeof QUICK_CREATE_PLATFORMS)[number]
  )
    ? requestedPlatform!
    : QUICK_CREATE_PLATFORMS[0];
  state.modal = {
    open: true,
    date,
    platform: defaultPlatform,
    caption: '',
    time: '12:00',
    // Keep this stable across a failed/ambiguous retry so the backend cannot
    // create a duplicate destination post for the same modal submission.
    idempotencyKey: `calendar-${crypto.randomUUID()}`,
    submitting: false,
    error: null,
  };
  renderModal();
}

function closeQuickCreate() {
  state.modal = emptyModal();
  renderModal();
}

// Backdrop click handler — closes only when the click is on the backdrop itself,
// not bubbled up from inside the modal. Wired once on first render.
let backdropHandlerAttached = false;
function ensureBackdropHandler() {
  if (backdropHandlerAttached) return;
  const backdrop = document.getElementById('modal-backdrop');
  if (!backdrop) return;
  backdrop.addEventListener('click', ev => {
    if (ev.target === backdrop && !state.modal.submitting) {
      closeQuickCreate();
    }
  });
  backdropHandlerAttached = true;
}

function renderModal() {
  const draft = state.modal;
  const backdrop = document.getElementById('modal-backdrop');
  const modal = document.getElementById('modal');
  if (!backdrop || !modal) return;

  ensureBackdropHandler();

  if (!state.modal.open) {
    backdrop.classList.remove('open');
    backdrop.setAttribute('aria-hidden', 'true');
    modal.replaceChildren();
    return;
  }

  const headingId = 'modal-heading';
  modal.setAttribute('aria-labelledby', headingId);
  const heading = el('h2', undefined, `Schedule post for ${state.modal.date} UTC`);
  heading.id = headingId;

  // Platform select
  const platformRow = el('div', 'modal-row');
  platformRow.append(el('label', undefined, 'Platform'));
  const platformSelect = document.createElement('select');
  for (const p of QUICK_CREATE_PLATFORMS) {
    const option = document.createElement('option');
    option.value = p;
    option.textContent = p;
    if (p === state.modal.platform) option.selected = true;
    platformSelect.append(option);
  }
  platformSelect.disabled = draft.submitting;
  platformSelect.addEventListener('change', () => {
    if (draft !== state.modal || draft.submitting) return;
    draft.platform = platformSelect.value;
    renderModal();
  });
  platformRow.append(platformSelect);

  // Caption textarea
  const captionRow = el('div', 'modal-row');
  captionRow.append(el('label', undefined, 'Caption'));
  const captionArea = document.createElement('textarea');
  captionArea.value = state.modal.caption;
  captionArea.placeholder = 'What do you want to post?';
  captionArea.disabled = draft.submitting;
  captionArea.addEventListener('input', () => {
    if (draft !== state.modal || draft.submitting) return;
    draft.caption = captionArea.value;
    updateCharCount();
  });
  captionRow.append(captionArea);

  const limit = PLATFORM_CHAR_LIMITS[state.modal.platform] ?? 5000;
  const charCount = el('div', 'char-count', `${state.modal.caption.length} / ${limit}`);
  charCount.id = 'modal-char-count';
  if (state.modal.caption.length > limit) charCount.classList.add('over');
  captionRow.append(charCount);

  // Time picker
  const timeRow = el('div', 'modal-row');
  timeRow.append(el('label', undefined, 'Time (24h, UTC)'));
  const timeInput = document.createElement('input');
  timeInput.type = 'time';
  timeInput.value = state.modal.time;
  timeInput.disabled = draft.submitting;
  timeInput.addEventListener('input', () => {
    if (draft !== state.modal || draft.submitting) return;
    draft.time = timeInput.value;
  });
  timeRow.append(timeInput);

  // Error message
  const errorWrap = el('div');
  if (state.modal.error) {
    errorWrap.append(el('div', 'error-msg', state.modal.error));
  }

  // Actions
  const actions = el('div', 'modal-actions');
  const cancelBtn = document.createElement('button');
  cancelBtn.textContent = 'Cancel';
  cancelBtn.disabled = state.modal.submitting;
  cancelBtn.addEventListener('click', () => {
    if (draft === state.modal && !draft.submitting) closeQuickCreate();
  });

  const saveBtn = document.createElement('button');
  saveBtn.className = 'primary';
  saveBtn.textContent = state.modal.submitting ? 'Scheduling…' : 'Schedule';
  saveBtn.disabled =
    state.modal.submitting ||
    state.modal.caption.trim().length === 0 ||
    state.modal.caption.length > limit;
  saveBtn.addEventListener('click', () => {
    void submitQuickCreate(draft);
  });
  actions.append(cancelBtn, saveBtn);

  modal.replaceChildren(heading, platformRow, captionRow, timeRow, errorWrap, actions);
  backdrop.classList.add('open');
  backdrop.setAttribute('aria-hidden', 'false');
  // Auto-focus the caption on open so the user can start typing immediately.
  // Use rAF to ensure the textarea exists in the DOM before focusing.
  if (!state.modal.submitting) {
    requestAnimationFrame(() => captionArea.focus());
  }
}

function updateCharCount() {
  const node = document.getElementById('modal-char-count');
  if (!node) return;
  const limit = PLATFORM_CHAR_LIMITS[state.modal.platform] ?? 5000;
  node.textContent = `${state.modal.caption.length} / ${limit}`;
  node.classList.toggle('over', state.modal.caption.length > limit);
  const saveButton = document.querySelector<HTMLButtonElement>('#modal button.primary');
  if (saveButton) {
    saveButton.disabled =
      state.modal.submitting || !state.modal.caption.trim() || state.modal.caption.length > limit;
  }
}

async function submitQuickCreate(draft: typeof state.modal) {
  if (draft !== state.modal || !draft.open || draft.submitting || !state.canSchedule) return;
  const limit = PLATFORM_CHAR_LIMITS[draft.platform] ?? 5000;
  if (draft.caption.trim().length === 0) {
    draft.error = 'Caption cannot be empty.';
    renderModal();
    return;
  }
  if (draft.caption.length > limit) {
    draft.error = `Caption exceeds ${draft.platform} limit (${limit} chars).`;
    renderModal();
    return;
  }

  const picked = new Date(`${draft.date}T${draft.time}:00.000Z`);
  if (Number.isNaN(picked.getTime()) || picked.getTime() < Date.now()) {
    draft.error = 'Schedule time must be in the future.';
    renderModal();
    return;
  }
  const scheduleAt = picked.toISOString();

  draft.submitting = true;
  draft.error = null;
  renderModal();

  try {
    const result = await app.callServerTool({
      name: 'schedule_post',
      arguments: {
        project_id: state.projectId,
        caption: draft.caption,
        platforms: [draft.platform],
        schedule_at: scheduleAt,
        idempotency_key: draft.idempotencyKey,
      },
    });
    if (draft !== state.modal) return;

    if (isScopeDenied(result)) {
      draft.submitting = false;
      draft.error =
        'Scheduling requires the mcp:distribute scope. Check access at socialneuron.com/developers.';
      renderModal();
      return;
    }
    if ((result as { isError?: boolean }).isError) {
      const text = result.content?.find(c => c.type === 'text')?.text ?? 'Failed to schedule post.';
      draft.submitting = false;
      draft.error = text;
      renderModal();
      return;
    }

    closeQuickCreate();
    showToast(`Scheduled for ${utcLabel(scheduleAt)}.`);
    void refreshCalendar();
  } catch {
    if (draft !== state.modal) return;
    draft.submitting = false;
    draft.error = 'Scheduling failed. Please retry.';
    renderModal();
  }
}

async function refreshCalendar() {
  const started = revision;
  try {
    const result = await app.callServerTool({
      name: 'open_content_calendar',
      arguments: {
        project_id: state.projectId,
        start_date: state.startDate,
      },
    });
    if (started !== revision) return;
    const payload = calendarPayloadFromResult(result);
    if (
      !payload ||
      result.isError ||
      payload.project_id !== state.projectId ||
      payload.start_date !== state.startDate
    )
      throw new Error('Unexpected calendar refresh.');
    applyCalendar(payload);
  } catch {
    if (started === revision) showError('Failed to refresh the calendar. Please retry.');
  }
}

function renderAll() {
  if (disposed) return;
  renderToolbar();
  renderCalendar();
  renderDrilldown();
  renderModal();
}

void Promise.resolve(app.connect()).then(() =>
  applyHostContext(app.getHostContext?.() as HostContextLike | undefined)
);
