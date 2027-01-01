import { h, icon, logo, platformName, realPost, type Draft } from '../../post-review/src/post.js';
import { httpsUrl, mediaElement, mediaLinks } from '../../post-review/src/media.js';
import { draw, errorText, say, type Bridge, type Notice, type Result, type View } from './ui.js';

interface Post {
  id: string;
  platform: string;
  status: string;
  title: string | null;
  scheduled_at: string | null;
  published_at: string | null;
  created_at: string;
  caption?: string | null;
  media_type?: string | null;
  media_key?: string | null;
}
interface Week {
  start_date: string;
  project_id: string;
  posts: Post[];
  scopes: string[];
}

/** Statuses the server lets a person move. */
const MOVABLE = ['pending', 'scheduled', 'draft'];
const STATUS: Record<string, string> = {
  draft: 'Draft',
  pending: 'Waiting to go out',
  scheduled: 'Scheduled',
  published: 'Posted',
  posted: 'Posted',
  failed: 'Failed',
  cancelled: 'Cancelled',
};
/** The server sends at most this much of a caption. */
const CAPTION_LIMIT = 300;
/** A video post can have only its still picture stored: that file is not a video. */
const STILL = /\.(png|jpe?g|webp|gif|heic|avif)$/i;
/** Each picture costs one call, and a trial allows 15 a minute, so only a few rows get one. */
const MAX_TILES = 5;
const DAY = 86_400_000;

// The server reads a UTC week, so days and times here are UTC and say so.
const time = (post: Post) => new Date(post.scheduled_at ?? post.published_at ?? post.created_at);
const valid = (date: Date) => Number.isFinite(date.getTime());
const dayOf = (date: Date) => date.toISOString().slice(0, 10);
const midnight = (day: string) => new Date(`${day}T00:00:00.000Z`);
const words = (date: Date, options: Intl.DateTimeFormatOptions) =>
  date.toLocaleString(undefined, { ...options, timeZone: 'UTC' });
const here = (date: Date) =>
  date.toLocaleString(undefined, {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
const clock = (date: Date) => date.toISOString().slice(11, 16);

// Reject the entire week if a partial response could look like free time.
const stamp = (value: unknown) =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
  Number.isFinite(Date.parse(value));
const field = (value: unknown) => value == null || typeof value === 'string';
function validRows(posts: Post[], project: string) {
  const seen = new Set<string>();
  return posts.every(post => {
    if (
      !post ||
      typeof post !== 'object' ||
      typeof post.id !== 'string' ||
      !post.id.trim() ||
      seen.has(post.id) ||
      ('project_id' in post && post.project_id !== project) ||
      typeof post.platform !== 'string' ||
      !post.platform.trim() ||
      typeof post.status !== 'string' ||
      !post.status.trim() ||
      ![post.title, post.caption, post.media_type].every(field) ||
      !stamp(post.created_at) ||
      (post.scheduled_at != null && !stamp(post.scheduled_at)) ||
      (post.published_at != null && !stamp(post.published_at))
    )
      return false;
    seen.add(post.id);
    return true;
  });
}

// Only use references that travel with this calendar. Some SDK hosts wrap the tool metadata.
function mediaKeys(meta: Result['_meta'], project: string, start: string): Record<string, unknown> {
  if (!meta || meta.status === 'failed' || meta.status === 'error') return {};
  const keys = [meta.media_keys];
  for (const wrapper of [meta.mcp_tool_result, meta.call_tool_result]) {
    if (wrapper == null) continue;
    if (typeof wrapper !== 'object' || Array.isArray(wrapper)) return {};
    const reply = wrapper as Result;
    const data = reply.structuredContent;
    if (
      reply.isError ||
      (data?.project_id !== undefined && data.project_id !== project) ||
      (data?.start_date !== undefined && data.start_date !== start)
    )
      return {};
    keys.push(reply._meta?.media_keys);
  }
  const merged: Record<string, unknown> = Object.create(null);
  for (const map of keys) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [id, key] of Object.entries(map)) {
      if (id in merged && merged[id] !== key) return {};
      merged[id] = key;
    }
  }
  return merged;
}

function read(result: Result): Week | null {
  const week = result.structuredContent as unknown as Partial<Week> | undefined;
  if (result.isError || !week) return null;
  if (
    typeof week.start_date !== 'string' ||
    !valid(midnight(week.start_date)) ||
    dayOf(midnight(week.start_date)) !== week.start_date ||
    typeof week.project_id !== 'string' ||
    !week.project_id.trim() ||
    !Array.isArray(week.posts) ||
    !validRows(week.posts, week.project_id)
  )
    return null;
  const keys = mediaKeys(result._meta, week.project_id, week.start_date);
  return {
    ...(week as Week),
    posts: week.posts.map(post => {
      const key = keys[post.id];
      return { ...post, media_key: typeof key === 'string' ? key : null };
    }),
    // No scopes in the answer means no right to move anything.
    scopes: Array.isArray(week.scopes) ? week.scopes : [],
  };
}

export function mountCalendar(bridge: Bridge, root: HTMLElement): View {
  let week: Week | null = null;
  let day: string | null = null;
  let openId: string | null = null;
  let moving = false;
  /** Keep the proposed time across redraws without changing the original post. */
  let picked: { day: string; hour: string } | null = null;
  let busy = false;
  let notice: Notice = null;
  let disposed = false;
  /** Rises with every new week, so a late answer can't change a newer one. */
  let generation = 0;
  let links = mediaLinks(bridge);
  /** Files already on the page are kept, so changing a time doesn't load them again. */
  const files = new Map<string, { box: HTMLElement; current: () => boolean }>();

  const canMove = (post: Post) =>
    !!week?.scopes.some(scope => scope === 'mcp:distribute' || scope === 'mcp:full') &&
    MOVABLE.includes(post.status.toLowerCase()) &&
    !!post.scheduled_at &&
    valid(new Date(post.scheduled_at));
  const status = (post: Post) => {
    const name = post.status.toLowerCase();
    const out = name === 'published' || name === 'posted';
    return h(
      'span',
      { class: `state ${out ? 'approved' : name}` },
      icon(out || name === 'scheduled' ? 'check' : 'clock', 14),
      // A status added later still reads as words, never as a code.
      STATUS[name] ?? name.replace(/_/g, ' ').replace(/^./, first => first.toUpperCase())
    );
  };
  // Leave the initiating control in the tab order until its response arrives.
  // Ignore further activations while busy. Other controls stay natively disabled.
  function action(focus: string | undefined, run: () => void) {
    const active = document.activeElement as HTMLElement | null;
    const pending = busy && focus && root.contains(active) && active?.dataset.focus === focus;
    return {
      disabled: busy && !pending,
      'aria-disabled': pending ? 'true' : undefined,
      'data-focus': focus,
      onclick: () => {
        if (!busy) run();
      },
    };
  }

  const button = (label: string, run: () => void, kind = '', focus?: string) =>
    h('button', { class: `button ${kind}`, ...action(focus, run) }, label);

  async function ask(text: string) {
    if (busy) return;
    const started = generation;
    // Busy while it sends, so a second tap can't ask for the same work twice.
    busy = true;
    notice = { text: 'Sending' };
    render();
    const answer = await say(bridge, text);
    if (disposed || started !== generation) return;
    busy = false;
    notice = answer;
    render();
  }

  async function load(start: string) {
    if (busy || !week) return;
    const started = generation;
    const project = week.project_id;
    busy = true;
    notice = { text: 'Loading' };
    render();
    let result: Result;
    try {
      result = (await bridge.callServerTool({
        name: 'open_content_calendar',
        arguments: { project_id: project, start_date: start },
      })) as Result;
    } catch {
      result = { isError: true };
    }
    if (disposed || started !== generation) return;
    busy = false;
    const next = result && read(result);
    const active = document.activeElement as HTMLElement | null;
    const focus = root.contains(active) && document.hasFocus() ? active?.dataset.focus : undefined;
    if (next && next.project_id === project && next.start_date === start) {
      const target = focus === 'today' ? `day-${dayOf(new Date())}` : focus;
      show(next, target);
      return;
    }
    const fallback = 'That week could not be verified. The previous calendar is still shown.';
    notice = { text: result?.isError ? errorText(result, fallback) : fallback, bad: true };
    render(focus);
  }

  function propose(post: Post, to: Date) {
    if (!week || !canMove(post)) return;
    void ask(
      `Propose moving post ${post.id} in project ${week.project_id} from ${post.scheduled_at} to ${to.toISOString()} (UTC). Check the current schedule and show the proposal in chat. Wait for my explicit confirmation before changing anything.`
    );
  }

  const long = (date: Date) =>
    `${words(date, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}, ${clock(date)} UTC`;

  function tile(post: Post, picture: boolean) {
    const type = post.media_type;
    const kept = files.get(`tile-${post.id}`);
    if (kept?.current()) return kept.box;
    const box = h(
      'span',
      { class: 'tile' },
      icon(type === 'VIDEO' ? 'film' : type === 'IMAGE' ? 'picture' : 'words', 24)
    );
    if (!picture || !post.media_key) return box;
    const item = { kind: 'r2_key' as const, value: post.media_key };
    const request = links.get(item);
    const current = () => links.current(item, request);
    const slot = `tile-${post.id}`;
    files.set(slot, { box, current });
    void request.then(found => {
      const url = httpsUrl(found);
      if (disposed || !url || files.get(slot)?.box !== box || !current()) return;
      const image = h('img', { alt: '', referrerpolicy: 'no-referrer' });
      image.addEventListener('load', () => box.replaceChildren(image));
      image.setAttribute('src', url.href);
    });
    return box;
  }

  /** The post's own picture or video, or words that say where to see it. */
  function file(post: Post) {
    const kept = files.get(post.id);
    if (kept?.current()) return kept.box;
    const video = post.media_type === 'VIDEO';
    const placeholder = (words: string) =>
      h('div', { class: 'missing' }, icon(video ? 'film' : 'picture', 30), h('span', {}, words));
    const elsewhere = `Open Social Neuron to see the ${video ? 'video' : post.media_type === 'IMAGE' ? 'picture' : 'file'}`;
    if (!post.media_key) return placeholder(elsewhere);
    const item = { kind: 'r2_key' as const, value: post.media_key };
    const box = h('div', { class: 'file' }, placeholder('Loading'));
    const request = links.get(item);
    const current = () => links.current(item, request);
    files.set(post.id, { box, current });
    const failed = () => {
      if (disposed || files.get(post.id)?.box !== box) return;
      if (current()) links.forget(item);
      files.delete(post.id);
      box.replaceChildren(placeholder(elsewhere));
    };
    void request.then(found => {
      if (disposed || files.get(post.id)?.box !== box) return;
      const url = current() ? httpsUrl(found) : null;
      if (!url) return failed();
      const picture = video ? 'Picture from the video' : 'Picture of the post';
      const labels = { picture, video: 'Video of the post' };
      box.replaceChildren(
        mediaElement(
          url,
          {
            platform: post.platform.toLowerCase(),
            media_type: video && !STILL.test(post.media_key ?? '') ? 'video' : null,
          },
          labels,
          failed
        )
      );
    });
    return box;
  }

  function row(post: Post, picture: boolean) {
    return h(
      'button',
      {
        class: 'row',
        disabled: busy,
        'data-focus': `post-${post.id}`,
        onclick: () => {
          openId = post.id;
          moving = false;
          picked = null;
          notice = null;
          render('back');
        },
      },
      tile(post, picture),
      h(
        'span',
        { class: 'rowText' },
        h(
          'small',
          {},
          `${platformName(post.platform)} · ${post.scheduled_at || post.published_at ? clock(time(post)) : 'No time set'}`
        ),
        h('b', {}, title(post)),
        status(post)
      ),
      logo(post.platform),
      icon('right', 18)
    );
  }
  const title = (post: Post) =>
    post.title?.trim() || post.caption?.trim().split('\n')[0] || 'Untitled post';

  function list(data: Week) {
    const start = midnight(data.start_date);
    const days = Array.from({ length: 7 }, (_, i) => dayOf(new Date(start.getTime() + i * DAY)));
    const last = midnight(days[6]);
    const rangeDate = (date: Date) =>
      words(date, {
        day: 'numeric',
        month: 'short',
        year:
          start.getUTCFullYear() !== last.getUTCFullYear() ||
          date.getUTCFullYear() !== new Date().getUTCFullYear()
            ? 'numeric'
            : undefined,
      });
    const sorted = data.posts
      .filter(post => valid(time(post)) && days.includes(dayOf(time(post))))
      .sort((a, b) => time(a).getTime() - time(b).getTime());
    const on = (date: string) => sorted.filter(post => dayOf(time(post)) === date);
    const shown = day ? [day] : days.filter(date => on(date).length);
    const pictures = sorted
      .filter(post => post.media_type === 'IMAGE' && post.media_key)
      .slice(0, MAX_TILES);
    const today = new Date();
    const monday = dayOf(new Date(today.getTime() - ((today.getUTCDay() + 6) % 7) * DAY));
    const jump = (weeks: number) => () =>
      void load(dayOf(new Date(start.getTime() + weeks * 7 * DAY)));
    const arrow = (side: 'left' | 'right', label: string, run: () => void) =>
      h('button', { class: 'round', 'aria-label': label, ...action(side, run) }, icon(side, 20));
    return [
      h(
        'div',
        { class: 'between' },
        h(
          'div',
          {},
          h('h1', {}, `${rangeDate(start)} to ${rangeDate(last)}`),
          h(
            'p',
            { class: 'quiet' },
            `${sorted.length} post${sorted.length === 1 ? '' : 's'} planned · Times are UTC`
          )
        ),
        h(
          'div',
          { class: 'nav' },
          arrow('left', 'Previous week', jump(-1)),
          data.start_date !== monday &&
            button('This week', () => void load(monday), 'plain', 'today'),
          arrow('right', 'Next week', jump(1))
        )
      ),
      h(
        'div',
        { class: 'week', role: 'group', 'aria-label': 'Days' },
        ...days.map(date => {
          const count = on(date).length;
          const short = words(midnight(date), { weekday: 'short' });
          const number = String(Number(date.slice(8)));
          return h(
            'button',
            {
              class: `day ${count ? 'has' : ''}`,
              'aria-pressed': String(day === date),
              disabled: busy,
              'aria-current': date === dayOf(today) ? 'date' : undefined,
              'aria-label': `${short} ${number} ${words(midnight(date), { month: 'long' })}, ${count} post${count === 1 ? '' : 's'}`,
              'data-focus': `day-${date}`,
              onclick: () => {
                day = day === date ? null : date;
                notice = null;
                render();
              },
            },
            short,
            ' ',
            h('b', {}, number),
            h('i', { 'aria-hidden': 'true' })
          );
        })
      ),
      ...shown.flatMap(date => [
        h(
          'p',
          { class: 'date' },
          words(midnight(date), { weekday: 'long', day: 'numeric', month: 'long' })
        ),
        ...on(date).map(post => row(post, pictures.includes(post))),
        !on(date).length && h('p', { class: 'quiet' }, 'Nothing planned.'),
      ]),
      !sorted.length && !day && h('p', { class: 'quiet' }, 'Nothing is planned this week yet.'),
      h(
        'div',
        { class: 'next' },
        button(
          day ? `Draft a post for ${words(midnight(day), { weekday: 'long' })}` : 'Plan more posts',
          () =>
            void ask(
              day
                ? `Draft one post in chat for ${day} UTC for the selected project (${data.project_id}). Use the brand voice. Do not save or schedule it.`
                : `Suggest drafts in chat for the week of ${data.start_date} UTC for the selected project (${data.project_id}). Use open days where possible. Do not save or schedule anything.`
            ),
          'main',
          'plan'
        )
      ),
    ];
  }

  function detail(post: Post) {
    const at = new Date(post.scheduled_at ?? post.published_at ?? NaN);
    const caption = post.caption ?? '';
    const cut = Array.from(caption).length >= CAPTION_LIMIT;
    const text = post.media_type === 'TEXT';
    const video = post.media_type === 'VIDEO';
    const draft: Draft = {
      id: post.id,
      platform: post.platform.toLowerCase(),
      account: null,
      title: title(post),
      post_title: post.title?.trim() || null,
      caption: cut ? `${caption}…` : caption,
      hashtags: [],
      schedule_at: null,
      day: null,
      suggested_time: null,
      media_type: text ? 'text' : video ? 'video' : 'image',
      media: [],
      media_direction: null,
      settings: [],
      state: 'scheduled',
      problem: null,
      reason: null,
      covers: '',
      version: '',
    };
    const date = h('input', {
      type: 'date',
      'data-focus': 'date',
      disabled: busy,
    }) as HTMLInputElement;
    const hour = h('input', { type: 'time', disabled: busy }) as HTMLInputElement;
    if (picked || valid(at)) {
      date.value = picked?.day ?? dayOf(at);
      hour.value = picked?.hour ?? clock(at);
    }
    const local = h('p', { class: 'quiet', role: 'status' });
    const chosen = () => {
      const to = new Date(`${date.value}T${hour.value}:00.000Z`);
      picked = { day: date.value, hour: hour.value };
      local.textContent = valid(to) ? `That is ${here(to)} where you are.` : '';
    };
    date.addEventListener('input', chosen);
    hour.addEventListener('input', chosen);
    const suggest = () => {
      chosen();
      const to = new Date(`${date.value}T${hour.value}:00.000Z`);
      if (!date.value || !hour.value || !valid(to))
        notice = { text: 'Choose a day and a time.', bad: true };
      else if (to.getTime() <= Date.now())
        notice = { text: 'Choose a time that is still to come.', bad: true };
      else if (date.value === dayOf(at) && hour.value === clock(at))
        notice = {
          text: 'This post is already set for that time. Choose a different time or cancel.',
          bad: true,
        };
      else return propose(post, to);
      const message = root.querySelector('.notice');
      if (message) {
        message.textContent = notice.text;
        message.classList.add('warn');
      }
    };
    return [
      h(
        'div',
        { class: 'between' },
        h(
          'button',
          {
            class: 'back',
            'data-focus': 'back',
            disabled: busy,
            onclick: () => {
              const last = openId;
              openId = null;
              notice = null;
              render(`post-${last}`);
            },
          },
          icon('left', 18),
          'The week'
        ),
        status(post)
      ),
      h(
        'div',
        { class: 'cardhead' },
        logo(post.platform.toLowerCase()),
        h(
          'span',
          {},
          h('b', {}, platformName(post.platform.toLowerCase())),
          h('small', {}, valid(at) ? long(at) : 'No time set')
        )
      ),
      h(
        'div',
        { class: 'grid' },
        h(
          'div',
          { id: 'post' },
          realPost(draft, { slides: [file(post)], at: 0, move: () => undefined })
        ),
        h(
          'div',
          { class: 'side' },
          h('h1', {}, title(post)),
          cut && h('p', { class: 'quiet' }, 'Only the start of the caption is shown here.'),
          valid(at) && h('p', { class: 'quiet' }, `That is ${here(at)} where you are.`),
          moving && canMove(post)
            ? h(
                'div',
                { class: 'confirm' },
                h('h2', {}, 'Suggest a new time'),
                h(
                  'div',
                  { class: 'fields' },
                  h('label', {}, 'Day', date),
                  h('label', {}, 'Time (UTC)', hour)
                ),
                local,
                h(
                  'div',
                  { class: 'pair' },
                  button('Cancel', () => {
                    moving = false;
                    picked = null;
                    notice = null;
                    render('move');
                  }),
                  button(busy ? 'Sending' : 'Suggest in chat', suggest, 'main', 'propose')
                )
              )
            : canMove(post)
              ? button(
                  'Suggest a new time',
                  () => {
                    moving = true;
                    notice = null;
                    render('date');
                  },
                  'main wide',
                  'move'
                )
              : null,
          button(
            'Ask about this post',
            () =>
              void ask(
                `Review post ${post.id} for the selected project (${week?.project_id}) on ${platformName(post.platform.toLowerCase())}. Suggest improvements in chat only. Do not change or schedule the post.`
              ),
            'plain wide',
            'ask'
          )
        )
      ),
    ];
  }

  function render(focus?: string) {
    if (disposed || !week) return;
    const open = week.posts.find(post => post.id === openId);
    const body = open ? detail(open) : list(week);
    if (
      focus?.startsWith('post-') &&
      !open &&
      !body.some(node => node instanceof HTMLElement && node.dataset.focus === focus)
    )
      focus = 'day-' + (day ?? week.start_date);
    draw(root, body, notice, focus);
  }
  function show(next: Week, focus?: string) {
    generation += 1;
    busy = false;
    if (week?.project_id !== next.project_id) links = mediaLinks(bridge);
    week = next;
    files.clear();
    day = null;
    openId = null;
    moving = false;
    picked = null;
    notice = null;
    render(focus);
  }
  return {
    accept(result) {
      if (disposed) return;
      const next = read(result);
      if (next) return show(next);
      // Never leave an older week on screen with its buttons after a failed answer.
      generation += 1;
      week = null;
      draw(root, [], {
        text: errorText(result, 'The calendar could not be loaded.'),
        bad: true,
      });
    },
    dispose() {
      disposed = true;
      root.replaceChildren();
    },
  };
}
