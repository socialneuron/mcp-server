import { h, icon, type Draft } from './post.js';

type Item = Draft['media'][number];
interface Caller {
  callServerTool(request: { name: string; arguments: Record<string, unknown> }): Promise<unknown>;
}

/** Only a well-formed https address is shown. Anything else counts as a file that can't be. */
export function httpsUrl(value: string | null): URL | null {
  try {
    const url = new URL(value ?? '');
    return url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

type Delivery = { request: Promise<string | null>; expires: number };

// A storage key is a path. Signing parameters and the optional bucket are not part of it.
function matchesFile(url: URL, expected: string, actual: unknown): boolean {
  if (typeof actual !== 'string') return false;
  const normalized = (s: string) => s.replace(/^r2:\/\/*/i, '');
  const key = normalized(expected);
  if (!key || normalized(actual) !== key) return false;
  try {
    const path = decodeURIComponent(url.pathname);
    return path === '/' + key || path.replace(/^\/[a-z0-9.-]+\//i, '/') === '/' + key;
  } catch {
    return false;
  }
}

/** Share in-flight requests and reuse verified addresses only until their expiry. */
export function mediaLinks(bridge: Caller) {
  const links = new Map<string, Delivery>();
  const keyOf = (item: Item) => `${item.kind}:${item.value}`;
  return {
    get(item: Item): Promise<string | null> {
      if (!item.value || item.value.includes('[REDACTED')) return Promise.resolve(null);
      if (item.kind === 'url') return Promise.resolve(item.value);
      const key = keyOf(item);
      const existing = links.get(key);
      if (existing && existing.expires > Date.now()) return existing.request;
      const request = async () => {
        const result = (await bridge.callServerTool({
          name: 'get_media_url',
          arguments: { [item.kind]: item.value, response_format: 'json' },
        })) as { isError?: boolean; structuredContent?: Record<string, unknown> } | null;
        const data = result?.structuredContent;
        if (!data || result?.isError || typeof data.signed_url !== 'string') return null;
        const url = httpsUrl(data.signed_url);
        if (!url || url.username || url.password) return null;
        if (item.kind === 'r2_key' && !matchesFile(url, item.value, data.r2_key)) return null;
        if (item.kind === 'job_id') {
          if (data.job_id !== item.value) return null;
          // A provider link has no durable identity or reliable expiry. Share this read only.
          if (data.ephemeral === true && data.r2_key === null) {
            delivery.expires = 0;
            return data.signed_url;
          }
        }
        if (typeof data.expires_at !== 'string') return null;
        delivery.expires = Date.parse(data.expires_at);
        return delivery.expires > Date.now() ? data.signed_url : null;
      };
      const delivery: Delivery = { request: request().catch(() => null), expires: Infinity };
      links.set(key, delivery);
      void delivery.request.then(url => {
        if ((!url || !delivery.expires) && links.get(key) === delivery) links.delete(key);
      });
      return delivery.request;
    },
    current(item: Item, request: Promise<string | null>) {
      const delivery = links.get(keyOf(item));
      return delivery?.request === request && delivery.expires > Date.now();
    },
    /** The address stopped working, so the next look asks for a new one. */
    forget: (item: Item) => void links.delete(keyOf(item)),
  };
}

/** These networks fill the screen and write over the video, where the browser's controls would sit. */
const FULL_SCREEN = ['tiktok', 'youtube'];

export function mediaElement(
  url: URL,
  draft: { platform: string; media_type: string | null },
  labels: { picture: string; video: string },
  failed: () => void,
  shown: () => void = () => undefined
): HTMLElement {
  if (draft.media_type !== 'video' && !/\.(mp4|mov|m4v|webm)$/i.test(url.pathname)) {
    const image = h('img', { alt: labels.picture, referrerpolicy: 'no-referrer' });
    image.addEventListener('load', shown);
    image.addEventListener('error', failed);
    image.setAttribute('src', url.href);
    return image;
  }
  const own = FULL_SCREEN.includes(draft.platform);
  const video = h('video', {
    controls: !own,
    playsinline: true,
    preload: 'metadata',
    'aria-label': labels.video,
  }) as HTMLVideoElement;
  // A file with sound but no picture this browser can draw is not shown either.
  video.addEventListener('loadedmetadata', () => (video.videoWidth ? shown() : failed()));
  video.addEventListener('error', failed);
  video.setAttribute('src', url.href);
  if (!own) return video;
  const button = h(
    'button',
    {
      class: 'play',
      'aria-label': 'Play the video',
      // A refused start leaves the button as it is, ready for another try.
      onclick: () => (video.paused ? void video.play().catch(() => undefined) : video.pause()),
    },
    icon('play', 34)
  );
  for (const [event, label] of [
    ['play', 'Pause the video'],
    ['pause', 'Play the video'],
    ['ended', 'Play the video'],
  ])
    video.addEventListener(event, () => {
      button.setAttribute('aria-label', label);
      button.classList.toggle('on', event === 'play');
    });
  return h('div', { class: 'film' }, video, button);
}
