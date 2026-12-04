import { toolError } from '../lib/tool-error.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { LocalMediaError, readLocalMedia } from '../lib/local-media.js';
import { basename, extname } from 'node:path';
import { callEdgeFunction } from '../lib/edge-function.js';
import { checkRateLimit } from '../lib/rate-limit.js';
import { sanitizeError, sanitizeUpstreamClientError } from '../lib/sanitize-error.js';
import { validateUrlForSSRF } from '../lib/ssrf.js';
import { getDefaultUserId, getVerifiedMediaCaller, resolveProjectStrict } from '../lib/supabase.js';
import {
  registerVerifiedMediaReference,
  type VerifiedMediaCaller,
  type VerifiedMediaPath,
} from '../lib/verified-media-reference.js';
import { MEDIA_PREVIEW_URI, readMediaPreviewResourceOrigin } from '../apps/media-preview.js';

/** Max base64 upload size (10MB decoded) — larger files need presigned PUT. */
const MAX_BASE64_SIZE = 10 * 1024 * 1024;

/**
 * Mirrors the hosted upload allowlist. Keep in sync — drift causes either
 * wasted round-trips (client allows, service rejects)
 * or silent feature gaps (client blocks, EF would have accepted). URL-safe base64
 * (`-`/`_`) is deliberately excluded to match the EF's `atob`-compatible decoding.
 */
const ALLOWED_UPLOAD_TYPES = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/mpeg',
  'audio/wav',
]);

const BASE64_CHARS = /^[A-Za-z0-9+/]+={0,2}$/;
const DATA_URI_PREFIX = /^data:([^;,]+);base64,/;

/**
 * #2568: minimal shape for the job-status re-query used by the get_media_url
 * fallback below. Mirrors the fields check_status reads off the same
 * `mcp-data` `job-status` action (see content.ts's local `AsyncJob`).
 */
interface MediaJobStatusLookup {
  id: string;
  status: string;
  result_url: string | null;
  progress?: number | null;
  error_message?: string | null;
  error?: string | null;
}

type MediaJobFallback =
  | { kind: 'provider_url'; url: string }
  | { kind: 'rendering'; status: string; progress: number | null }
  | { kind: 'failed'; status: string; error: string | null };

interface SignedUrlResponse {
  success?: boolean;
  signedUrl?: string;
  url?: string;
  key?: string;
  expiresIn?: number;
  expiresAt?: string;
}

function registerVerifiedSignerResult(
  result: object,
  caller: VerifiedMediaCaller | null,
  data: SignedUrlResponse | null | undefined,
  returnedUrl: string | null | undefined,
  extraPaths?: readonly VerifiedMediaPath[]
): void {
  if (
    !caller ||
    !data ||
    data.success !== true ||
    typeof data.url !== 'string' ||
    data.url.length === 0 ||
    data.url !== returnedUrl ||
    typeof data.key !== 'string' ||
    data.key.length === 0 ||
    data.key.trim() !== data.key ||
    typeof data.expiresIn !== 'number' ||
    !Number.isFinite(data.expiresIn) ||
    data.expiresIn <= 0 ||
    typeof data.expiresAt !== 'string' ||
    data.expiresAt.trim().length === 0
  ) {
    return;
  }

  const expiresAtMs = Date.parse(data.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) return;

  registerVerifiedMediaReference(result, {
    caller,
    key: data.key,
    url: data.url,
    expiresAt: data.expiresAt,
    path: ['content', 0, 'text'],
    ...(extraPaths ? { extraPaths } : {}),
  });
}

const RENDERING_JOB_STATUSES = new Set(['queued', 'processing', 'pending', 'rendering']);
const FAILED_JOB_STATUSES = new Set(['failed', 'cancelled', 'canceled']);

/**
 * #2568: get-signed-url's jobId path returns 404 ("No durable media") whenever
 * a job has no durable R2 copy yet — whether it is still rendering, failed
 * before upload, or just completed with only a temporary provider URL. Re-query
 * the job row via mcp-data so get_media_url returns the provider URL when
 * completed or reports the actual rendering/failed state instead of a 404.
 * Returns null when no job exists (preserving genuine missing-job 404s).
 */
async function fetchMediaJobFallback(jobId: string): Promise<MediaJobFallback | null> {
  const lookup = await callEdgeFunction<{
    success: boolean;
    job?: MediaJobStatusLookup;
  }>('mcp-data', { action: 'job-status', jobId });

  const job = lookup?.data?.job;
  if (!job || typeof job.status !== 'string') return null;

  const status = job.status.trim().toLowerCase();
  if (status === 'completed') {
    const resultUrl = job.result_url ?? null;
    if (resultUrl && /^https?:\/\//i.test(resultUrl)) {
      return { kind: 'provider_url', url: resultUrl };
    }
    return null;
  }

  if (RENDERING_JOB_STATUSES.has(status)) {
    const progress =
      typeof job.progress === 'number' && Number.isFinite(job.progress)
        ? Math.max(0, Math.min(100, Math.round(job.progress)))
        : null;
    return { kind: 'rendering', status, progress };
  }

  if (FAILED_JOB_STATUSES.has(status)) {
    const rawError =
      typeof job.error_message === 'string' && job.error_message.trim()
        ? job.error_message
        : typeof job.error === 'string' && job.error.trim()
          ? job.error
          : null;
    const safeError = rawError ? sanitizeUpstreamClientError(null, rawError) : null;
    return { kind: 'failed', status, error: safeError };
  }

  return null;
}

/** Mask R2 key for display — hides org/user IDs, shows only filename */
function maskR2Key(key: string): string {
  const segments = key.split('/');
  return segments.length >= 3 ? `…/${segments.slice(-2).join('/')}` : key;
}

/** Infer content type from file extension. Restricted to extensions whose
 *  MIME type is in ALLOWED_UPLOAD_TYPES — keeps inferred types in sync with
 *  what the upload-to-r2 EF actually accepts. */
function inferContentType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
  };
  return map[ext] || 'application/octet-stream';
}

/** Approximate decoded size of a base64 string without allocating a Buffer. */
function approxBase64Size(raw: string): number {
  const len = raw.length;
  if (len === 0) return 0;
  let padding = 0;
  if (raw.endsWith('==')) padding = 2;
  else if (raw.endsWith('=')) padding = 1;
  return Math.floor((len * 3) / 4) - padding;
}

/** Only the ownership-checked signer can supply a source for the read-only view. */
function isPreviewSource(
  url: string,
  key: string | undefined,
  origin: string | undefined
): boolean {
  if (!origin || !key || !/\.(png|jpe?g|gif|webp)$/i.test(key)) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      !parsed.hash &&
      parsed.origin === origin
    );
  } catch {
    return false;
  }
}

export function registerMediaTools(server: McpServer, options?: { appsAvailable?: boolean }): void {
  const previewAppEnabled =
    options?.appsAvailable === true && process.env.MCP_MEDIA_PREVIEW_APP_ENABLED === 'true';
  const previewOrigin = previewAppEnabled ? readMediaPreviewResourceOrigin() : undefined;
  // ---------------------------------------------------------------------------
  // upload_media — Upload local file, external URL, or inline base64 to R2
  // ---------------------------------------------------------------------------
  server.tool(
    'upload_media',
    'Upload media to durable storage. Returns an r2_key that can be passed to ' +
      'schedule_post. Three input modes: (1) local file path (stdio mode only), (2) public URL ' +
      'fetched by the server, (3) inline base64 via file_data (remote agents, ≤10MB decoded). ' +
      'AGENT ROUTING GUIDE: If the media was produced by another tool here (generate_image, ' +
      'generate_video, create_carousel, etc.), use the returned job_id or r2_key directly with ' +
      'schedule_post — do NOT download and re-upload. For user-authored files larger than ~1MB, ' +
      'ask the user to upload them in the Social Neuron app (Assets) so the bytes never flow ' +
      'through the agent context. Reserve file_data for ' +
      'small assets (thumbnails, logos, short clips). ALWAYS pass project_id — the storage backend ' +
      'requires a verified project/organization on every upload and rejects the request without ' +
      'one (this is the #1 cause of upload_media failures); list_connected_accounts and ' +
      'get_brand_profile both show the project_id.',
    {
      source: z
        .string()
        .optional()
        .describe(
          'Local file path (e.g. "/Users/me/image.png") or public URL (e.g. "https://example.com/photo.jpg"). ' +
            'Leave empty when passing file_data instead.'
        ),
      file_data: z
        .string()
        .optional()
        .describe(
          'Base64-encoded file bytes, with or without a "data:<mime>;base64," prefix. Use this ' +
            'from remote agents (Claude Web/Desktop) that cannot provide a filesystem path. ' +
            'Max 10MB decoded.'
        ),
      file_name: z
        .string()
        .optional()
        .describe(
          'Optional filename for the upload (e.g. "hero.png"). Path components are stripped — ' +
            'only the basename is used.'
        ),
      content_type: z
        .string()
        .optional()
        .describe(
          'MIME type (e.g. "image/png", "video/mp4"). Auto-detected from file extension for ' +
            'paths/URLs, or from the data: prefix on file_data. Required when passing raw ' +
            'base64 with no prefix.'
        ),
      project_id: z
        .string()
        .optional()
        .describe(
          'Project ID used to verify ownership and associate the upload. Effectively REQUIRED — ' +
            'the service rejects requests with no verified project/organization scope. Omit only if you are ' +
            'certain the account has exactly one project.'
        ),
      response_format: z
        .enum(['text', 'json'])
        .optional()
        .describe('Response format. Default: text.'),
    },
    async ({ source, file_data, file_name, content_type, project_id, response_format }) => {
      const verifiedCaller = getVerifiedMediaCaller();
      const projectResolution = await resolveProjectStrict(project_id);
      if (!projectResolution.projectId) {
        return toolError(
          'validation_error',
          projectResolution.error ?? 'An explicit project_id is required.'
        );
      }
      const resolvedProjectId = projectResolution.projectId;

      const format = response_format ?? 'text';
      const userId = await getDefaultUserId();

      const rateLimit = checkRateLimit('upload', `upload_media:${userId}`);
      if (!rateLimit.allowed) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Rate limit exceeded. Retry in ~${rateLimit.retryAfter}s.`,
            },
          ],
          isError: true,
        };
      }

      if (!source && !file_data) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'upload_media requires either `source` (path or URL) or `file_data` (base64).',
            },
          ],
          isError: true,
        };
      }

      // ---------------------------------------------------------------------
      // Inline base64 mode (remote-agent friendly)
      // ---------------------------------------------------------------------
      if (file_data) {
        let raw = file_data;
        let detectedType: string | undefined;
        const prefixMatch = raw.match(DATA_URI_PREFIX);
        if (prefixMatch) {
          detectedType = prefixMatch[1].trim().toLowerCase();
          raw = raw.slice(prefixMatch[0].length);
        }

        const ct = (content_type ?? detectedType ?? '').trim().toLowerCase();
        if (!ct) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'content_type is required when file_data has no data: prefix.',
              },
            ],
            isError: true,
          };
        }

        if (!ALLOWED_UPLOAD_TYPES.has(ct)) {
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  `content_type "${ct}" is not supported. Allowed: ` +
                  `${[...ALLOWED_UPLOAD_TYPES].sort().join(', ')}.`,
              },
            ],
            isError: true,
          };
        }

        const stripped = raw.replace(/\s+/g, '');
        if (!BASE64_CHARS.test(stripped)) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'file_data is not valid base64 — only A-Z, a-z, 0-9, +, /, = are allowed.',
              },
            ],
            isError: true,
          };
        }

        const approxSize = approxBase64Size(stripped);
        if (approxSize > MAX_BASE64_SIZE) {
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  `file_data exceeds the 10MB base64 cap (got ~${(approxSize / 1024 / 1024).toFixed(1)}MB). ` +
                  `Alternatives, in order of preference: ` +
                  `(1) if this media came from another tool here (generate_image/video, create_carousel), ` +
                  `pass its job_id or r2_key directly to schedule_post — do not re-upload. ` +
                  `(2) for user-authored files, ask the user to upload them in the Social Neuron app ` +
                  `(Assets) so the bytes never pass through this conversation. ` +
                  `(3) for stdio/local mode, pass a filesystem path via \`source\` so the server can ` +
                  `stream and use presigned PUT.`,
              },
            ],
            isError: true,
          };
        }

        const safeName = basename(file_name ?? 'upload');

        const uploadBody: Record<string, unknown> = {
          fileData: `data:${ct};base64,${stripped}`,
          contentType: ct,
          fileName: safeName,
          projectId: resolvedProjectId,
        };

        const { data, error } = await callEdgeFunction<{
          success: boolean;
          url: string;
          key: string;
          size: number;
          contentType: string;
        }>('upload-to-r2', uploadBody, { timeoutMs: 60_000 });

        if (error) {
          return {
            content: [{ type: 'text' as const, text: `Upload failed: ${error}` }],
            isError: true,
          };
        }

        if (!data?.key) {
          return {
            content: [{ type: 'text' as const, text: 'Upload returned no R2 key.' }],
            isError: true,
          };
        }

        if (format === 'json') {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  {
                    r2_key: data.key,
                    signed_url: data.url,
                    size: data.size,
                    content_type: data.contentType,
                  },
                  null,
                  2
                ),
              },
            ],
            isError: false,
          };
        }

        return {
          content: [
            {
              type: 'text' as const,
              text: [
                'Media uploaded successfully.',
                `Media key: ${maskR2Key(data.key)}`,
                `Signed URL: ${data.url}`,
                `Size: ${(data.size / 1024).toFixed(0)}KB`,
                `Type: ${data.contentType}`,
                '',
                'Use job_id or response_format=json with schedule_post to post to any platform.',
              ].join('\n'),
            },
          ],
          isError: false,
        };
      }

      // At this point `source` is guaranteed present (we errored above otherwise).
      const src = source as string;
      const isUrl = src.startsWith('http://') || src.startsWith('https://');

      let uploadBody: Record<string, unknown>;

      if (isUrl) {
        // External URL — defence-in-depth SSRF check before round-tripping
        // to the EF. The upload-to-r2 EF re-validates server-side, but
        // failing fast here saves a network call and avoids burning a
        // rate-limit token against the EF on obviously-bad URLs.
        const ssrf = await validateUrlForSSRF(src);
        if (!ssrf.isValid) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Source URL rejected by SSRF check: ${ssrf.error ?? 'invalid URL'}`,
              },
            ],
            isError: true,
          };
        }
        const safeSrc = ssrf.sanitizedUrl ?? src;
        const ct = content_type || inferContentType(safeSrc);
        uploadBody = {
          url: safeSrc,
          contentType: ct,
          fileName: basename(file_name ?? new URL(safeSrc).pathname) || 'upload',
          projectId: resolvedProjectId,
        };
      } else {
        // Local file — read, check size, base64 encode.
        //
        // SECURITY: Only allowed when transport === 'stdio' (the agent runs on
        // the user's machine; reading their own filesystem is intended). On
        // the cloud HTTP server (Railway) `readFile(src)` would read process
        // secrets (`/proc/self/environ`, mounted k8s SA tokens, the very
        // SUPABASE_SERVICE_ROLE_KEY this process runs with), so default-deny.
        if (process.env.MCP_TRANSPORT !== 'stdio') {
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  `Local file paths are not accepted on the cloud MCP server. ` +
                  `Pass the bytes via the \`file_data\` parameter (base64, up to 10MB) ` +
                  `or supply a public URL via \`source\`.`,
              },
            ],
            isError: true,
          };
        }
        let fileBuffer: Buffer;
        try {
          fileBuffer = await readLocalMedia(src);
        } catch (error) {
          if (error instanceof LocalMediaError) {
            return { content: [{ type: 'text' as const, text: error.message }], isError: true };
          }
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  `File not found or not readable: ${src}. ` +
                  `Remote agents (Claude Web/Desktop) cannot see the MCP server's filesystem — ` +
                  `pass the bytes via the \`file_data\` parameter (base64, up to 10MB) instead.`,
              },
            ],
            isError: true,
          };
        }

        const ct = content_type || inferContentType(src);

        if (fileBuffer.length > MAX_BASE64_SIZE) {
          // Large file — use presigned PUT upload (up to ~500MB)
          const { data: putData, error: putError } = await callEdgeFunction<{
            signedUrl?: string;
            url?: string;
            key: string;
            expiresIn?: number;
          }>(
            'get-signed-url',
            {
              operation: 'put',
              contentType: ct,
              filename: basename(file_name ?? src),
              fileSize: fileBuffer.length,
              projectId: resolvedProjectId,
            },
            { timeoutMs: 10_000 }
          );

          const putUrl = putData?.url ?? putData?.signedUrl;
          if (putError || !putUrl || !putData?.key) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Failed to get presigned upload URL: ${putError || 'No URL returned'}`,
                },
              ],
              isError: true,
            };
          }

          // Upload directly to R2 via presigned PUT
          try {
            const putResp = await fetch(putUrl, {
              method: 'PUT',
              headers: { 'Content-Type': ct },
              // Uint8Array: Buffer no longer satisfies BodyInit under @types/node 26 fetch types
              body: new Uint8Array(fileBuffer),
            });

            if (!putResp.ok) {
              return {
                content: [
                  {
                    type: 'text' as const,
                    // Presigned-store bodies may include provider request IDs,
                    // bucket names, or signed URL fragments. Status is enough
                    // for user recovery and safe diagnostics.
                    text: `R2 upload failed (HTTP ${putResp.status}). Please retry.`,
                  },
                ],
                isError: true,
              };
            }
          } catch (uploadErr) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `R2 upload failed: ${sanitizeError(uploadErr)}`,
                },
              ],
              isError: true,
            };
          }

          // Presigned PUT succeeded — return the R2 key directly
          const { data: signData, error: signError } = await callEdgeFunction<SignedUrlResponse>(
            'get-signed-url',
            { r2Key: putData.key, operation: 'get' },
            { timeoutMs: 10_000 }
          );
          const signedDownloadUrl = signData?.url ?? signData?.signedUrl ?? null;

          if (format === 'json') {
            const result = {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify(
                    {
                      r2_key: putData.key,
                      signed_url: signedDownloadUrl,
                      size: fileBuffer.length,
                      content_type: ct,
                    },
                    null,
                    2
                  ),
                },
              ],
              isError: false,
            };
            if (!signError) {
              registerVerifiedSignerResult(result, verifiedCaller, signData, signedDownloadUrl);
            }
            return result;
          }

          const result = {
            content: [
              {
                type: 'text' as const,
                text: [
                  'Media uploaded successfully (presigned PUT).',
                  `Media key: ${maskR2Key(putData.key)}`,
                  signedDownloadUrl ? `Signed URL: ${signedDownloadUrl}` : '',
                  `Size: ${(fileBuffer.length / 1024 / 1024).toFixed(1)}MB`,
                  `Type: ${ct}`,
                  '',
                  'Use job_id or response_format=json with schedule_post to post to any platform.',
                ]
                  .filter(Boolean)
                  .join('\n'),
              },
            ],
            isError: false,
          };
          if (!signError) {
            registerVerifiedSignerResult(result, verifiedCaller, signData, signedDownloadUrl);
          }
          return result;
        }

        const base64 = `data:${ct};base64,${fileBuffer.toString('base64')}`;
        uploadBody = {
          fileData: base64,
          contentType: ct,
          fileName: basename(file_name ?? src),
          projectId: resolvedProjectId,
        };
      }

      const { data, error } = await callEdgeFunction<{
        success: boolean;
        url: string;
        key: string;
        size: number;
        contentType: string;
      }>('upload-to-r2', uploadBody, { timeoutMs: 60_000 });

      if (error) {
        return {
          content: [{ type: 'text' as const, text: `Upload failed: ${error}` }],
          isError: true,
        };
      }

      if (!data?.key) {
        return {
          content: [{ type: 'text' as const, text: 'Upload returned no R2 key.' }],
          isError: true,
        };
      }

      if (format === 'json') {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  r2_key: data.key,
                  signed_url: data.url,
                  size: data.size,
                  content_type: data.contentType,
                },
                null,
                2
              ),
            },
          ],
          isError: false,
        };
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: [
              'Media uploaded successfully.',
              `Media key: ${maskR2Key(data.key)}`,
              `Signed URL: ${data.url}`,
              `Size: ${(data.size / 1024).toFixed(0)}KB`,
              `Type: ${data.contentType}`,
              '',
              'Use job_id or response_format=json with schedule_post to post to any platform.',
            ].join('\n'),
          },
        ],
        isError: false,
      };
    }
  );

  // ---------------------------------------------------------------------------
  // get_media_url — Resolve a durable media key on demand
  // ---------------------------------------------------------------------------
  server.registerTool(
    'get_media_url',
    {
      description:
        'Get a fresh download URL for stored media when a previous URL has expired. Pass the ' +
        'r2_key from upload_media or check_status, or the job_id from check_status. If durable ' +
        'storage is still pending, the response may be marked `ephemeral: true`; retry later ' +
        'for a durable download URL. Link expiry does not delete the asset. Set include_preview=true ' +
        'only when displaying the image is authorized: when enabled, eligible stored raster images ' +
        'can be displayed in a read-only interactive view. URL-only requests do not load the image. ' +
        'A returned link or view payload does not prove the host displayed it.',
      ...(previewAppEnabled
        ? {
            _meta: {
              'ui/resourceUri': MEDIA_PREVIEW_URI,
              ui: { resourceUri: MEDIA_PREVIEW_URI },
            },
          }
        : {}),
      outputSchema: {
        signed_url: z.string(),
        r2_key: z.string().nullable(),
        job_id: z.string().optional(),
        ephemeral: z.boolean().optional(),
        expires_in: z.number().optional(),
        expires_at: z.string().optional(),
        preview: z.object({
          status: z.enum(['available', 'not_requested', 'unavailable']),
          rendering_verified: z.literal(false),
          reason: z.string().optional(),
        }),
        note: z.string(),
      },
      inputSchema: {
        r2_key: z
          .string()
          .optional()
          .describe('Durable media key returned by upload_media or check_status.'),
        job_id: z
          .string()
          .uuid()
          .optional()
          .describe(
            'An async job ID from check_status. The server resolves the job to its stored media ' +
              'key — use this when the raw key fails to sign (legacy key formats).'
          ),
        include_preview: z
          .boolean()
          .optional()
          .describe(
            'Opt in to displaying a stored raster image in the read-only interactive view when enabled. Default false; omit for URL-only requests.'
          ),
        response_format: z
          .enum(['text', 'json'])
          .optional()
          .describe('Response format. Default: text.'),
      },
    },
    async ({ r2_key, job_id, include_preview, response_format }) => {
      const format = response_format ?? 'text';
      // check_status returns durable storage references with an `r2://` marker
      // so callers can distinguish them from temporary provider URLs. The
      // signing Edge Function expects the raw object key, however. Accept the
      // exact value returned by check_status instead of forcing every agent to
      // know about and strip this transport marker itself.
      const trimmedR2Key = r2_key?.trim();
      const normalizedR2Key = trimmedR2Key?.startsWith('r2://')
        ? trimmedR2Key.slice('r2://'.length)
        : trimmedR2Key;

      // A key containing a [REDACTED:…] sentinel was corrupted by an older
      // output scrubber (phone_us used to eat the key's digit suffix — fixed
      // in agent-harness/detectors/pii.ts, 2026-07-24). The original bytes are
      // unrecoverable client-side, so it must not reach the gateway (the
      // brackets trip INJECTION_DETECTED). Drop the corrupted key and let the
      // job_id path resolve the true key from the job row.
      const keyIsCorrupted = !!normalizedR2Key?.includes('[REDACTED');

      // 1f (2026-07-17 sweep): check_status tells agents they can pass its
      // job_id here — accept that handoff. A bare UUID is never a valid R2
      // object key (keys are paths), so treat it as a job id.
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const usableR2Key = keyIsCorrupted ? undefined : normalizedR2Key;
      const effectiveJobId =
        job_id ?? (usableR2Key && UUID_RE.test(usableR2Key) ? usableR2Key : undefined);

      // Callers routinely relay the whole check_status payload — both r2_key
      // AND job_id. Only error on a corrupted key when there's no job_id to
      // fall back to; otherwise the guard would defeat the recovery path it
      // recommends.
      if (keyIsCorrupted && !effectiveJobId) {
        return {
          content: [
            {
              type: 'text' as const,
              text:
                'This r2_key contains a [REDACTED:…] placeholder — it was scrubbed in an ' +
                'earlier tool response and no longer matches the stored object. Call ' +
                'get_media_url with the job_id from check_status instead; the server ' +
                'resolves the real key from the job row.',
            },
          ],
          isError: true,
        };
      }

      if (!effectiveJobId && !normalizedR2Key) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Provide r2_key or job_id (both come from upload_media / check_status).',
            },
          ],
          isError: true,
        };
      }

      const verifiedCaller = getVerifiedMediaCaller();
      const { data, error, failure } = await callEdgeFunction<SignedUrlResponse>(
        'get-signed-url',
        effectiveJobId
          ? { jobId: effectiveJobId, operation: 'get' }
          : { r2Key: usableR2Key, operation: 'get' },
        { timeoutMs: 10_000 }
      );

      const signedDownloadUrl = data?.url ?? data?.signedUrl;

      if (error) {
        // #2568: get-signed-url returns 404 ("No durable media") when a job
        // is still rendering, failed before upload, or completed with only a
        // provider URL. Check job-status so callers see the true state
        // instead of a generic signing error (preserving 403 ownership denials).
        const isNotFoundStatus = failure?.kind === 'http' && failure.status === 404;
        const isJobMediaGap =
          isNotFoundStatus ||
          /provider url|no durable media|has no stored media result/i.test(error);
        if (isJobMediaGap && effectiveJobId) {
          const fallback = await fetchMediaJobFallback(effectiveJobId);
          if (fallback?.kind === 'provider_url') {
            const providerUrl = fallback.url;
            const note =
              'Temporary provider URL — durable R2 media is not hosted yet (re-host pending). ' +
              'This link may expire upstream; call get_media_url again shortly for a durable signed URL once re-hosting completes.';
            const payload = {
              signed_url: providerUrl,
              ephemeral: true,
              r2_key: null,
              job_id: effectiveJobId,
              preview: {
                status: include_preview ? ('unavailable' as const) : ('not_requested' as const),
                rendering_verified: false as const,
                ...(include_preview ? { reason: 'storage_pending' } : {}),
              },
              note,
            };
            if (format === 'json') {
              return {
                structuredContent: payload,
                content: [
                  {
                    type: 'text' as const,
                    text: JSON.stringify(payload, null, 2),
                  },
                ],
                isError: false,
              };
            }
            return {
              structuredContent: payload,
              content: [
                {
                  type: 'text' as const,
                  text: [
                    `Signed URL: ${providerUrl}`,
                    '(ephemeral — temporary provider URL, durable R2 copy pending re-host)',
                    `Job: ${effectiveJobId}`,
                    note,
                    ...(include_preview
                      ? ['Interactive preview unavailable until durable storage is ready.']
                      : []),
                  ].join('\n'),
                },
              ],
              isError: false,
            };
          }
          if (fallback?.kind === 'rendering') {
            const progressSuffix = fallback.progress !== null ? `, ${fallback.progress}%` : '';
            return {
              content: [
                {
                  type: 'text' as const,
                  text:
                    `Media is still rendering (job ${effectiveJobId}, status: ${fallback.status}${progressSuffix}). ` +
                    'Poll check_status or retry get_media_url once generation completes.',
                },
              ],
              isError: true,
            };
          }
          if (fallback?.kind === 'failed') {
            const isCancelled = fallback.status === 'cancelled' || fallback.status === 'canceled';
            const errorSuffix = fallback.error ? ` — ${fallback.error}` : '';
            return {
              content: [
                {
                  type: 'text' as const,
                  text: isCancelled
                    ? `Media generation was cancelled (job ${effectiveJobId}, status: ${fallback.status})${errorSuffix}. Start a new generation job if you still need this asset.`
                    : `Media generation failed (job ${effectiveJobId}, status: ${fallback.status})${errorSuffix}. Check check_status for details or start a new generation job.`,
                },
              ],
              isError: true,
            };
          }
        }

        // Legacy-format keys can fail path-based ownership validation even
        // though the media is the user's own — point the agent at the job_id
        // path, which resolves ownership through the job row instead.
        const legacyHint =
          /403|access denied|permission_denied|forbidden/i.test(error) && !effectiveJobId
            ? ' This media key may predate ownership tracking — retry with the job_id from check_status, or re-upload the file to get a canonical key.'
            : '';
        return {
          content: [
            { type: 'text' as const, text: `Failed to sign R2 key: ${error}${legacyHint}` },
          ],
          isError: true,
        };
      }

      if (!signedDownloadUrl) {
        return {
          content: [{ type: 'text' as const, text: 'No signed URL returned.' }],
          isError: true,
        };
      }

      const previewKey = data?.key ?? usableR2Key;
      const preview = {
        status: !include_preview
          ? ('not_requested' as const)
          : previewAppEnabled && isPreviewSource(signedDownloadUrl, previewKey, previewOrigin)
            ? ('available' as const)
            : ('unavailable' as const),
        rendering_verified: false as const,
        ...(include_preview && !previewAppEnabled
          ? { reason: 'disabled' }
          : include_preview && !previewOrigin
            ? { reason: 'unconfigured' }
            : include_preview && !isPreviewSource(signedDownloadUrl, previewKey, previewOrigin)
              ? { reason: 'unsupported_source' }
              : {}),
      };
      const expiresIn = data?.expiresIn ?? 3600;
      const expiresAt = data?.expiresAt ?? new Date(Date.now() + expiresIn * 1000).toISOString();
      const note =
        'Link expiry does not delete the stored media. Request a fresh link using the same media reference when needed. Signing does not confirm that a host rendered the preview.';
      const payload = {
        signed_url: signedDownloadUrl,
        r2_key: r2_key ?? data?.key ?? null,
        ...(effectiveJobId ? { job_id: effectiveJobId } : {}),
        expires_in: expiresIn,
        expires_at: expiresAt,
        preview,
        note,
      };

      if (format === 'json') {
        const result = {
          structuredContent: payload,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(payload, null, 2),
            },
          ],
          isError: false,
        };
        registerVerifiedSignerResult(result, verifiedCaller, data, signedDownloadUrl, [
          ['structuredContent', 'signed_url'],
        ]);
        return result;
      }

      const result = {
        structuredContent: payload,
        content: [
          {
            type: 'text' as const,
            text: [
              `Signed URL: ${signedDownloadUrl}`,
              `Media key: ${maskR2Key(r2_key ?? data?.key ?? effectiveJobId ?? '')}`,
              `Expires in: ${expiresIn}s`,
              `Expires at: ${expiresAt}`,
              note,
              ...(include_preview
                ? [`Interactive preview: ${preview.status}. Host rendering remains unverified.`]
                : []),
            ].join('\n'),
          },
        ],
        isError: false,
      };
      registerVerifiedSignerResult(result, verifiedCaller, data, signedDownloadUrl, [
        ['structuredContent', 'signed_url'],
      ]);
      return result;
    }
  );
}
