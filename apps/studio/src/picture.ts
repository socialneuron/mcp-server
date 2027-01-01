import { mountMediaPreview, projectImageRoot } from '../../media-preview/src/preview.js';
import { httpsUrl, mediaElement } from '../../post-review/src/media.js';
import { h, icon } from '../../post-review/src/post.js';
import { draw, errorText, say, type Bridge, type Notice, type Result, type View } from './ui.js';

const VIDEO = /\.(mp4|mov|m4v|webm)$/i;
const JOB = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type MediaData = NonNullable<Result['structuredContent']>;
type Reference = { job?: string; key?: string; file?: string; storageRoot?: string };

// A saved image can outlive its job. Use the same canonical matching rule as
// Load again, but never load the link-only URL or keep its signing parameters.
function savedImageRoot(url: URL, signed: string, key: string) {
  if (
    !/^https:\/\/(?:[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.)?[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/i.test(
      url.origin
    ) ||
    !signed.toLowerCase().startsWith(url.origin + '/') ||
    /[\u0000-\u001f\u007f\\#]/.test(signed) ||
    signed.slice(url.origin.length).split('?', 1)[0] !== url.pathname ||
    /%2f|%5c/i.test(url.pathname)
  )
    return undefined;
  try {
    return projectImageRoot(url, key);
  } catch {
    return undefined;
  }
}

function referenceFor(data?: MediaData): Reference | null {
  if (!data) return null;
  const id = data.job_id;
  const job = typeof id === 'string' && JOB.test(id) ? id : undefined;
  // Provider links can change when a job reaches storage. A stored path is stable,
  // but its signing parameters change on every renewal. Never retain those here.
  const signed = typeof data.signed_url === 'string' ? data.signed_url : null;
  const url = httpsUrl(signed);
  const file = url && !data.ephemeral ? url.origin + url.pathname : undefined;
  const raw = data.r2_key;
  const key = typeof raw === 'string' ? raw.trim().replace(/^r2:\/\//, '') : '';
  if (!key || key.length > 2048 || key.includes('[REDACTED') || /[\u0000-\u001f]|:\/\//.test(key))
    return job ? { job, file } : null;
  // The server also accepts a bare job UUID in the key field.
  if (JOB.test(key)) return { job: job ?? key, file };
  const storageRoot =
    !data.ephemeral && url && signed && (raw === key || raw === 'r2://' + key)
      ? savedImageRoot(url, signed, key)
      : undefined;
  return { job, key, file, storageRoot };
}

/** The host may deliver another request's answer. Check identity before assigning a media URL.
 * Private images omit the key and URL. The shared loader checks the job against image_access. */
function matches(requested: Reference, data: MediaData): boolean {
  const next = referenceFor(data);
  if (!next) return false;
  if (requested.storageRoot) {
    // A key-only signing response normally omits job_id. A conflicting job,
    // bucket or file is never a renewal, even if the rest of the reply fits.
    return (
      next.storageRoot === requested.storageRoot &&
      next.key === requested.key &&
      next.file === requested.file &&
      (data.job_id === undefined || data.job_id === requested.job) &&
      typeof data.expires_at === 'string' &&
      Date.parse(data.expires_at) > Date.now()
    );
  }
  if (requested.job && next.job !== requested.job) return false;
  if (requested.job && data.r2_key === null && data.signed_url === null) return true;
  if (requested.key && requested.key !== next.key) return false;
  if (requested.file && requested.file !== next.file) return false;
  if (!next.key) return !!requested.job;
  if (!next.file) return false;
  try {
    // The signer can put the bucket in the hostname or the first path segment.
    const path = decodeURIComponent(new URL(next.file).pathname);
    return path === '/' + next.key || path.replace(/^\/[a-z0-9.-]+\//i, '/') === '/' + next.key;
  } catch {
    return false;
  }
}

/** Why the server sent a link without a picture, in words that say what to do next. */
const REASONS: Record<string, string> = {
  storage_pending:
    'It is still being saved. Ask for it again in a minute, or use the link in the chat.',
};

/** The checked picture loader of the media preview, in this design and in plainer words. */
export function mountPicture(
  bridge: Bridge,
  root: HTMLElement
): View & {
  acceptGenerated(result: Result, requested: { job: string; key?: string }): boolean;
} {
  let reference: Reference | null = null;
  let disposed = false;
  let generation = 0;
  let focusOwner = 0;
  const image = h('img', {
    alt: 'Your picture',
    referrerpolicy: 'no-referrer',
  }) as HTMLImageElement;
  const status = h('p', { class: 'quiet', role: 'status', tabindex: '-1' });
  const again = h('button', { class: 'button' }, 'Load again') as HTMLButtonElement;
  const open = h('button', { class: 'button' }, 'Open full size') as HTMLButtonElement;
  const loader = mountMediaPreview(
    bridge,
    { image, status, expiry: h('p'), open, refresh: again },
    {
      loading: 'Loading your picture',
      loaded: '',
      failed: 'The picture could not be shown here. Load it again or open it full size.',
      expired: 'The link to this picture ran out. Load it again.',
      expiredShown: 'The link to this picture ran out. Load it again to open it full size.',
      renewing: 'Loading your picture',
      renewFailed: 'The picture could not be loaded. Try again in a moment.',
      openFailed: 'The picture could not be opened from here.',
      openBelow: '',
      notShown: 'This picture can’t be shown here. Its link is in the chat.',
      unavailable: 'This picture can’t be shown here. Ask for it again in the chat.',
    }
  );

  // A native disabled button loses focus. Keep it on the live status until the
  // action completes, unless the person moved elsewhere or the host changed cards.
  function parkFocus(button: HTMLButtonElement) {
    const started = generation;
    const owner = ++focusOwner;
    if (document.activeElement !== button) return () => {};
    status.focus({ preventScroll: true });
    return () => {
      if (
        owner === focusOwner &&
        !disposed &&
        started === generation &&
        document.activeElement === status &&
        document.hasFocus()
      ) {
        button.focus();
      }
    };
  }

  // Wrap the loader's own action so exactly one renewal runs, with its usual checks.
  async function reload() {
    const restore = parkFocus(again);
    await loader.refresh();
    restore();
  }
  again.removeEventListener('click', loader.refresh);
  again.addEventListener('click', reload);

  function write(kind: 'picture' | 'video') {
    const use = h(
      'button',
      { class: 'button main wide' },
      'Write a post with it'
    ) as HTMLButtonElement;
    // A storage key or signed link belongs to the preview, never to chat.
    const job = reference?.job ? ` (job ${reference.job})` : '';
    use.hidden = !reference;
    use.addEventListener('click', async () => {
      const started = generation;
      const restore = parkFocus(use);
      use.disabled = true;
      const answer = await say(
        bridge,
        `Draft a post for my brand using the ${kind} in this preview${job}. Show me the draft in chat only. ` +
          'Ask for my explicit approval before saving, spending credits, scheduling, publishing or making any other changes.'
      );
      if (disposed || started !== generation) return;
      status.textContent = answer?.text ?? '';
      use.disabled = false;
      restore();
    });
    return use;
  }
  function picture() {
    draw(
      root,
      [
        h('h1', {}, 'Your picture'),
        h('figure', { class: 'picture' }, image, icon('picture', 34)),
        status,
        h('div', { class: 'pair' }, again, open),
        write('picture'),
      ],
      null
    );
  }
  function video(url: URL) {
    const started = generation;
    status.textContent = '';
    const frame = h('figure', { class: 'picture' });
    const failed = () => {
      if (disposed || started !== generation) return;
      frame.replaceChildren(icon('film', 34));
      status.textContent = 'The video could not be played here. Its link is in the chat.';
    };
    frame.append(
      mediaElement(
        url,
        { platform: '', media_type: 'video' },
        { picture: '', video: 'Your video' },
        failed
      )
    );
    draw(root, [h('h1', {}, 'Your video'), frame, status, write('video')], null);
  }

  /** No empty frame and no dead buttons: say what is there, and offer the one useful step. */
  function words(title: string, text: string, action: HTMLElement | null, notice: Notice = null) {
    draw(
      root,
      [h('h1', {}, title), text !== '' && h('p', { class: 'quiet' }, text), action],
      notice
    );
  }
  /** The chat asked for a link only, so nothing is loaded until the person presses the button. */
  function offer(notice: Notice = null) {
    const show = h(
      'button',
      { class: 'button main wide', 'data-focus': 'show' },
      'Show it here'
    ) as HTMLButtonElement;
    show.addEventListener('click', () => void load(show));
    words('Your file is ready', 'Its link is in the chat.', reference && show, notice);
  }
  async function load(show: HTMLButtonElement) {
    if (disposed || !reference || show.getAttribute('aria-disabled') === 'true') return;
    const started = generation;
    // Stay in the tab order until the replacement view has a focus target.
    show.setAttribute('aria-disabled', 'true');
    show.textContent = 'Loading';
    const requested = reference;
    const source =
      requested.job && !requested.storageRoot
        ? { job_id: requested.job }
        : { r2_key: requested.key };
    let result: Result | null;
    try {
      result = (await bridge.callServerTool({
        name: 'get_media_url',
        arguments: { ...source, include_preview: true, response_format: 'json' },
      })) as Result;
    } catch {
      result = { isError: true };
    }
    if (disposed || started !== generation) return;
    const follow = document.activeElement === show && document.hasFocus();
    const data = result?.structuredContent;
    if (!result || result.isError || !data || !matches(requested, data) || !display(result, data)) {
      return offer({
        text: result?.isError
          ? errorText(result, 'It could not be loaded. Try again in a moment.')
          : 'This file could not be confirmed. Try again or use its link in the chat.',
        bad: true,
      });
    }
    if (follow) root.querySelector<HTMLButtonElement>('button:not(:disabled):not([hidden])')?.focus();
  }

  function display(result: Result, data: MediaData): boolean {
    const preview = data.preview as { status?: unknown; reason?: unknown } | undefined;
    if (preview?.status === 'available') {
      if (!loader.acceptResult(result)) return false;
      picture();
      return true;
    }
    if (preview?.status !== 'unavailable' || preview.reason !== 'unsupported_source') return false;
    const url = httpsUrl(typeof data.signed_url === 'string' ? data.signed_url : null);
    if (!url || !VIDEO.test(url.pathname)) return false;
    if (
      data.expires_at !== undefined &&
      !(typeof data.expires_at === 'string' && Date.parse(data.expires_at) > Date.now())
    )
      return false;
    video(url);
    return true;
  }

  function accept(result: Result) {
    if (disposed) return;
    generation += 1;
    const data = result?.isError ? undefined : result?.structuredContent;
    reference = referenceFor(data);
    const preview = data?.preview as { status?: unknown; reason?: unknown } | undefined;
    // A new link or video cancels any image still loading for an earlier answer.
    if (preview?.status !== 'available') loader.acceptResult({ isError: true });
    if (data && display(result, data)) return;
    if (!data)
      return words('Your picture', '', null, {
        text: errorText(
          result ?? {},
          'This picture can’t be shown here. Ask for it again in the chat.'
        ),
        bad: true,
      });
    if (preview?.status === 'not_requested') return offer();
    const why = REASONS[String(preview?.reason)];
    words(
      why ? 'Almost ready' : 'Your file is ready',
      why ?? 'It can’t be shown here. Its link is in the chat.',
      null
    );
  }
  return {
    accept,
    // Unlike a standalone media call, a generated asset has no visible link in chat.
    // Show a checked preview or let the caller retain its own retry action.
    acceptGenerated(result, requested) {
      const data = result.structuredContent;
      if (disposed || result.isError || !data || data.ephemeral || !matches(requested, data))
        return false;
      reference = referenceFor(data);
      generation++;
      return display(result, data);
    },
    dispose() {
      disposed = true;
      again.removeEventListener('click', reload);
      loader.dispose();
      root.replaceChildren();
    },
  };
}
