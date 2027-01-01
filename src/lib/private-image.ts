import { randomBytes } from 'node:crypto';
import type { RequestHandler } from 'express';
import { hasScope } from '../auth/scopes.js';
import { requestContext } from './request-context.js';
import { scrubPii } from './agent-harness/detectors/pii.js';

/** Match the scanner's strict reference rule. The final response still goes
 * through both aggregate and per-field scans. */
export function blockedStorageReference(key: string) {
  return scrubPii(key, 'mcp_tool_output').blocked_reason === 'url_reference_pii';
}

export const PREVIEW_ORIGIN = 'https://mcp.socialneuron.com';
export function privateImagesEnabled() {
  return (
    process.env.MCP_PRIVATE_IMAGE_PREVIEWS_ENABLED === 'true' &&
    process.env.MCP_MEDIA_PREVIEW_APP_ENABLED === 'true' &&
    process.env.MCP_SERVER_URL === PREVIEW_ORIGIN + '/mcp'
  );
}

// Short-lived bearer links for signed image reads only. No storage path goes to
// the client. A restart or a different replica invalidates outstanding links.
const links = new Map<string, { owner: string; url: string; expires: number; remaining: number }>();
const readsByOwner = new Map<string, number>();
const maxBytes = 6 * 1024 * 1024;
let activeReads = 0;
const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const imageKey = new RegExp(
  `^org_(?:personal|${uuid})/user_(${uuid})/project_(${uuid})/images/(?:[0-9]{4}-[0-9]{2}-[0-9]{2}/)?[a-zA-Z0-9_+-][a-zA-Z0-9._+-]*[.](?:png|jpe?g|webp|gif)$`,
  'i'
);

export function issuePreview(source: string, key: string, origin: string, expiry: number) {
  const ctx = requestContext.getStore();
  const match = imageKey.exec(key);
  if (
    !privateImagesEnabled() ||
    !ctx?.token ||
    // src/http.ts leaves surface unset on MCP HTTP sessions while tagging non-MCP surfaces ('rest', 'cli');
    // appsAvailable === true already restricts preview registration to MCP HTTP.
    (ctx.surface && ctx.surface !== 'mcp-http') ||
    !hasScope(ctx.scopes, 'mcp:read') ||
    !match ||
    match[1] !== ctx.userId ||
    (ctx.projectId && match[2] !== ctx.projectId) ||
    (ctx.projectIds && !ctx.projectIds.includes(match[2])) ||
    !Number.isFinite(expiry) ||
    key.length > 2048 ||
    source.length > 8192
  )
    return null;
  try {
    const url = new URL(source);
    if (
      url.origin !== origin ||
      url.origin !== new URL(process.env.MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN ?? '').origin ||
      url.protocol !== 'https:' ||
      !/^[a-z0-9.-]+[.]r2[.]cloudflarestorage[.]com$/.test(url.hostname) ||
      url.username ||
      url.password ||
      url.port ||
      url.hash ||
      !url.searchParams.get('X-Amz-Signature') ||
      !source.startsWith(origin + url.pathname + '?') ||
      !url.pathname.endsWith('/' + key) ||
      !/^\/(?:[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\/)?$/.test(url.pathname.slice(0, -key.length))
    )
      return null;
  } catch {
    return null;
  }
  const now = Date.now();
  const lifetime = Math.min(120, Math.floor((expiry - now) / 1000));
  if (lifetime < 1 || links.size >= 128) return null;
  // The identity comes from the verified context, never from the caller's URL.
  let pending = 0;
  for (const link of links.values()) {
    if (link.owner === ctx.userId && ++pending >= 12) return null;
  }
  const id = randomBytes(24).toString('hex');
  const expires = now + lifetime * 1000;
  links.set(id, { owner: ctx.userId, url: source, expires, remaining: 3 });
  setTimeout(() => links.delete(id), lifetime * 1000).unref();
  return {
    url: PREVIEW_ORIGIN + '/preview/image?token=' + id,
    expiresAt: new Date(expires).toISOString(),
    expiresIn: lifetime,
  };
}

function validImage(mime: string, buf: Buffer) {
  if (mime === 'image/png')
    return buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (mime === 'image/jpeg') return buf[0] === 255 && buf[1] === 216 && buf[2] === 255;
  if (mime === 'image/webp')
    return buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  return mime === 'image/gif' && ['GIF87a', 'GIF89a'].includes(buf.toString('ascii', 0, 6));
}

export async function readPreview(id: string) {
  const entry = links.get(id);
  if (!privateImagesEnabled() || !entry || Date.now() >= entry.expires || activeReads >= 4)
    return null;
  const concurrent = readsByOwner.get(entry.owner) ?? 0;
  if (concurrent >= 2) return null;
  readsByOwner.set(entry.owner, concurrent + 1);
  if (--entry.remaining === 0) links.delete(id);
  activeReads++;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), Math.min(8000, entry.expires - Date.now()));
  try {
    const response = await fetch(entry.url, {
      redirect: 'error',
      credentials: 'omit',
      signal: controller.signal,
    });
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (
      response.status !== 200 ||
      !response.body ||
      !mime ||
      !/^image\/(?:png|jpeg|webp|gif)$/.test(mime) ||
      Number(response.headers.get('content-length')) > maxBytes
    )
      return null;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes || chunks.length >= 4096) return null;
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks);
    return !controller.signal.aborted && Date.now() < entry.expires && validImage(mime, bytes)
      ? { mime, bytes }
      : null;
  } catch {
    return null;
  } finally {
    controller.abort();
    clearTimeout(deadline);
    activeReads--;
    const remaining = (readsByOwner.get(entry.owner) ?? 1) - 1;
    if (remaining > 0) readsByOwner.set(entry.owner, remaining);
    else readsByOwner.delete(entry.owner);
  }
}

export const servePreview: RequestHandler = async (req, res) => {
  res.set({
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Robots-Tag': 'noindex, nofollow',
  });
  const id = req.query.token;
  const image =
    req.method === 'GET' &&
    typeof id === 'string' &&
    req.originalUrl === '/preview/image?token=' + id
      ? await readPreview(id)
      : null;
  if (!image) {
    res.status(404).end();
    return;
  }
  res.set('Content-Type', image.mime);
  res.end(image.bytes);
};
