import { LOGOS } from './logos.js';

export interface Draft {
  id: string;
  platform: string;
  account: string | null;
  title: string;
  post_title: string | null;
  caption: string;
  hashtags: string[];
  schedule_at: string | null;
  day: string | null;
  suggested_time: string | null;
  media_type: 'image' | 'video' | 'carousel' | 'text';
  media: Array<{ kind: 'url' | 'r2_key' | 'job_id'; value: string }>;
  media_direction: string | null;
  settings: Array<{ name: string; value: string }>;
  state: 'draft' | 'review' | 'approved' | 'rejected' | 'changed' | 'blocked' | 'scheduled';
  problem: string | null;
  reason: string | null;
  covers: string;
  version: string;
}

type Child = Node | string | null | false;
/** Builds elements from text only. Draft text never reaches an HTML parser. */
export function h(tag: string, attrs: Record<string, unknown> = {}, ...children: Child[]) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value as EventListener);
    else node.setAttribute(name, value === true ? '' : String(value));
  }
  node.append(...children.filter((c): c is Node | string => c !== null && c !== false));
  return node;
}

const PATHS = {
  heart: 'M12 20.5S3 15.4 3 8.9A4.9 4.9 0 0 1 12 6.3 4.9 4.9 0 0 1 21 8.9C21 15.4 12 20.5 12 20.5z',
  talk: 'M20.7 17.1A9.5 9.5 0 1 0 17 20.7l4 .8z',
  send: 'M21.5 3 10 11M21.5 3 14.8 21.5 10 11 2.5 7.7z',
  save: 'M19 21l-7-6.5L5 21V3h14z',
  repost: 'M4 14V8a3 3 0 0 1 3-3h10M14 2l3 3-3 3M20 10v6a3 3 0 0 1-3 3H7M10 22l-3-3 3-3',
  views: 'M5 20v-7M10 20V5M15 20v-10M20 20V8',
  share: 'M12 15V3M7 8l5-5 5 5M4 14v6h16v-6',
  search: 'M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0zM20 20l-4-4',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  thumb:
    'M7 21H3V10h4zM7 10l4-8c2 0 3 1 3 3l-1 4h6c1.5 0 2.3 1.2 2 2.5l-1.5 7A2.5 2.5 0 0 1 17 21H7z',
  music: 'M9 18V5l11-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  plus: 'M12 5v14M5 12h14',
  forward: 'M13 4v5C6 9.5 3 14 2 20c3-4 6-5.5 11-5.5V20l9-8z',
  bubble:
    'M12 3C6.5 3 2 6.6 2 11.2c0 4.2 3.7 7.5 8.5 8V22c4.5-1.5 11.5-5 11.5-10.8C22 6.6 17.5 3 12 3z',
  left: 'm15 5-7 7 7 7',
  right: 'm9 5 7 7-7 7',
  picture: 'M4 4h16v16H4zM4 16l5-5 4 4 2-2 5 5M9 8.5h.01',
  film: 'M4 5h16v14H4zM10 9l5 3-5 3z',
  words: 'M5 6h14M5 11h14M5 16h9',
  play: 'M8 5v14l11-7z',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  pencil: 'M4 20l1-4L16 5l3 3L8 19zM14 7l3 3',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM12 7v5l3 2',
};
export function icon(name: keyof typeof PATHS, size = 24, filled = false, className = '') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  for (const [key, value] of Object.entries({
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    class: `icon ${className}`,
    fill: filled ? 'currentColor' : 'none',
    stroke: filled ? 'none' : 'currentColor',
    'stroke-width': name === 'more' ? 3 : 1.9,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  }))
    svg.setAttribute(key, String(value));
  return svg;
}

const NAMES: Record<string, string> = {
  instagram: 'Instagram',
  tiktok: 'TikTok',
  youtube: 'YouTube',
  linkedin: 'LinkedIn',
  twitter: 'X',
  x: 'X',
  threads: 'Threads',
  bluesky: 'Bluesky',
  facebook: 'Facebook',
};
export const platformName = (platform: string) =>
  NAMES[platform.toLowerCase()] ?? (platform.charAt(0).toUpperCase() + platform.slice(1) || 'Post');
export const logo = (platform: string) =>
  LOGOS[platform.toLowerCase()]
    ? h('img', { class: 'logo', src: LOGOS[platform.toLowerCase()], alt: '' })
    : null;

/** The caption as it is sent: tags go on the end unless the caption already ends with them. */
export function sentCaption(draft: Pick<Draft, 'caption' | 'hashtags'>): string {
  const caption = draft.caption.trim();
  const tags = draft.hashtags.map(tag => (tag.startsWith('#') ? tag : `#${tag}`)).join(' ');
  if (!tags || caption.endsWith(tags)) return caption;
  return caption ? `${caption}\n\n${tags}` : tags;
}

export interface MediaView {
  /** One element per file, already loading, or a placeholder. */
  slides: HTMLElement[];
  at: number;
  move(to: number): void;
}

function viewer(view: MediaView) {
  const count = view.slides.length;
  const at = Math.min(view.at, count - 1);
  const arrow = (to: number, side: 'left' | 'right') =>
    h(
      'button',
      {
        class: `arrow ${side}`,
        'data-focus': side,
        'aria-label': side === 'left' ? 'Previous picture' : 'Next picture',
        onclick: () => view.move(to),
      },
      icon(side, 20)
    );
  return h(
    'div',
    { class: 'viewer' },
    view.slides[at],
    count > 1 && h('span', { class: 'step', role: 'status' }, `${at + 1}/${count}`),
    count > 1 && at > 0 && arrow(at - 1, 'left'),
    count > 1 && at < count - 1 && arrow(at + 1, 'right')
  );
}

/** The post as its network draws it. Never shows likes, views or replies: there are none yet. */
export function realPost(draft: Draft, view: MediaView): HTMLElement {
  const { platform } = draft;
  const name = draft.account?.replace(/^@/, '') || 'your account';
  const face = (size: number) =>
    h(
      'span',
      { class: 'face', style: `width:${size}px;height:${size}px;font-size:${size * 0.42}px` },
      name.charAt(0).toUpperCase()
    );
  const words = () => h('span', { class: 'words' }, sentCaption(draft) || 'No caption yet');
  const media = draft.media_type !== 'text';

  if (platform === 'instagram') {
    return h(
      'article',
      { class: 'net ig' },
      h(
        'header',
        {},
        h('span', { class: 'ring' }, face(30)),
        h('b', {}, name),
        icon('more', 22, false, 'end')
      ),
      media ? viewer(view) : h('div', { class: 'missing' }, 'Instagram needs a picture or video'),
      h(
        'div',
        { class: 'acts' },
        icon('heart', 26),
        icon('talk', 26),
        icon('repost', 26),
        icon('send', 26),
        view.slides.length > 1 &&
          h(
            'span',
            { class: 'dots', 'aria-hidden': 'true' },
            ...view.slides.map((_, i) => h('i', { class: i === view.at ? 'on' : '' }))
          ),
        icon('save', 26, false, 'end')
      ),
      h('p', {}, h('b', {}, name), ' ', words())
    );
  }

  if ((platform === 'tiktok' || platform === 'youtube') && media) {
    const tiktok = platform === 'tiktok';
    const under = (svg: SVGElement, label: string) => h('span', { class: 'under' }, svg, label);
    return h(
      'article',
      { class: 'net tall' },
      viewer(view),
      h('i', { class: 'fade', 'aria-hidden': 'true' }),
      h(
        'div',
        { class: 'top' },
        ...(tiktok
          ? [h('span', {}, 'Following'), h('b', {}, 'For You')]
          : [h('strong', {}, 'Shorts')]),
        icon('search', 24)
      ),
      h(
        'div',
        { class: 'rail', 'aria-hidden': 'true' },
        ...(tiktok
          ? [
              h('span', { class: 'who' }, face(46), h('i', {}, icon('plus', 13))),
              icon('heart', 30, true),
              icon('bubble', 30, true),
              icon('save', 30, true),
              icon('forward', 30, true),
            ]
          : [
              under(icon('thumb', 28), 'Like'),
              under(icon('thumb', 28, false, 'flip'), 'Dislike'),
              icon('talk', 28),
              under(icon('forward', 30, true), 'Share'),
              under(icon('repost', 28), 'Remix'),
            ])
      ),
      h(
        'div',
        { class: 'foot' },
        tiktok
          ? h('b', { class: 'big' }, name)
          : h(
              'span',
              { class: 'chan' },
              face(32),
              h('b', {}, `@${name}`),
              h('em', {}, 'Subscribe')
            ),
        // A Short shows its title; the caption becomes the description, listed under the preview.
        tiktok ? words() : h('span', { class: 'words' }, draft.post_title || 'No title yet'),
        tiktok && h('span', { class: 'sound' }, icon('music', 15), ' original sound')
      )
    );
  }

  if (platform === 'twitter' || platform === 'x') {
    return h(
      'article',
      { class: 'net xp' },
      face(40),
      h(
        'div',
        {},
        h(
          'div',
          { class: 'xname' },
          h('b', {}, name),
          h('span', {}, 'now'),
          icon('more', 18, false, 'end')
        ),
        words(),
        media && viewer(view),
        h(
          'div',
          { class: 'xacts', 'aria-hidden': 'true' },
          ...(['talk', 'repost', 'heart', 'views', 'save', 'share'] as const).map(n => icon(n, 18))
        )
      )
    );
  }

  const linkedin = platform === 'linkedin';
  return h(
    'article',
    { class: 'net li' },
    h(
      'header',
      {},
      face(44),
      h('span', {}, h('b', {}, name), h('small', {}, 'now')),
      icon('more', 20, false, 'end')
    ),
    h('p', {}, words()),
    media && viewer(view),
    linkedin &&
      h(
        'footer',
        { 'aria-hidden': 'true' },
        ...(
          [
            ['thumb', 'Like'],
            ['talk', 'Comment'],
            ['repost', 'Repost'],
            ['send', 'Send'],
          ] as const
        ).map(([n, label]) => h('span', {}, icon(n, 18), label))
      )
  );
}
