import {
  applyHostContext,
  createHostBridge,
  PREFILL_FAILED,
  PREFILL_NOTICE,
  PREFILL_PENDING,
  type AppLike,
  type HostBridge,
} from '../../shared/host-bridge';

export interface PreviewBridge {
  callServerTool(request: { name: string; arguments: Record<string, unknown> }): Promise<unknown>;
  openLink(request: { url: string }): Promise<unknown>;
  /** Hand a request to chat (sent or left in the composer, by host). False when no route. */
  prefillChat?(text: string): Promise<boolean>;
}
export interface PreviewElements {
  original?: HTMLInputElement;
  image: HTMLImageElement;
  status: HTMLElement;
  expiry: HTMLElement;
  open: HTMLButtonElement;
  refresh: HTMLButtonElement;
  /** Optional: drafts a caption-review request into chat. */
  review?: HTMLButtonElement;
  dimensions?: HTMLElement;
  request?: HTMLElement;
  handoff?: HTMLButtonElement;
  cancel?: HTMLButtonElement;
  /** Optional: feedback for the review button. */
  note?: HTMLElement;
  /** Optional: plain link shown when the host cannot open the image for the view. */
  link?: HTMLAnchorElement;
}

/** A request for the assistant: it must show its findings and wait for confirmation. */
export function reviewPrompt(reference: { jobId?: string; key: string }): string {
  // The storage key is an access reference, never content for a chat message.
  const label = reference.jobId ? ` (job ${reference.jobId})` : ' in this preview';
  return (
    `Review the image${label} together with its caption. If either is missing, ask me for it. ` +
    'Check brand fit and quality and show me the result first, then wait for my explicit ' +
    'confirmation before you save, spend credits or schedule anything.'
  );
}
interface Access {
  url: string;
  key: string;
  jobId?: string;
  storageRoot?: string;
  expiresAt: number;
}

const MAX_SEEN_DELIVERIES = 64;

function deliveryKey(access: Access): string {
  return [
    access.url,
    access.key,
    access.jobId ?? '',
    String(access.expiresAt),
    access.storageRoot ?? '',
  ].join('\0');
}

function fileIdentity(asset: Pick<Access, 'key' | 'jobId' | 'storageRoot'>): string {
  if (asset.storageRoot) return `file:${asset.storageRoot}\0${asset.key}`;
  if (asset.jobId) return `job:${asset.jobId}`;
  return `key:${asset.key}`;
}

// Completed jobs may be pruned while the project file remains. Use only a
// key supplied by the tool that also matches the path of this exact image.
// The signer rechecks ownership and project access on every renewal.
export function projectImageRoot(url: URL, key: string): string | undefined {
  if (
    !/^org_[\w-]+\/user_[\w-]+\/project_[\w-]+\/images\/(?:\d{4}-\d\d-\d\d\/)?[\w.+-]+\.(?:png|jpe?g|webp|gif)$/i.test(
      key
    )
  )
    return undefined;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    throw new Error('unavailable');
  }
  if (/(?:^|\/)\.\.(?:\/|$)/.test(path)) throw new Error('unavailable');
  if (path === '/' + key) return url.origin;
  // The signer supports a bucket in the hostname or as the first path segment
  // (including dotted bucket names without consecutive dots).
  const bucket = path.match(/^\/([a-z0-9](?:[a-z0-9.-]{0,61}[a-z0-9])?)\//i)?.[1];
  if (bucket && !bucket.includes('..') && path === '/' + bucket + '/' + key)
    return url.origin + '/' + bucket;
  throw new Error('unavailable');
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('unavailable');
  return value as Record<string, unknown>;
}
function unavailableMessage(preview: Record<string, unknown>): string {
  if (preview.status === 'not_requested')
    return 'Link only. Ask to preview this image in chat to load it here.';
  if (preview.status === 'unavailable') {
    switch (preview.reason) {
      case 'unconfigured':
        return 'Image previews are not configured. Use the image link in chat.';
      case 'disabled':
        return 'Image previews are turned off. Use the image link in chat.';
      case 'unsupported_source':
        return 'Choose a supported stored image (PNG, JPEG, WebP or GIF).';
      case 'storage_pending':
        return 'This image is still being stored. Check its status in chat later.';
    }
  }
  return 'Image preview unavailable. No image was loaded.';
}
// Apps SDK hosts can supply component metadata separately. Never join a
// previous widget's metadata to a new tool call or to a failed response.
function imageMetadata(response: Record<string, unknown>) {
  let meta: Record<string, unknown>;
  if (response._meta !== undefined) {
    meta = object(response._meta);
  } else {
    const host = object((globalThis as { openai?: unknown }).openai);
    if (!host.toolOutput || host.toolOutput !== response.structuredContent) return {};
    meta = object(host.toolResponseMetadata);
  }
  if (meta.status === 'failed' || meta.status === 'error') return {};
  const envelopes = [meta.mcp_tool_result, meta.call_tool_result]
    .filter(value => value != null)
    .map(object);
  if (envelopes.some(result => result.isError)) return {};
  const wrapped = envelopes.find(result => result._meta);
  return wrapped ? object(wrapped._meta) : meta;
}

function accessFromResult(result: unknown): Access | string {
  const response = object(result);
  if (response.isError) throw new Error('unavailable');
  const data = object(response.structuredContent);
  const preview = object(data.preview);
  // URL-only results must never start a media request, including on refresh.
  if (preview.status !== 'available') return unavailableMessage(preview);
  if (
    data.r2_key === null &&
    data.signed_url === null &&
    typeof data.job_id === 'string' &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(data.job_id) &&
    typeof data.expires_at === 'string' &&
    Number.isFinite(Date.parse(data.expires_at))
  ) {
    const access = object(imageMetadata(response).image_access);
    if (
      access.job_id !== data.job_id ||
      typeof access.url !== 'string' ||
      !/^https:\/\/mcp\.socialneuron\.com\/preview\/image\?token=[a-f0-9]{48}$/.test(access.url)
    )
      throw new Error('unavailable');
    return {
      url: access.url,
      key: 'job:' + data.job_id,
      jobId: data.job_id,
      expiresAt: Date.parse(data.expires_at),
    };
  }
  if (
    typeof data.signed_url !== 'string' ||
    typeof data.r2_key !== 'string' ||
    !data.r2_key ||
    data.r2_key.length > 2048 ||
    /[\u0000-\u001f]/.test(data.r2_key) ||
    typeof data.expires_at !== 'string'
  )
    throw new Error('unavailable');
  if (/[\u0000-\u001f\u007f\\]/.test(data.signed_url)) throw new Error('unavailable');
  const url = new URL(data.signed_url);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !/^(?:[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.)?[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/i.test(
      url.hostname
    )
  ) {
    throw new Error('unavailable');
  }
  if (!data.signed_url.toLowerCase().startsWith(url.origin + '/')) throw new Error('unavailable');
  const rawPath = data.signed_url.slice(url.origin.length).split(/[?#]/, 1)[0];
  if (/(?:^|\/)(?:\.|%2e){2}(?:\/|$)|%2f|%5c/i.test(rawPath) || url.pathname !== rawPath)
    throw new Error('unavailable');
  const expiresAt = Date.parse(data.expires_at);
  if (!Number.isFinite(expiresAt)) throw new Error('unavailable');
  const jobId =
    typeof data.job_id === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.job_id)
      ? data.job_id
      : undefined;
  const key = data.r2_key.replace(/^r2:\/\//, '');
  if (!key) throw new Error('unavailable');
  return { url: url.href, key, jobId, expiresAt, storageRoot: projectImageRoot(url, key) };
}

function isTransientToolError(response: unknown): boolean {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return false;
  const record = response as Record<string, unknown>;
  if (!record.isError) return false;
  const content = Array.isArray(record.content) ? record.content : [];
  const text = content
    .map(part =>
      part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : ''
    )
    .join('\n');
  if (!text) return false;
  if (
    /\b(?:401|403|404)\b|forbidden|access denied|permission_denied|not authenticated|not found|revoked|do not (?:automatically )?retry/i.test(
      text
    )
  ) {
    return false;
  }
  return /timed out|\btimeout\b|network request failed|please retry|\bHTTP 429\b|rate limit|too many requests|\bHTTP 5\d\d\b|temporarily unavailable|service unavailable/i.test(
    text
  );
}

/** What the view says. The Studio view passes its own, plainer words. */
export const PREVIEW_WORDS = {
  loading: 'Loading image…',
  loaded: 'Image ready.',
  failed: 'The image could not load here. Get a new link or open it separately.',
  expired: 'The link expired. Get a new link to view the image.',
  expiredShown: 'Image remains visible. Only the link expired.',
  renewing: 'Refreshing image access…',
  renewFailed: 'Image access is unavailable. Get a new link to try again.',
  openBelow: 'This host cannot open links here. Use the link below.',
  openFailed: 'The host could not open the image link.',
  notShown: 'Image preview was not requested or is unavailable. No image was loaded.',
  unavailable: 'Image preview unavailable. No image was loaded.',
};

/** Only the iframe image element reads media; the bridge renews access metadata. */
export function mountMediaPreview(
  bridge: PreviewBridge,
  elements: PreviewElements,
  words: typeof PREVIEW_WORDS = PREVIEW_WORDS
) {
  let current: Access | null = null;
  const activeIdentities = new Set<string>();
  let activeRefused = false;
  const seenDeliveries = new Set<string>();
  let retry: Pick<Access, 'key' | 'jobId' | 'storageRoot'> | null = null;

  function rememberDelivery(access: Access) {
    const id = deliveryKey(access);
    seenDeliveries.delete(id);
    seenDeliveries.add(id);
    while (seenDeliveries.size > MAX_SEEN_DELIVERIES) {
      const oldest = seenDeliveries.values().next().value;
      if (oldest === undefined) break;
      seenDeliveries.delete(oldest);
    }
  }
  let generation = 0;
  let imageGeneration = 0;
  let reviewGeneration = 0;
  let disposed = false;
  let busy = false;
  let retried = false;
  let decoded = false;
  let reviewing = false;
  let handoffState: 'idle' | 'pending' | 'accepted' | 'uncertain' = 'idle';
  let handoffTimer: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancelReview() {
    clearTimeout(handoffTimer);
    handoffTimer = undefined;
    reviewGeneration += 1;
    handoffState = 'idle';
    hideRequest();
    if (elements.note) elements.note.textContent = '';
  }

  function clearImage(resetCrop = true) {
    decoded = false;
    if (resetCrop && elements.original) elements.original.checked = true;
    if (elements.dimensions) elements.dimensions.textContent = '';
    hideRequest();
    imageGeneration += 1;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    elements.image.onload = null;
    elements.image.onerror = null;
    elements.image.removeAttribute('src');
    elements.image.hidden = true;
    hideLink();
  }
  function hideLink() {
    if (!elements.link) return;
    elements.link.hidden = true;
    elements.link.removeAttribute('href');
  }
  function hideRequest() {
    reviewing = false;
    if (elements.request) {
      elements.request.hidden = true;
      elements.request.textContent = '';
    }
    if (elements.cancel) elements.cancel.hidden = true;
    if (elements.handoff) elements.handoff.hidden = true;
    if (elements.review) elements.review.hidden = false;
  }
  function controls() {
    elements.refresh.disabled = disposed || busy || (!current && !retry);
    elements.open.disabled = disposed || busy || !current || current.expiresAt <= Date.now();
    if (elements.open.disabled) elements.open.title = '';
    const locked = disposed || busy || !current || !decoded || handoffState !== 'idle';
    if (elements.review) elements.review.disabled = locked || reviewing;
    if (elements.handoff) elements.handoff.disabled = locked || !reviewing;
    if (elements.cancel) elements.cancel.disabled = locked || !reviewing;
    if (handoffState === 'pending') elements.refresh.disabled = true;
  }
  function failed(message: string, resetCrop = true) {
    clearImage(resetCrop);
    cancelReview();
    elements.status.textContent = message;
    controls();
  }
  function retryOrStop(message: string) {
    const willRetry = !retried && !!current && !current.key.startsWith('job:') && !busy;
    failed(message, !(willRetry && current?.storageRoot));
    if (willRetry && current) {
      retried = true;
      void renew(false);
    }
  }
  function expireLink() {
    hideLink();
    elements.status.textContent = decoded ? words.expiredShown : words.expired;
    if (decoded) elements.expiry.textContent = 'Link expiry leaves your saved image unchanged.';
    controls();
  }
  function display(access: Access, preserveCrop = false, fromRenewal = false) {
    const nextFile = fileIdentity(access);
    if (!fromRenewal && !activeIdentities.has(nextFile)) {
      activeIdentities.clear();
      activeRefused = false;
      seenDeliveries.clear();
    }
    activeIdentities.add(nextFile);
    clearImage(!preserveCrop);
    current = access;
    rememberDelivery(access);
    if (access.expiresAt > Date.now()) activeRefused = false;
    retry = null;
    controls();
    elements.expiry.textContent = 'Link expiry does not delete the stored image.';
    if (access.expiresAt <= Date.now()) {
      retryOrStop(words.expired);
      return;
    }
    elements.open.title =
      'Link valid until ' +
      new Date(access.expiresAt).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        timeZoneName: 'short',
      });
    const version = generation;
    const imageVersion = imageGeneration;
    const imageUrl = access.url;
    elements.status.textContent = words.loading;
    elements.image.onload = () => {
      if (
        disposed ||
        version !== generation ||
        imageVersion !== imageGeneration ||
        current?.url !== imageUrl
      )
        return;
      if (elements.image.naturalWidth <= 0 || elements.image.naturalHeight <= 0) {
        retryOrStop(words.failed);
        return;
      }
      elements.image.hidden = false;
      decoded = true;
      if (elements.dimensions)
        elements.dimensions.textContent = `${elements.image.naturalWidth} × ${elements.image.naturalHeight}`;
      controls();
      elements.status.textContent = words.loaded;
      elements.expiry.textContent = 'Stored in Social Neuron. The preview link is temporary.';
    };
    elements.image.onerror = () => {
      if (
        disposed ||
        version !== generation ||
        imageVersion !== imageGeneration ||
        current?.url !== imageUrl
      )
        return;
      retryOrStop(words.failed);
    };
    timer = setTimeout(
      () => {
        if (disposed || version !== generation || imageVersion !== imageGeneration) return;
        if (decoded) return expireLink();
        retryOrStop(words.expired);
      },
      Math.min(access.expiresAt - Date.now(), 2_147_483_647)
    );
    // Assign only after consent, URL validation and event handlers are in place.
    elements.image.src = imageUrl;
  }
  async function renew(manual: boolean) {
    const asset = current ?? retry;
    if (disposed || busy || !asset || handoffState === 'pending') return;
    if (manual) retried = false;
    const reference =
      asset.jobId && !asset.storageRoot ? { job_id: asset.jobId } : { r2_key: asset.key };
    const version = generation;
    busy = true;
    clearImage(!asset.storageRoot);
    cancelReview();
    elements.status.textContent = words.renewing;
    controls();
    function transientRenewFailure(target: Pick<Access, 'key' | 'jobId' | 'storageRoot'>) {
      // Keep only the original reference for a manual retry, never the old link.
      current = null;
      retry = { key: target.key, jobId: target.jobId, storageRoot: target.storageRoot };
      elements.expiry.textContent = '';
      busy = false;
      failed(words.renewFailed, !target.storageRoot);
    }
    let response: unknown;
    try {
      response = await bridge.callServerTool({
        name: 'get_media_url',
        arguments: { ...reference, include_preview: true, response_format: 'json' },
      });
    } catch {
      if (!disposed && version === generation) transientRenewFailure(asset);
      return;
    }
    if (disposed || version !== generation) return;
    if (isTransientToolError(response)) {
      transientRenewFailure(asset);
      return;
    }
    try {
      const next = accessFromResult(response);
      if (
        typeof next === 'string' ||
        (reference.job_id ? next.jobId !== reference.job_id : next.key !== reference.r2_key) ||
        (asset.storageRoot && next.storageRoot !== asset.storageRoot) ||
        next.expiresAt <= Date.now()
      ) {
        throw new Error('unavailable');
      }
      const sameStoredFile = Boolean(
        asset.storageRoot && next.storageRoot === asset.storageRoot && next.key === asset.key
      );
      busy = false;
      display(next, sameStoredFile, true);
    } catch {
      if (!disposed && version === generation) {
        // Explicit refusal or invalid/mismatched response retires retry permanently.
        activeIdentities.add(fileIdentity(asset));
        activeRefused = true;
        current = null;
        retry = null;
        elements.expiry.textContent = '';
        busy = false;
        failed(words.unavailable, true);
      }
    } finally {
      if (!disposed && version === generation) {
        busy = false;
        controls();
      }
    }
  }
  const refresh = () => renew(true);
  const open = async () => {
    if (disposed || busy || !current) return;
    if (current.expiresAt <= Date.now()) {
      expireLink();
      return;
    }
    const version = imageGeneration;
    try {
      await bridge.openLink({ url: current.url });
    } catch {
      if (!disposed && version === imageGeneration && current) {
        if (elements.link && current.expiresAt > Date.now()) {
          // The host has no link route: offer the same validated URL as a plain link.
          elements.link.href = current.url;
          elements.link.hidden = false;
          elements.status.textContent = words.openBelow;
        } else {
          elements.status.textContent = words.openFailed;
        }
      }
    }
  };
  const review = () => {
    if (
      disposed ||
      busy ||
      !decoded ||
      !current ||
      !elements.request ||
      !elements.handoff ||
      !elements.cancel ||
      handoffState !== 'idle' ||
      reviewing
    )
      return;
    reviewing = true;
    if (elements.note) elements.note.textContent = '';
    elements.request.textContent = reviewPrompt(current);
    elements.request.hidden = false;
    elements.handoff.hidden = false;
    elements.cancel.hidden = false;
    if (elements.review) elements.review.hidden = true;
    controls();
    elements.cancel.focus?.();
  };
  const cancel = () => {
    if (!reviewing || handoffState !== 'idle') return;
    hideRequest();
    controls();
    elements.review?.focus?.();
  };
  const handoff = async () => {
    if (
      disposed ||
      busy ||
      !decoded ||
      !current ||
      !reviewing ||
      !elements.note ||
      handoffState !== 'idle'
    )
      return;
    const text = reviewPrompt(current);
    if (elements.request?.textContent !== text) return;
    const version = generation;
    const reviewVersion = ++reviewGeneration;
    const note = elements.note;
    handoffState = 'pending';
    controls();
    note.textContent = PREFILL_PENDING;
    handoffTimer = setTimeout(() => {
      if (
        disposed ||
        version !== generation ||
        reviewVersion !== reviewGeneration ||
        handoffState !== 'pending'
      )
        return;
      handoffState = 'uncertain';
      hideRequest();
      controls();
      note.textContent = 'No confirmation from chat. Check the conversation before asking again.';
    }, 15000);
    let ok = false;
    try {
      ok = (await bridge.prefillChat?.(text)) === true;
    } catch {
      // The visible copy fallback is also used when the host rejects synchronously.
    }
    if (
      disposed ||
      version !== generation ||
      reviewVersion !== reviewGeneration ||
      handoffState !== 'pending'
    )
      return;
    clearTimeout(handoffTimer);
    handoffTimer = undefined;
    handoffState = ok ? 'accepted' : 'idle';
    hideRequest();
    controls();
    note.textContent = ok ? PREFILL_NOTICE : `${PREFILL_FAILED} ${text}`;
    (ok ? elements.open : elements.review)?.focus?.();
  };
  const onWake = () => {
    if (disposed || !current || current.expiresAt > Date.now()) return;
    if (wakeDoc && (wakeDoc as { visibilityState?: string }).visibilityState === 'hidden') return;
    if (decoded) {
      expireLink();
    } else if (!busy) {
      retryOrStop(words.expired);
    }
  };
  const wakeDoc = typeof document !== 'undefined' ? document : undefined;
  const wakeWin =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function'
      ? window
      : typeof globalThis.addEventListener === 'function'
        ? globalThis
        : undefined;
  wakeDoc?.addEventListener('visibilitychange', onWake);
  wakeWin?.addEventListener('focus', onWake);
  elements.refresh.addEventListener('click', refresh);
  elements.open.addEventListener('click', open);
  elements.review?.addEventListener('click', review);
  elements.handoff?.addEventListener('click', handoff);
  elements.cancel?.addEventListener('click', cancel);
  clearImage();
  controls();

  return {
    /** True when the result carried a usable image; false leaves the view explaining why not. */
    acceptResult(result: unknown): boolean {
      if (disposed) return false;
      let next: Access | string;
      try {
        next = accessFromResult(result);
      } catch {
        next = words.unavailable;
      }
      const nextFile = typeof next === 'string' ? null : fileIdentity(next);
      const sameAsset = nextFile !== null && activeIdentities.has(nextFile);
      // Ignore exact duplicate deliveries of the active asset (even after
      // renewal, transient failure, or refusal cleared `current`), while
      // allowing Studio to switch A -> B -> A cleanly.
      if (typeof next !== 'string' && sameAsset && seenDeliveries.has(deliveryKey(next)))
        return true;
      // A host can replay the same asset on both bridges. Keep a pending or
      // accepted handoff bound to that asset instead of offering a second send.
      const same = !!(
        typeof next !== 'string' &&
        current &&
        (current.key === next.key || (current.jobId && current.jobId === next.jobId))
      );
      if (typeof next !== 'string' && same && handoffState === 'pending') {
        if (sameAsset) rememberDelivery(next);
        return true;
      }
      // Never restart renewal with an expired link for the active refused
      // asset, even if this specific expired URL was not seen before.
      if (typeof next !== 'string' && sameAsset && activeRefused && next.expiresAt <= Date.now()) {
        rememberDelivery(next);
        return true;
      }
      // Never replace a renewed stored file (whether still valid or already
      // decoded and visible after expiry) with an older expired link for that file.
      if (
        typeof next !== 'string' &&
        current?.storageRoot &&
        sameAsset &&
        next.expiresAt <= Date.now() &&
        (current.expiresAt > Date.now() || decoded)
      ) {
        rememberDelivery(next);
        return true;
      }
      clearTimeout(handoffTimer);
      handoffTimer = undefined;
      generation += 1;
      busy = false;
      retried = false;
      current = null;
      retry = null;
      if (typeof next === 'string') {
        activeIdentities.clear();
        activeRefused = false;
        seenDeliveries.clear();
      } else {
        if (!sameAsset) {
          activeIdentities.clear();
          activeRefused = false;
          seenDeliveries.clear();
        }
        activeIdentities.add(nextFile!);
        rememberDelivery(next);
        if (next.expiresAt > Date.now()) activeRefused = false;
      }
      clearImage();
      if (!same || typeof next === 'string') {
        cancelReview();
      } else if (elements.note && handoffState === 'idle') {
        elements.note.textContent = '';
      }
      elements.expiry.textContent = '';
      try {
        if (typeof next === 'string') {
          elements.status.textContent = next;
          controls();
          return false;
        }
        display(next);
        return true;
      } catch {
        failed(words.unavailable);
        return false;
      }
    },
    refresh,
    dispose() {
      disposed = true;
      clearTimeout(handoffTimer);
      generation += 1;
      busy = false;
      current = null;
      activeIdentities.clear();
      activeRefused = false;
      seenDeliveries.clear();
      retry = null;
      clearImage();
      cancelReview();
      wakeDoc?.removeEventListener('visibilitychange', onWake);
      wakeWin?.removeEventListener('focus', onWake);
      elements.refresh.removeEventListener('click', refresh);
      elements.open.removeEventListener('click', open);
      elements.review?.removeEventListener('click', review);
      elements.handoff?.removeEventListener('click', handoff);
      elements.cancel?.removeEventListener('click', cancel);
      controls();
    },
  };
}

export const NO_IMAGE_MESSAGE =
  'No image arrived from the host. Use the image link in chat, or ask to preview it again.';

/**
 * Wire the preview to its host. The controller is mounted BEFORE the bridge exists, so a
 * payload the host already holds (`window.openai.toolOutput`) can never reach a missing
 * controller. A result with no usable image is reported back as refused, so the bridge
 * keeps waiting for a real one.
 */
export function connectMediaPreview(
  app: AppLike,
  elements: PreviewElements
): { host: HostBridge; controller: ReturnType<typeof mountMediaPreview>; dispose(): void } {
  let host: HostBridge | undefined;
  let received = false;
  const unavailable = () => Promise.reject(new Error('host_unavailable'));
  const controller = mountMediaPreview(
    {
      callServerTool: request =>
        host ? host.callTool(request.name, request.arguments) : unavailable(),
      async openLink({ url }) {
        // A refused or missing link route must surface, so the view can offer a plain link.
        if (!host || !(await host.openLink(url))) throw new Error('open_link_unavailable');
      },
      prefillChat: text => (host ? host.prefillChat(text) : Promise.resolve(false)),
    },
    elements
  );
  host = createHostBridge(app, {
    onResult(result) {
      // Any result, usable or not, already put its own message in the status line.
      received = true;
      return controller.acceptResult(result);
    },
    // Theme and safe-area insets come from the host, not only from the system preference.
    onHostContext: context => applyHostContext(context, 16),
    onTimeout() {
      if (!received) elements.status.textContent = NO_IMAGE_MESSAGE;
    },
    onTeardown: () => controller.dispose(),
  });
  const bridge = host;
  return {
    host: bridge,
    controller,
    dispose() {
      controller.dispose();
      bridge.dispose();
    },
  };
}
