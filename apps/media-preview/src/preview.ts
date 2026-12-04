export interface PreviewBridge {
  callServerTool(request: { name: string; arguments: Record<string, unknown> }): Promise<unknown>;
  openLink(request: { url: string }): Promise<unknown>;
}
export interface PreviewElements {
  image: HTMLImageElement;
  status: HTMLElement;
  expiry: HTMLElement;
  open: HTMLButtonElement;
  refresh: HTMLButtonElement;
}
interface Access {
  url: string;
  key: string;
  jobId?: string;
  expiresAt: number;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('unavailable');
  return value as Record<string, unknown>;
}
function accessFromResult(result: unknown): Access | null {
  const response = object(result);
  if (response.isError) throw new Error('unavailable');
  const data = object(response.structuredContent);
  const preview = object(data.preview);
  // URL-only results must never start a media request, including on refresh.
  if (preview.status !== 'available') return null;
  if (
    typeof data.signed_url !== 'string' ||
    typeof data.r2_key !== 'string' ||
    !data.r2_key ||
    data.r2_key.length > 2048 ||
    /[\u0000-\u001f]/.test(data.r2_key) ||
    typeof data.expires_at !== 'string'
  )
    throw new Error('unavailable');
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
  const expiresAt = Date.parse(data.expires_at);
  if (!Number.isFinite(expiresAt)) throw new Error('unavailable');
  const jobId =
    typeof data.job_id === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.job_id)
      ? data.job_id
      : undefined;
  return { url: url.href, key: data.r2_key, jobId, expiresAt };
}

/** Only the iframe image element reads media; the bridge renews access metadata. */
export function mountMediaPreview(bridge: PreviewBridge, elements: PreviewElements) {
  let current: Access | null = null;
  let generation = 0;
  let imageGeneration = 0;
  let disposed = false;
  let busy = false;
  let retried = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function clearImage() {
    imageGeneration += 1;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    elements.image.onload = null;
    elements.image.onerror = null;
    elements.image.removeAttribute('src');
    elements.image.hidden = true;
  }
  function controls() {
    elements.refresh.disabled = disposed || busy || !current;
    elements.open.disabled = disposed || busy || !current || current.expiresAt <= Date.now();
  }
  function failed(message: string) {
    clearImage();
    elements.status.textContent = message;
    controls();
  }
  function retryOrStop(message: string) {
    failed(message);
    if (!retried && current && !busy) {
      retried = true;
      void renew(false);
    }
  }
  function display(access: Access) {
    clearImage();
    current = access;
    controls();
    elements.expiry.textContent =
      'Access expires ' +
      new Date(access.expiresAt).toLocaleString() +
      '. Link expiry does not delete the stored image.';
    if (access.expiresAt <= Date.now()) {
      retryOrStop('The access link expired. Choose Refresh access to try again.');
      return;
    }
    const version = generation;
    const imageVersion = imageGeneration;
    const imageUrl = access.url;
    let loaded = false;
    elements.status.textContent = 'Loading existing image…';
    elements.image.onload = () => {
      if (
        disposed ||
        version !== generation ||
        imageVersion !== imageGeneration ||
        current?.url !== imageUrl
      )
        return;
      if (elements.image.naturalWidth <= 0 || elements.image.naturalHeight <= 0) {
        retryOrStop('The image could not load here. Try Refresh access or Open existing image.');
        return;
      }
      elements.image.hidden = false;
      loaded = true;
      elements.status.textContent = 'Image loaded in this preview.';
    };
    elements.image.onerror = () => {
      if (
        disposed ||
        version !== generation ||
        imageVersion !== imageGeneration ||
        current?.url !== imageUrl
      )
        return;
      retryOrStop('The image could not load here. Try Refresh access or Open existing image.');
    };
    timer = setTimeout(
      () => {
        if (disposed || version !== generation || imageVersion !== imageGeneration) return;
        if (loaded) {
          elements.status.textContent =
            'Image remains visible. Its access link expired; refresh access to open it again.';
          controls();
          return;
        }
        retryOrStop('The access link expired. Choose Refresh access to try again.');
      },
      Math.min(access.expiresAt - Date.now(), 2_147_483_647)
    );
    // Assign only after consent, URL validation and event handlers are in place.
    elements.image.src = imageUrl;
  }
  async function renew(manual: boolean) {
    if (disposed || busy || !current) return;
    if (manual) retried = false;
    const reference = current.jobId ? { job_id: current.jobId } : { r2_key: current.key };
    const version = generation;
    busy = true;
    clearImage();
    elements.status.textContent = 'Refreshing image access…';
    controls();
    try {
      const response = await bridge.callServerTool({
        name: 'get_media_url',
        arguments: { ...reference, include_preview: true, response_format: 'json' },
      });
      if (disposed || version !== generation) return;
      const next = accessFromResult(response);
      if (
        !next ||
        (reference.job_id ? next.jobId !== reference.job_id : next.key !== reference.r2_key) ||
        next.expiresAt <= Date.now()
      )
        throw new Error('unavailable');
      busy = false;
      display(next);
    } catch {
      if (!disposed && version === generation) {
        failed('Image access is unavailable. Choose Refresh access to try again.');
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
      failed('The access link expired. Choose Refresh access to try again.');
      return;
    }
    const version = generation;
    try {
      await bridge.openLink({ url: current.url });
    } catch {
      if (!disposed && version === generation) {
        elements.status.textContent = 'The host could not open the image link.';
      }
    }
  };
  elements.refresh.addEventListener('click', refresh);
  elements.open.addEventListener('click', open);
  clearImage();
  controls();

  return {
    acceptResult(result: unknown) {
      if (disposed) return;
      generation += 1;
      busy = false;
      retried = false;
      current = null;
      clearImage();
      elements.expiry.textContent = '';
      try {
        const next = accessFromResult(result);
        if (!next) {
          elements.status.textContent =
            'Image preview was not requested or is unavailable. No image was loaded.';
          controls();
          return;
        }
        display(next);
      } catch {
        failed('Image preview is unavailable. Ask for a fresh existing-image link.');
      }
    },
    refresh,
    dispose() {
      disposed = true;
      generation += 1;
      busy = false;
      current = null;
      clearImage();
      elements.refresh.removeEventListener('click', refresh);
      elements.open.removeEventListener('click', open);
      controls();
    },
  };
}
