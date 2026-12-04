import { App } from '@modelcontextprotocol/ext-apps';
import { appSession, uploadAppFile, type AppSession, type UploadBridge } from './upload.js';

const app = new App({ name: 'Social Neuron uploads', version: '1.0.0' });
const allowedTypes: Record<AppSession['slots'][number]['kind'], readonly string[]> = {
  image: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
  video: ['video/mp4', 'video/quicktime', 'video/webm'],
  audio: ['audio/mpeg', 'audio/wav'],
};
let session: AppSession | null = null;
let busy = false;
let controller: AbortController | null = null;
let message = 'Waiting for an upload request…';
const files = new Map<number, { file: File; requestId: string }>();
const statuses = new Map<number, string>();
const root = document.getElementById('root')!;
const primary = document.getElementById('upload') as HTMLButtonElement;
const browser = document.getElementById('browser') as HTMLButtonElement;
const notice = document.getElementById('notice')!;
function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
function isOpen() {
  return session?.status === 'open' && Date.parse(session.expires_at) > Date.now();
}
function choose(index: number, file: File) {
  const slot = session?.slots[index];
  if (!slot || !isOpen() || busy || slot.status === 'ready') return;
  if (!file.size || file.size > slot.max_bytes || !allowedTypes[slot.kind].includes(file.type)) {
    message = 'That file does not match this slot’s type or size limit.';
    render();
    return;
  }
  files.set(index, { file, requestId: crypto.randomUUID() });
  statuses.delete(index);
  message = 'Files stay on your device until you choose Upload files.';
  render();
}
function render() {
  root.replaceChildren();
  notice.textContent = message;
  if (!session) {
    primary.disabled = true;
    browser.hidden = true;
    return;
  }
  const subtitle = document.getElementById('subtitle')!;
  const ready = session.slots.filter(s => s.status === 'ready').length;
  subtitle.textContent = ready + ' of ' + session.slots.length + ' files uploaded';
  if (session.status === 'completed')
    notice.textContent = 'Upload complete. Your assistant can use these files now.';
  else if (!isOpen())
    notice.textContent =
      'This upload session is no longer open. Ask your assistant for a new link.';
  const list = element('ol');
  for (const slot of session.slots) {
    const row = element('li');
    const title = element('label', slot.label);
    title.htmlFor = 'file-' + slot.index;
    const detail = element(
      'div',
      slot.kind + ' · up to ' + Math.round(slot.max_bytes / 1024 / 1024) + ' MiB'
    );
    detail.className = 'secondary';
    const picked = files.get(slot.index);
    const status = element(
      'div',
      statuses.get(slot.index) ??
        (slot.status === 'ready' ? 'Uploaded' : (picked?.file.name ?? 'No file selected'))
    );
    status.className = 'file-status';
    const input = element('input');
    input.type = 'file';
    input.id = 'file-' + slot.index;
    input.accept = allowedTypes[slot.kind].join(',');
    input.disabled = busy || !isOpen() || slot.status === 'ready';
    input.setAttribute('aria-describedby', input.id + '-status');
    status.id = input.id + '-status';
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (file) choose(slot.index, file);
    });
    row.append(title, detail, status);
    if (slot.status !== 'ready') row.append(input);
    list.append(row);
  }
  root.append(list);
  primary.disabled =
    busy ||
    !isOpen() ||
    ![...files.keys()].some(index => session?.slots[index]?.status !== 'ready');
  primary.textContent = busy ? 'Uploading…' : 'Upload files';
  browser.hidden = !session.upload_url;
}
root.addEventListener('dragover', event => {
  event.preventDefault();
});
root.addEventListener('drop', event => {
  event.preventDefault();
  if (!session || busy || !isOpen()) return;
  const incoming = Array.from(event.dataTransfer?.files ?? []);
  const open = session.slots.filter(s => s.status !== 'ready' && !files.has(s.index));
  if (incoming.length > open.length) {
    message = 'Too many files. Use one file for each empty slot.';
    render();
    return;
  }
  // Preserve drop order; never silently rearrange files to match MIME types.
  for (let i = 0; i < incoming.length; i++) {
    const slot = open[i],
      file = incoming[i];
    if (!file.size || file.size > slot.max_bytes || !allowedTypes[slot.kind].includes(file.type)) {
      message = 'Dropped files must match the slot order, types and size limits.';
      render();
      return;
    }
  }
  for (let i = 0; i < incoming.length; i++)
    files.set(open[i].index, { file: incoming[i], requestId: crypto.randomUUID() });
  message = 'Files selected in slot order. Choose Upload files to continue.';
  render();
});
primary.addEventListener('click', async () => {
  if (!session || busy || !isOpen()) return;
  const currentId = session.session_id;
  controller = new AbortController();
  const signal = controller.signal;
  busy = true;
  render();
  try {
    for (const [index, picked] of [...files.entries()].sort(([a], [b]) => a - b)) {
      if (signal.aborted || session.session_id !== currentId) break;
      const slot = session.slots[index];
      if (slot.status === 'ready') continue;
      const result = await uploadAppFile(
        app as UploadBridge,
        { session_id: currentId, project_id: session.project_id, slot_index: index },
        picked.file,
        slot.max_bytes,
        picked.requestId,
        (bytes, verifying) => {
          if (signal.aborted) return;
          statuses.set(
            index,
            verifying
              ? 'Verifying file…'
              : 'Uploading ' + Math.floor((bytes / picked.file.size) * 100) + '%'
          );
          render();
        },
        signal
      );
      if (signal.aborted || session.session_id !== currentId) break;
      session = { ...result, upload_url: session.upload_url };
      statuses.set(index, 'Uploaded');
      files.delete(index);
      render();
    }
    message =
      session.status === 'completed'
        ? 'Upload complete.'
        : 'Uploaded files are ready. Add the remaining files to finish.';
  } catch {
    if (!signal.aborted)
      message =
        'Upload stopped. Retry with the same selected files, or open the upload link in your browser.';
  } finally {
    if (controller?.signal === signal) {
      busy = false;
      controller = null;
      render();
    }
  }
});
browser.addEventListener('click', async () => {
  if (!session?.upload_url) return;
  const url = new URL(session.upload_url);
  if (
    url.origin !== 'https://socialneuron.com' ||
    url.pathname !== '/upload-session/' + session.session_id ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    return;
  try {
    await app.openLink({ url: url.href });
  } catch {
    message = 'Open the upload link from your assistant’s message.';
    render();
  }
});
app.ontoolresult = result => {
  try {
    if (result.isError) throw new Error('unavailable');
    const next = appSession(result.structuredContent);
    if (session?.session_id !== next.session_id) {
      controller?.abort();
      controller = null;
      busy = false;
      files.clear();
      statuses.clear();
    }
    session = next;
    message = 'Choose files for the slots below, or drop them here in order.';
    render();
  } catch {
    if (!busy) {
      message = 'Upload request unavailable. Ask your assistant for a new upload session.';
      render();
    }
  }
};
app.onteardown = async () => {
  controller?.abort();
  files.clear();
  statuses.clear();
  return {};
};
window.addEventListener('pagehide', () => controller?.abort());
render();
app.connect().catch(() => {
  message = 'The upload view could not connect. Open the browser upload link from your assistant.';
  render();
});
