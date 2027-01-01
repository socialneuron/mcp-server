import { h } from '../../post-review/src/post.js';
import { mountPicture } from './picture.js';
import { draw, type Bridge, type Result, type View } from './ui.js';

type Kind = 'image' | 'video';
type Stage = 'creating' | 'queued' | 'saving' | 'ready' | 'failed' | 'cancelled';
type Fields = Record<string, unknown>;
const MAX_CHECKS = 8;
const INTERVAL = 12_000;
const TIMEOUT = 25_000;

function object(value: unknown): Fields | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
}
// The JSON text reply wraps the payload in data. Native hosts can return it directly.
function statusFields(answer: Result | undefined, job: string) {
  if (!answer || answer.isError) return;
  let payload = object(answer.structuredContent);
  if (!payload) {
    const part = answer.content?.find(c => c.type === 'text' && c.text);
    if (!part?.text) return;
    try {
      payload = object(JSON.parse(part.text));
    } catch {
      return;
    }
  }
  const row = object(payload?.data) ?? payload;
  if (
    !row ||
    row.job_id !== job ||
    (row.id !== undefined && row.id !== job) ||
    (row.jobId !== undefined && row.jobId !== job) ||
    payload?.error
  )
    return;
  return row;
}

function storedKey(row: Fields) {
  const key = typeof row.r2_key === 'string' ? row.r2_key.replace(/^r2:\/\//, '') : '';
  return key &&
    key.length <= 2048 &&
    key.trim() === key &&
    !/[\u0000-\u001f\u007f]/.test(key) &&
    !key.includes('://') &&
    !key.includes('[REDACTED')
    ? key
    : undefined;
}

function stageFor(row: Fields): Stage | undefined {
  switch (row.status) {
    case 'queued':
    case 'pending':
      return 'queued';
    case 'processing':
      return 'creating';
    case 'completed':
      if (row.rehost_pending === true) return 'saving';
      if (storedKey(row) || (row.r2_key === null && row.media_access === 'job_id_only'))
        return 'ready';
      break;
    case 'failed':
      return 'failed';
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
  }
  return;
}

function receipt(row: Fields) {
  const format = (amount: unknown, label: string) =>
    typeof amount === 'number' && Number.isFinite(amount) && amount > 0
      ? amount.toLocaleString() + ' credit' + (amount === 1 ? '' : 's') + ' ' + label
      : '';
  return [format(row.credits_charged, 'charged'), format(row.credits_refunded, 'refunded')]
    .filter(Boolean)
    .join(' · ');
}

// One wave of dots per column. Animate the columns, never the layout or the status text.
function wave() {
  const art = h('div', { class: 'generation-art', 'aria-hidden': 'true' });
  for (let x = 0; x < 37; x++) {
    const u = x / 36;
    const a = Math.sin((2.1 * u - 0.26) * Math.PI);
    const column = h('span');
    column.style.setProperty('--lift', String(Math.round(a * 15)) + 'px');
    column.style.setProperty('--delay', -(3.3 - u * 2.4) + 's');
    column.style.setProperty('--spread', (1 + 0.32 * Math.cos(3 * Math.PI * u)).toFixed(3));
    for (let j = -4; j <= 4; j++) column.append(h('i'));
    art.append(column);
  }
  return art;
}

/** A card for an already accepted job. The only actions are a status read
 * and a user-initiated preview. A failed read must never recreate the asset. */
export function mountGeneration(bridge: Bridge, root: HTMLElement): View {
  let job = '',
    kind: Kind = 'image',
    stage: Stage = 'creating',
    billed = '',
    problem = '';
  let key: string | undefined;
  let progress: number | undefined;
  let polls = 0,
    paused = false,
    disposed = false,
    busy = false,
    epoch = 0;
  let next: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  let picture: View | undefined;
  const art = wave();
  const active = () => stage === 'creating' || stage === 'queued' || stage === 'saving';
  function stopClock() {
    clearTimeout(next);
    next = undefined;
  }
  function schedule() {
    stopClock();
    if (!job || disposed || paused || busy || document.hidden || !active() || picture) return;
    next = setTimeout(() => {
      if (!document.hidden) void request(true);
    }, INTERVAL);
  }
  function render() {
    if (disposed || picture) return;
    const tracking = active();
    const ready = stage === 'ready';
    const heading = {
      creating: 'Creating your ' + kind,
      queued: 'Your ' + kind + ' is queued',
      saving: 'Saving your ' + kind,
      ready: 'Your ' + kind + ' is ready',
      failed: 'Generation failed',
      cancelled: 'Generation cancelled',
    }[stage];
    const description = tracking
      ? paused
        ? 'Automatic checks paused. Check this job at any time.'
        : stage === 'saving'
          ? 'The preview will be available once the file is saved.'
          : 'This updates automatically. You can keep chatting.'
      : ready
        ? 'Preview it here before deciding what to do next.'
        : 'Check your credit history before requesting another generation.';
    const button = h(
      'button',
      {
        class: 'button main wide',
        'data-focus': 'check',
        'aria-disabled': busy ? 'true' : undefined,
        onclick: () => void request(false),
      },
      busy ? (ready ? 'Loading preview' : 'Checking…') : ready ? 'Preview ' + kind : 'Check status'
    );
    const pause = h(
      'button',
      {
        class: 'button',
        'data-focus': 'pause',
        onclick: () => {
          paused = !paused;
          if (!paused) {
            polls = 0;
            problem = '';
          }
          render();
          schedule();
        },
      },
      paused ? 'Resume updates' : 'Pause updates'
    );
    art.classList.toggle('still', paused);
    const shown = tracking && progress !== undefined;
    draw(
      root,
      [
        tracking && art,
        h(
          'div',
          { class: 'between' },
          h('h1', { tabindex: '-1', 'data-focus': 'state' }, heading),
          shown && h('strong', {}, String(progress) + '%')
        ),
        shown &&
          h('progress', {
            class: 'generation-meter',
            max: 100,
            value: progress,
            'aria-label': 'Generation progress',
          }),
        billed !== '' && h('p', { class: 'state' }, billed),
        h('p', { class: 'quiet' }, description),
        tracking ? h('div', { class: 'generation-actions' }, button, pause) : ready && button,
      ],
      problem
        ? { text: problem, bad: true }
        : {
            text: [heading, billed, tracking && paused ? 'Automatic checks paused' : '']
              .filter(Boolean)
              .join('. '),
            announceOnly: true,
          },
      !tracking && root.contains(document.activeElement) ? (ready ? 'check' : 'state') : undefined
    );
  }

  // Keep a visible recovery path on slow or silent hosts. No concurrent polls or automatic retry on error.
  async function request(automatic: boolean) {
    if (disposed || picture || busy || !job || (!active() && stage !== 'ready')) return;
    stopClock();
    if (automatic) polls++;
    const preview = stage === 'ready';
    const version = epoch;
    busy = true;
    problem = '';
    if (!automatic) render();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<undefined>(resolve => {
      abort = () => resolve(undefined);
      timeout = setTimeout(abort, TIMEOUT);
    });
    let reply: Result | undefined;
    try {
      const ask = bridge.callServerTool({
        name: preview ? 'get_media_url' : 'check_status',
        arguments: {
          job_id: job,
          response_format: 'json',
          ...(preview ? { include_preview: true } : {}),
        },
      });
      reply = (await Promise.race([ask, limit])) as Result | undefined;
    } catch {
      // Never render raw provider messages, identifiers or access links in the card.
    } finally {
      clearTimeout(timeout);
    }
    if (disposed || epoch !== version) return;
    abort = undefined;
    busy = false;
    if (preview) {
      const data = reply?.structuredContent;
      const status = object(data?.preview);
      const file = typeof data?.signed_url === 'string' ? data.signed_url.split('?', 1)[0] : '';
      const fits =
        kind === 'image'
          ? status?.status === 'available'
          : status?.status === 'unavailable' &&
            status.reason === 'unsupported_source' &&
            /\.(mp4|mov|m4v|webm)$/i.test(file);
      if (
        reply &&
        !reply.isError &&
        data?.job_id === job &&
        fits &&
        typeof data?.expires_at === 'string' &&
        Date.parse(data.expires_at) > Date.now()
      ) {
        const follow = document.hasFocus() && root.contains(document.activeElement);
        const candidate = mountPicture(bridge, root);
        // A private completion has no key. The preview must still match the job,
        // and the image loader validates its private access metadata independently.
        if (candidate.acceptGenerated(reply, { job, key })) {
          picture = candidate;
          if (follow) root.querySelector<HTMLElement>('button:not(:disabled):not([hidden])')?.focus();
          return;
        }
        candidate.dispose();
      }
      problem =
        'We couldn’t open this preview. Try the preview again or ask for the saved file in chat.';
    } else {
      const row = statusFields(reply, job);
      const state = row && stageFor(row);
      if (!row || !state) {
        problem =
          'We couldn’t confirm the latest status. Check this job again before starting another.';
        paused = true;
        progress = undefined;
      } else {
        stage = state;
        key = storedKey(row);
        billed = receipt(row);
        progress =
          stage === 'creating' &&
          typeof row.progress === 'number' &&
          row.progress >= 0 &&
          row.progress <= 100
            ? row.progress
            : undefined;
        if (polls >= MAX_CHECKS) paused = true;
      }
    }
    render();
    schedule();
  }
  function reset() {
    epoch++;
    abort?.();
    abort = undefined;
    stopClock();
    picture?.dispose();
    picture = undefined;
    job = '';
    polls = 0;
    stage = 'creating';
    paused = busy = false;
    problem = billed = '';
    progress = undefined;
    key = undefined;
  }
  document.addEventListener('visibilitychange', schedule);
  return {
    accept(result) {
      if (disposed) return;
      const data = result?.isError ? undefined : object(result?.structuredContent?.generation);
      const id = data?.job_id;
      if (
        !data ||
        typeof id !== 'string' ||
        !/^[a-zA-Z0-9_.:-]{1,160}$/.test(id) ||
        (data.kind !== 'image' && data.kind !== 'video')
      ) {
        reset();
        draw(root, [], {
          text: 'Check the original request in chat before starting another generation.',
          bad: true,
        });
        return;
      }
      if (job === id && kind === data.kind) return;
      reset();
      job = id;
      kind = data.kind;
      render();
      schedule();
    },
    dispose() {
      disposed = true;
      reset();
      document.removeEventListener('visibilitychange', schedule);
      root.replaceChildren();
    },
  };
}
