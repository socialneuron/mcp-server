export interface UploadBridge {
  callServerTool(
    input: { name: string; arguments: Record<string, unknown> },
    options?: { signal?: AbortSignal }
  ): Promise<{ isError?: boolean; structuredContent?: unknown }>;
}
export interface UploadReference {
  session_id: string;
  project_id: string;
  slot_index: number;
}
export interface AppSlot {
  index: number;
  label: string;
  kind: 'image' | 'video' | 'audio';
  max_bytes: number;
  status: string;
  r2_key?: string;
}
export interface AppSession {
  session_id: string;
  project_id: string;
  expires_at: string;
  status: 'open' | 'completed' | 'expired' | 'cancelled';
  slots: AppSlot[];
  upload_url?: string;
}
const PART = 8 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Upload returned an invalid response. Retry in the browser.');
  return value as Record<string, unknown>;
}
export function appSession(value: unknown): AppSession {
  const s = record(value);
  if (
    !UUID.test(String(s.session_id)) ||
    !UUID.test(String(s.project_id)) ||
    typeof s.expires_at !== 'string' ||
    !Number.isFinite(Date.parse(s.expires_at)) ||
    !['open', 'completed', 'expired', 'cancelled'].includes(String(s.status)) ||
    !Array.isArray(s.slots) ||
    !s.slots.length ||
    s.slots.length > 10
  )
    throw new Error('Upload session unavailable.');
  const slots = s.slots.map((raw, index) => {
    const slot = record(raw);
    if (
      slot.index !== index ||
      typeof slot.label !== 'string' ||
      slot.label.length > 120 ||
      !['image', 'video', 'audio'].includes(String(slot.kind)) ||
      !Number.isSafeInteger(slot.max_bytes) ||
      Number(slot.max_bytes) < 1 ||
      Number(slot.max_bytes) > 500 * 1024 * 1024 ||
      !['empty', 'uploading', 'verifying', 'ready', 'rejected'].includes(String(slot.status))
    )
      throw new Error('Invalid upload slots.');
    return slot as unknown as AppSlot;
  });
  return { ...s, slots } as unknown as AppSession;
}
function uploadUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Upload URL missing.');
  const url = new URL(value);
  if (
    url.origin !== 'https://media.socialneuron.com' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/_upload\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(url.pathname)
  )
    throw new Error('Upload destination refused.');
  return value;
}
export async function uploadAppFile(
  bridge: UploadBridge,
  reference: UploadReference,
  file: File,
  maxBytes: number,
  requestId: string,
  progress: (bytes: number, verifying: boolean) => void,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch
): Promise<AppSession> {
  if (!file.size || file.size > maxBytes || !file.type)
    throw new Error('Choose a supported file within this slot’s size limit.');
  const declaration = {
    ...reference,
    content_type: file.type,
    size_bytes: file.size,
    request_id: requestId,
  };
  async function call(name: string, args: Record<string, unknown>) {
    signal.throwIfAborted();
    const reply = await bridge.callServerTool({ name, arguments: args }, { signal });
    signal.throwIfAborted();
    if (reply.isError)
      throw new Error('Upload could not continue. Retry or open the upload link in your browser.');
    return record(reply.structuredContent);
  }
  const first = await call('create_upload_url', declaration);
  const attempt = String(first.attempt_id);
  if (!UUID.test(attempt)) throw new Error('Upload attempt missing.');
  async function put(url: unknown, bytes: Blob) {
    const response = await fetcher(uploadUrl(url), {
      method: 'PUT',
      body: bytes,
      headers: { 'Content-Type': file.type },
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal,
    });
    if (!response.ok) throw new Error('File transfer failed. Retry while this session is open.');
  }
  if (first.transport === 'put') {
    if (file.size > PART) throw new Error('This file requires multipart upload.');
    await put(first.upload_url, file);
    progress(file.size, false);
  } else if (first.transport === 'multipart') {
    const count = Math.ceil(file.size / PART);
    if (first.part_size !== PART || first.total_parts !== count || count > 63)
      throw new Error('Invalid multipart plan.');
    const inventory = new Map<number, Record<string, unknown>>();
    const done = new Set<number>();
    function acceptBatch(batch: Record<string, unknown>) {
      if (
        batch.attempt_id !== attempt ||
        batch.transport !== 'multipart' ||
        batch.part_size !== PART ||
        batch.total_parts !== count ||
        !Array.isArray(batch.parts) ||
        batch.parts.length > 20 ||
        !Array.isArray(batch.uploaded_parts)
      )
        throw new Error('Invalid multipart inventory.');
      const seen = new Set<number>();
      for (const raw of batch.parts) {
        const part = record(raw),
          n = Number(part.part_number);
        if (
          !Number.isInteger(n) ||
          n < 1 ||
          n > count ||
          seen.has(n) ||
          part.size_bytes !== Math.min(PART, file.size - (n - 1) * PART)
        )
          throw new Error('Invalid multipart size.');
        seen.add(n);
        uploadUrl(part.upload_url);
        inventory.set(n, part);
      }
      for (const raw of batch.uploaded_parts) {
        const part = record(raw),
          n = Number(part.part_number);
        if (
          !Number.isInteger(n) ||
          n < 1 ||
          n > count ||
          part.size_bytes !== Math.min(PART, file.size - (n - 1) * PART) ||
          typeof part.etag !== 'string' ||
          !part.etag
        )
          throw new Error('Invalid uploaded part.');
        done.add(n);
      }
    }
    acceptBatch(first);
    let uploaded = [...done].reduce(
      (sum, n) => sum + Math.min(PART, file.size - (n - 1) * PART),
      0
    );
    progress(uploaded, false);
    for (let n = 1; n <= count; n++) {
      signal.throwIfAborted();
      if (done.has(n)) continue;
      if (!inventory.has(n)) {
        const numbers = Array.from({ length: Math.min(20, count - n + 1) }, (_, i) => n + i);
        acceptBatch(
          await call('create_upload_url', {
            ...declaration,
            attempt_id: attempt,
            part_numbers: numbers,
          })
        );
      }
      const part = inventory.get(n);
      if (!part) throw new Error('Requested part is unavailable.');
      const bytes = file.slice((n - 1) * PART, Math.min(n * PART, file.size), file.type);
      await put(part.upload_url, bytes);
      uploaded += bytes.size;
      progress(uploaded, false);
    }
  } else throw new Error('Upload transport unavailable.');
  progress(file.size, true);
  const result = appSession(
    await call('complete_upload_session', { ...reference, attempt_id: attempt })
  );
  if (
    result.session_id !== reference.session_id ||
    result.project_id !== reference.project_id ||
    result.slots[reference.slot_index]?.status !== 'ready'
  )
    throw new Error('Upload verification did not complete.');
  return result;
}
